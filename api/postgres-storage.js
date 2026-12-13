import { randomUUID } from "node:crypto";
import { Pool } from "pg";

const TERMINAL_STATES = new Set(["accepted", "rejected", "reconciliation_required"]);

export class RiskLimitExceededError extends Error {
  constructor(limit) {
    super(`Durable pending-order risk limit exceeded: ${limit}`);
    this.name = "RiskLimitExceededError";
    this.code = "RISK_LIMIT_EXCEEDED";
    this.limit = limit;
  }
}

export class RiskReservationConflictError extends Error {
  constructor(message = "Risk reservation idempotency key conflicts with an existing reservation") {
    super(message);
    this.name = "RiskReservationConflictError";
    this.code = "RISK_RESERVATION_CONFLICT";
  }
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
      CREATE TABLE IF NOT EXISTS trade_risk_reservations (
        id TEXT PRIMARY KEY,
        idempotency_key TEXT NOT NULL UNIQUE,
        account_scope TEXT NOT NULL,
        instrument_key TEXT NOT NULL,
        notional NUMERIC(24, 8) NOT NULL CHECK (notional > 0),
        status TEXT NOT NULL CHECK (status IN ('held', 'released')),
        metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
        correlation_id TEXT,
        broker_order_id TEXT,
        broker_status TEXT,
        filled_quantity INTEGER NOT NULL DEFAULT 0 CHECK (filled_quantity >= 0),
        broker_observed_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      ALTER TABLE trade_risk_reservations ADD COLUMN IF NOT EXISTS correlation_id TEXT;
      ALTER TABLE trade_risk_reservations ADD COLUMN IF NOT EXISTS broker_order_id TEXT;
      ALTER TABLE trade_risk_reservations ADD COLUMN IF NOT EXISTS broker_status TEXT;
      ALTER TABLE trade_risk_reservations ADD COLUMN IF NOT EXISTS filled_quantity INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE trade_risk_reservations ADD COLUMN IF NOT EXISTS broker_observed_at TIMESTAMPTZ;
      CREATE UNIQUE INDEX IF NOT EXISTS trade_risk_reservations_correlation_id_uidx
        ON trade_risk_reservations(correlation_id) WHERE correlation_id IS NOT NULL;
      CREATE TABLE IF NOT EXISTS trade_risk_reservation_observations (
        id BIGSERIAL PRIMARY KEY,
        reservation_id TEXT NOT NULL REFERENCES trade_risk_reservations(id),
        broker_order_id TEXT NOT NULL,
        broker_status TEXT NOT NULL,
        filled_quantity INTEGER NOT NULL CHECK (filled_quantity >= 0),
        evidence JSONB NOT NULL,
        observed_at TIMESTAMPTZ NOT NULL
      );
      CREATE INDEX IF NOT EXISTS trade_risk_reservations_account_status_idx
        ON trade_risk_reservations(account_scope, status);
      CREATE INDEX IF NOT EXISTS trade_risk_reservations_instrument_status_idx
        ON trade_risk_reservations(account_scope, instrument_key, status);
      CREATE TABLE IF NOT EXISTS trade_risk_reservation_audit (
        id BIGSERIAL PRIMARY KEY,
        reservation_id TEXT NOT NULL REFERENCES trade_risk_reservations(id),
        action TEXT NOT NULL CHECK (action IN ('reserved', 'released')),
        actor TEXT NOT NULL,
        reason TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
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

  async resolveOrderIntent(id, status, evidence) {
    if (status !== "accepted" && status !== "rejected") {
      throw new TypeError("Reconciliation must resolve to accepted or rejected");
    }
    if (!evidence || typeof evidence !== "object" || Array.isArray(evidence)) {
      throw new TypeError("Broker reconciliation evidence is required");
    }
    const { broker, brokerOrderId, observedStatus, observedAt, source, symbol, quantity, side } = evidence;
    if (!["upstox", "shoonya"].includes(broker)) {
      throw new TypeError("Evidence must identify a supported broker");
    }
    if (typeof brokerOrderId !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(brokerOrderId)) {
      throw new TypeError("Evidence must include a valid broker order ID");
    }
    if (observedStatus !== status) {
      throw new TypeError("Observed broker status must match the requested resolution");
    }
    if (typeof symbol !== "string" || !/^[A-Za-z0-9._-]{1,32}$/.test(symbol) ||
        !Number.isSafeInteger(quantity) || quantity < 1 || quantity > 1000000 ||
        !["BUY", "SELL"].includes(side)) {
      throw new TypeError("Evidence must include the observed symbol, quantity and side");
    }
    if (source !== "broker-api") {
      throw new TypeError("Reconciliation evidence must originate from the broker API");
    }
    if (typeof observedAt !== "string" || !Number.isFinite(Date.parse(observedAt))) {
      throw new TypeError("Evidence must include a valid observation timestamp");
    }
    const result = await this._pool().query(
      `UPDATE trade_order_intents
       SET status = $2, broker_response = $3::jsonb, updated_at = NOW()
       WHERE id = $1 AND broker = $4 AND status IN ('created', 'reconciliation_required')
         AND order_data->>'symbol' = $5
         AND (order_data->>'qty')::integer = $6
         AND order_data->>'action' = $7`,
      [id, status, JSON.stringify(evidence), broker, symbol, quantity, side]
    );
    if (result.rowCount !== 1) throw new Error("Order intent missing, broker mismatch, or already resolved");
    return true;
  }

  async reserveRiskCapacity({
    idempotencyKey,
    accountScope,
    instrumentKey,
    notional,
    maxAccountNotional,
    maxInstrumentNotional,
    metadata = {},
    correlationId
  }) {
    const pool = this._pool();
    if (typeof idempotencyKey !== "string" || !/^[A-Za-z0-9._:-]{16,128}$/.test(idempotencyKey)) {
      throw new TypeError("A valid risk reservation idempotency key is required");
    }
    if (typeof accountScope !== "string" || !/^[A-Za-z0-9._:-]{1,64}$/.test(accountScope)) {
      throw new TypeError("Invalid risk account scope");
    }
    if (typeof instrumentKey !== "string" || !/^[A-Za-z0-9._:-]{1,64}$/.test(instrumentKey)) {
      throw new TypeError("Invalid risk instrument key");
    }
    if (!Number.isFinite(notional) || notional <= 0 ||
        !Number.isFinite(maxAccountNotional) || maxAccountNotional <= 0 ||
        !Number.isFinite(maxInstrumentNotional) || maxInstrumentNotional <= 0) {
      throw new TypeError("Notional and both durable risk limits must be positive finite numbers");
    }
    if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
      throw new TypeError("Risk reservation metadata must be an object");
    }
    if (correlationId !== undefined &&
        (typeof correlationId !== "string" || !/^[a-f0-9]{24}$/.test(correlationId))) {
      throw new TypeError("Invalid broker correlation ID");
    }

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      // Serialize reservations for an account so concurrent requests cannot
      // both pass against the same pre-insert aggregate.
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
        `trade-risk:${accountScope}`
      ]);
      const existing = await client.query(
        `SELECT id, account_scope, instrument_key, notional::text, status
         FROM trade_risk_reservations WHERE idempotency_key = $1`,
        [idempotencyKey]
      );
      if (existing.rowCount) {
        const row = existing.rows[0];
        const same = row.account_scope === accountScope &&
          row.instrument_key === instrumentKey &&
          Number(row.notional) === notional;
        if (!same || row.status !== "held") throw new RiskReservationConflictError();
        await client.query("COMMIT");
        return { id: row.id, status: row.status, idempotent: true };
      }

