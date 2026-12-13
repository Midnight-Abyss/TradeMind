import test from "node:test";
import assert from "node:assert/strict";
import { PostgresTradeAdapter } from "../postgres-storage.js";

const correlationId = "0123456789abcdef01234567";

test("Dhan reservation lookup returns the persisted correlation binding", async () => {
  const pool = {
    async query(sql, params = []) {
      if (sql.includes("SELECT id, account_scope, instrument_key")) {
        assert.equal(params[0], correlationId);
        return { rowCount: 1, rows: [{
          id: "reservation-1", account_scope: "dhan-primary",
          instrument_key: "NSE:2885", notional: "200",
          status: "held", correlation_id: correlationId,
          metadata: { exchange: "NSE", symbolToken: "2885", side: "BUY", quantity: 2 }
        }] };
      }
      return { rowCount: 0, rows: [] };
    }
  };
  const adapter = new PostgresTradeAdapter({ pool });
  await adapter.init();
  const reservation = await adapter.getRiskReservationByCorrelationId(correlationId);
  assert.equal(reservation.id, "reservation-1");
  assert.equal(reservation.metadata.symbolToken, "2885");
  await assert.rejects(adapter.getRiskReservationByCorrelationId("../bad"), TypeError);
});

test("Dhan broker observations are persisted transactionally without releasing reserved capacity", async () => {
  const statements = [];
  const pool = {
    async query() { return { rowCount: 0, rows: [] }; },
    async connect() {
      return {
        async query(sql, params = []) {
          statements.push({ sql, params });
          if (["BEGIN", "COMMIT", "ROLLBACK"].includes(sql)) return { rowCount: 0, rows: [] };
          if (sql.includes("SELECT id, broker_order_id")) {
            assert.equal(params[0], correlationId);
            return { rowCount: 1, rows: [{
              id: "reservation-1", broker_order_id: null, broker_status: null,
              filled_quantity: 0, metadata: { quantity: 2 }
            }] };
          }
          if (sql.includes("UPDATE trade_risk_reservations")) return { rowCount: 1, rows: [] };
          if (sql.includes("INSERT INTO trade_risk_reservation_observations")) return { rowCount: 1, rows: [] };
          throw new Error("Unexpected SQL: " + sql);
        },
        release() {}
      };
    }
  };
  const adapter = new PostgresTradeAdapter({ pool });
  await adapter.init();
  const evidence = {
    brokerOrderId: "123456789",
    status: "PART_TRADED",
    filledQuantity: 1,
    observedAt: "2026-12-14T10:00:00.000Z",
    source: "dhan-correlation-lookup"
  };
  assert.equal(await adapter.recordRiskBrokerObservation(correlationId, evidence), true);
  assert.ok(statements.some(item => item.sql.includes("INSERT INTO trade_risk_reservation_observations")));
  assert.ok(statements.some(item => item.sql.includes("SET broker_order_id")));
  assert.equal(statements.at(-1).sql, "COMMIT");
});

test("Dhan observations reject unknown status, invalid order IDs and impossible fill quantities", async () => {
  const adapter = new PostgresTradeAdapter({ pool: { query: async () => ({ rowCount: 0, rows: [] }) } });
  await adapter.init();
  const base = {
    brokerOrderId: "123456789", status: "PENDING", filledQuantity: 0,
    observedAt: "2026-12-14T10:00:00.000Z", source: "dhan-correlation-lookup"
  };
  for (const evidence of [
    { ...base, brokerOrderId: "bad-id" },
    { ...base, status: "UNKNOWN" },
    { ...base, filledQuantity: -1 },
    { ...base, filledQuantity: 1.5 },
    { ...base, observedAt: "not-a-date" },
    { ...base, source: "operator-assertion" }
  ]) {
    await assert.rejects(adapter.recordRiskBrokerObservation(correlationId, evidence), TypeError);
  }
});

