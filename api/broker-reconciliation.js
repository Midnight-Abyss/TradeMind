// Read-only broker order lookup and evidence-bound order-intent reconciliation.
// This module never submits, modifies, or cancels orders.

export class BrokerReconciliationError extends Error {
  constructor(message) { super(message); this.name = "BrokerReconciliationError"; }
}

function requireBrokerOrigin(value, expectedOrigin) {
  let parsed;
  try { parsed = new URL(value); } catch { throw new TypeError("Invalid broker API origin"); }
  if (
    parsed.protocol !== "https:" ||
    parsed.origin !== expectedOrigin ||
    parsed.username || parsed.password ||
    (parsed.pathname !== "/" && parsed.pathname !== "") ||
    parsed.search || parsed.hash
  ) {
    throw new TypeError("Broker API origin must match the pinned HTTPS provider origin");
  }
  return expectedOrigin;
}

async function readBoundedProviderJson(response) {
  const body = response?.body;
  if (!body || typeof body.getReader !== "function") {
    throw new BrokerReconciliationError("Broker returned an unreadable response stream");
  }

  const reader = body.getReader();
  const chunks = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!(value instanceof Uint8Array)) {
        throw new BrokerReconciliationError("Broker returned an invalid response chunk");
      }
      totalBytes += value.byteLength;
      if (totalBytes > 65536 || chunks.length >= 1024) {
        try { await reader.cancel(); } catch {}
        throw new BrokerReconciliationError("Broker response exceeds the 64 KiB limit");
      }
      chunks.push(value);
    }
  } catch (error) {
    try { await reader.cancel(); } catch {}
    if (error instanceof BrokerReconciliationError) throw error;
    throw new BrokerReconciliationError("Broker returned an unreadable response stream");
  }

  const bytes = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new BrokerReconciliationError("Broker returned malformed UTF-8");
  }
  try { return JSON.parse(text); } catch {
    throw new BrokerReconciliationError("Broker returned malformed JSON");
  }
}

function requireSafeId(value) {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(value)) throw new TypeError("Invalid broker order ID");
  return value;
}
function parseQuantity(value) {
  const quantity = Number(value);
  if (!Number.isSafeInteger(quantity) || quantity < 1) throw new BrokerReconciliationError("Broker returned an invalid order quantity");
  return quantity;
}
function parseTimestamp(value) {
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)
  ) {
    throw new BrokerReconciliationError("Broker returned an invalid order timestamp");
  }
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) throw new BrokerReconciliationError("Broker returned an invalid order timestamp");
  return new Date(timestamp).toISOString();
}
function normalizeStatus(value) {
  const status = String(value || "").trim().toLowerCase();
  if (["complete", "completed", "traded", "accepted", "open"].includes(status)) return "accepted";
  if (["rejected", "reject"].includes(status)) return "rejected";
  if (["pending", "validation pending", "trigger pending", "partially filled"].includes(status)) return "pending";
  throw new BrokerReconciliationError("Broker returned an unsupported order status");
}

export class UpstoxOrderReconciliationClient {
  constructor({ accessToken, fetchImpl = globalThis.fetch, baseUrl = "https://api.upstox.com" } = {}) {
    if (typeof accessToken !== "string" || accessToken.trim().length < 8) throw new TypeError("A server-side Upstox access token is required");
    if (typeof fetchImpl !== "function") throw new TypeError("A fetch implementation is required");
    this.accessToken = accessToken;
    this.fetchImpl = fetchImpl;
    this.baseUrl = requireBrokerOrigin(baseUrl, "https://api.upstox.com");
  }
  async getOrder(orderId) {
    const safeId = requireSafeId(orderId);
    const url = new URL("/v2/order/details", this.baseUrl);
    url.searchParams.set("order_id", safeId);
    let response;
    try {
      response = await this.fetchImpl(url, {
        method: "GET",
        redirect: "error",
        headers: { Authorization: "Bearer " + this.accessToken, Accept: "application/json" },
        signal: AbortSignal.timeout(10000)
      });
    } catch { throw new BrokerReconciliationError("Upstox order lookup failed"); }
    if (!response || !response.ok) throw new BrokerReconciliationError("Upstox order lookup failed");
    const payload = await readBoundedProviderJson(response);
    const row = payload?.data;
    if (!row || typeof row !== "object" || row.order_id !== safeId) throw new BrokerReconciliationError("Upstox order response did not match the requested ID");
    const side = String(row.transaction_type || "").toUpperCase();
    if (!["BUY", "SELL"].includes(side) || typeof row.trading_symbol !== "string" || !/^[A-Z0-9._-]{1,32}$/i.test(row.trading_symbol)) {
      throw new BrokerReconciliationError("Upstox returned invalid order identity fields");
    }
    return {
      broker: "upstox", brokerOrderId: safeId, symbol: row.trading_symbol.toUpperCase(),
      quantity: parseQuantity(row.quantity), side, observedStatus: normalizeStatus(row.status),
      rawStatus: String(row.status), observedAt: parseTimestamp(row.order_timestamp), source: "broker-api"
    };
  }
}

