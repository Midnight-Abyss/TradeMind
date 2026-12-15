import test from "node:test";
import assert from "node:assert/strict";
import { DuplicateOrderIntentError, PostgresTradeAdapter } from "../postgres-storage.js";

test("PostgreSQL adapter creates durable order intents with unique idempotency keys", async () => {
  const keys = new Set();
  const pool = {
    async query(sql, params = []) {
      if (sql.includes("INSERT INTO trade_order_intents")) {
        if (keys.has(params[1])) return { rowCount: 0, rows: [] };
        keys.add(params[1]);
        return { rowCount: 1, rows: [{ id: params[0] }] };
      }
      if (sql.includes("UPDATE trade_order_intents")) return { rowCount: 1, rows: [] };
      return { rowCount: 0, rows: [] };
    }
  };
  const adapter = new PostgresTradeAdapter({ pool });
  await adapter.init();
  const intent = { idempotencyKey: "request-key-123456", broker: "upstox", order: { symbol: "TEST", action: "BUY", qty: 1, orderType: "MARKET", price: null } };
  const id = await adapter.createOrderIntent(intent);
  assert.equal(typeof id, "string");
  await assert.rejects(adapter.createOrderIntent(intent), DuplicateOrderIntentError);
  assert.equal(await adapter.updateOrderIntent(id, "reconciliation_required", { success: false }), true);
});

test("PostgreSQL adapter refuses operations before initialization", async () => {
  const adapter = new PostgresTradeAdapter({ pool: { query: async () => ({ rowCount: 0, rows: [] }) } });
  await assert.rejects(adapter.getPortfolio(), /not initialized/);
});


test("PostgreSQL adapter permits explicit reconciliation of ambiguous order intents", async () => {
  const statements = [];
  const pool = {
    async query(sql, params = []) {
      statements.push({ sql, params });
      if (sql.includes("UPDATE trade_order_intents")) return { rowCount: 1, rows: [] };
      if (sql.includes("SELECT id, idempotency_key")) {
        return { rowCount: 1, rows: [{
          id: params[0], status: "reconciliation_required", broker: "upstox",
          order_data: { symbol: "TEST", action: "BUY", qty: 1, orderType: "LIMIT", price: 100 }
        }] };
      }
      return { rowCount: 0, rows: [] };
    }
  };
  const adapter = new PostgresTradeAdapter({ pool });
  await adapter.init();
  await assert.rejects(
    adapter.resolveOrderIntent("intent-1", "created", { brokerOrderId: "b-1" }),
    /accepted or rejected/
  );
  await assert.rejects(
    adapter.resolveOrderIntent("intent-1", "accepted", null),
    /Authoritative broker reconciliation evidence/
  );
  await assert.rejects(
    adapter.resolveOrderIntent("intent-1", "accepted", {}),
    /Authoritative broker reconciliation evidence/
  );
  const evidence = {
    broker: "upstox",
    brokerOrderId: "b-1",
    symbol: "TEST",
    quantity: 1,
    side: "BUY",
    observedStatus: "accepted",
    observedAt: "2026-12-14T10:00:00Z",
    source: "broker-api"
  };
  assert.equal(await adapter.resolveOrderIntent("intent-1", "accepted", evidence), true);
  assert.match(statements.at(-1).sql, /status IN \('created', 'reconciliation_required'\)/);
  assert.equal(statements.at(-1).params[1], "accepted");
});



test("PostgreSQL adapter rejects broker evidence that does not bind to the persisted intent", async () => {
  const pool = {
    async query(sql, params = []) {
      if (sql.includes("CREATE TABLE")) return { rowCount: 0, rows: [] };
      if (sql.includes("SELECT id, idempotency_key")) return {
        rowCount: 1,
        rows: [{
          id: params[0], status: "created", broker: "upstox",
          order_data: { symbol: "TEST", action: "BUY", qty: 2, orderType: "LIMIT", price: 50 }
        }]
      };
      if (sql.includes("UPDATE trade_order_intents")) return { rowCount: 1, rows: [] };
      return { rowCount: 0, rows: [] };
    }
  };
  const adapter = new PostgresTradeAdapter({ pool });
  await adapter.init();
  const base = {
    broker: "upstox", brokerOrderId: "broker-1", symbol: "TEST",
    quantity: 2, side: "BUY", observedStatus: "accepted",
    observedAt: "2026-12-14T10:00:00Z", source: "broker-api"
  };
  const invalid = [
    { ...base, broker: "shoonya" },
    { ...base, symbol: "OTHER" },
    { ...base, quantity: 1 },
    { ...base, side: "SELL" },
    { ...base, observedStatus: "rejected" },
    { ...base, source: "operator-note" },
    { ...base, observedAt: "2026-12-14T10:00:00" }
  ];
  for (const evidence of invalid) {
    await assert.rejects(
      adapter.resolveOrderIntent("intent-1", "accepted", evidence),
      /does not match the persisted order intent/
    );
  }
});

