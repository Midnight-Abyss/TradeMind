import { randomUUID } from "node:crypto";
import { Pool } from "pg";

const INTENT_UPDATE_STATES = new Set(["reconciliation_required"]);
function decimalToFixedUnits(value, label, { allowZero = false } = {}) {
  const raw = typeof value === "number" && Number.isFinite(value) ? String(value) : value;
  if (typeof raw !== "string" || !/^(?:0|[1-9][0-9]{0,15})(?:\.[0-9]{1,8})?$/.test(raw)) {
    throw new TypeError(`${label} must be a decimal with at most 8 fractional digits`);
  }
  const [whole, fraction = ""] = raw.split(".");
  const units = BigInt(whole) * 100000000n + BigInt(fraction.padEnd(8, "0"));
  if ((!allowZero && units <= 0n) || units < 0n || units >= 10n ** 24n) {
    throw new TypeError(`${label} is outside the supported numeric range`);
  }
  return units;
}

function fixedUnitsToDecimal(units) {
  const whole = units / 100000000n;
  const fraction = String(units % 100000000n).padStart(8, "0").replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : String(whole);
}


export class DuplicateOrderIntentError extends Error {
  constructor() {
    super("Idempotency key has already been used");
    this.name = "DuplicateOrderIntentError";
    this.code = "DUPLICATE_ORDER_INTENT";
  }
}

export class PostgresTradeAdapter {
  constructor({ connectionString, pool } = {}) {
    this.connectionString = connectionString;
    this.pool = pool || null;
    this.ownsPool = !pool;
    this.ready = false;
  }

