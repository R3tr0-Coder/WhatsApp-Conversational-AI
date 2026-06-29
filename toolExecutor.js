'use strict';

const logger = require('../utils/logger');
const analytics = require('../managers/analytics');
const conversationManager = require('../managers/conversationManager');

// ── Mock Data Stores ──────────────────────────────────────────────────────────
// In production, these call your actual APIs / databases

const KNOWLEDGE_BASE = {
  returns: [
    { title: 'Return Policy', content: 'Items can be returned within 30 days of purchase in original condition. Visit our returns portal or contact support to initiate a return. Refunds are processed within 5-7 business days.' },
    { title: 'Return Process', content: 'To return an item: 1) Log in to your account, 2) Go to Orders, 3) Click "Return Item", 4) Choose a reason, 5) Print the prepaid label. Drop off at any partner courier location.' },
  ],
  shipping: [
    { title: 'Shipping Times', content: 'Standard shipping: 3-5 business days. Express shipping: 1-2 business days. Same-day delivery available in KL, PJ, and Shah Alam.' },
    { title: 'Tracking Your Order', content: 'Once your order ships, you\'ll receive a WhatsApp notification with your tracking number. Use it at our tracking portal or the courier\'s website.' },
  ],
  billing: [
    { title: 'Payment Methods', content: 'We accept Visa, Mastercard, FPX, GrabPay, Touch \'n Go eWallet, and bank transfer. All payments are processed securely via Stripe.' },
    { title: 'Invoice Requests', content: 'E-invoices are automatically sent to your registered email after purchase. You can also download them from your account dashboard under Order History.' },
  ],
  account: [
    { title: 'Password Reset', content: 'Click "Forgot Password" on the login page and enter your email. You\'ll receive a reset link within 2 minutes. Check your spam folder if you don\'t see it.' },
    { title: 'Updating Account Info', content: 'Log in to your account, go to Profile Settings to update your name, email, phone number, and address. Changes to email require verification.' },
  ],
};

const MOCK_CUSTOMERS = {
  '+60123456789': {
    id: 'CUST-001',
    name: 'Ahmad Farid',
    email: 'ahmad@example.com',
    plan: 'Premium',
    status: 'active',
    memberSince: '2022-03-15',
    recentOrders: [
      { id: 'ORD-78432', date: '2024-01-10', total: 'RM 245.00', status: 'delivered', items: ['Wireless Earbuds Pro', 'Phone Case'] },
      { id: 'ORD-78001', date: '2023-12-20', total: 'RM 89.90', status: 'delivered', items: ['USB-C Cable (3-pack)'] },
    ],
    openTickets: [],
  },
  '+60198765432': {
    id: 'CUST-002',
    name: 'Siti Rahayu',
    email: 'siti@example.com',
    plan: 'Standard',
    status: 'active',
    memberSince: '2023-06-01',
    recentOrders: [
      { id: 'ORD-79021', date: '2024-01-08', total: 'RM 399.00', status: 'in_transit', items: ['Smart Watch SE'], trackingNumber: 'JT2024010800123' },
    ],
    openTickets: ['TKT-1042'],
  },
};

const MOCK_ORDERS = {
  'ORD-78432': {
    id: 'ORD-78432', status: 'delivered', deliveredAt: '2024-01-13',
    items: [{ name: 'Wireless Earbuds Pro', qty: 1, price: 'RM 199.00' }, { name: 'Phone Case', qty: 1, price: 'RM 46.00' }],
    total: 'RM 245.00', shippingAddress: 'Petaling Jaya, Selangor',
  },
  'ORD-79021': {
    id: 'ORD-79021', status: 'in_transit', estimatedDelivery: '2024-01-15',
    items: [{ name: 'Smart Watch SE', qty: 1, price: 'RM 399.00' }],
    total: 'RM 399.00', trackingNumber: 'JT2024010800123', courier: 'J&T Express',
  },
};

const MEDIA_LIBRARY = {
  return_label: { url: 'https://example.com/labels/return-label.pdf', name: 'Return Label.pdf' },
  invoice_pdf: { url: 'https://example.com/invoices/invoice.pdf', name: 'Invoice.pdf' },
  setup_guide: { url: 'https://example.com/guides/setup.pdf', name: 'Setup Guide.pdf' },
};

let ticketCounter = 1100;

// ── Tool Executor ─────────────────────────────────────────────────────────────

class ToolExecutor {
  constructor(session) {
    this.session = session;
  }

