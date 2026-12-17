// TradeMind AI - Main Server (Hono/Bun for zo.space)
// Provides: Web UI, API endpoints, AI chat, market data, trade execution

import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { timingSafeEqual } from 'node:crypto';
import { validateOrderRisk } from './risk-manager.js';
import { marketFeed } from './market-data.js';
import { createPaperTradingApp } from './paper-trading-routes.js';

const app = new Hono();
const allowedOrigins = new Set(
  (process.env.TRADEMIND_ALLOWED_ORIGINS || 'https://morningstar.zo.space,http://localhost:5173')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean)
);
app.use('*', cors({
  origin: (origin) => allowedOrigins.has(origin) ? origin : undefined,
  allowHeaders: ['Content-Type', 'Authorization', 'Idempotency-Key'],
  allowMethods: ['GET', 'POST', 'OPTIONS'],
  maxAge: 600
}));

function constantTimeTokenMatch(provided, expected) {
  if (!provided || !expected) return false;
  const left = Buffer.from(provided);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

function isLiveExecutionEnabled() {
  return process.env.TRADE_EXECUTION_ENABLED === 'true' &&
    process.env.TRADE_EXECUTION_MODE === 'live' &&
    process.env.TRADEMIND_ENABLE_LIVE_TRADING === 'true' &&
    process.env.TRADEMIND_LIVE_TRADING_ACK === 'I_UNDERSTAND_LIVE_ORDERS';
}

async function readJsonBody(c, maxBytes) {
  const contentLength = c.req.header('Content-Length');
  if (contentLength !== undefined) {
    if (!/^[0-9]+$/.test(contentLength)) {
      return { ok: false, status: 400, error: 'Invalid Content-Length header' };
    }
    if (Number(contentLength) > maxBytes) {
      return { ok: false, status: 413, error: 'Request body is too large' };
    }
  }

  const body = c.req.raw.body;
  if (!body) return { ok: false, status: 400, error: 'Invalid JSON request body' };

  const reader = body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        return { ok: false, status: 413, error: 'Request body is too large' };
      }
      chunks.push(value);
    }
  } catch {
    return { ok: false, status: 400, error: 'Unable to read request body' };
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // The stream may already have been cancelled.
    }
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }

  let parsed;
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    return { ok: false, status: 400, error: 'Invalid JSON request body' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, status: 400, error: 'JSON request body must be an object' };
  }
  return { ok: true, value: parsed };
}

// Market data cache
let marketCache = {
  available: false,
  reason: 'MARKET_DATA_NOT_YET_FETCHED',
  updatedAt: null
};

// Fetch third-party market data. Never substitute fabricated prices when the provider fails.
export function latestQuote(data) {
  if (!data || !Array.isArray(data.close) || !Array.isArray(data.timestamps) || data.close.length === 0) {
    throw new Error('Market data provider returned an empty quote series');
  }
  let index = data.close.length - 1;
  while (index >= 0 && (!Number.isFinite(data.close[index]) || data.close[index] <= 0)) index -= 1;
  if (index < 0) throw new Error('Market data provider returned no valid closing price');
  const price = data.close[index];
  let previousIndex = index - 1;
  while (previousIndex >= 0 && (!Number.isFinite(data.close[previousIndex]) || data.close[previousIndex] <= 0)) previousIndex -= 1;
  const previous = previousIndex >= 0 ? data.close[previousIndex] : price;
  return {
    price,
    change: previous > 0 ? Number((((price - previous) / previous) * 100).toFixed(4)) : 0,
    timestamp: data.timestamps[index],
    source: 'Yahoo Finance'
  };
}

async function fetchMarketData() {
  try {
    const [nifty, banknifty, sensex] = await Promise.all([
      marketFeed.getYahooData('^NSEI', '1d', '5d'),
      marketFeed.getYahooData('^NSEBANK', '1d', '5d'),
      marketFeed.getYahooData('^BSESN', '1d', '5d')
    ]);
    marketCache = {
      available: true,
      provider: 'Yahoo Finance',
      nifty: latestQuote(nifty),
      banknifty: latestQuote(banknifty),
      sensex: latestQuote(sensex),
      updatedAt: new Date().toISOString()
    };
  } catch {
    marketCache = {
      available: false,
      reason: 'MARKET_DATA_UNAVAILABLE',
      updatedAt: new Date().toISOString()
    };
  }
  return marketCache;
}

// Sentiment is unavailable until connected to a timestamped, attributable source.
async function fetchSentiment() {
  return { available: false, reason: 'SENTIMENT_SOURCE_NOT_CONFIGURED' };
}

// AI Chat handler with market context
async function handleChat(message, context) {
  const marketData = await fetchMarketData();
  if (!marketData.available) {
    return 'Market data is currently unavailable from the configured provider. No live quote, sentiment, or trading signal is being inferred. Retry after the data feed recovers.';
  }

  const lowerMsg = String(message || '').toLowerCase();
  if (lowerMsg.includes('buy') || lowerMsg.includes('stock') || lowerMsg.includes('signal')) {
    return 'No actionable trading signal is available from this endpoint. Strategy outputs require a verified strategy run, timestamped market inputs, and risk validation; static example recommendations are disabled.';
  }
  if (lowerMsg.includes('nifty') || lowerMsg.includes('market')) {
    const quoteLine = (label, quote) =>
      '**' + label + '**: ' + quote.price.toLocaleString('en-IN') + ' (' +
      (quote.change > 0 ? '+' : '') + quote.change + '%) — data timestamp: ' + quote.timestamp;
    return [
      '**Market data snapshot** (third-party provider; not guaranteed real-time)',
      quoteLine('NIFTY 50', marketData.nifty),
      quoteLine('BANK NIFTY', marketData.banknifty),
      quoteLine('SENSEX', marketData.sensex),
      'Sentiment data is unavailable; no sentiment-based inference is included.'
    ].join('\\n\\n');
  }
  return 'I can report timestamped market snapshots when the provider is available. I will not fabricate prices, sentiment, or buy/sell recommendations.';
}