  async init() {
    if (!this.pool) {
      if (!this.connectionString) throw new Error("DATABASE_URL is required");
      this.pool = new Pool({ connectionString: this.connectionString, max: 5, connectionTimeoutMillis: 5000 });
    }
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS trade_events (
        id BIGSERIAL PRIMARY KEY,
        data JSONB NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS portfolio_snapshots (
        id BIGSERIAL PRIMARY KEY,
        data JSONB NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS trade_signals (
        id BIGSERIAL PRIMARY KEY,
        data JSONB NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS trade_exposure_reservations (
        id BIGSERIAL PRIMARY KEY,
        portfolio_id TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        symbol TEXT NOT NULL,
        side TEXT NOT NULL CHECK (side IN ('BUY', 'SELL')),
        quantity INTEGER NOT NULL CHECK (quantity > 0),
        unit_price NUMERIC(24, 8) NOT NULL CHECK (unit_price > 0),
        reserved_notional NUMERIC(24, 8) NOT NULL CHECK (reserved_notional > 0),
        status TEXT NOT NULL CHECK (status IN ('reserved', 'consumed', 'released')),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (portfolio_id, idempotency_key)
      );
      ALTER TABLE trade_exposure_reservations ADD COLUMN IF NOT EXISTS broker_evidence JSONB;
      CREATE INDEX IF NOT EXISTS trade_exposure_reservations_active_idx
        ON trade_exposure_reservations (portfolio_id, status);
      CREATE TABLE IF NOT EXISTS trade_order_intents (
        id TEXT PRIMARY KEY,
        idempotency_key TEXT NOT NULL UNIQUE,
        broker TEXT NOT NULL,
        order_data JSONB NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('created', 'accepted', 'rejected', 'reconciliation_required')),
        broker_response JSONB,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    this.ready = true;
    return true;
  }

  _pool() {
    if (!this.ready || !this.pool) throw new Error("PostgreSQL trade storage is not initialized");
    return this.pool;
  }

  async logTrade(trade) {
    await this._pool().query("INSERT INTO trade_events(data) VALUES ($1::jsonb)", [JSON.stringify(trade)]);
  }

  async savePortfolio(portfolio) {
    await this._pool().query("INSERT INTO portfolio_snapshots(data) VALUES ($1::jsonb)", [JSON.stringify(portfolio)]);
  }

  async getPortfolio() {
    const result = await this._pool().query("SELECT data FROM portfolio_snapshots ORDER BY created_at DESC, id DESC LIMIT 1");
    return result.rows[0]?.data ?? null;
  }

  async logSignal(signal) {
    await this._pool().query("INSERT INTO trade_signals(data) VALUES ($1::jsonb)", [JSON.stringify(signal)]);
  }

  async getPerformance(days = 30) {
    const result = await this._pool().query(
      "SELECT data, created_at FROM trade_events WHERE created_at >= NOW() - ($1 * INTERVAL '1 day') ORDER BY created_at DESC",
      [days]
    );
    return { days, totalTrades: result.rowCount, trades: result.rows };
  }

  async createOrderIntent(intent) {
    const pool = this._pool();
    if (!intent || typeof intent !== "object" || Array.isArray(intent)) {
      throw new TypeError("Order intent must be an object");
    }
    if (typeof intent.idempotencyKey !== "string" || !/^[A-Za-z0-9._:-]{16,128}$/.test(intent.idempotencyKey)) {
      throw new TypeError("A valid Idempotency-Key is required");
    }
    if (!["upstox", "shoonya"].includes(intent.broker)) {
      throw new TypeError("Unsupported broker for generic order intents");
    }
    const order = intent.order;
    if (!order || typeof order !== "object" || Array.isArray(order)) {
      throw new TypeError("Order payload must be an object");
    }
    if (typeof order.symbol !== "string" || !/^[A-Z0-9._-]{1,24}$/.test(order.symbol)) {
      throw new TypeError("Invalid order symbol");
    }
    if (!["BUY", "SELL"].includes(order.action)) {
      throw new TypeError("Order action must be BUY or SELL");
    }
    if (!Number.isSafeInteger(order.qty) || order.qty < 1 || order.qty > 100) {
      throw new TypeError("Order quantity must be an integer between 1 and 100");
    }
    if (!["MARKET", "LIMIT"].includes(order.orderType)) {
      throw new TypeError("Unsupported order type");
    }
    if (order.orderType === "LIMIT" && (!Number.isFinite(order.price) || order.price <= 0)) {
      throw new TypeError("Limit orders require a finite positive price");
    }
    if (order.orderType === "MARKET" && order.price !== null) {
      throw new TypeError("Market orders must not carry a limit price");
    }
    const id = randomUUID();
    const result = await pool.query(
      `INSERT INTO trade_order_intents(id, idempotency_key, broker, order_data, status)
       VALUES ($1, $2, $3, $4::jsonb, 'created')
       ON CONFLICT (idempotency_key) DO NOTHING
       RETURNING id`,
      [id, intent.idempotencyKey, intent.broker, JSON.stringify(intent.order)]
    );
    if (result.rowCount !== 1) throw new DuplicateOrderIntentError();
    return result.rows[0].id;
  }

  async updateOrderIntent(id, status, response = null) {
    // Terminal accepted/rejected states require resolveOrderIntent(), which
    // reloads the persisted intent and validates broker evidence before update.
    if (!INTENT_UPDATE_STATES.has(status)) {
      throw new TypeError("Only reconciliation_required may use the generic intent update");
    }
    const result = await this._pool().query(
      `UPDATE trade_order_intents
       SET status = $2, broker_response = $3::jsonb, updated_at = NOW()
       WHERE id = $1 AND status = 'created'`,
      [id, status, response === null ? null : JSON.stringify(response)]
    );
    if (result.rowCount !== 1) throw new Error("Order intent missing or already finalized");
    return true;
  }

  async getOrderIntent(id) {
    const result = await this._pool().query(
      `SELECT id, idempotency_key, broker, order_data, status, broker_response, created_at, updated_at
       FROM trade_order_intents WHERE id = $1`,
      [id]
    );
    return result.rows[0] ?? null;
  }

  async resolveOrderIntent(id, status, authoritativeBrokerResponse) {
    if (status !== "accepted" && status !== "rejected") {
      throw new TypeError("Reconciliation must resolve to accepted or rejected");
    }
    if (
      !authoritativeBrokerResponse ||
      typeof authoritativeBrokerResponse !== "object" ||
      Array.isArray(authoritativeBrokerResponse) ||
      Object.keys(authoritativeBrokerResponse).length === 0
    ) {
      throw new TypeError("Authoritative broker reconciliation evidence is required");
    }

    const intent = await this.getOrderIntent(id);
    if (!intent || !["created", "reconciliation_required"].includes(intent.status)) {
      throw new Error("Order intent missing or already resolved");
    }
    const order = intent.order_data || {};
    const evidence = authoritativeBrokerResponse;
    const timestampPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
    if (
      evidence.source !== "broker-api" ||
      evidence.broker !== intent.broker ||
      typeof evidence.brokerOrderId !== "string" ||
      !/^[A-Za-z0-9_-]{1,64}$/.test(evidence.brokerOrderId) ||
      typeof evidence.symbol !== "string" ||
      evidence.symbol.toUpperCase() !== String(order.symbol || "").toUpperCase() ||
      !Number.isSafeInteger(evidence.quantity) ||
      evidence.quantity !== Number(order.qty ?? order.quantity) ||
      !["BUY", "SELL"].includes(evidence.side) ||
      evidence.side !== String(order.action || order.side || "").toUpperCase() ||
      evidence.observedStatus !== status ||
      typeof evidence.observedAt !== "string" ||
      !timestampPattern.test(evidence.observedAt) ||
      !Number.isFinite(Date.parse(evidence.observedAt))
    ) {
      throw new TypeError("Broker evidence does not match the persisted order intent or trusted provenance contract");
    }

    const result = await this._pool().query(
      `UPDATE trade_order_intents
       SET status = $2, broker_response = $3::jsonb, updated_at = NOW()
       WHERE id = $1 AND status IN ('created', 'reconciliation_required')`,
      [id, status, JSON.stringify(authoritativeBrokerResponse)]
    );
    if (result.rowCount !== 1) throw new Error("Order intent missing or already resolved");
    return true;
  }

  async reservePortfolioExposure(reservation) {
    const pool = this._pool();
    if (!reservation || typeof reservation !== "object" || Array.isArray(reservation)) {
      throw new TypeError("Exposure reservation must be an object");
    }
    const { portfolioId, idempotencyKey, symbol, side, quantity, unitPrice, maxPortfolioExposure } = reservation;
    if (typeof portfolioId !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(portfolioId)) {
      throw new TypeError("A valid portfolio identifier is required");
    }
    if (typeof idempotencyKey !== "string" || !/^[A-Za-z0-9._:-]{16,128}$/.test(idempotencyKey)) {
      throw new TypeError("A valid exposure idempotency key is required");
    }
    if (typeof symbol !== "string" || !/^[A-Z0-9._-]{1,24}$/.test(symbol)) {
      throw new TypeError("Invalid exposure symbol");
    }
    if (!["BUY", "SELL"].includes(side)) throw new TypeError("Invalid exposure side");
    if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > 1000000) {
      throw new TypeError("Exposure quantity must be a positive safe integer");
    }
    const unitPriceUnits = decimalToFixedUnits(unitPrice, "Exposure unit price");
    const maxExposureUnits = decimalToFixedUnits(maxPortfolioExposure, "Portfolio exposure limit");
    const notionalUnits = unitPriceUnits * BigInt(quantity);
    if (notionalUnits <= 0n || notionalUnits >= 10n ** 24n) {
      throw new TypeError("Exposure notional is outside the supported numeric range");
    }
    const notional = fixedUnitsToDecimal(notionalUnits);

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      // Serialize reservations for this portfolio, including concurrent requests
      // arriving on different API workers. All writers must use this method.
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [portfolioId]);
      const totals = await client.query(
        "SELECT COALESCE(SUM(reserved_notional), 0)::numeric AS total FROM trade_exposure_reservations WHERE portfolio_id = $1 AND status IN ('reserved', 'consumed')",
        [portfolioId]
      );
      const currentUnits = decimalToFixedUnits(String(totals.rows[0]?.total ?? "0"), "Persisted portfolio exposure", { allowZero: true });
      if (currentUnits + notionalUnits > maxExposureUnits) {
        const error = new Error("Portfolio exposure limit would be exceeded");
        error.code = "PORTFOLIO_EXPOSURE_LIMIT";
        throw error;
      }
      const inserted = await client.query(
        `INSERT INTO trade_exposure_reservations
          (portfolio_id, idempotency_key, symbol, side, quantity, unit_price, reserved_notional, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'reserved')
         ON CONFLICT (portfolio_id, idempotency_key) DO NOTHING
         RETURNING id, portfolio_id, idempotency_key, reserved_notional, status`,
        [portfolioId, idempotencyKey, symbol, side, quantity, fixedUnitsToDecimal(unitPriceUnits), notional]
      );
      if (inserted.rowCount !== 1) {
        const error = new Error("Exposure idempotency key has already been used");
        error.code = "DUPLICATE_EXPOSURE_RESERVATION";
        throw error;
      }
      await client.query("COMMIT");
      return inserted.rows[0];
    } catch (error) {
      try { await client.query("ROLLBACK"); } catch { /* preserve original failure */ }
      throw error;
    } finally {
      client.release();
    }
  }