      const totals = await client.query(
        `SELECT
           COALESCE(SUM(notional), 0)::text AS account_total,
           COALESCE(SUM(notional) FILTER (WHERE instrument_key = $2), 0)::text AS instrument_total
         FROM trade_risk_reservations
         WHERE account_scope = $1 AND status = 'held'`,
        [accountScope, instrumentKey]
      );
      const accountTotal = Number(totals.rows[0]?.account_total ?? 0);
      const instrumentTotal = Number(totals.rows[0]?.instrument_total ?? 0);
      if (!Number.isFinite(accountTotal) || accountTotal + notional > maxAccountNotional) {
        throw new RiskLimitExceededError("account pending notional");
      }
      if (!Number.isFinite(instrumentTotal) || instrumentTotal + notional > maxInstrumentNotional) {
        throw new RiskLimitExceededError("instrument pending notional");
      }

      const id = randomUUID();
      await client.query(
        `INSERT INTO trade_risk_reservations
           (id, idempotency_key, account_scope, instrument_key, notional, status, metadata, correlation_id)
         VALUES ($1, $2, $3, $4, $5, 'held', $6::jsonb, $7)`,
        [id, idempotencyKey, accountScope, instrumentKey, notional, JSON.stringify(metadata), correlationId ?? null]
      );
      await client.query(
        `INSERT INTO trade_risk_reservation_audit(reservation_id, action, actor, reason)
         VALUES ($1, 'reserved', 'system', 'Pre-submission risk capacity reserved')`,
        [id]
      );
      await client.query("COMMIT");
      return { id, status: "held", idempotent: false };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  async getRiskReservationByCorrelationId(correlationId) {
    if (typeof correlationId !== "string" || !/^[a-f0-9]{24}$/.test(correlationId)) {
      throw new TypeError("Invalid broker correlation ID");
    }
    const result = await this._pool().query(
      `SELECT id, account_scope, instrument_key, notional::text, status, metadata,
              correlation_id, broker_order_id, broker_status, filled_quantity, broker_observed_at
       FROM trade_risk_reservations WHERE correlation_id = $1`,
      [correlationId]
    );
    return result.rows[0] ?? null;
  }

