# Rowan — Multi-Agent Market Research and Trading System

## Architecture Overview

```
┌─────────────────────────────────────────────────────────┐
│                    ROWAN                          │
│              Multi-Agent Trading System                   │
├─────────────────────────────────────────────────────────┤
│  BROKER LAYER     │  AI LAYER       │  AGENT LAYER       │
│  ─────────────    │  ─────────      │  ───────────       │
│  Dhan (Live)      │  LLM Strategy   │  Arena (10 agents) │
│  Sandbox Ready    │  Vector DB      │  Kill/Survive      │
│  Paper Trading   │  Sentiment      │  Evolution         │
├───────────────────┴─────────────────┴───────────────────┤
│  DATA LAYER        │  STRATEGY LAYER  │  EXECUTION LAYER  │
│  ──────────────    │  ─────────────   │  ───────────────  │
│  Yahoo Finance    │  50+ Strategies  │  Dhan Sandbox     │
│  NSE/BSE Quotes   │  RSI/MA/MACD     │  Paper Orders     │
│  Options Chain    │  Breakout/Rev    │  Auto Execution   │
│  Market Profile   │  Options Multi   │  Real-time Monitor│
└───────────────────┴─────────────────┴───────────────────┘
```

## API Routes

### Core Trading Routes
| Route | Method | Description |
|-------|--------|-------------|
| `/api/market/quotes` | GET | Real-time NSE/BSE quotes |
| `/api/market/scanner` | GET | Stock scanner across indices |
| `/api/backtest/accuracy` | GET | Strategy accuracy backtester |
| `/api/backtest/llm-accuracy` | GET | LLM-powered signal generator |
| `/api/train/v19` | GET | Training pipeline v19 |
| `/api/train/real` | GET | Real market data backtester |

### Multi-Agent Arena Routes
| Route | Method | Description |
|-------|--------|-------------|
| `/api/survival` | GET | Multi-agent survival arena |
| `/api/survival?action=status` | GET | Arena status & leaderboard |
| `/api/survival?action=tick` | GET | Run one simulation tick |
| `/api/survival?action=sim` | GET | Run multiple ticks |
| `/api/survival?action=kill` | GET | Kill weakest agent |
| `/api/survival?action=dead` | GET | View dead agents |
| `/api/survival?action=vector` | GET | Vector DB of dead strategies |
| `/api/survival?action=crash` | GET | Simulate market crash |
| `/api/survival?action=reset` | GET | Reset arena |

### Broker Integration Routes
| Route | Method | Description |
|-------|--------|-------------|
| `/api/dhan/papertrade` | POST | Place paper trade via Dhan |
| `/api/dhan/auto` | GET | Auto paper trading |
| `/api/orders` | GET | Get all open orders |

### Dashboard
| Route | Description |
|-------|-------------|
| `/` | Full trading dashboard |
| `https://morningstar.zo.space` | Live platform URL |

## Strategy Types

### Intraday Strategies
- `RSI_ENGULFING` - RSI + candlestick engulfing
- `RSI30_VOL1.5` - Oversold + volume spike
- `RSI70_VOL` - Overbought + volume confirmation
- `BB_REVERSAL` - Bollinger band bounce
- `VWAP_BREAK` - VWAP momentum breakout

### Swing Strategies
- `SWING_RSI60` - Swing to RSI 60 target
- `BREAKOUT_Swing` - Multi-day breakout
- `PULLBACK_MA50` - Pullback to moving average

### Options Strategies
- `IRON_CONDOR` - Sell OTM spreads (high win rate)
- `RSI40_MA50` - Combined indicator strategy
- `SUPER_SELL_2` - Strong momentum sell
- `BUY_BULL_ENG_RSI40` - Bullish engulfing + RSI

### Advanced Strategies
- `TREND_FOLLOW` - EMA crossover following
- `GAP_REversal` - Gap fill after open
- `MOMENTUM_Osc` - Momentum oscillator
- `news_FLOW` - News sentiment scoring