  async consumePortfolioExposure(portfolioId, idempotencyKey, evidence) {
    if (typeof portfolioId !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(portfolioId) ||
        typeof idempotencyKey !== "string" || !/^[A-Za-z0-9._:-]{16,128}$/.test(idempotencyKey)) {
      throw new TypeError("Valid portfolio and idempotency identifiers are required");
    }
    if (!evidence || typeof evidence !== "object" || Array.isArray(evidence)) {
      throw new TypeError("Authoritative full-fill broker evidence is required");
    }
    const timestampPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
    if (evidence.source !== "broker-api" ||
        typeof evidence.brokerOrderId !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(evidence.brokerOrderId) ||
        evidence.observedStatus !== "filled" ||
        typeof evidence.observedAt !== "string" || !timestampPattern.test(evidence.observedAt) ||
        !Number.isFinite(Date.parse(evidence.observedAt))) {
      throw new TypeError("Broker evidence does not satisfy the full-fill provenance contract");
    }
    const client = await this._pool().connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [portfolioId]);
      const selected = await client.query(
        "SELECT id, symbol, quantity, side, status, broker_evidence FROM trade_exposure_reservations WHERE portfolio_id = $1 AND idempotency_key = $2 FOR UPDATE",
        [portfolioId, idempotencyKey]
      );
      const row = selected.rows[0];
      if (!row) throw new Error("Exposure reservation not found");
      if (evidence.symbol !== row.symbol || evidence.side !== row.side || evidence.filledQuantity !== row.quantity) {
        throw new TypeError("Broker fill does not match the reserved symbol, side and full quantity");
      }
      if (row.status === "consumed") {
        const prior = row.broker_evidence;
        if (
          prior &&
          prior.source === evidence.source &&
          prior.brokerOrderId === evidence.brokerOrderId &&
          prior.symbol === evidence.symbol &&
          prior.side === evidence.side &&
          prior.filledQuantity === evidence.filledQuantity &&
          prior.observedStatus === evidence.observedStatus &&
          prior.observedAt === evidence.observedAt
        ) {
          await client.query("COMMIT");
          return true;
        }
        throw new Error("Exposure reservation is already consumed with different broker evidence");
      }
      if (row.status !== "reserved") throw new Error("Only active reservations can be consumed");
      const updated = await client.query(
        "UPDATE trade_exposure_reservations SET status = 'consumed', broker_evidence = $3::jsonb, updated_at = NOW() WHERE portfolio_id = $1 AND idempotency_key = $2 AND status = 'reserved'",
        [portfolioId, idempotencyKey, JSON.stringify(evidence)]
      );
      if (updated.rowCount !== 1) throw new Error("Exposure reservation changed during consumption");
      await client.query("COMMIT");
      return true;
    } catch (error) {
      try { await client.query("ROLLBACK"); } catch { /* preserve original failure */ }
      throw error;
    } finally {
      client.release();
    }
  }

  async releasePortfolioExposure(portfolioId, idempotencyKey) {
    if (typeof portfolioId !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(portfolioId) ||
        typeof idempotencyKey !== "string" || !/^[A-Za-z0-9._:-]{16,128}$/.test(idempotencyKey)) {
      throw new TypeError("Valid portfolio and idempotency identifiers are required");
    }
    // A generic release can free risk capacity while a broker order is still
    // open or its terminal state is unknown. Until reservations are bound to
    // durable order intents and terminal broker evidence, fail closed.
    throw new Error(
      "Exposure release is disabled until order-intent linkage and terminal broker reconciliation are implemented"
    );
  }

  async close() {
    this.ready = false;
    if (this.ownsPool && this.pool) await this.pool.end();
    this.pool = null;
  }
}

export function createPostgresAdapter(options) {
  return new PostgresTradeAdapter(options);
}
