'use strict';

const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const compression = require('compression');
const morgan = require('morgan');
const rateLimit = require('express-rate-limit');

const config = require('../config');
const logger = require('./utils/logger');
const { router: webhookRouter } = require('./webhook/router');
const adminRouter = require('./webhook/adminRouter');

const app = express();

// ── Security headers ──────────────────────────────────────────────────────
app.use(helmet({
  contentSecurityPolicy: false, // Disabled to allow admin dashboard
}));

// ── CORS ──────────────────────────────────────────────────────────────────
app.use(cors({
  origin: config.isDev ? '*' : (process.env.ALLOWED_ORIGINS || '').split(','),
  methods: ['GET', 'POST', 'PUT', 'DELETE'],
  allowedHeaders: ['Content-Type', 'x-admin-key', 'Authorization'],
}));

// ── Compression ───────────────────────────────────────────────────────────
app.use(compression());

// ── Body parsing ──────────────────────────────────────────────────────────
// Keep raw body for Meta webhook signature verification
app.use((req, res, next) => {
  if (req.headers['content-type'] === 'application/json' &&
      req.path.includes('/webhook') &&
      config.whatsapp.provider === 'meta') {
    express.raw({ type: 'application/json' })(req, res, (err) => {
      if (err) return next(err);
      if (req.body && Buffer.isBuffer(req.body)) {
        req.rawBody = req.body;
        try { req.body = JSON.parse(req.body.toString()); } catch (_) {}
      }
      next();
    });
  } else {
    next();
  }
});

app.use(express.json({ limit: '5mb' }));
app.use(express.urlencoded({ extended: true, limit: '5mb' }));

// ── Request logging ───────────────────────────────────────────────────────
const morganFormat = config.isDev ? 'dev' : 'combined';
app.use(morgan(morganFormat, {
  stream: { write: (msg) => logger.http(msg.trim()) },
}));

// ── Rate limiting ─────────────────────────────────────────────────────────
const limiter = rateLimit({
  windowMs: config.rateLimit.windowMs,
  max: config.rateLimit.max,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests, please try again later' },
  skip: (req) => req.path.startsWith('/admin'), // Admin has separate limits
});
app.use('/webhook', limiter);
app.use('/message', limiter);

// ── Routes ────────────────────────────────────────────────────────────────
app.use('/', webhookRouter);
app.use('/admin', adminRouter);

// ── Root health check ─────────────────────────────────────────────────────
app.get('/', (req, res) => {
  res.json({
    name: 'WhatsApp Conversational AI',
    version: process.env.npm_package_version || '1.0.0',
    status: 'running',
    timestamp: new Date().toISOString(),
  });
});

// ── 404 handler ───────────────────────────────────────────────────────────
app.use((req, res) => {
  res.status(404).json({ error: `Route not found: ${req.method} ${req.path}` });
});

// ── Error handler ─────────────────────────────────────────────────────────
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  const status = err.status || 500;
  logger.error('Unhandled error', {
    error: err.message,
    stack: config.isDev ? err.stack : undefined,
    path: req.path,
  });

  res.status(status).json({
    error: status === 500 ? 'Internal server error' : err.message,
    ...(config.isDev && { details: err.stack }),
  });
});

module.exports = app;