## Agent Arena Rules

### Survival Mechanics
1. **10 agents** spawned initially with **5% daily profit bar**
2. Each tick simulates 1 trading day
3. Agents with **5%+ daily profit** → PROFITABLE (safe)
4. Agents with **0-5%** → WEAKENED (danger zone)
5. Agents with **negative** → DYING (may be killed)
6. Kill probability = `100 - survivalChance()` where:
   - `survivalChance = 60 + (wins*5) - (deaths*8) + (age/10)`
   - Minimum 15%, maximum scales with age/wins

### Evolution Mechanics
- Every 5 cycles, profitable agents with 3+ wins **EVOLVE**
- Evolution raises their profit bar by 1% (max 15%)
- Surviving agents get harder challenges over time
- Dead strategies archived to **Vector DB** as "what NOT to do"

### Market Crash Events
- All agents set to DYING status
- Next 8 ticks run with forced death rolls
- Survivors are elite (proved in adverse conditions)

## Dhan Broker Integration

### Broker API safety
- **Default mode**: Dhan sandbox; live routing is disabled unless explicitly enabled.
- **Credentials**: server-side environment/secret manager only; never pass broker tokens from a browser.
- **Application auth**: all Dhan routes require the TradeMind bearer token.
- **Live gate**: requires `TRADE_EXECUTION_ENABLED=true`, `TRADE_EXECUTION_MODE=live`, `TRADEMIND_ENABLE_LIVE_TRADING=true`, and the exact `TRADEMIND_LIVE_TRADING_ACK=I_UNDERSTAND_LIVE_ORDERS` acknowledgement.
- **Order limits**: `MAX_ORDER_QTY` defaults to one unit; `MAX_ORDER_NOTIONAL` defaults to 5,000 account-currency units.
- **Live order type**: LIMIT only until a trusted market-price exposure check exists; market orders fail closed.
- **Kill switch**: set `TRADE_KILL_SWITCH=true` to block new orders and modifications.

### Dhan endpoint coverage
- `GET /v2/profile` - User profile ✅
- `POST /v2/orders` - Place order ✅
- `GET /v2/orders` - Order book ✅
- `GET /v2/limits` - Order limits ✅
- `GET /v2/positions` - Positions ✅
- `GET /v2/tradebook` - Trade book ✅
- `GET /v2/holdings` - Holdings ✅

### Paper Trading Flow
1. Place order via `/api/dhan/papertrade`
2. Order stored in-memory with Dhan sandbox
3. Simulated fills at current market price
4. P&L tracked per position
5. No real money, real API execution

## File Structure

```
/home/workspace/TradeMind/
├── api/
│   ├── server.js              # Main server
│   ├── broker.js             # Dhan broker adapter
│   ├── evolution.js          # Genetic algorithm
│   ├── evolutionary.js       # Enhanced evolution
│   ├── accuracy-tracker.js   # Performance tracking
│   ├── strategies/
│   │   ├── index.js          # Strategy exports
│   │   ├── executable-intraday.js
│   │   ├── executable-swing.js
│   │   ├── executable-options.js
│   │   └── executable-momentum.js
│   ├── vector-store.js       # Vector DB
│   ├── training-fetcher.js   # Data fetcher
│   ├── realtime.js           # Real-time engine
│   ├── market-scanner.js     # Stock scanner
│   ├── option-chain.js       # Options scanner
│   ├── market-profile.js     # Market profile
│   ├── options-analytics.js  # Greeks calculator
│   ├── trade-journal.js      # Trade journal
│   ├── backtester.js         # Backtesting engine
│   ├── patterns.js           # Pattern recognition
│   └── multi-agent-arena.js  # Agent arena
├── zo-space-routes/
│   └── home-page.js          # Dashboard UI
├── extension/
│   ├── manifest.json         # Browser extension
│   ├── background.js         # Service worker
│   ├── content.js           # Page injection
│   ├── overlay.css          # Floating UI
│   └── popup.html           # Extension popup
└── README.md                 # This file
```