  async execute(toolName, toolInput) {
    analytics.track('tool_call', { tool: toolName, sessionId: this.session.id });
    this.session.toolCallCount = (this.session.toolCallCount || 0) + 1;

    logger.info('Tool call', { tool: toolName, sessionId: this.session.id, input: toolInput });

    try {
      switch (toolName) {
        case 'search_knowledge_base':  return await this._searchKB(toolInput);
        case 'get_customer_info':      return await this._getCustomerInfo(toolInput);
        case 'check_order_status':     return await this._checkOrderStatus(toolInput);
        case 'create_support_ticket':  return await this._createTicket(toolInput);
        case 'escalate_to_human':      return await this._escalate(toolInput);
        case 'send_media':             return await this._sendMedia(toolInput);
        case 'set_session_context':    return this._setContext(toolInput);
        default:
          return { error: `Unknown tool: ${toolName}` };
      }
    } catch (err) {
      logger.error('Tool execution error', { tool: toolName, error: err.message });
      return { error: err.message };
    }
  }

  async _searchKB({ query, category }) {
    const queryWords = query.toLowerCase().split(/\s+/).filter(w => w.length >= 4);
    let results = [];

    const searchIn = category ? { [category]: KNOWLEDGE_BASE[category] || [] }
      : KNOWLEDGE_BASE;

    for (const [cat, articles] of Object.entries(searchIn)) {
      for (const article of articles) {
        const haystack = (article.title + ' ' + article.content).toLowerCase();
        const score = queryWords.filter(w => haystack.includes(w)).length;
        if (score > 0) results.push({ ...article, category: cat, relevance: score });
      }
    }

    results = results.sort((a, b) => b.relevance - a.relevance).slice(0, 3);

    analytics.recordTopic(category || this._inferTopic(query));

    return results.length
      ? { results }
      : { results: [], message: 'No articles found. Consider creating a support ticket.' };
  }

  async _getCustomerInfo({ identifier }) {
    // Normalise phone to E.164
    const key = identifier.startsWith('+') ? identifier : `+${identifier.replace(/\D/g, '')}`;
    const customer = MOCK_CUSTOMERS[key] ?? null;

    if (!customer) {
      return { found: false, message: 'No account found for this identifier.' };
    }

    conversationManager.setContext(this.session, 'customerName', customer.name);
    conversationManager.setContext(this.session, 'customerId', customer.id);

    return { found: true, customer };
  }

  async _checkOrderStatus({ order_id, customer_phone }) {
    if (order_id) {
      const order = MOCK_ORDERS[order_id.toUpperCase()];
      return order || { found: false, message: `Order ${order_id} not found.` };
    }

    if (customer_phone) {
      const customer = MOCK_CUSTOMERS[customer_phone] || MOCK_CUSTOMERS[this.session.phoneNumber];
      return customer
        ? { orders: customer.recentOrders }
        : { found: false, message: 'No orders found for this phone number.' };
    }

    return { error: 'Please provide either an order_id or customer_phone.' };
  }

  async _createTicket({ customer_phone, subject, description, priority, category }) {
    const ticketId = `TKT-${++ticketCounter}`;
    const slaHours = { urgent: 2, high: 8, normal: 24, low: 72 };
    const eta = slaHours[priority] || 24;

    logger.info('Support ticket created', { ticketId, priority, category, sessionId: this.session.id });

    return {
      success: true,
      ticketId,
      subject,
      priority,
      category,
      expectedResponseHours: eta,
      message: `Ticket ${ticketId} created. Our team will respond within ${eta} hour${eta === 1 ? '' : 's'}.`,
    };
  }

  async _escalate({ reason, priority, summary }) {
    conversationManager.escalateSession(this.session, reason);
    analytics.track('escalation', { sessionId: this.session.id, priority, reason });

    logger.warn('Escalating to human', { sessionId: this.session.id, priority, reason });

    const queuePosition = Math.floor(Math.random() * 3) + 1;
    const waitMins = queuePosition * 5;

    return {
      success: true,
      escalated: true,
      queuePosition,
      estimatedWaitMinutes: waitMins,
      message: `Escalation triggered. An agent will join this conversation in approximately ${waitMins} minutes. Queue position: #${queuePosition}.`,
    };
  }

  async _sendMedia({ media_type, file_key, caption }) {
    const media = MEDIA_LIBRARY[file_key];
    if (!media) return { error: `Media "${file_key}" not found.` };

    // In production, use the WhatsApp provider to actually send the media
    // Here we return the URL for the agent layer to handle
    return {
      success: true,
      mediaUrl: media.url,
      fileName: media.name,
      caption: caption || '',
      _sendAsMedia: true,
    };
  }

  _setContext({ key, value }) {
    conversationManager.setContext(this.session, key, value);
    return { success: true, stored: { key, value } };
  }

  _inferTopic(query) {
    const q = query.toLowerCase();
    if (q.includes('return') || q.includes('refund')) return 'returns';
    if (q.includes('ship') || q.includes('deliver') || q.includes('track')) return 'shipping';
    if (q.includes('pay') || q.includes('bill') || q.includes('invoice')) return 'billing';
    if (q.includes('account') || q.includes('login') || q.includes('password')) return 'account';
    return 'general';
  }
}

module.exports = ToolExecutor;
