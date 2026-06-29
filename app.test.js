'use strict';

// ── Set ALL env vars BEFORE any require so config module picks them up ────────
process.env.STORAGE_PATH = '/tmp/test-sessions.json';
process.env.ANALYTICS_PATH = '/tmp/test-analytics.json';
process.env.ADMIN_API_KEY = 'test_admin_key';
process.env.ANTHROPIC_API_KEY = 'sk-ant-test';
process.env.NODE_ENV = 'test';
process.env.WHATSAPP_PROVIDER = 'twilio';
process.env.ACTIVE_STRATEGY = 'ab_test';

// ── Mock Anthropic before any import ──────────────────────────────────────────
jest.mock('@anthropic-ai/sdk', () => {
  return jest.fn().mockImplementation(() => ({
    messages: {
      create: jest.fn().mockResolvedValue({
        stop_reason: 'end_turn',
        usage: { input_tokens: 100, output_tokens: 50 },
        content: [{ type: 'text', text: 'Hello! How can I help you today?' }],
      }),
    },
  }));
});

// ── Imports (after env + mocks) ───────────────────────────────────────────────
const request = require('supertest');
const app = require('../src/server');
const conversationManager = require('../src/managers/conversationManager');
const promptStrategy = require('../src/managers/promptStrategy');
const analytics = require('../src/managers/analytics');
const ToolExecutor = require('../src/agent/toolExecutor');

const ADMIN_HEADERS = { 'x-admin-key': 'test_admin_key' };
const TEST_PHONE = '+60123456789';

// ─────────────────────────────────────────────────────────────────────────────
// ConversationManager
// ─────────────────────────────────────────────────────────────────────────────