## Live Endpoints Summary

| Service | URL | Status |
|---------|-----|--------|
| Dashboard | `https://morningstar.zo.space/` | ✅ Live |
| Quotes | `/api/market/quotes` | ✅ Working |
| Backtest | `/api/backtest/accuracy` | ✅ Working |
| LLM Signals | `/api/backtest/llm-accuracy` | ✅ Working |
| Arena | `/api/survival` | ✅ Working |
| Training | `/api/train/v19` | ✅ Working |
| Dhan Paper | `/api/dhan/papertrade` | ✅ Working |

## Next Steps for Monday

1. **Execution safety**
   - Keep sandbox as the default
   - Rotate any broker credential that was previously committed or shared
   - Do not enable live orders until durable risk limits, order reconciliation and manual approval are implemented and reviewed

2. **Accuracy Improvements**
   - Focus on Options strategies (higher win rate)
   - Use INDEX_Arb for safer trades
   - Add multi-factor confirmation

3. **Agent Evolution**
   - Let arena run over weekend
   - Monday: analyze surviving strategies
   - Deploy best strategies to production

4. **Feature Additions**
   - Real-time WebSocket prices
   - Mobile notifications
   - Trade alerts via SMS/Email

## Known Limitations

1. **Accuracy Plateaus at ~55-60%** - Standard for retail algorithms
2. **Yahoo Finance Rate Limits** - Use Dhan for live data
3. **Sandbox Execution** - Real trades require live API
4. **Vector DB Memory** - In-memory only, resets on restart

## Strategy evaluation requirements

Do not treat a target win rate as evidence of edge. Evaluate strategies using out-of-sample and walk-forward tests, realistic fees and slippage, maximum drawdown, exposure, tail risk and comparison with passive baselines. Options and leveraged strategies require explicit margin and loss-limit modelling.


## Engineering roadmap

See [UPGRADE_ROADMAP.md](UPGRADE_ROADMAP.md) for prioritized gaps, implementation order and release gates.


## Broker execution boundary

- The generic `/api/trade/execute` endpoint is disabled for Upstox and Shoonya until broker-specific adapters implement the correct API contract, durable submission semantics, order-book lookup, and authoritative reconciliation. It returns HTTP 503 with `executionSubmitted: false` and sends no broker request.
- Dhan has a separate authenticated router and adapter with sandbox-by-default behavior and independent live-trading gates. Do not use the generic endpoint for Dhan.
- A successful API response from a broker is not, by itself, a reconciled fill or settled position. Verify broker-side order state before updating portfolio or exposure records.


### Read-only Upstox and Shoonya order reconciliation

The optional `api/broker-reconciliation.js` module provides separate, read-only clients for:
- Upstox: `GET https://api.upstox.com/v2/order/details?order_id=...` using a server-side Bearer token.
- Shoonya: `POST https://api.shoonya.com/NorenWClientAPI/OrderBook` using the provider's `jData` + `jKey` form contract; the adapter selects exactly one matching `norenordno`.

Both clients normalize provider-specific fields into a common evidence shape. `reconcileOrderIntent()` then compares broker, symbol, side and quantity against the durable PostgreSQL intent before resolving it. PostgreSQL independently repeats the symbol/side/quantity checks in the conditional update, so direct callers cannot bypass the match.

Only a provider status of `COMPLETE` (normalized to `accepted`) or `REJECTED` can resolve the intent. Open, pending, partially filled, cancelled, missing, ambiguous and unknown states remain unresolved for further observation or operator review. This is a read-only lookup path; it does not submit, modify or cancel orders, update positions, or post financial ledger entries. Tokens must be injected from a server-side secret manager. No live execution is enabled by this module.

