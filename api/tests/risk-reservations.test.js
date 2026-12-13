import test from "node:test";
import assert from "node:assert/strict";
import {
  PostgresTradeAdapter,
  RiskLimitExceededError,
  RiskReservationConflictError
} from "../postgres-storage.js";

function createPool() {
  const reservations = new Map();
  const byKey = new Map();
  const audit = [];
  const statements = [];
  const pool = {
    reservations, byKey, audit, statements,
    async query() { return { rowCount: 0, rows: [] }; },
    async connect() {
      return {
        async query(sql, params = []) {
          statements.push({ sql, params });
          if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK" ||
              sql.includes("pg_advisory_xact_lock")) return { rowCount: 0, rows: [] };
          if (sql.includes("FROM trade_risk_reservations WHERE idempotency_key")) {
            const id = byKey.get(params[0]);
            const row = id ? reservations.get(id) : null;
            return { rowCount: row ? 1 : 0, rows: row ? [{
              id: row.id, account_scope: row.account_scope, instrument_key: row.instrument_key,
              notional: String(row.notional), status: row.status
            }] : [] };
          }
          if (sql.includes("COALESCE(SUM(notional)")) {
            const rows = [...reservations.values()].filter(row =>
              row.account_scope === params[0] && row.status === "held"
            );
            return { rowCount: 1, rows: [{
              account_total: String(rows.reduce((sum, row) => sum + row.notional, 0)),
              instrument_total: String(rows.filter(row => row.instrument_key === params[1])
                .reduce((sum, row) => sum + row.notional, 0))
            }] };
          }
          if (sql.includes("INSERT INTO trade_risk_reservations")) {
            const [id, key, account, instrument, notional, metadata] = params;
            const row = { id, account_scope: account, instrument_key: instrument,
              notional, metadata: JSON.parse(metadata), status: "held" };
            reservations.set(id, row);
            byKey.set(key, id);
            return { rowCount: 1, rows: [] };
          }
          if (sql.includes("INSERT INTO trade_risk_reservation_audit")) {
            audit.push({ reservation_id: params[0], action: sql.includes("'released'") ? "released" : "reserved",
              actor: params[1] ?? "system", reason: params[2] ?? "Pre-submission risk capacity reserved" });
            return { rowCount: 1, rows: [] };
          }
          if (sql.includes("SELECT account_scope, metadata FROM trade_risk_reservations")) {
            const row = reservations.get(params[0]);
            return { rowCount: row ? 1 : 0, rows: row ? [{ account_scope: row.account_scope, metadata: row.metadata }] : [] };
          }
          if (sql.includes("SELECT status, metadata FROM trade_risk_reservations")) {
            const row = reservations.get(params[0]);
            return { rowCount: row ? 1 : 0, rows: row ? [{ status: row.status, metadata: row.metadata }] : [] };
          }
          if (sql.includes("UPDATE trade_risk_reservations SET status = 'released'")) {
            const row = reservations.get(params[0]);
            if (row?.status === "held") row.status = "released";
            return { rowCount: row?.status === "released" ? 1 : 0, rows: [] };
          }
          throw new Error("Unexpected SQL in risk reservation test: " + sql);
        },
        release() {}
      };
    }
  };
  return pool;
}

const limits = {
  accountScope: "dhan-primary",
  instrumentKey: "NSE:2885",
  notional: 1000,
  maxAccountNotional: 5000,
  maxInstrumentNotional: 2500
};

test("durable risk reservation persists under an account-scoped transaction lock", async () => {
  const pool = createPool();
  const adapter = new PostgresTradeAdapter({ pool });
  await adapter.init();
  const result = await adapter.reserveRiskCapacity({
    ...limits, idempotencyKey: "risk-reservation-0001",
    metadata: { broker: "dhan", exchange: "NSE" }
  });
  assert.equal(result.status, "held");
  assert.equal(result.idempotent, false);
  assert.equal(pool.reservations.size, 1);
  assert.ok(pool.statements.some(item => item.sql.includes("pg_advisory_xact_lock")));
  assert.ok(pool.audit.some(item => item.action === "reserved"));
});

