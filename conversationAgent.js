'use strict';

const Anthropic = require('@anthropic-ai/sdk');
const config = require('../../config');
const logger = require('../utils/logger');
const TOOLS = require('./tools');
const ToolExecutor = require('./toolExecutor');
const conversationManager = require('../managers/conversationManager');
const promptStrategy = require('../managers/promptStrategy');
const analytics = require('../managers/analytics');

const client = new Anthropic({ apiKey: config.anthropic.apiKey });

// Special messages the agent can trigger
const SPECIAL_COMMANDS = {
  ESCALATE: '__ESCALATE__',
  END_SESSION: '__END_SESSION__',
};

/**
 * ConversationAgent
 * 
 * Orchestrates the agentic loop:
 * 1. Build context (system prompt + message history)
 * 2. Call Claude API with tool definitions
 * 3. Execute any tool calls (agentic loop until stop)
 * 4. Extract final text response
 * 5. Update conversation state and analytics
 */
class ConversationAgent {
  /**
   * Process an incoming user message and return the agent's response.
   * @param {string} phoneNumber  - E.164 phone number
   * @param {string} userMessage  - The user's message text
   * @returns {Promise<{ text: string, mediaUrl?: string, ended?: boolean }>}
   */
  async processMessage(phoneNumber, userMessage) {
    const start = Date.now();

    // ── 1. Session management ──────────────────────────────────
    const strategyId = promptStrategy.assignStrategy(phoneNumber);
    const session = conversationManager.getOrCreateSession(phoneNumber, strategyId);
    const isNewSession = session.turnCount === 0;

    if (isNewSession) {
      promptStrategy.recordSessionStart(strategyId);
      analytics.track('session_start', { sessionId: session.id, strategyId, phoneNumber });
    }

    analytics.track('message_in', { sessionId: session.id, length: userMessage.length });

    // Add user message to history
    conversationManager.addUserMessage(session, userMessage);
    conversationManager.saveSession(session);

    // ── 2. Check for feedback commands ─────────────────────────
    const feedbackScore = this._extractFeedback(userMessage);
    if (feedbackScore !== null) {
      conversationManager.recordFeedback(session, feedbackScore);
      analytics.track('feedback', { sessionId: session.id, score: feedbackScore, strategyId });
    }

    // ── 3. Build API request ───────────────────────────────────
    const systemPrompt = promptStrategy.getSystemPrompt(strategyId);
    const messages = conversationManager.getContextMessages(session);
    const executor = new ToolExecutor(session);

    let response;
    let toolResults = null;

    try {
      response = await this._agenticLoop(systemPrompt, messages, executor, session);
    } catch (err) {
      logger.error('Agent error', { error: err.message, sessionId: session.id });
      analytics.track('agent_error', { sessionId: session.id, error: err.message });

      // Graceful degradation
      response = {
        text: `I'm sorry, I encountered a technical issue. Please try again in a moment, or reply HUMAN to speak with a support agent.`,
        mediaUrl: null,
        ended: false,
      };
    }

    // ── 4. Add assistant message to history ────────────────────
    if (response.text) {
      conversationManager.addAssistantMessage(session, response.text);
    }
    conversationManager.saveSession(session);

    // ── 5. Record analytics ────────────────────────────────────
    const latencyMs = Date.now() - start;
    analytics.track('llm_response', { sessionId: session.id, latencyMs, strategyId });
    analytics.track('message_out', { sessionId: session.id, length: response.text?.length || 0 });

    promptStrategy.recordMessage(strategyId, {
      responseMs: latencyMs,
      responseLength: response.text?.length || 0,
      toolCalls: session.toolCallCount,
    });

    // ── 6. Handle session end ──────────────────────────────────
    if (response.ended) {
      const ended = conversationManager.endSession(phoneNumber, 'completed');
      if (ended) {
        promptStrategy.recordSessionEnd(strategyId, {
          resolved: !ended.context.escalationReason,
          escalated: !!ended.context.escalationReason,
          messageCount: ended.turnCount,
          responseMs: ended.totalResponseMs || 0,
          responseLength: 0,
          toolCalls: ended.toolCallCount || 0,
          feedbackScore: ended.feedbackScore,
        });
        analytics.track('session_end', { sessionId: ended.id, strategyId, reason: 'completed' });
      }
    }

    logger.info('Message processed', {
      sessionId: session.id,
      strategyId,
      latencyMs,
      turnCount: session.turnCount,
    });

    return response;
  }

