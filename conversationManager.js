'use strict';

const { v4: uuidv4 } = require('uuid');
const config = require('../../config');
const logger = require('../utils/logger');
const { getSessionStorage } = require('../utils/storage');

const SESSION_PREFIX = 'session:';
const TTL = config.conversation.timeoutMinutes * 60; // seconds

/**
 * ConversationManager
 * 
 * Manages multi-turn dialogue state for each WhatsApp user.
 * Each session stores:
 *   - messages: full conversation history (role/content pairs for Claude)
 *   - metadata: phone number, strategy, start time, turn count
 *   - context: arbitrary key-value pairs the agent can set
 */
class ConversationManager {
  constructor() {
    this.storage = getSessionStorage();
  }

  // ── Session CRUD ──────────────────────────────────────────────

  getSession(phoneNumber) {
    const key = SESSION_PREFIX + phoneNumber;
    const session = this.storage.get(key);
    if (!session) return null;

    // Check timeout
    const idleMs = Date.now() - session.lastActivityAt;
    if (idleMs > config.conversation.timeoutMinutes * 60 * 1000) {
      logger.info('Session expired', { phoneNumber, idleMinutes: Math.round(idleMs / 60000) });
      this.endSession(phoneNumber, 'timeout');
      return null;
    }

    return session;
  }

  createSession(phoneNumber, strategyId) {
    const session = {
      id: uuidv4(),
      phoneNumber,
      strategyId,
      messages: [],          // Claude message history (role/content)
      context: {},           // Agent-settable KV store
      turnCount: 0,
      startedAt: Date.now(),
      lastActivityAt: Date.now(),
      status: 'active',      // active | escalated | ended
      escalatedAt: null,
      endedAt: null,
      endReason: null,
      feedbackScore: null,
      toolCallCount: 0,
      totalResponseMs: 0,
    };

    const key = SESSION_PREFIX + phoneNumber;
    this.storage.set(key, session, TTL);
    logger.info('Session created', { sessionId: session.id, phoneNumber, strategyId });
    return session;
  }

  getOrCreateSession(phoneNumber, strategyId) {
    return this.getSession(phoneNumber) || this.createSession(phoneNumber, strategyId);
  }

  saveSession(session) {
    const key = SESSION_PREFIX + session.phoneNumber;
    session.lastActivityAt = Date.now();
    this.storage.set(key, session, TTL);
  }

  endSession(phoneNumber, reason = 'completed') {
    const key = SESSION_PREFIX + phoneNumber;
    const session = this.storage.get(key);
    if (session) {
      session.status = 'ended';
      session.endedAt = Date.now();
      session.endReason = reason;
      // Keep ended sessions for 24h for analytics
      this.storage.set(key + ':ended:' + session.id, session, 86400);
      this.storage.delete(key);
      logger.info('Session ended', { sessionId: session.id, reason });
      return session;
    }
    return null;
  }

  // ── Message History ───────────────────────────────────────────

  addUserMessage(session, content) {
    session.messages.push({ role: 'user', content });
    session.turnCount++;
    this._trimContextWindow(session);
  }

  addAssistantMessage(session, content) {
    session.messages.push({ role: 'assistant', content });
  }

  /**
   * Returns the message history to send to Claude.
   * Respects the context window limit while always keeping the first
   * message (for context) and the most recent N messages.
   */
  getContextMessages(session) {
    const max = config.conversation.contextWindowMessages;
    if (session.messages.length <= max) return session.messages;

    // Keep first 2 messages (initial context) + last (max-2) messages
    const head = session.messages.slice(0, 2);
    const tail = session.messages.slice(-(max - 2));
    return [...head, ...tail];
  }

  _trimContextWindow(session) {
    const hardLimit = config.conversation.maxTurns * 2;
    if (session.messages.length > hardLimit) {
      // Drop oldest messages in pairs to maintain user/assistant balance
      session.messages = session.messages.slice(4);
      logger.debug('Trimmed context window', { sessionId: session.id });
    }
  }

  // ── Context Store ─────────────────────────────────────────────

  setContext(session, key, value) {
    session.context[key] = value;
  }

  getContext(session, key) {
    return session.context[key] ?? null;
  }

  // ── Session Queries ───────────────────────────────────────────

  getAllActiveSessions() {
    const keys = this.storage.keys(SESSION_PREFIX);
    return keys
      .filter(k => !k.includes(':ended:'))
      .map(k => this.storage.get(k))
      .filter(Boolean);
  }

  getEndedSessions(limit = 100) {
    const keys = this.storage.keys(SESSION_PREFIX);
    return keys
      .filter(k => k.includes(':ended:'))
      .map(k => this.storage.get(k))
      .filter(Boolean)
      .slice(-limit);
  }

  // ── Escalation ────────────────────────────────────────────────

  escalateSession(session, reason) {
    session.status = 'escalated';
    session.escalatedAt = Date.now();
    session.context.escalationReason = reason;
    this.saveSession(session);
    logger.warn('Session escalated', { sessionId: session.id, reason });
  }

  // ── Feedback ──────────────────────────────────────────────────

  recordFeedback(session, score) {
    session.feedbackScore = score;
    this.saveSession(session);
  }
}

module.exports = new ConversationManager();