// Routes
app.get('/api/market/quotes', async (c) => {
  const data = await fetchMarketData();
  return c.json(data);
});

app.get('/api/market/sentiment', async (c) => {
  const data = await fetchSentiment();
  return c.json(data);
});

app.get('/api/market/signals', (c) => {
  return c.json({
    available: false,
    error: 'SIGNAL_ENGINE_NOT_CONFIGURED',
    message: 'Static sample recommendations are disabled. Signals require a verified strategy run and risk validation.'
  }, 503);
});

app.post('/api/chat', async (c) => {
  const parsed = await readJsonBody(c, 64 * 1024);
  if (!parsed.ok) {
    return c.json({ error: parsed.error }, parsed.status);
  }
  const { message } = parsed.value;
  if (typeof message !== 'string' || !message.trim() || message.length > 4000) {
    return c.json({ error: 'message must be a non-empty string of at most 4000 characters' }, 400);
  }
  const response = await handleChat(message, null);
  return c.json({ response });
});

app.post('/api/trade/execute', async (c) => {
  const expectedToken = process.env.TRADEMIND_API_TOKEN || '';
  const authorization = c.req.header('Authorization') || '';
  const providedToken = authorization.startsWith('Bearer ') ? authorization.slice(7) : '';

  if (!expectedToken) {
    return c.json({ success: false, error: 'Trade execution is disabled: server API authentication is not configured.' }, 503);
  }
  if (!constantTimeTokenMatch(providedToken, expectedToken)) {
    return c.json({ success: false, error: 'Unauthorized' }, 401);
  }
  if (!isLiveExecutionEnabled()) {
    return c.json({ success: false, error: 'Live execution is disabled. Use the paper-trading workflow.' }, 403);
  }

  const parsed = await readJsonBody(c, 16 * 1024);
  if (!parsed.ok) {
    return c.json({ success: false, error: parsed.error }, parsed.status);
  }
  const body = parsed.value;
  const { broker, symbol, action, qty, orderType = 'MARKET', price } = body;
  const configuredMaxQty = Number.parseInt(process.env.MAX_ORDER_QTY || '1', 10);
  const maxQty = Number.isFinite(configuredMaxQty) ? Math.min(100, Math.max(1, configuredMaxQty)) : 1;

  if (!['upstox', 'shoonya'].includes(broker)) {
    return c.json({ success: false, error: 'This execution route only supports qualified Upstox or Shoonya adapters. Dhan must use its dedicated adapter.' }, 400);
  }
  if (typeof symbol !== 'string' || !/^[A-Z0-9._-]{1,24}$/.test(symbol)) {
    return c.json({ success: false, error: 'Invalid symbol' }, 400);
  }
  if (!['BUY', 'SELL'].includes(action)) {
    return c.json({ success: false, error: 'Action must be BUY or SELL' }, 400);
  }
  if (!Number.isSafeInteger(qty) || qty < 1 || qty > maxQty) {
    return c.json({ success: false, error: `Quantity must be between 1 and ${maxQty}` }, 400);
  }
  if (!['MARKET', 'LIMIT'].includes(orderType) || (orderType === 'LIMIT' && (!Number.isFinite(price) || price <= 0))) {
    return c.json({ success: false, error: 'Invalid order type or limit price' }, 400);
  }
  const riskError = validateOrderRisk({ quantity: qty, price, orderType }, { live: true });
  if (riskError) {
    return c.json({ success: false, error: riskError }, 403);
  }

  const idempotencyKey = c.req.header('Idempotency-Key') || '';
  if (!/^[A-Za-z0-9._:-]{16,128}$/.test(idempotencyKey)) {
    return c.json({ success: false, error: 'A valid Idempotency-Key header (16-128 safe characters) is required.' }, 400);
  }

  // Upstox and Shoonya do not share a generic /v2/orders contract. Until
  // broker-specific adapters implement submit + authoritative reconciliation,
  // this route must not make an outbound request or create a misleading intent.
  return c.json({
    success: false,
    error: 'Broker-specific execution and reconciliation are not implemented for this route.',
    executionSubmitted: false
  }, 503);

});

app.get('/api/evolution/status', (c) => {
  return c.json({ available: false, error: 'EVOLUTION_STATE_NOT_CONFIGURED' }, 503);
});

app.post('/api/evolution/run', (c) => {
  return c.json({ available: false, error: 'EVOLUTION_RUNNER_NOT_CONFIGURED' }, 503);
});

app.get('/api/news', (c) => {
  return c.json({ available: false, error: 'NEWS_PROVIDER_NOT_CONFIGURED' }, 503);
});

app.get('/api/strategy/list', (c) => {
  return c.json({ available: false, error: 'STRATEGY_REGISTRY_NOT_CONFIGURED' }, 503);
});

// Offline paper trading only. These routes never reach a broker or live path.
app.route('/', createPaperTradingApp());

export default app;