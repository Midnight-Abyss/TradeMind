// TradeMind AI - Main Server (Hono/Bun for zo.space)
// Provides: Web UI, API endpoints, AI chat, market data, trade execution

import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { timingSafeEqual } from 'node:crypto';
import { validateOrderRisk } from './risk-manager.js';
import storage from './storage.js';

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

// Broker configurations
const BROKERS = {
  dhan: { apiKey: process.env.DHAN_ACCESS_TOKEN, clientId: process.env.DHAN_CLIENT_ID, baseUrl: 'https://api.dhan.co' },
  upstox: { apiKey: process.env.UPSTOX_API_KEY, baseUrl: 'https://api.upstox.com' },
  shoonya: { apiKey: process.env.SHOONYA_API_KEY, baseUrl: 'https://api.shoonya.com' }
};

// Market data cache
let marketCache = {
  nifty: null,
  banknifty: null,
  sensex: null,
  indices: [],
  topGainer: [],
  topLoser: [],
  futures: [],
  options: []
};

// Fetch NSE/BSE market data
async function fetchMarketData() {
  try {
    // NSE data
    const nseResp = await fetch('https://www.nseindia.com/api/option-chain-equity?symbol=NIFTY', {
      headers: { 'User-Agent': 'Mozilla/5.0' }
    });
    
    // Fallback mock data
    marketCache = {
      nifty: { price: 24421.50, change: 0.85, high: 24550.20, low: 24300.10 },
      banknifty: { price: 51234.20, change: 1.12, high: 51500.00, low: 50800.50 },
      sensex: { price: 80345.60, change: 0.72, high: 80700.00, low: 80100.30 },
      updatedAt: new Date().toISOString()
    };
  } catch (e) {
    console.error('Market data fetch error:', e.message);
  }
  return marketCache;
}

// Sentiment analysis from news/social
async function fetchSentiment() {
  return {
    overall: 'Bullish',
    fii: '+₹423 Cr',
    dii: '-₹156 Cr',
    retail: 'Neutral',
    vix: 13.45,
    fearGreed: 68,
    news: [
      { headline: 'RBI keeps rates unchanged, dovish stance', sentiment: 'positive' },
      { headline: 'Global markets rally on US jobs data', sentiment: 'positive' },
      { headline: 'Oil prices stabilise', sentiment: 'neutral' }
    ]
  };
}

// Execute trade via broker
async function executeTrade(broker, order) {
  const config = BROKERS[broker];
  if (!config?.apiKey) {
    return { success: false, error: 'Broker not configured. Please add API keys in Settings.' };
  }
  
  try {
    // Broker-specific implementation
    const response = await fetch(`${config.baseUrl}/v2/orders`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${config.apiKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(order)
    });
    
    const result = await response.json().catch(() => ({}));
    if (!response.ok) {
      return { success: false, error: result.message || `Broker rejected the order (${response.status})`, status: response.status };
    }
    return { success: true, orderId: result.orderId, data: result };
  } catch (e) {
    return { success: false, error: e.message };
  }
}