test("repeated reservation keys are idempotent only for the same active reservation", async () => {
  const pool = createPool();
  const adapter = new PostgresTradeAdapter({ pool });
  await adapter.init();
  const first = await adapter.reserveRiskCapacity({
    ...limits, idempotencyKey: "risk-reservation-0002"
  });
  const retry = await adapter.reserveRiskCapacity({
    ...limits, idempotencyKey: "risk-reservation-0002"
  });
  assert.equal(retry.id, first.id);
  assert.equal(retry.idempotent, true);
  await assert.rejects(adapter.reserveRiskCapacity({
    ...limits, notional: 1200, idempotencyKey: "risk-reservation-0002"
  }), RiskReservationConflictError);
});

test("account and instrument pending-notional limits reject excess reservations", async () => {
  const pool = createPool();
  const adapter = new PostgresTradeAdapter({ pool });
  await adapter.init();
  await adapter.reserveRiskCapacity({
    ...limits, idempotencyKey: "risk-reservation-0003"
  });
  await assert.rejects(adapter.reserveRiskCapacity({
    ...limits, notional: 1600, idempotencyKey: "risk-reservation-0004"
  }), (error) => error instanceof RiskLimitExceededError && error.limit === "instrument pending notional");
  await assert.rejects(adapter.reserveRiskCapacity({
    ...limits, instrumentKey: "NSE:11536", notional: 4100,
    idempotencyKey: "risk-reservation-0005"
  }), (error) => error instanceof RiskLimitExceededError && error.limit === "account pending notional");
});

test("reservation release requires an attributable reason and cannot release twice", async () => {
  const pool = createPool();
  const adapter = new PostgresTradeAdapter({ pool });
  await adapter.init();
  const reservation = await adapter.reserveRiskCapacity({
    ...limits, idempotencyKey: "risk-reservation-0006"
  });
  await assert.rejects(adapter.releaseRiskReservation(reservation.id, {
    actor: "operator", reason: "no"
  }), TypeError);
  assert.equal(await adapter.releaseRiskReservation(reservation.id, {
    actor: "operator-1", reason: "Broker confirmed the request was never submitted"
  }), true);
  await assert.rejects(adapter.releaseRiskReservation(reservation.id, {
    actor: "operator-1", reason: "Second release attempt"
  }), RiskReservationConflictError);
  assert.equal(pool.reservations.get(reservation.id).status, "released");
  assert.ok(pool.audit.some(item => item.action === "released" && item.actor === "operator-1"));
});

test("risk reservations reject malformed scope, identifiers, notional and limits", async () => {
  const adapter = new PostgresTradeAdapter({ pool: createPool() });
  await adapter.init();
  const invalid = [
    { ...limits, idempotencyKey: "short" },
    { ...limits, idempotencyKey: "risk-reservation-0007", accountScope: "*" },
    { ...limits, idempotencyKey: "risk-reservation-0008", instrumentKey: "bad instrument" },
    { ...limits, idempotencyKey: "risk-reservation-0009", notional: Infinity },
    { ...limits, idempotencyKey: "risk-reservation-0010", maxAccountNotional: 0 }
  ];
  for (const value of invalid) {
    await assert.rejects(adapter.reserveRiskCapacity(value), TypeError);
  }
});


test("generic operator release cannot bypass Dhan broker reconciliation", async () => {
  const pool = createPool();
  const adapter = new PostgresTradeAdapter({ pool });
  await adapter.init();
  const reservation = await adapter.reserveRiskCapacity({
    ...limits,
    idempotencyKey: "risk-reservation-dhan-01",
    metadata: { broker: "dhan", quantity: 1 }
  });
  await assert.rejects(
    adapter.releaseRiskReservation(reservation.id, {
      actor: "operator-1",
      reason: "Operator requests release without broker evidence"
    }),
    (error) => error instanceof RiskReservationConflictError &&
      /broker reconciliation/.test(error.message)
  );
  assert.equal(pool.reservations.get(reservation.id).status, "held");
  assert.equal(pool.audit.filter(item => item.action === "released").length, 0);
});
