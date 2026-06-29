'use strict';

const config = require('../../config');
const logger = require('../utils/logger');
const { getAnalyticsStorage } = require('../utils/storage');
const strategyA = require('../../config/strategies/strategyA');
const strategyB = require('../../config/strategies/strategyB');
const strategyC = require('../../config/strategies/strategyC');

const STRATEGIES = { A: strategyA, B: strategyB, C: strategyC };

/**
 * PromptStrategyManager
 * 
 * Handles:
 * - Traffic allocation (single strategy or weighted A/B/C test)
 * - System prompt construction per strategy
 * - Live performance metrics per strategy
 * - Automatic winner detection when sufficient data is collected
 */
class PromptStrategyManager {
  constructor() {
    this.storage = getAnalyticsStorage();
    this._initMetrics();
  }

  _initMetrics() {
    for (const id of ['A', 'B', 'C']) {
      const key = `strategy:${id}:metrics`;
      if (!this.storage.get(key)) {
        this.storage.set(key, this._emptyMetrics(id));
      }
    }
  }

  _emptyMetrics(id) {
    return {
      strategyId: id,
      sessions: 0,
      resolvedSessions: 0,
      escalatedSessions: 0,
      totalMessages: 0,
      totalResponseMs: 0,
      totalResponseLength: 0,
      totalToolCalls: 0,
      feedbackScores: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
  }

  // ── Strategy Assignment ───────────────────────────────────────

  /**
   * Assigns a strategy to a user session based on config.
   * Uses consistent hashing on phone number for sticky assignment.
   */
  assignStrategy(phoneNumber) {
    const active = config.strategy.active;

    if (active !== 'ab_test') {
      const id = active.toUpperCase();
      if (!STRATEGIES[id]) {
        logger.warn(`Unknown strategy "${active}", falling back to A`);
        return 'A';
      }
      return id;
    }

    // Weighted random assignment seeded by phone number hash
    // (same phone always gets same strategy for consistency)
    const hash = this._hashPhone(phoneNumber);
    const weights = config.strategy.weights;
    const total = weights.A + weights.B + weights.C;
    const bucket = hash % total;

    if (bucket < weights.A) return 'A';
    if (bucket < weights.A + weights.B) return 'B';
    return 'C';
  }

  _hashPhone(phone) {
    let h = 0;
    for (let i = 0; i < phone.length; i++) {
      h = (h * 31 + phone.charCodeAt(i)) >>> 0;
    }
    return h;
  }

  // ── System Prompt ─────────────────────────────────────────────

  getSystemPrompt(strategyId) {
    const strategy = STRATEGIES[strategyId];
    if (!strategy) throw new Error(`Unknown strategy: ${strategyId}`);

    const currentTime = new Date().toLocaleString('en-GB', {
      timeZone: config.agent.timezone,
      dateStyle: 'medium',
      timeStyle: 'short',
    });

    return strategy.buildSystemPrompt({
      agentName: config.agent.name,
      company: config.agent.company,
      currentTime,
    });
  }

  getStrategy(id) {
    return STRATEGIES[id] || null;
  }

  getAllStrategies() {
    return Object.values(STRATEGIES).map(s => ({
      id: s.id,
      name: s.name,
      description: s.description,
      targetMetrics: s.targetMetrics,
      currentMetrics: this.getMetrics(s.id),
    }));
  }

  // ── Metrics Recording ─────────────────────────────────────────

  getMetrics(strategyId) {
    return this.storage.get(`strategy:${strategyId}:metrics`) || this._emptyMetrics(strategyId);
  }

  recordSessionStart(strategyId) {
    const m = this.getMetrics(strategyId);
    m.sessions++;
    m.updatedAt = Date.now();
    this.storage.set(`strategy:${strategyId}:metrics`, m);
  }

  recordSessionEnd(strategyId, { resolved, escalated, messageCount, responseMs, responseLength, toolCalls, feedbackScore }) {
    const m = this.getMetrics(strategyId);

    m.resolvedSessions += resolved ? 1 : 0;
    m.escalatedSessions += escalated ? 1 : 0;
    m.totalMessages += messageCount || 0;
    m.totalResponseMs += responseMs || 0;
    m.totalResponseLength += responseLength || 0;
    m.totalToolCalls += toolCalls || 0;

    if (feedbackScore !== null && feedbackScore !== undefined) {
      m.feedbackScores.push(feedbackScore);
    }

    m.updatedAt = Date.now();
    this.storage.set(`strategy:${strategyId}:metrics`, m);
  }

  recordMessage(strategyId, { responseMs, responseLength, toolCalls = 0 }) {
    const m = this.getMetrics(strategyId);
    m.totalResponseMs += responseMs;
    m.totalResponseLength += responseLength;
    m.totalToolCalls += toolCalls;
    m.totalMessages++;
    m.updatedAt = Date.now();
    this.storage.set(`strategy:${strategyId}:metrics`, m);
  }

  // ── Derived Statistics ────────────────────────────────────────

  getComputedStats(strategyId) {
    const m = this.getMetrics(strategyId);
    const sessions = m.sessions || 1;
    const messages = m.totalMessages || 1;

    const avgFeedback = m.feedbackScores.length
      ? m.feedbackScores.reduce((a, b) => a + b, 0) / m.feedbackScores.length
      : null;

    return {
      strategyId,
      sessions: m.sessions,
      resolutionRate: parseFloat((m.resolvedSessions / sessions).toFixed(3)),
      escalationRate: parseFloat((m.escalatedSessions / sessions).toFixed(3)),
      avgResponseMs: Math.round(m.totalResponseMs / messages),
      avgResponseLength: Math.round(m.totalResponseLength / messages),
      avgToolCallsPerSession: parseFloat((m.totalToolCalls / sessions).toFixed(2)),
      avgFeedbackScore: avgFeedback !== null ? parseFloat(avgFeedback.toFixed(2)) : null,
      feedbackCount: m.feedbackScores.length,
      updatedAt: m.updatedAt,
    };
  }

  getAllStats() {
    return ['A', 'B', 'C'].map(id => this.getComputedStats(id));
  }

  /**
   * Simple significance test: returns the leading strategy if one
   * has ≥20 sessions and outperforms others on resolution rate by ≥5%.
   */
  detectWinner() {
    const stats = this.getAllStats();
    const withData = stats.filter(s => s.sessions >= 20);
    if (withData.length < 2) return null;

    const sorted = withData.sort((a, b) => b.resolutionRate - a.resolutionRate);
    const [best, second] = sorted;
    if (best.resolutionRate - second.resolutionRate >= 0.05) {
      return { winner: best.strategyId, margin: best.resolutionRate - second.resolutionRate };
    }
    return null;
  }

  resetMetrics(strategyId) {
    this.storage.set(`strategy:${strategyId}:metrics`, this._emptyMetrics(strategyId));
    logger.info('Strategy metrics reset', { strategyId });
  }
}

module.exports = new PromptStrategyManager();
