# WhatsApp Conversational AI

End-to-end agentic chatbot with multi-turn dialogue, LLM-backed response generation (Claude), and prompt strategy A/B/C validation against live user sessions.

```
 User WhatsApp → Webhook → ConversationAgent → Claude API (tool use loop)
                              ↕                     ↕
                    ConversationManager         ToolExecutor
                    PromptStrategyManager    (KB / Orders / Tickets)
                    Analytics Tracker
```

---

## Features

- **Multi-turn dialogue** — Persistent conversation history with context-window management
- **Agentic tool use** — Claude calls tools (KB search, order lookup, ticket creation, escalation) in a loop until resolution
- **3-strategy A/B/C testing** — Formal (A), Concise (B), Empathetic (C) with configurable traffic weights
- **Sticky assignment** — Same user always gets same strategy (phone-number hash)
- **Winner detection** — Auto-detects leading strategy at ≥5% margin when ≥20 sessions each
- **Provider-agnostic** — Swap between Twilio and Meta Cloud API via env var
- **Admin REST API** — Live dashboard data, strategy switching, session replay
- **Production-ready** — Docker + Nginx, graceful shutdown, rate limiting, structured logging

---

## Quick Start

### 1. Install dependencies

```bash
npm install
```

### 2. Configure environment

```bash
cp .env.example .env
# Edit .env — at minimum set:
#   ANTHROPIC_API_KEY
#   WHATSAPP_PROVIDER (twilio | meta)
#   TWILIO_ACCOUNT_SID + TWILIO_AUTH_TOKEN  (if using Twilio)
#   META_ACCESS_TOKEN + META_PHONE_NUMBER_ID  (if using Meta)
```

### 3. Start in development mode

```bash
npm run dev
```

The server starts on http://localhost:3000

---

## WhatsApp Provider Setup

### Twilio

1. Create a [Twilio account](https://www.twilio.com/whatsapp) and activate the WhatsApp sandbox
2. Set `WHATSAPP_PROVIDER=twilio` in `.env`
3. In the Twilio console, set the webhook URL to: `https://your-domain.com/message`
4. For production, use a paid WhatsApp Business number

### Meta Cloud API

1. Create a Meta app at https://developers.facebook.com
2. Add the WhatsApp product and get your phone number ID + access token
3. Set `WHATSAPP_PROVIDER=meta` in `.env`
4. Register webhook URL: `https://your-domain.com/webhook`
5. Set `META_WEBHOOK_VERIFY_TOKEN` to any random string — use the same value in the Meta console

---

## Prompt Strategy System

### Strategies

| ID | Name | Style | Best For |
|----|------|-------|----------|
| A | Formal & Comprehensive | Professional, step-by-step | Complex issues, onboarding |
| B | Concise & Action-Oriented | Direct, brief | Quick questions, returning users |
| C | Empathetic & Conversational | Warm, feeling-first | Complaints, emotional situations |

### Configuration

```bash
# Run single strategy for all users
ACTIVE_STRATEGY=A

# A/B/C test with weighted traffic split
ACTIVE_STRATEGY=ab_test
STRATEGY_A_WEIGHT=50
STRATEGY_B_WEIGHT=30
STRATEGY_C_WEIGHT=20
```

### Switch strategy at runtime (no restart required)

```bash
curl -X POST http://localhost:3000/admin/strategies/B/activate \
  -H "x-admin-key: your_admin_key"
```

---

## Admin API

All endpoints require `x-admin-key` header.

| Method | Path | Description |
|--------|------|-------------|
| GET | `/admin/summary` | Dashboard: active sessions, strategy stats, analytics |
| GET | `/admin/sessions` | List all active sessions (phones masked) |
| GET | `/admin/sessions/:id` | Session details with last 10 messages |
| GET | `/admin/analytics` | Hourly data, top topics, recent events |
| GET | `/admin/analytics/strategies` | Strategy comparison with computed stats |
| POST | `/admin/strategies/:id/activate` | Switch active strategy (A/B/C/ab_test) |
| PUT | `/admin/strategies/weights` | Update A/B/C traffic split weights |
| POST | `/admin/strategies/:id/reset-metrics` | Reset performance data for a strategy |
| GET | `/admin/replay/:sessionId` | Full message replay for a session |

---

## Agent Tools

The Claude agent has access to these tools:

| Tool | Purpose |
|------|---------|
| `search_knowledge_base` | Search company FAQ / policy documents |
| `get_customer_info` | Look up customer account + order history |
| `check_order_status` | Get status of a specific order |
| `create_support_ticket` | Open a ticket for unresolved issues |
| `escalate_to_human` | Hand off to human support agent |
| `send_media` | Send invoice, return label, or guide PDF |
| `set_session_context` | Store information for later in the conversation |

To connect real data sources, replace the mock implementations in `src/agent/toolExecutor.js`.

---

## Running Tests

```bash
npm test
```

The test suite covers:
- ConversationManager (session lifecycle, context window, escalation)
- PromptStrategyManager (assignment, metrics, winner detection)
- ToolExecutor (all 7 tools)
- Admin API (auth, strategy management)
- Webhook routing

---

## Production Deployment

### Docker Compose (recommended)

```bash
# Copy .env to server, then:
npm run docker:build
npm run docker:up

# View logs
docker-compose -f docker/docker-compose.yml logs -f app
```

### Manual

```bash
NODE_ENV=production node src/index.js
```

### TLS / Domain

1. Point your domain to the server
2. Run `certbot` to get Let's Encrypt certificates
3. Update `docker/nginx.conf` with your domain name
4. Ports 80 + 443 must be open in your firewall/security group

---

## Architecture

```
src/
├── index.js                   Entry point, graceful shutdown
├── server.js                  Express app, middleware, routes
├── webhook/
│   ├── router.js              WhatsApp webhook handler, message dispatch
│   └── adminRouter.js         Admin REST API
├── agent/
│   ├── conversationAgent.js   Agentic loop (Claude → tools → Claude)
│   ├── tools.js               Tool schema definitions (Anthropic format)
│   └── toolExecutor.js        Tool implementations (swap for real data)
├── managers/
│   ├── conversationManager.js Multi-turn state, context window, session lifecycle
│   ├── promptStrategy.js      A/B/C strategy assignment, metrics, winner detection
│   └── analytics.js           Hourly aggregation, topic tracking, event log
├── providers/
│   ├── whatsappProvider.js    Abstract base class
│   ├── twilioProvider.js      Twilio implementation
│   └── metaProvider.js        Meta Cloud API implementation
└── utils/
    ├── logger.js              Winston logger with daily rotation
    └── storage.js             JSON-backed KV store with in-memory cache
```

---

## User Feedback

Users can rate their experience by sending:
```
5/5       → 5-star rating
rate 4    → 4-star rating
3 stars   → 3-star rating
```

Scores are stored per session and factored into strategy comparison metrics.

---

## Extending the System

### Add a new tool

1. Add the schema to `src/agent/tools.js`
2. Add the implementation to `src/agent/toolExecutor.js`
3. Claude will automatically use it when appropriate

### Add a new strategy

1. Create `config/strategies/strategyD.js`
2. Register it in `src/managers/promptStrategy.js`
3. Update the `STRATEGIES` map and weight config

### Swap storage for Redis

Replace `Storage.get/set/delete` in `src/utils/storage.js` with `ioredis` calls.
The interface is intentionally Redis-compatible.