export class ShoonyaOrderReconciliationClient {
  constructor({ accessToken, userId, fetchImpl = globalThis.fetch, baseUrl = "https://api.shoonya.com" } = {}) {
    if (typeof accessToken !== "string" || accessToken.trim().length < 8) throw new TypeError("A server-side Shoonya access token is required");
    if (typeof userId !== "string" || !/^[A-Za-z0-9_-]{3,32}$/.test(userId)) throw new TypeError("A valid Shoonya user ID is required");
    if (typeof fetchImpl !== "function") throw new TypeError("A fetch implementation is required");
    this.accessToken = accessToken;
    this.userId = userId;
    this.fetchImpl = fetchImpl;
    this.baseUrl = requireBrokerOrigin(baseUrl, "https://api.shoonya.com");
  }
  async getOrder(orderId) {
    const safeId = requireSafeId(orderId);
    const url = new URL("/NorenWClientAPI/OrderBook", this.baseUrl);
    const body = new URLSearchParams({ jData: JSON.stringify({ uid: this.userId }), jKey: this.accessToken });
    let response;
    try {
      response = await this.fetchImpl(url, {
        method: "POST",
        redirect: "error",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
        body: body.toString(),
        signal: AbortSignal.timeout(10000)
      });
    } catch { throw new BrokerReconciliationError("Shoonya order lookup failed"); }
    if (!response || !response.ok) throw new BrokerReconciliationError("Shoonya order lookup failed");
    const payload = await readBoundedProviderJson(response);
    if (!Array.isArray(payload)) {
      if (payload?.stat && payload.stat !== "Ok") throw new BrokerReconciliationError("Shoonya order lookup was rejected");
      throw new BrokerReconciliationError("Shoonya returned a malformed order book");
    }
    if (payload.length > 256) {
      throw new BrokerReconciliationError("Shoonya returned an oversized order book");
    }
    const matches = payload.filter((row) => row && row.norenordno === safeId);
    if (matches.length === 0) throw new BrokerReconciliationError("Shoonya order was not found");
    if (matches.length !== 1) throw new BrokerReconciliationError("Shoonya returned duplicate order IDs");
    const row = matches[0];
    const sideCode = String(row.trantype || "").toUpperCase();
    const side = sideCode === "B" ? "BUY" : sideCode === "S" ? "SELL" : "";
    if (!side || typeof row.tsym !== "string" || !/^[A-Z0-9._-]{1,32}$/i.test(row.tsym)) {
      throw new BrokerReconciliationError("Shoonya returned invalid order identity fields");
    }
    return {
      broker: "shoonya", brokerOrderId: safeId, symbol: row.tsym.toUpperCase(),
      quantity: parseQuantity(row.qty), side, observedStatus: normalizeStatus(row.status),
      rawStatus: String(row.status), observedAt: parseTimestamp(row.exch_tm || row.norentm),
      source: "broker-api"
    };
  }
}

export async function reconcileOrderIntent(adapter, intentId, brokerClient, brokerOrderId) {
  if (!adapter || typeof adapter.getOrderIntent !== "function" || typeof adapter.resolveOrderIntent !== "function") {
    throw new TypeError("A durable order-intent adapter is required");
  }
  if (!brokerClient || typeof brokerClient.getOrder !== "function") throw new TypeError("A read-only broker reconciliation client is required");
  const intent = await adapter.getOrderIntent(intentId);
  if (!intent) throw new BrokerReconciliationError("Order intent was not found");
  if (!["created", "reconciliation_required"].includes(intent.status)) throw new BrokerReconciliationError("Order intent is not eligible for reconciliation");
  const evidence = await brokerClient.getOrder(brokerOrderId);
  const expected = intent.order_data || {};
  const expectedSide = String(expected.action || expected.side || "").toUpperCase();
  if (
    evidence.broker !== intent.broker ||
    evidence.brokerOrderId !== brokerOrderId ||
    evidence.symbol !== String(expected.symbol || "").toUpperCase() ||
    evidence.quantity !== Number(expected.qty ?? expected.quantity) ||
    evidence.side !== expectedSide
  ) throw new BrokerReconciliationError("Broker evidence does not match the persisted order intent");
  if (evidence.source !== "broker-api" || !Number.isFinite(Date.parse(evidence.observedAt))) {
    throw new BrokerReconciliationError("Broker evidence is missing trusted provenance");
  }
  if (!["accepted", "rejected"].includes(evidence.observedStatus)) {
    return { resolved: false, status: evidence.observedStatus, evidence };
  }
  const resolved = await adapter.resolveOrderIntent(intentId, evidence.observedStatus, evidence);
  return { resolved: resolved === true, status: evidence.observedStatus, evidence };
}