test("PostgreSQL adapter rejects malformed order intents before persistence", async () => {
  const pool = {
    async query(sql) {
      if (sql.includes("CREATE TABLE")) return { rowCount: 0, rows: [] };
      throw new Error("invalid intent reached database");
    }
  };
  const adapter = new PostgresTradeAdapter({ pool });
  await adapter.init();
  const valid = {
    idempotencyKey: "request-key-123456",
    broker: "upstox",
    order: { symbol: "TEST", action: "BUY", qty: 1, orderType: "MARKET", price: null }
  };
  const invalid = [
    null,
    { ...valid, idempotencyKey: "short" },
    { ...valid, broker: "unknown" },
    { ...valid, order: { ...valid.order, symbol: "bad symbol" } },
    { ...valid, order: { ...valid.order, action: "HOLD" } },
    { ...valid, order: { ...valid.order, qty: true } },
    { ...valid, order: { ...valid.order, qty: 101 } },
    { ...valid, order: { ...valid.order, orderType: "STOP" } },
    { ...valid, order: { ...valid.order, orderType: "LIMIT", price: Infinity } },
    { ...valid, order: { ...valid.order, orderType: "MARKET", price: 100 } }
  ];
  for (const intent of invalid) {
    await assert.rejects(adapter.createOrderIntent(intent), TypeError);
  }
});


