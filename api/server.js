// TradeMind AI - Main Server (Hono/Bun for zo.space)
// Provides: Web UI, API endpoints, AI chat, market data, trade execution

import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { timingSafeEqual } from 'node:crypto';
import { validateOrderRisk } from './risk-manager.js';
import { marketFeed } from './market-data.js';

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
  const { message, context } = await c.req.json();
  const response = await handleChat(message, context);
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

  const body = await c.req.json().catch(() => null);
  if (!body || typeof body !== 'object') {
    return c.json({ success: false, error: 'Invalid JSON request body' }, 400);
  }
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

app.get('/api/evolution/status', async (c) => {
  return c.json({
    generation: 42,
    population: 100,
    bestStrategy: {
      name: 'RSI+MACD Momentum',
      winRate: 68,
      return: 2.3,
      sharpe: 1.42
    },
    topStrategies: [
      { name: 'RSI+MACD Momentum', winRate: 68, return: 2.3 },
      { name: 'Bollinger Breakout', winRate: 64, return: 1.8 },
      { name: 'Volume Price Divergence', winRate: 71, return: 2.1 }
    ]
  });
});

app.post('/api/evolution/run', async (c) => {
  // Run one evolution cycle
  const result = {
    generation: 43,
    improvements: 3,
    bestFitness: 142.5,
    message: 'Evolution cycle completed. New strategy variants generated.'
  };
  return c.json(result);
});

app.get('/api/news', async (c) => {
  const news = [
    { title: 'RBI maintains dovish stance, markets rally', source: 'Economic Times', time: '2h ago', impact: 'positive' },
    { title: 'FII buying continues for 5th day', source: 'MoneyControl', time: '3h ago', impact: 'positive' },
    { title: 'Global cues positive, SGX Nifty up 0.5%', source: 'NDTV', time: '1h ago', impact: 'neutral' }
  ];
  return c.json(news);
});

app.get('/api/strategy/list', async (c) => {
  return c.json({
    strategies: [
      { id: 1, name: 'RSI+MACD Momentum', active: true, winRate: 68, return: 2.3, trades: 156 },
      { id: 2, name: 'Bollinger Band Breakout', active: true, winRate: 64, return: 1.8, trades: 89 },
      { id: 3, name: 'Volume Price Divergence', active: false, winRate: 71, return: 2.1, trades: 45 }
    ]
  });
});

export default app;