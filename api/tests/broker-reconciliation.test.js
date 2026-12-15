import test from "node:test";
import assert from "node:assert/strict";
import {
  BrokerReconciliationError,
  UpstoxOrderReconciliationClient,
  ShoonyaOrderReconciliationClient,
  reconcileOrderIntent
} from "../broker-reconciliation.js";

function jsonResponse(value) {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  return {
    ok: true,
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      }
    })
  };
}

const upstoxOrder = {
  status: "success",
  data: {
    order_id: "UP-12345",
    trading_symbol: "INFY",
    quantity: 2,
    transaction_type: "BUY",
    status: "complete",
    order_timestamp: "2026-12-14T09:20:00+05:30"
  }
};

test("Upstox client fetches a single order using the documented read-only endpoint", async () => {
  let requested;
  const client = new UpstoxOrderReconciliationClient({
    accessToken: "server-side-token-123",
    fetchImpl: async (url, options) => {
      requested = { url: new URL(url), options };
      return jsonResponse(upstoxOrder);
    }
  });
  const evidence = await client.getOrder("UP-12345");
  assert.equal(requested.url.origin, "https://api.upstox.com");
  assert.equal(requested.url.pathname, "/v2/order/details");
  assert.equal(requested.url.searchParams.get("order_id"), "UP-12345");
  assert.equal(requested.options.method, "GET");
  assert.equal(requested.options.redirect, "error");
  assert.equal(requested.options.headers.Authorization, "Bearer server-side-token-123");
  assert.equal(evidence.broker, "upstox");
  assert.equal(evidence.brokerOrderId, "UP-12345");
  assert.equal(evidence.observedStatus, "accepted");
  assert.equal(evidence.symbol, "INFY");
  assert.equal(evidence.quantity, 2);
  assert.equal(evidence.side, "BUY");
  assert.equal(Date.parse(evidence.observedAt) > 0, true);
});

test("Upstox client rejects mismatched IDs and malformed provider responses", async () => {
  const client = new UpstoxOrderReconciliationClient({
    accessToken: "server-side-token-123",
    fetchImpl: async () => jsonResponse(upstoxOrder)
  });
  await assert.rejects(client.getOrder("UP-99999"), BrokerReconciliationError);
  await assert.rejects(client.getOrder("bad id"), TypeError);
  const failed = new UpstoxOrderReconciliationClient({
    accessToken: "server-side-token-123",
    fetchImpl: async () => ({ ok: false })
  });
  await assert.rejects(failed.getOrder("UP-12345"), /lookup failed/);
});

test("Shoonya client uses its distinct OrderBook form contract and selects exact Noren ID", async () => {
  let requested;
  const client = new ShoonyaOrderReconciliationClient({
    accessToken: "shoonya-token-123",
    userId: "AB1234",
    fetchImpl: async (url, options) => {
      requested = { url: new URL(url), options };
      return jsonResponse([
        { stat: "Ok", norenordno: "SH-OTHER", tsym: "TCS-EQ", qty: "1", trantype: "S", status: "OPEN" },
        { stat: "Ok", norenordno: "SH-12345", tsym: "INFY", qty: "2", trantype: "B", status: "COMPLETE", norentm: "2026-12-14T09:20:00.000Z" }
      ]);
    }
  });
  const evidence = await client.getOrder("SH-12345");
  assert.equal(requested.url.origin, "https://api.shoonya.com");
  assert.equal(requested.url.pathname, "/NorenWClientAPI/OrderBook");
  assert.equal(requested.options.method, "POST");
  assert.equal(requested.options.redirect, "error");
  assert.equal(requested.options.headers.Authorization, undefined);
  const form = new URLSearchParams(requested.options.body);
  assert.deepEqual(JSON.parse(form.get("jData")), { uid: "AB1234" });
  assert.equal(form.get("jKey"), "shoonya-token-123");
  assert.equal(evidence.broker, "shoonya");
  assert.equal(evidence.symbol, "INFY");
  assert.equal(evidence.quantity, 2);
  assert.equal(evidence.side, "BUY");
  assert.equal(evidence.observedStatus, "accepted");
});

test("Shoonya rejects API errors, missing IDs and duplicate matches", async () => {
  const create = (payload) => new ShoonyaOrderReconciliationClient({
    accessToken: "shoonya-token-123",
    userId: "AB1234",
    fetchImpl: async () => jsonResponse(payload)
  });
  await assert.rejects(create({ stat: "Not_Ok" }).getOrder("SH-123"), /rejected/);
  await assert.rejects(create([]).getOrder("SH-123"), /not found/);
  const row = { stat: "Ok", norenordno: "SH-123", tsym: "INFY", qty: "1", trantype: "B", status: "OPEN" };
  await assert.rejects(create([row, row]).getOrder("SH-123"), /duplicate/);
});