test("portfolio exposure reservation is transactional, idempotent and bounded", async () => {
  const reservations = new Map();
  const calls = [];
  let released = false;
  const client = {
    async query(sql, params = []) {
      calls.push(sql.trim().split(/\\s+/).slice(0, 4).join(" "));
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") return { rowCount: 0, rows: [] };
      if (sql.includes("pg_advisory_xact_lock")) return { rowCount: 1, rows: [] };
      if (sql.includes("COALESCE(SUM(reserved_notional)")) {
        const total = [...reservations.values()].filter(x => x.status === "reserved").reduce((sum, x) => sum + x.notional, 0);
        return { rowCount: 1, rows: [{ total: String(total) }] };
      }
      if (sql.includes("INSERT INTO trade_exposure_reservations")) {
        const key = `${params[0]}:${params[1]}`;
        if (reservations.has(key)) return { rowCount: 0, rows: [] };
        const row = { id: reservations.size + 1, portfolio_id: params[0], idempotency_key: params[1], reserved_notional: String(params[6]), status: "reserved", notional: Number(params[6]) };
        reservations.set(key, row);
        return { rowCount: 1, rows: [row] };
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    },
    release() { released = true; }
  };
  const pool = {
    async query(sql) {
      if (sql.includes("CREATE TABLE")) return { rowCount: 0, rows: [] };
      throw new Error("Unexpected pool query");
    },
    async connect() { return client; }
  };
  const adapter = new PostgresTradeAdapter({ pool });
  await adapter.init();
  const base = {
    portfolioId: "portfolio-01",
    idempotencyKey: "exposure-request-0001",
    symbol: "TEST",
    side: "BUY",
    quantity: 2,
    unitPrice: 100,
    maxPortfolioExposure: 500
  };
  const created = await adapter.reservePortfolioExposure(base);
  assert.equal(created.status, "reserved");
  assert.equal(Number(created.reserved_notional), 200);
  await assert.rejects(
    adapter.reservePortfolioExposure(base),
    error => error.code === "DUPLICATE_EXPOSURE_RESERVATION"
  );
  await assert.rejects(
    adapter.reservePortfolioExposure({ ...base, idempotencyKey: "exposure-request-0002", quantity: 4 }),
    error => error.code === "PORTFOLIO_EXPOSURE_LIMIT"
  );
  assert.ok(calls.some(statement => statement.startsWith("SELECT pg_advisory_xact_lock")));
  assert.ok(calls.includes("ROLLBACK"));
  assert.equal(released, true);
});


test("consumed position exposure remains included in the portfolio cap", async () => {
  const statements = [];
  const client = {
    async query(sql, params = []) {
      statements.push(sql);
      if (sql === "BEGIN" || sql === "ROLLBACK" || sql === "COMMIT") return { rowCount: 0, rows: [] };
      if (sql.includes("pg_advisory_xact_lock")) return { rowCount: 1, rows: [] };
      if (sql.includes("COALESCE(SUM(reserved_notional)")) {
        return { rowCount: 1, rows: [{ total: "100" }] };
      }
      throw new Error("Consumed exposure should block before inserting a new reservation");
    },
    release() {}
  };
  const adapter = new PostgresTradeAdapter({
    pool: { async query() { return { rowCount: 0, rows: [] }; }, async connect() { return client; } }
  });
  await adapter.init();

  await assert.rejects(
    adapter.reservePortfolioExposure({
      portfolioId: "portfolio-consumed",
      idempotencyKey: "consumed-exposure-request-01",
      symbol: "TEST",
      side: "BUY",
      quantity: 2,
      unitPrice: 100,
      maxPortfolioExposure: 250
    }),
    error => error.code === "PORTFOLIO_EXPOSURE_LIMIT"
  );
  assert.ok(statements.some(sql => sql.includes("status IN ('reserved', 'consumed')")));
});

test("portfolio exposure reservation validates scope, amount and release identifiers", async () => {
  const client = { async query() { return { rowCount: 0, rows: [{ total: "0" }] }; }, release() {} };
  const pool = { async query() { return { rowCount: 0, rows: [] }; }, async connect() { return client; } };
  const adapter = new PostgresTradeAdapter({ pool });
  await adapter.init();
  await assert.rejects(adapter.reservePortfolioExposure({}), TypeError);
  await assert.rejects(
    adapter.reservePortfolioExposure({
      portfolioId: "p", idempotencyKey: "exposure-request-0003",
      symbol: "TEST", side: "BUY", quantity: 1, unitPrice: 10, maxPortfolioExposure: Infinity
    }),
    TypeError
  );
  await assert.rejects(adapter.releasePortfolioExposure("portfolio-01", "short"), TypeError);
});


test("portfolio exposure cannot be released without order-bound terminal broker evidence", async () => {
  const statements = [];
  const pool = {
    async query(sql) {
      if (sql.includes("CREATE TABLE")) return { rowCount: 0, rows: [] };
      statements.push(sql);
      return { rowCount: 1, rows: [] };
    }
  };
  const adapter = new PostgresTradeAdapter({ pool });
  await adapter.init();

  await assert.rejects(
    adapter.releasePortfolioExposure("portfolio-01", "exposure-request-0006"),
    /order-intent linkage and terminal broker reconciliation/
  );
  assert.equal(statements.length, 0, "no reservation update may occur without terminal evidence");
});


test("portfolio exposure arithmetic uses exact eight-place decimal values", async () => {
  const stored = [];
  const client = {
    async query(sql, params = []) {
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") return { rowCount: 0, rows: [] };
      if (sql.includes("pg_advisory_xact_lock")) return { rowCount: 1, rows: [] };
      if (sql.includes("COALESCE(SUM(reserved_notional)")) return { rowCount: 1, rows: [{ total: "0.00000000" }] };
      if (sql.includes("INSERT INTO trade_exposure_reservations")) {
        stored.push(params);
        return { rowCount: 1, rows: [{ reserved_notional: params[6], status: "reserved" }] };
      }
      throw new Error("Unexpected SQL");
    },
    release() {}
  };
  const adapter = new PostgresTradeAdapter({ pool: { async query() { return { rowCount: 0, rows: [] }; }, async connect() { return client; } } });
  await adapter.init();
  await adapter.reservePortfolioExposure({
    portfolioId: "portfolio-02", idempotencyKey: "exposure-request-0004",
    symbol: "TEST", side: "BUY", quantity: 3, unitPrice: "0.00000001",
    maxPortfolioExposure: "0.00000003"
  });
  assert.equal(stored[0][5], "0.00000001");
  assert.equal(stored[0][6], "0.00000003");
  await assert.rejects(
    adapter.reservePortfolioExposure({
      portfolioId: "portfolio-02", idempotencyKey: "exposure-request-0005",
      symbol: "TEST", side: "BUY", quantity: 1, unitPrice: "0.000000001",
      maxPortfolioExposure: "1"
    }),
    TypeError
  );
});


test("portfolio exposure is consumed only by matching authoritative full-fill evidence", async () => {
  const row = { id: 1, symbol: "TEST", quantity: 2, side: "BUY", status: "reserved", broker_evidence: null };
  const statements = [];
  const client = {
    async query(sql, params = []) {
      statements.push(sql);
      if (["BEGIN", "COMMIT", "ROLLBACK"].includes(sql)) return { rowCount: 0, rows: [] };
      if (sql.includes("pg_advisory_xact_lock")) return { rowCount: 1, rows: [] };
      if (sql.includes("SELECT id, symbol, quantity")) return { rowCount: 1, rows: [{ ...row }] };
      if (sql.includes("UPDATE trade_exposure_reservations")) {
        row.status = "consumed"; row.broker_evidence = JSON.parse(params[2]);
        return { rowCount: 1, rows: [] };
      }
      throw new Error("Unexpected SQL");
    },
    release() {}
  };
  const adapter = new PostgresTradeAdapter({ pool: {
    async query() { return { rowCount: 0, rows: [] }; },
    async connect() { return client; }
  } });
  await adapter.init();
  const evidence = {
    source: "broker-api", brokerOrderId: "broker-order-123",
    symbol: "TEST", side: "BUY", filledQuantity: 2,
    observedStatus: "filled", observedAt: "2026-12-14T10:00:00Z"
  };
  await assert.rejects(
    adapter.consumePortfolioExposure("portfolio-01", "exposure-request-0001", { ...evidence, filledQuantity: 1 }),
    /does not match/
  );
  assert.equal(row.status, "reserved");
  assert.equal(await adapter.consumePortfolioExposure("portfolio-01", "exposure-request-0001", evidence), true);
  assert.equal(row.status, "consumed");
  assert.equal(await adapter.consumePortfolioExposure("portfolio-01", "exposure-request-0001", evidence), true);
  await assert.rejects(
    adapter.consumePortfolioExposure("portfolio-01", "exposure-request-0001", { ...evidence, symbol: "OTHER" }),
    /does not match/
  );
  await assert.rejects(
    adapter.consumePortfolioExposure("portfolio-01", "exposure-request-0001", { ...evidence, filledQuantity: 1 }),
    /does not match/
  );
  await assert.rejects(
    adapter.consumePortfolioExposure("portfolio-01", "exposure-request-0001", { ...evidence, observedAt: "2026-12-14T10:00:01Z" }),
    /different broker evidence/
  );
  assert.ok(statements.some(sql => sql.includes("FOR UPDATE")));
  assert.ok(statements.some(sql => sql.includes("SET status = 'consumed'")));
});



test("generic order-intent updates cannot bypass evidence-bound terminal resolution", async () => {
  const statements = [];
  const pool = {
    async query(sql, params = []) {
      statements.push({ sql, params });
      if (sql.includes("UPDATE trade_order_intents")) return { rowCount: 1, rows: [] };
      return { rowCount: 0, rows: [] };
    }
  };
  const adapter = new PostgresTradeAdapter({ pool });
  await adapter.init();

  await assert.rejects(
    adapter.updateOrderIntent("intent-1", "accepted", { source: "operator-note" }),
    /Only reconciliation_required/
  );
  await assert.rejects(
    adapter.updateOrderIntent("intent-1", "rejected", { arbitrary: true }),
    /Only reconciliation_required/
  );
  assert.equal(statements.some(item => item.sql.includes("UPDATE trade_order_intents")), false);

  assert.equal(await adapter.updateOrderIntent("intent-1", "reconciliation_required", {
    reason: "broker response is pending"
  }), true);
  assert.equal(statements.filter(item => item.sql.includes("UPDATE trade_order_intents")).length, 1);
});