  /**
   * Agentic loop: runs Claude, executes tools, feeds results back, repeats
   * until we get a final text response (stop_reason = "end_turn").
   * 
   * Max iterations guard prevents infinite loops.
   */
  async _agenticLoop(systemPrompt, messages, executor, session, maxIter = 8) {
    let currentMessages = [...messages];
    let iterations = 0;
    let mediaUrl = null;

    while (iterations < maxIter) {
      iterations++;

      logger.debug('LLM call', { sessionId: session.id, iteration: iterations, messageCount: currentMessages.length });

      const apiResponse = await client.messages.create({
        model: config.anthropic.model,
        max_tokens: config.anthropic.maxTokens,
        system: systemPrompt,
        tools: TOOLS,
        messages: currentMessages,
      });

      const stopReason = apiResponse.stop_reason;
      logger.debug('LLM response', { sessionId: session.id, stopReason, usage: apiResponse.usage });

      // ── End turn: extract text and return ─────────────────────
      if (stopReason === 'end_turn') {
        const textBlock = apiResponse.content.find(b => b.type === 'text');
        const text = textBlock?.text || '';

        // Check if agent flagged special actions in text
        const ended = text.includes(SPECIAL_COMMANDS.END_SESSION);
        const cleanText = text
          .replace(SPECIAL_COMMANDS.END_SESSION, '')
          .replace(SPECIAL_COMMANDS.ESCALATE, '')
          .trim();

        return { text: cleanText, mediaUrl, ended };
      }

      // ── Tool use: execute tools and feed results back ──────────
      if (stopReason === 'tool_use') {
        const toolUseBlocks = apiResponse.content.filter(b => b.type === 'tool_use');

        // Add assistant's tool-use message
        currentMessages.push({ role: 'assistant', content: apiResponse.content });

        // Execute all tool calls in this turn
        const toolResults = await Promise.all(
          toolUseBlocks.map(async (toolUse) => {
            const result = await executor.execute(toolUse.name, toolUse.input);

            // Check if tool result contains media to send
            if (result._sendAsMedia && result.mediaUrl) {
              mediaUrl = result.mediaUrl;
              delete result._sendAsMedia;
            }

            return {
              type: 'tool_result',
              tool_use_id: toolUse.id,
              content: JSON.stringify(result),
            };
          })
        );

        currentMessages.push({ role: 'user', content: toolResults });
        continue;
      }

      // Unexpected stop reason
      logger.warn('Unexpected stop reason', { stopReason, sessionId: session.id });
      break;
    }

    logger.warn('Agentic loop max iterations reached', { sessionId: session.id, maxIter });
    return {
      text: 'I need a moment to look into this. Please hold on — I\'ll get back to you shortly.',
      mediaUrl: null,
      ended: false,
    };
  }

  /**
   * Detect feedback ratings in messages (e.g. "rate 5/5" or "1 star")
   */
  _extractFeedback(message) {
    const lower = message.toLowerCase().trim();

    // Simple patterns: "5/5", "rate 4", "5 stars", "rating: 3"
    const patterns = [
      /^(\d)\s*\/\s*5$/,
      /^rate\s+(\d)$/,
      /^(\d)\s*stars?$/,
      /^rating[:\s]+(\d)$/,
    ];

    for (const pattern of patterns) {
      const match = lower.match(pattern);
      if (match) {
        const score = parseInt(match[1], 10);
        if (score >= 1 && score <= 5) return score;
      }
    }
    return null;
  }

  /**
   * Generate a welcome message for a brand-new conversation.
   */
  async generateWelcome(phoneNumber) {
    const strategyId = promptStrategy.assignStrategy(phoneNumber);
    const strategy = promptStrategy.getStrategy(strategyId);
    const agentName = config.agent.name;
    const company = config.agent.company;

    switch (strategyId) {
      case 'A':
        return `Hello! I'm ${agentName}, your ${company} support specialist. How may I assist you today?`;
      case 'B':
        return `Hi! ${agentName} from ${company} support. What can I help you with?`;
      case 'C':
        return `Hey there! 😊 I'm ${agentName} from ${company}. I'm here to help — what's on your mind today?`;
      default:
        return `Hello! I'm ${agentName} from ${company}. How can I help you?`;
    }
  }
}

module.exports = new ConversationAgent();