  async recordRiskBrokerObservation(correlationId, evidence) {
    if (typeof correlationId !== "string" || !/^[a-f0-9]{24}$/.test(correlationId)) {
      throw new TypeError("Invalid broker correlation ID");
    }
    if (!evidence || typeof evidence !== "object" || Array.isArray(evidence) ||
        typeof evidence.brokerOrderId !== "string" || !/^\d{1,32}$/.test(evidence.brokerOrderId) ||
        !["TRANSIT", "PENDING", "PART_TRADED", "TRADED", "REJECTED", "CANCELLED", "EXPIRED"].includes(evidence.status) ||
        !Number.isSafeInteger(evidence.filledQuantity) || evidence.filledQuantity < 0 ||
        !["dhan-order-response", "dhan-correlation-lookup"].includes(evidence.source) ||
        typeof evidence.observedAt !== "string" || !Number.isFinite(Date.parse(evidence.observedAt))) {
      throw new TypeError("Invalid Dhan broker observation");
    }
    const client = await this._pool().connect();
    try {
      await client.query("BEGIN");
      const found = await client.query(
        `SELECT id, broker_order_id, broker_status, filled_quantity, metadata
         FROM trade_risk_reservations
         WHERE correlation_id = $1 AND status = 'held' FOR UPDATE`,
        [correlationId]
      );
      if (!found.rowCount) throw new Error("Held risk reservation not found");
      const current = found.rows[0];
      const requestedQuantity = current.metadata?.quantity;
      if (!Number.isSafeInteger(requestedQuantity) || evidence.filledQuantity > requestedQuantity) {
        throw new TypeError("Observed fill quantity exceeds the reserved order quantity");
      }
      const terminal = new Set(["TRADED", "REJECTED", "CANCELLED", "EXPIRED"]);
      if (current.broker_status && terminal.has(current.broker_status) &&
          evidence.status !== current.broker_status) {
        throw new Error("Broker observation cannot regress or replace a terminal order state");
      }
      if (evidence.filledQuantity < Number(current.filled_quantity || 0)) {
        throw new Error("Broker observation cannot reduce cumulative filled quantity");
      }
      if (current.broker_order_id && current.broker_order_id !== evidence.brokerOrderId) {
        throw new Error("Broker correlation ID resolved to a different order ID");
      }
      const reservationId = current.id;
      await client.query(
        `UPDATE trade_risk_reservations
         SET broker_order_id = $2, broker_status = $3, filled_quantity = $4,
             broker_observed_at = $5::timestamptz, updated_at = NOW()
         WHERE id = $1 AND status = 'held'`,
        [reservationId, evidence.brokerOrderId, evidence.status, evidence.filledQuantity, evidence.observedAt]
      );
      await client.query(
        `INSERT INTO trade_risk_reservation_observations
           (reservation_id, broker_order_id, broker_status, filled_quantity, evidence, observed_at)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6::timestamptz)`,
        [reservationId, evidence.brokerOrderId, evidence.status, evidence.filledQuantity,
          JSON.stringify(evidence), evidence.observedAt]
      );
      await client.query("COMMIT");
      return true;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  async releaseReconciledDhanReservation(correlationId, { actor, reason } = {}) {
    if (typeof correlationId !== "string" || !/^[a-f0-9]{24}$/.test(correlationId)) {
      throw new TypeError("Invalid broker correlation ID");
    }
    if (typeof actor !== "string" || !/^[A-Za-z0-9._:-]{1,64}$/.test(actor) ||
        typeof reason !== "string" || reason.trim().length < 8 || reason.length > 500) {
      throw new TypeError("A valid operator identity and an 8-500 character release reason are required");
    }
    const client = await this._pool().connect();
    try {
      await client.query("BEGIN");
      const found = await client.query(
        `SELECT id, account_scope, broker_status, filled_quantity, broker_observed_at,
                (SELECT evidence->>'source'
                 FROM trade_risk_reservation_observations
                 WHERE reservation_id = trade_risk_reservations.id
                 ORDER BY observed_at DESC, id DESC LIMIT 1) AS broker_observation_source
         FROM trade_risk_reservations
         WHERE correlation_id = $1 AND status = 'held' FOR UPDATE`,
        [correlationId]
      );
      if (!found.rowCount) throw new Error("Held Dhan reservation not found");
      const reservation = found.rows[0];
      const observedAt = Date.parse(reservation.broker_observed_at);
      if (!["REJECTED", "CANCELLED", "EXPIRED"].includes(reservation.broker_status) ||
          reservation.broker_observation_source !== "dhan-correlation-lookup" ||
          Number(reservation.filled_quantity) !== 0 ||
          !Number.isFinite(observedAt) || observedAt > Date.now() + 30_000 ||
          Date.now() - observedAt > 5 * 60_000) {
        throw new Error("Only recently reconciled rejected, cancelled or expired orders with zero fills may release reserved capacity");
      }
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
        `trade-risk:${reservation.account_scope}`
      ]);
      await client.query(
        "UPDATE trade_risk_reservations SET status = 'released', updated_at = NOW() WHERE id = $1 AND status = 'held'",
        [reservation.id]
      );
      await client.query(
        `INSERT INTO trade_risk_reservation_audit(reservation_id, action, actor, reason)
         VALUES ($1, 'released', $2, $3)`,
        [reservation.id, actor, reason.trim()]
      );
      await client.query("COMMIT");
      return true;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  async releaseRiskReservation(id, { actor, reason } = {}) {
    if (typeof id !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(id)) {
      throw new TypeError("Invalid risk reservation ID");
    }
    if (typeof actor !== "string" || !/^[A-Za-z0-9._:-]{1,64}$/.test(actor) ||
        typeof reason !== "string" || reason.trim().length < 8 || reason.length > 500) {
      throw new TypeError("A valid actor and an 8-500 character release reason are required");
    }
    const client = await this._pool().connect();
    try {
      await client.query("BEGIN");
      const lookup = await client.query(
        "SELECT account_scope, metadata FROM trade_risk_reservations WHERE id = $1",
        [id]
      );
      if (!lookup.rowCount) throw new Error("Risk reservation not found");
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
        `trade-risk:${lookup.rows[0].account_scope}`
      ]);
      const locked = await client.query(
        "SELECT status, metadata FROM trade_risk_reservations WHERE id = $1 FOR UPDATE",
        [id]
      );
      if (!locked.rowCount || locked.rows[0].status !== "held") {
        throw new RiskReservationConflictError("Risk reservation is missing or no longer held");
      }
      // Dhan reservations can only be released by the broker-evidence path.
      // A generic operator release must never bypass terminal-state, zero-fill,
      // freshness, and correlation checks enforced by releaseReconciledDhanReservation.
      if (locked.rows[0].metadata?.broker === "dhan") {
        throw new RiskReservationConflictError(
          "Dhan reservations require recent broker reconciliation before release"
        );
      }
      await client.query(
        "UPDATE trade_risk_reservations SET status = 'released', updated_at = NOW() WHERE id = $1 AND status = 'held' AND COALESCE(metadata->>'broker', '') <> 'dhan'",
        [id]
      );
      await client.query(
        `INSERT INTO trade_risk_reservation_audit(reservation_id, action, actor, reason)
         VALUES ($1, 'released', $2, $3)`,
        [id, actor, reason.trim()]
      );
      await client.query("COMMIT");
      return true;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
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