describe('ConversationManager', () => {
  afterEach(() => {
    conversationManager.endSession(TEST_PHONE, 'test_cleanup');
  });

  test('creates a new session with correct defaults', () => {
    const session = conversationManager.createSession(TEST_PHONE, 'A');
    expect(session.id).toBeDefined();
    expect(session.phoneNumber).toBe(TEST_PHONE);
    expect(session.strategyId).toBe('A');
    expect(session.messages).toEqual([]);
    expect(session.turnCount).toBe(0);
    expect(session.status).toBe('active');
  });

  test('getOrCreateSession returns existing session on second call', () => {
    const s1 = conversationManager.getOrCreateSession(TEST_PHONE, 'A');
    const s2 = conversationManager.getOrCreateSession(TEST_PHONE, 'B');
    expect(s1.id).toBe(s2.id);
  });

  test('adds user and assistant messages correctly', () => {
    const session = conversationManager.createSession(TEST_PHONE, 'A');
    conversationManager.addUserMessage(session, 'Hello');
    conversationManager.addAssistantMessage(session, 'Hi there!');
    expect(session.messages).toHaveLength(2);
    expect(session.messages[0]).toEqual({ role: 'user', content: 'Hello' });
    expect(session.messages[1]).toEqual({ role: 'assistant', content: 'Hi there!' });
    expect(session.turnCount).toBe(1);
  });

  test('getContextMessages respects window limit', () => {
    const session = conversationManager.createSession(TEST_PHONE, 'A');
    for (let i = 0; i < 15; i++) {
      conversationManager.addUserMessage(session, `Message ${i}`);
      conversationManager.addAssistantMessage(session, `Response ${i}`);
    }
    const contextMessages = conversationManager.getContextMessages(session);
    expect(contextMessages.length).toBeLessThanOrEqual(20);
  });

  test('session context store works', () => {
    const session = conversationManager.createSession(TEST_PHONE, 'A');
    conversationManager.setContext(session, 'customerName', 'Ahmad');
    expect(conversationManager.getContext(session, 'customerName')).toBe('Ahmad');
    expect(conversationManager.getContext(session, 'nonexistent')).toBeNull();
  });

  test('escalation updates session status', () => {
    const session = conversationManager.createSession(TEST_PHONE, 'A');
    conversationManager.escalateSession(session, 'Customer requested human');
    expect(session.status).toBe('escalated');
    expect(session.context.escalationReason).toBe('Customer requested human');
  });

  test('endSession marks session as ended', () => {
    conversationManager.createSession(TEST_PHONE, 'A');
    const ended = conversationManager.endSession(TEST_PHONE, 'completed');
    expect(ended.status).toBe('ended');
    expect(ended.endReason).toBe('completed');
    expect(conversationManager.getSession(TEST_PHONE)).toBeNull();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// PromptStrategyManager
// ─────────────────────────────────────────────────────────────────────────────

describe('PromptStrategyManager', () => {
  beforeEach(() => {
    ['A', 'B', 'C'].forEach(id => promptStrategy.resetMetrics(id));
  });

  test('assignStrategy returns valid strategy', () => {
    const id = promptStrategy.assignStrategy(TEST_PHONE);
    expect(['A', 'B', 'C']).toContain(id);
  });

  test('same phone always gets same strategy (sticky assignment)', () => {
    const assignments = Array.from({ length: 10 }, () =>
      promptStrategy.assignStrategy(TEST_PHONE)
    );
    expect(new Set(assignments).size).toBe(1);
  });

  test('getSystemPrompt returns non-empty string for all strategies', () => {
    for (const id of ['A', 'B', 'C']) {
      const prompt = promptStrategy.getSystemPrompt(id);
      expect(typeof prompt).toBe('string');
      expect(prompt.length).toBeGreaterThan(100);
    }
  });

  test('getSystemPrompt throws for unknown strategy', () => {
    expect(() => promptStrategy.getSystemPrompt('X')).toThrow();
  });

  test('records session start and end metrics', () => {
    promptStrategy.recordSessionStart('A');
    promptStrategy.recordSessionEnd('A', {
      resolved: true, escalated: false, messageCount: 5,
      responseMs: 1000, responseLength: 200, toolCalls: 2, feedbackScore: 5,
    });
    const stats = promptStrategy.getComputedStats('A');
    expect(stats.sessions).toBe(1);
    expect(stats.resolutionRate).toBe(1.0);
    expect(stats.escalationRate).toBe(0.0);
    expect(stats.feedbackCount).toBe(1);
  });

  test('detectWinner returns null with insufficient data', () => {
    expect(promptStrategy.detectWinner()).toBeNull();
  });

  test('getAllStrategies returns all three strategies', () => {
    const strategies = promptStrategy.getAllStrategies();
    expect(strategies).toHaveLength(3);
    expect(strategies.map(s => s.id)).toEqual(expect.arrayContaining(['A', 'B', 'C']));
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// ToolExecutor
// ─────────────────────────────────────────────────────────────────────────────

describe('ToolExecutor', () => {
  let session;
  let executor;

  beforeEach(() => {
    session = conversationManager.createSession(TEST_PHONE, 'A');
    executor = new ToolExecutor(session);
  });

  afterEach(() => {
    conversationManager.endSession(TEST_PHONE, 'test_cleanup');
  });

  test('search_knowledge_base finds relevant articles', async () => {
    const result = await executor.execute('search_knowledge_base', { query: 'return policy refund' });
    expect(result.results.length).toBeGreaterThan(0);
    expect(result.results[0]).toHaveProperty('title');
    expect(result.results[0]).toHaveProperty('content');
  });

  test('search_knowledge_base returns empty for irrelevant query', async () => {
    const result = await executor.execute('search_knowledge_base', { query: 'xyz zyx qwerty' });
    expect(result.results).toEqual([]);
  });

  test('get_customer_info finds known customer', async () => {
    const result = await executor.execute('get_customer_info', { identifier: '+60123456789' });
    expect(result.found).toBe(true);
    expect(result.customer.name).toBe('Ahmad Farid');
  });

  test('get_customer_info returns not-found for unknown phone', async () => {
    const result = await executor.execute('get_customer_info', { identifier: '+19999999999' });
    expect(result.found).toBe(false);
    expect(result.message).toBeDefined();
  });

  test('check_order_status returns details for known order', async () => {
    const result = await executor.execute('check_order_status', { order_id: 'ORD-78432' });
    expect(result.id).toBe('ORD-78432');
    expect(result.status).toBe('delivered');
  });

  test('check_order_status returns not-found for unknown order', async () => {
    const result = await executor.execute('check_order_status', { order_id: 'ORD-00000' });
    expect(result.found).toBe(false);
  });

  test('create_support_ticket returns a ticket ID', async () => {
    const result = await executor.execute('create_support_ticket', {
      customer_phone: TEST_PHONE,
      subject: 'Order not received',
      description: 'My order ORD-12345 was supposed to arrive 3 days ago',
      priority: 'high',
      category: 'shipping',
    });
    expect(result.success).toBe(true);
    expect(result.ticketId).toMatch(/^TKT-\d+$/);
    expect(result.expectedResponseHours).toBe(8);
  });

  test('escalate_to_human updates session status', async () => {
    const result = await executor.execute('escalate_to_human', {
      reason: 'Customer is very upset',
      priority: 'urgent',
      summary: 'Customer received wrong item and is requesting refund',
    });
    expect(result.success).toBe(true);
    expect(result.escalated).toBe(true);
    expect(session.status).toBe('escalated');
  });

  test('set_session_context stores key-value pairs', async () => {
    await executor.execute('set_session_context', { key: 'language', value: 'en' });
    expect(conversationManager.getContext(session, 'language')).toBe('en');
  });

  test('unknown tool returns error object', async () => {
    const result = await executor.execute('nonexistent_tool', {});
    expect(result.error).toBeDefined();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Admin API
// ─────────────────────────────────────────────────────────────────────────────

describe('Admin API', () => {
  test('returns 401 without auth header', async () => {
    const res = await request(app).get('/admin/summary');
    expect(res.status).toBe(401);
  });

  test('GET /admin/summary returns dashboard data', async () => {
    const res = await request(app).get('/admin/summary').set(ADMIN_HEADERS);
    expect(res.status).toBe(200);
    expect(res.body).toHaveProperty('activeSessions');
    expect(res.body).toHaveProperty('strategies');
    expect(res.body).toHaveProperty('analytics');
    expect(res.body).toHaveProperty('config');
  });

  test('GET /admin/sessions returns session list', async () => {
    const res = await request(app).get('/admin/sessions').set(ADMIN_HEADERS);
    expect(res.status).toBe(200);
    expect(res.body).toHaveProperty('sessions');
    expect(Array.isArray(res.body.sessions)).toBe(true);
  });

  test('GET /admin/analytics returns hourly data and topics', async () => {
    const res = await request(app).get('/admin/analytics').set(ADMIN_HEADERS);
    expect(res.status).toBe(200);
    expect(res.body).toHaveProperty('hourly');
    expect(res.body).toHaveProperty('topics');
  });

  test('GET /admin/analytics/strategies returns all strategy stats', async () => {
    const res = await request(app).get('/admin/analytics/strategies').set(ADMIN_HEADERS);
    expect(res.status).toBe(200);
    expect(res.body).toHaveProperty('strategies');
    expect(res.body.strategies).toHaveLength(3);
  });

  test('POST /admin/strategies/A/activate switches active strategy', async () => {
    const res = await request(app).post('/admin/strategies/A/activate').set(ADMIN_HEADERS);
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.activeStrategy).toBe('A');
  });

  test('POST /admin/strategies/ab_test/activate enables A/B testing', async () => {
    const res = await request(app).post('/admin/strategies/ab_test/activate').set(ADMIN_HEADERS);
    expect(res.status).toBe(200);
    expect(res.body.activeStrategy).toBe('ab_test');
  });

  test('POST /admin/strategies/X/activate rejects invalid strategy', async () => {
    const res = await request(app).post('/admin/strategies/X/activate').set(ADMIN_HEADERS);
    expect(res.status).toBe(400);
  });

  test('PUT /admin/strategies/weights updates traffic split', async () => {
    const res = await request(app)
      .put('/admin/strategies/weights')
      .set(ADMIN_HEADERS)
      .send({ A: 60, B: 25, C: 15 });
    expect(res.status).toBe(200);
    expect(res.body.weights).toEqual({ A: 60, B: 25, C: 15 });
  });

  test('PUT /admin/strategies/weights rejects negative values', async () => {
    const res = await request(app)
      .put('/admin/strategies/weights')
      .set(ADMIN_HEADERS)
      .send({ A: -1, B: 50, C: 50 });
    expect(res.status).toBe(400);
  });

  test('POST /admin/strategies/A/reset-metrics resets counts', async () => {
    const res = await request(app)
      .post('/admin/strategies/A/reset-metrics')
      .set(ADMIN_HEADERS);
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Webhook routing
// ─────────────────────────────────────────────────────────────────────────────

describe('Webhook', () => {
  test('GET /health returns ok with provider and model info', async () => {
    const res = await request(app).get('/health');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ok');
    expect(res.body).toHaveProperty('provider');
    expect(res.body).toHaveProperty('model');
  });

  test('POST /message with Twilio payload returns 200 TwiML', async () => {
    const res = await request(app)
      .post('/message')
      .send({ From: 'whatsapp:+60198765432', Body: 'Hello', MessageSid: 'SM_test_001' });
    expect(res.status).toBe(200);
  });

  test('GET / returns service info', async () => {
    const res = await request(app).get('/');
    expect(res.status).toBe(200);
    expect(res.body).toHaveProperty('name');
    expect(res.body.status).toBe('running');
  });

  test('unknown route returns 404', async () => {
    const res = await request(app).get('/nonexistent-path');
    expect(res.status).toBe(404);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Analytics
// ─────────────────────────────────────────────────────────────────────────────

describe('Analytics', () => {
  test('tracks events and reflects them in summary', () => {
    analytics.track('message_in', { sessionId: 'test-session-001' });
    analytics.track('message_out', { sessionId: 'test-session-001' });
    analytics.track('session_start', { sessionId: 'test-session-001', strategyId: 'A' });
    const summary = analytics.getSummary();
    expect(summary).toHaveProperty('last24h');
    expect(summary.last24h.messagesIn).toBeGreaterThanOrEqual(1);
    expect(summary.last24h.sessionsStarted).toBeGreaterThanOrEqual(1);
  });

  test('records and ranks topic frequency', () => {
    analytics.recordTopic('billing');
    analytics.recordTopic('billing');
    analytics.recordTopic('returns');
    const topics = analytics.getTopTopics(5);
    const billingEntry = topics.find(t => t.topic === 'billing');
    expect(billingEntry).toBeDefined();
    expect(billingEntry.count).toBeGreaterThanOrEqual(2);
  });

  test('getHourlyData returns array with expected shape', () => {
    analytics.track('llm_response', { latencyMs: 450 });
    const data = analytics.getHourlyData(24);
    expect(Array.isArray(data)).toBe(true);
    if (data.length > 0) {
      expect(data[0]).toHaveProperty('hour');
      expect(data[0]).toHaveProperty('messagesIn');
    }
  });

  test('getRecentEvents returns array of events', () => {
    analytics.track('tool_call', { tool: 'search_knowledge_base' });
    const events = analytics.getRecentEvents(10);
    expect(Array.isArray(events)).toBe(true);
    expect(events.length).toBeGreaterThan(0);
  });
});
