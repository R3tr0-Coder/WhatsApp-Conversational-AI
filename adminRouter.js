'use strict';

const express = require('express');
const config = require('../../config');
const logger = require('../utils/logger');
const conversationManager = require('../managers/conversationManager');
const promptStrategy = require('../managers/promptStrategy');
const analytics = require('../managers/analytics');

const router = express.Router();

// ── Admin auth middleware ──────────────────────────────────────────────────
router.use((req, res, next) => {
  const key = req.headers['x-admin-key'] || req.query.key;
  if (key !== config.admin.apiKey) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  next();
});

// ── Dashboard summary ─────────────────────────────────────────────────────
router.get('/summary', (req, res) => {
  const activeSessions = conversationManager.getAllActiveSessions();
  const summary = analytics.getSummary();
  const strategyStats = promptStrategy.getAllStats();
  const winner = promptStrategy.detectWinner();

  res.json({
    activeSessions: activeSessions.length,
    strategies: strategyStats,
    winner,
    analytics: summary,
    config: {
      provider: config.whatsapp.provider,
      model: config.anthropic.model,
      activeStrategy: config.strategy.active,
      weights: config.strategy.weights,
    },
  });
});

// ── Sessions ──────────────────────────────────────────────────────────────
router.get('/sessions', (req, res) => {
  const sessions = conversationManager.getAllActiveSessions();
  res.json({
    count: sessions.length,
    sessions: sessions.map(s => ({
      id: s.id,
      phoneNumber: maskPhone(s.phoneNumber),
      strategyId: s.strategyId,
      status: s.status,
      turnCount: s.turnCount,
      startedAt: s.startedAt,
      lastActivityAt: s.lastActivityAt,
      toolCallCount: s.toolCallCount || 0,
      escalated: s.status === 'escalated',
    })),
  });
});

router.get('/sessions/:id', (req, res) => {
  const sessions = conversationManager.getAllActiveSessions();
  const session = sessions.find(s => s.id === req.params.id);

  if (!session) return res.status(404).json({ error: 'Session not found' });

  res.json({
    ...session,
    phoneNumber: maskPhone(session.phoneNumber),
    // Include last 10 messages only
    messages: session.messages.slice(-10).map(m => ({
      role: m.role,
      preview: typeof m.content === 'string' ? m.content.slice(0, 200) : '[tool call]',
    })),
  });
});

// ── Analytics ─────────────────────────────────────────────────────────────
router.get('/analytics', (req, res) => {
  const hours = parseInt(req.query.hours || '24', 10);
  const hourly = analytics.getHourlyData(hours);
  const topics = analytics.getTopTopics(20);
  const events = analytics.getRecentEvents(100);

  res.json({ hourly, topics, recentEvents: events });
});

router.get('/analytics/strategies', (req, res) => {
  const stats = promptStrategy.getAllStats();
  const allStrategies = promptStrategy.getAllStrategies();
  const winner = promptStrategy.detectWinner();

  res.json({ strategies: allStrategies, stats, winner });
});

// ── Strategy management ───────────────────────────────────────────────────
router.post('/strategies/:id/activate', (req, res) => {
  const { id } = req.params;
  if (!['A', 'B', 'C', 'ab_test'].includes(id)) {
    return res.status(400).json({ error: 'Invalid strategy. Use A, B, C, or ab_test.' });
  }

  // In a real app you'd update the config store / env var
  // Here we update the in-memory config
  config.strategy.active = id === 'ab_test' ? 'ab_test' : id;
  logger.info('Strategy changed', { newStrategy: id, by: 'admin' });

  res.json({ success: true, activeStrategy: config.strategy.active });
});

router.post('/strategies/:id/reset-metrics', (req, res) => {
  const { id } = req.params;
  if (!['A', 'B', 'C'].includes(id)) {
    return res.status(400).json({ error: 'Invalid strategy ID. Use A, B, or C.' });
  }

  promptStrategy.resetMetrics(id);
  res.json({ success: true, message: `Metrics reset for strategy ${id}` });
});

router.put('/strategies/weights', (req, res) => {
  const { A, B, C } = req.body;
  if ([A, B, C].some(w => typeof w !== 'number' || w < 0)) {
    return res.status(400).json({ error: 'Weights must be non-negative numbers' });
  }

  config.strategy.weights = { A, B, C };
  logger.info('Strategy weights updated', { weights: { A, B, C } });

  res.json({ success: true, weights: config.strategy.weights });
});

// ── Conversation replay (for debugging) ──────────────────────────────────
router.get('/replay/:sessionId', (req, res) => {
  const sessions = [
    ...conversationManager.getAllActiveSessions(),
    ...conversationManager.getEndedSessions(50),
  ];

  const session = sessions.find(s => s.id === req.params.sessionId);
  if (!session) return res.status(404).json({ error: 'Session not found' });

  res.json({
    sessionId: session.id,
    strategyId: session.strategyId,
    status: session.status,
    turnCount: session.turnCount,
    duration: session.endedAt
      ? session.endedAt - session.startedAt
      : Date.now() - session.startedAt,
    messages: session.messages.map(m => ({
      role: m.role,
      content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content).slice(0, 500),
    })),
  });
});

// ── Utilities ─────────────────────────────────────────────────────────────
const maskPhone = (phone) => {
  if (!phone || phone.length < 8) return '****';
  return phone.slice(0, 4) + '****' + phone.slice(-3);
};

module.exports = router;
