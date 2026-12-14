import { randomUUID } from "node:crypto";
import { Pool } from "pg";

const TERMINAL_STATES = new Set(["accepted", "rejected", "reconciliation_required"]);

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
    if (!TERMINAL_STATES.has(status)) throw new TypeError("Invalid order intent terminal state");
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
    const timestampPattern = /^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d{1,9})?(?:Z|[+-]\\d{2}:\\d{2})$/;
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

  async close() {
    this.ready = false;
    if (this.ownsPool && this.pool) await this.pool.end();
    this.pool = null;
  }
}

export function createPostgresAdapter(options) {
  return new PostgresTradeAdapter(options);
}