Provider contracts: [Upstox Get Order Details](https://upstox.com/developer/api-documentation/get-order-details/) · [Shoonya Order Book](https://shoonya.com/api-documentation/order-book).


### Durable pending-order risk reservations (foundation only)

The PostgreSQL adapter now exposes transactional risk-reservation primitives:
- Account-scoped advisory locks serialize reservation checks so concurrent requests cannot both pass against the same pending-notional total.
- Active reservations are counted against caller-supplied account and instrument pending-notional ceilings.
- Idempotency keys are bound to the exact account, instrument and notional; conflicting reuse is rejected.
- Reservations remain held until an explicit, attributable release. There is no automatic expiry, because a timeout after broker submission is ambiguous and must not silently free capacity.
- Reserve/release actions are written to an audit table in the same transaction.

**Dhan live-route integration:** the authenticated Dhan HTTP order route now requires a valid `Idempotency-Key`, PostgreSQL `DATABASE_URL`, and positive `MAX_PENDING_ORDER_NOTIONAL` plus `MAX_PENDING_INSTRUMENT_NOTIONAL` limits. It reserves capacity before making the broker request; a repeated key is rejected without a second submission. Ambiguous network or broker outcomes leave the reservation held. The standalone `DhanAdapter` also refuses live submission unless a trusted durable reservation callback is injected. Live order modification is blocked until reservation adjustment and reconciliation are implemented; cancellation does not automatically release a reservation. Sandbox behavior is unchanged.

**Important boundary:** these are pending-order reservations, not total portfolio exposure. They do not measure filled positions, holdings, realized/unrealized P&L or daily loss. Reservations remain held until an explicit server-side release with actor and reason; there is not yet an operator-facing reconciliation/release endpoint. The generic Upstox/Shoonya execution route remains disabled. Do not treat this as complete account-risk management or authorization to enable live trading without operational validation.


### Dhan correlation-based reservation reconciliation

Dhan live order submissions now derive a stable 24-character correlation ID from the caller's idempotency key and persist it with the risk reservation before sending the broker request. The order payload uses Dhan's documented v2 field names (`dhanClientId`, `correlationId`, `exchangeSegment`, `securityId`, `quantity`, and `validity`), rather than the application's internal field names.

The authenticated read-only endpoint `GET /api/dhan/risk-reservations/:correlationId/reconcile` queries Dhan's order-by-correlation-ID endpoint, verifies correlation ID, security ID, exchange segment, side and quantity against the stored reservation, then appends a broker observation. The observation history is durable. Fill quantities cannot decrease, broker order IDs cannot change, and terminal broker states cannot regress.

**Capacity is never automatically released by reconciliation.** A separate `POST /api/dhan/risk-reservations/:correlationId/release` endpoint requires both application authentication and a distinct `TRADE_RISK_OPERATOR_TOKEN`. The server-configured `TRADE_RISK_OPERATOR_ID` is written to the audit record. PostgreSQL permits release only after a broker observation from the last five minutes confirms `REJECTED`, `CANCELLED` or `EXPIRED` with zero fills. Partial fills and completed trades remain held; this endpoint does not create positions or a financial ledger. Dhan order lookup reference: [DhanHQ Orders API](https://dhanhq.co/docs/v1/orders/).


## Risk reservation safety boundary

Durable pending-order reservations are persisted in PostgreSQL and serialized per account. Dhan reservations require broker-correlated observations and may only be released through the reconciliation-specific path; generic operator release is blocked for Dhan-tagged reservations. This is not a complete portfolio-risk ledger: positions, fills-to-exposure accounting, daily P&L limits, and production broker reconciliation remain open. Live trading should remain disabled until those controls and operational recovery are independently validated.


Dhan reservation release requires a fresh terminal zero-fill observation from the authenticated read-only correlation lookup. The initial order-submit response alone is insufficient evidence to release capacity.