test("reconciliation binds provider evidence to broker, symbol, side and quantity", async () => {
  const resolved = [];
  const adapter = {
    async getOrderIntent() {
      return {
        id: "intent-1",
        broker: "upstox",
        status: "reconciliation_required",
        order_data: { symbol: "INFY", qty: 2, action: "BUY" }
      };
    },
    async resolveOrderIntent(id, status, evidence) {
      resolved.push({ id, status, evidence });
      return true;
    }
  };
  const brokerClient = { getOrder: async () => ({
    broker: "upstox",
    brokerOrderId: "UP-12345",
    symbol: "INFY",
    quantity: 2,
    side: "BUY",
    observedStatus: "accepted",
    rawStatus: "complete",
    observedAt: new Date().toISOString(),
    source: "broker-api"
  }) };
  const result = await reconcileOrderIntent(adapter, "intent-1", brokerClient, "UP-12345");
  assert.equal(result.resolved, true);
  assert.equal(resolved.length, 1);
  assert.equal(resolved[0].status, "accepted");
});

test("pending broker state stays unresolved and mismatched orders never reach storage", async () => {
  let calls = 0;
  const adapter = {
    async getOrderIntent() {
      return {
        id: "intent-2", broker: "shoonya", status: "created",
        order_data: { symbol: "INFY", qty: 2, action: "BUY" }
      };
    },
    async resolveOrderIntent() { calls += 1; }
  };
  const pendingClient = { getOrder: async () => ({
    broker: "shoonya", brokerOrderId: "SH-123", symbol: "INFY",
    quantity: 2, side: "BUY", observedStatus: "pending",
    observedAt: new Date().toISOString(), source: "broker-api"
  }) };
  const pending = await reconcileOrderIntent(adapter, "intent-2", pendingClient, "SH-123");
  assert.equal(pending.resolved, false);
  const mismatchedClient = { getOrder: async () => ({
    broker: "shoonya", brokerOrderId: "SH-123", symbol: "TCS",
    quantity: 2, side: "BUY", observedStatus: "accepted",
    observedAt: new Date().toISOString(), source: "broker-api"
  }) };
  await assert.rejects(
    reconcileOrderIntent(adapter, "intent-2", mismatchedClient, "SH-123"),
    /does not match/
  );
  assert.equal(calls, 0);
});


test("Shoonya refuses order evidence without a provider timestamp", async () => {
  const client = new ShoonyaOrderReconciliationClient({
    accessToken: "shoonya-token-123",
    userId: "AB1234",
    fetchImpl: async () => jsonResponse([{
      stat: "Ok", norenordno: "SH-123", tsym: "INFY",
      qty: "1", trantype: "B", status: "COMPLETE"
    }])
  });
  await assert.rejects(client.getOrder("SH-123"), /invalid order timestamp/);
});


test("Upstox refuses timezone-ambiguous provider timestamps", async () => {
  const client = new UpstoxOrderReconciliationClient({
    accessToken: "server-side-token-123",
    fetchImpl: async () => jsonResponse({
      data: { ...upstoxOrder.data, order_timestamp: "2026-12-14 09:20:00" }
    })
  });
  await assert.rejects(client.getOrder("UP-12345"), /invalid order timestamp/);
});


test("broker reconciliation clients reject untrusted or non-canonical API origins", () => {
  assert.throws(() => new UpstoxOrderReconciliationClient({
    accessToken: "server-side-token-123",
    baseUrl: "https://attacker.example"
  }), /pinned HTTPS provider origin/);
  assert.throws(() => new UpstoxOrderReconciliationClient({
    accessToken: "server-side-token-123",
    baseUrl: "https://user:pass@api.upstox.com"
  }), /pinned HTTPS provider origin/);
  assert.throws(() => new UpstoxOrderReconciliationClient({
    accessToken: "server-side-token-123",
    baseUrl: "http://api.upstox.com"
  }), /pinned HTTPS provider origin/);
  assert.throws(() => new ShoonyaOrderReconciliationClient({
    accessToken: "shoonya-token-123",
    userId: "AB1234",
    baseUrl: "https://api.upstox.com"
  }), /pinned HTTPS provider origin/);
});


test("Upstox cancels an oversized response stream before accumulating it", async () => {
  let cancelled = false;
  const client = new UpstoxOrderReconciliationClient({
    accessToken: "server-side-token-123",
    fetchImpl: async () => ({
      ok: true,
      body: new ReadableStream({
        pull(controller) {
          controller.enqueue(new Uint8Array(65537));
        },
        cancel() {
          cancelled = true;
        }
      })
    })
  });
  await assert.rejects(client.getOrder("UP-12345"), /64 KiB limit/);
  assert.equal(cancelled, true);
});

test("Shoonya rejects an order book with more than 256 records", async () => {
  const client = new ShoonyaOrderReconciliationClient({
    accessToken: "shoonya-token-123",
    userId: "AB1234",
    fetchImpl: async () => jsonResponse(Array.from({ length: 257 }, (_, index) => ({
      stat: "Ok", norenordno: `SH-${index}`, tsym: "INFY", qty: "1", trantype: "B", status: "OPEN",
      norentm: "2026-12-14T09:20:00.000Z"
    })))
  });
  await assert.rejects(client.getOrder("SH-1"), /oversized order book/);
});