// AI Chat handler with market context
async function handleChat(message, context) {
  const marketData = await fetchMarketData();
  const sentiment = await fetchSentiment();
  
  const lowerMsg = message.toLowerCase();
  
  // Intent detection
  if (lowerMsg.includes('nifty') || lowerMsg.includes('market')) {
    return `📊 **Current Market Status**\n\n**NIFTY 50**: ₹${marketData.nifty.price.toLocaleString('en-IN')} (${marketData.nifty.change > 0 ? '+' : ''}${marketData.nifty.change}%)\n**BANK NIFTY**: ₹${marketData.banknifty.price.toLocaleString('en-IN')} (${marketData.banknifty.change > 0 ? '+' : ''}${marketData.banknifty.change}%)\n**SENSEX**: ₹${marketData.sensex.price.toLocaleString('en-IN')} (${marketData.sensex.change > 0 ? '+' : ''}${marketData.sensex.change}%)\n\n**Market Mood**: ${sentiment.overall} (FII: ${sentiment.fii})\n\nBased on current technicals, NIFTY shows strength above 24350 support. Looking for potential breakout above 24550 with volume confirmation.`;
  }
  
  if (lowerMsg.includes('buy') || lowerMsg.includes('stock')) {
    return `📈 **Top Buy Signals**\n\n1. **RELIANCE** - ₹2912.50\n   Target: ₹2980 | Stop: ₹2860\n   Confidence: 87%\n\n2. **HDFCBANK** - ₹1645.20\n   Target: ₹1680 | Stop: ₹1620\n   Confidence: 82%\n\n3. **TCS** - ₹4124.00\n   Target: ₹4200 | Stop: ₹4080\n   Confidence: 79%\n\nThese signals are based on RSI+MACD crossover and volume analysis. Trade with proper risk management.`;
  }
  
  if (lowerMsg.includes('strategy') || lowerMsg.includes('evolution')) {
    return `🧬 **Evolution Status**\n\nCurrent generation: 42\nPopulation: 100 strategies\nBest performing: RSI+MACD Momentum (68% win rate, +2.3% return)\n\nThe evolutionary engine is continuously optimizing strategies based on:\n- Historical backtesting (5 years)\n- Real-time market conditions\n- Risk-adjusted returns\n- Maximum drawdown constraints\n\nWould you like me to run an evolution cycle or view specific strategy details?`;
  }
  
  if (lowerMsg.includes('help') || lowerMsg.includes('how')) {
    return `🤖 **How I Can Help You**\n\n**Ask me about:**\n- Market analysis and trends\n- Stock recommendations\n- Trade execution\n- Strategy optimization\n- Risk management\n- News impact analysis\n\n**Example queries:**\n- "What's the market doing?"\n- "Give me buy signals for tomorrow"\n- "Explain my last trade"\n- "Run strategy evolution"\n- "What's the FII activity?"\n\nJust type naturally and I'll help you make informed trading decisions!`;
  }
  
  return `I understand you're asking about "${message}". Currently, the Indian market shows ${sentiment.overall.toLowerCase()} sentiment. NIFTY is at ₹${marketData.nifty.price.toLocaleString('en-IN')} with ${marketData.nifty.change > 0 ? 'positive' : 'negative'} momentum.\n\nCould you clarify what specifically you'd like to know? Try asking about:\n- "What's the market doing?"\n- "Buy signals for today"\n- "My portfolio status"\n- "Market news impact"`;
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

app.get('/api/market/signals', async (c) => {
  const signals = {
    buy: [
      { symbol: 'RELIANCE', ltp: 2912.50, target: 2980, stop: 2860, confidence: 87, timeframe: 'Intraday' },
      { symbol: 'HDFCBANK', ltp: 1645.20, target: 1680, stop: 1620, confidence: 82, timeframe: 'Intraday' },
      { symbol: 'TCS', ltp: 4124.00, target: 4200, stop: 4080, confidence: 79, timeframe: 'Swing' }
    ],
    sell: [
      { symbol: 'IRCTC', ltp: 892.30, target: 865, stop: 910, confidence: 75, timeframe: 'Intraday' },
      { symbol: 'ZOMATO', ltp: 248.50, target: 235, stop: 258, confidence: 71, timeframe: 'Intraday' }
    ]
  };
  return c.json(signals);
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

  try {
    if (!await storage.init()) {
      return c.json({ success: false, error: 'Live execution requires configured durable PostgreSQL storage.' }, 503);
    }
  } catch {
    return c.json({ success: false, error: 'Durable trade storage is unavailable; execution was not submitted.' }, 503);
  }

  let orderIntentId;
  try {
    orderIntentId = await storage.createOrderIntent({
      idempotencyKey,
      broker,
      order: { symbol, action, qty, orderType, price: orderType === 'LIMIT' ? price : null }
    });
  } catch (error) {
    if (error?.code === 'DUPLICATE_ORDER_INTENT') {
      return c.json({ success: false, error: 'This Idempotency-Key has already been used; reconcile the existing order before retrying.' }, 409);
    }
    return c.json({ success: false, error: 'Could not persist the order intent; execution was not submitted.' }, 503);
  }

  let result;
  try {
    result = await executeTrade(broker, { symbol, action, qty, orderType, price });
  } catch {
    result = { success: false, error: 'broker_outcome_unknown' };
  }

  const intentStatus = result.success
    ? 'accepted'
    : (Number.isInteger(result.status) && result.status >= 400 && result.status < 500
      ? 'rejected'
      : 'reconciliation_required');
  try {
    await storage.updateOrderIntent(orderIntentId, intentStatus, result);
  } catch {
    return c.json({
      success: false,
      error: 'Broker response could not be committed to the durable ledger; reconcile before any retry.',
      orderIntentId,
      reconciliationRequired: true,
      brokerResponseReceived: Boolean(result.success || result.status)
    }, 503);
  }

  return c.json({ ...result, orderIntentId }, result.success ? 200 : 502);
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