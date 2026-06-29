'use strict';

const express = require('express');
const config = require('../../config');
const logger = require('../utils/logger');
const agent = require('../agent/conversationAgent');
const analytics = require('../managers/analytics');

const TwilioProvider = require('../providers/twilioProvider');
const MetaProvider = require('../providers/metaProvider');

const router = express.Router();

// ── Provider selection ─────────────────────────────────────────────────────
const getProvider = (() => {
  let _instance = null;
  return () => {
    if (!_instance) {
      _instance = config.whatsapp.provider === 'meta'
        ? new MetaProvider()
        : new TwilioProvider();
      logger.info(`WhatsApp provider: ${config.whatsapp.provider}`);
    }
    return _instance;
  };
})();

// Export provider for use by other modules
const getWhatsAppProvider = getProvider;

// ── Webhook verification (GET) ─────────────────────────────────────────────
// Meta requires GET /webhook for verification
router.get('/webhook', (req, res) => {
  const provider = getProvider();

  if (provider.verifyWebhook(req)) {
    const challenge = req.query['hub.challenge'];
    logger.info('Meta webhook verified');
    return res.status(200).send(challenge);
  }

  logger.warn('Webhook verification failed');
  res.status(403).json({ error: 'Verification failed' });
});

// ── Incoming message handler (POST) ───────────────────────────────────────
router.post('/webhook', async (req, res) => {
  const provider = getProvider();

  // Verify signature
  if (!provider.verifyWebhook(req)) {
    logger.warn('Invalid webhook signature');
    return res.status(401).json({ error: 'Invalid signature' });
  }

  // Respond immediately to provider (avoid timeout)
  res.status(200).json({ status: 'received' });

  // Parse incoming message
  const incoming = provider.parseIncomingMessage(req);
  if (!incoming) {
    logger.debug('Webhook payload has no parseable message — skipping');
    return;
  }

  const { from, text, messageId } = incoming;
  logger.info('Incoming message', { from: from.slice(0, 6) + '****', messageId, length: text.length });

  try {
    // Process through agent
    const response = await agent.processMessage(from, text);

    // Send response(s)
    if (response.mediaUrl) {
      // Send media first, then caption text if any
      await provider.sendMedia(from, response.mediaUrl, '');
    }

    if (response.text) {
      const chunks = provider.splitMessage(response.text);
      for (const chunk of chunks) {
        await provider.sendText(from, chunk);
        // Small delay between chunks for readability
        if (chunks.length > 1) await sleep(800);
      }
    }

  } catch (err) {
    logger.error('Error processing message', { error: err.message, from: from.slice(0, 6) + '****' });
    analytics.track('send_error', { error: err.message });

    // Try to send error message to user
    try {
      await provider.sendText(from, "Sorry, I'm experiencing a technical issue. Please try again or reply HUMAN to speak with an agent.");
    } catch (_) { /* best effort */ }
  }
});

// ── Twilio-style POST /message (for Twilio webhook) ───────────────────────
// Twilio sends to a different path than Meta
router.post('/message', async (req, res) => {
  const provider = getProvider();
  const incoming = provider.parseIncomingMessage(req);

  if (!incoming) return res.status(200).send('');

  const { from, text } = incoming;
  logger.info('Twilio message', { from: from.slice(0, 6) + '****' });

  // Respond with TwiML empty (we send proactively)
  res.set('Content-Type', 'text/xml');
  res.send('<?xml version="1.0" encoding="UTF-8"?><Response></Response>');

  try {
    const response = await agent.processMessage(from, text);

    if (response.mediaUrl) {
      await provider.sendMedia(from, response.mediaUrl, '');
    }

    if (response.text) {
      const chunks = provider.splitMessage(response.text);
      for (const chunk of chunks) {
        await provider.sendText(from, chunk);
        if (chunks.length > 1) await sleep(800);
      }
    }
  } catch (err) {
    logger.error('Twilio message error', { error: err.message });
    try {
      await provider.sendText(from, "Sorry, I'm having trouble right now. Please try again shortly.");
    } catch (_) { }
  }
});

// ── Health check ──────────────────────────────────────────────────────────
router.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    provider: config.whatsapp.provider,
    model: config.anthropic.model,
    strategy: config.strategy.active,
    timestamp: new Date().toISOString(),
  });
});

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

module.exports = { router, getWhatsAppProvider };