test("Dhan observation storage rejects fill regression, terminal-state regression and order-ID changes", async () => {
  let current = {
    id: "reservation-1", broker_order_id: "123456789",
    broker_status: "PART_TRADED", filled_quantity: 1,
    metadata: { quantity: 2 }
  };
  const pool = {
    async query() { return { rowCount: 0, rows: [] }; },
    async connect() {
      return {
        async query(sql) {
          if (["BEGIN", "COMMIT", "ROLLBACK"].includes(sql)) return { rowCount: 0, rows: [] };
          if (sql.includes("SELECT id, broker_order_id")) return { rowCount: 1, rows: [current] };
          if (sql.includes("UPDATE trade_risk_reservations")) return { rowCount: 1, rows: [] };
          if (sql.includes("INSERT INTO trade_risk_reservation_observations")) return { rowCount: 1, rows: [] };
          throw new Error("Unexpected SQL: " + sql);
        },
        release() {}
      };
    }
  };
  const adapter = new PostgresTradeAdapter({ pool });
  await adapter.init();
  const base = {
    brokerOrderId: "123456789", status: "PART_TRADED", filledQuantity: 1,
    observedAt: "2026-12-14T10:00:00.000Z", source: "dhan-correlation-lookup"
  };
  await assert.rejects(adapter.recordRiskBrokerObservation(correlationId, {
    ...base, filledQuantity: 0
  }), /cannot reduce cumulative filled quantity/);
  await assert.rejects(adapter.recordRiskBrokerObservation(correlationId, {
    ...base, brokerOrderId: "987654321"
  }), /different order ID/);
  current = { ...current, broker_status: "CANCELLED" };
  await assert.rejects(adapter.recordRiskBrokerObservation(correlationId, {
    ...base, status: "PENDING"
  }), /terminal order state/);
});

test("Dhan reservation release requires broker-terminal zero-fill evidence and is audited", async () => {
  const statements = [];
  let brokerStatus = "PENDING";
  let filledQuantity = 0;
  let observationSource = "dhan-correlation-lookup";
  const pool = {
    async query() { return { rowCount: 0, rows: [] }; },
    async connect() {
      return {
        async query(sql, params = []) {
          statements.push({ sql, params });
          if (["BEGIN", "COMMIT", "ROLLBACK"].includes(sql) ||
              sql.includes("pg_advisory_xact_lock") ||
              sql.includes("UPDATE trade_risk_reservations")) return { rowCount: 1, rows: [] };
          if (sql.includes("SELECT id, account_scope, broker_status")) {
            return { rowCount: 1, rows: [{
              id: "reservation-1", account_scope: "dhan-primary",
              broker_status: brokerStatus, filled_quantity: filledQuantity,
              broker_observed_at: new Date().toISOString(),
              broker_observation_source: observationSource
            }] };
          }
          if (sql.includes("INSERT INTO trade_risk_reservation_audit")) return { rowCount: 1, rows: [] };
          throw new Error("Unexpected SQL: " + sql);
        },
        release() {}
      };
    }
  };
  const adapter = new PostgresTradeAdapter({ pool });
  await adapter.init();
  await assert.rejects(adapter.releaseReconciledDhanReservation(correlationId, {
    actor: "risk-operator-1", reason: "Manual release after verified terminal state"
  }), /recently reconciled/);
  brokerStatus = "CANCELLED";
  filledQuantity = 1;
  await assert.rejects(adapter.releaseReconciledDhanReservation(correlationId, {
    actor: "risk-operator-1", reason: "Manual release after verified terminal state"
  }), /recently reconciled/);
  filledQuantity = 0;
  observationSource = "dhan-order-response";
  await assert.rejects(adapter.releaseReconciledDhanReservation(correlationId, {
    actor: "risk-operator-1", reason: "Manual release after verified terminal state"
  }), /recently reconciled/);
  observationSource = "dhan-correlation-lookup";
  assert.equal(await adapter.releaseReconciledDhanReservation(correlationId, {
    actor: "risk-operator-1", reason: "Broker confirms cancellation with no executed quantity"
  }), true);
  assert.ok(statements.some(item => item.sql.includes("INSERT INTO trade_risk_reservation_audit") &&
    item.params[1] === "risk-operator-1"));
  assert.equal(statements.at(-1).sql, "COMMIT");
});
