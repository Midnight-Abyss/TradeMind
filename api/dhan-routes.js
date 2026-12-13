// TradeMind Dhan API routes.
// Application authentication is mandatory; broker credentials stay server-side.
// Sandbox is the default. Live broker mutations require every explicit gate.

import { createHash, timingSafeEqual } from "node:crypto";
import { Hono } from "hono";
import { validateOrderRisk } from "./risk-manager.js";
import { createPostgresAdapter } from "./postgres-storage.js";

const app = new Hono();
const LIVE_BASE = "https://api.dhan.co";
const SANDBOX_BASE = "https://sandbox.dhan.co";
const LIVE_ACK = "I_UNDERSTAND_LIVE_ORDERS";
let riskStoragePromise = null;

const SYMBOLS = {
  RELIANCE: "2885", TCS: "11536", INFOSYS: "1594", HDFCBANK: "1333",
  ICICIBANK: "4963", SBIN: "3045", KOTAKBANK: "1922", LT: "11483",
  ITC: "2152", BHARTIARTL: "10604", ASIANPAINT: "781", MARUTI: "10999",
  NIFTY: "26000", BANKNIFTY: "26009"
};

function constantTimeTokenMatch(provided, expected) {
  if (!provided || !expected) return false;
  const left = Buffer.from(provided);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

export function isLiveTradingEnabled(env = process.env) {
  return env.TRADE_EXECUTION_ENABLED === "true" &&
    env.TRADE_EXECUTION_MODE === "live" &&
    env.TRADEMIND_ENABLE_LIVE_TRADING === "true" &&
    env.TRADEMIND_LIVE_TRADING_ACK === LIVE_ACK;
}

function requireApplicationAuth() {
  return async (c, next) => {
    const expected = process.env.TRADEMIND_API_TOKEN || "";
    const authorization = c.req.header("Authorization") || "";
    const provided = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";

    if (!expected) {
      return c.json({ error: "TradeMind API authentication is not configured" }, 503);
    }
    if (!constantTimeTokenMatch(provided, expected)) {
      return c.json({ error: "Unauthorized" }, 401);
    }
    await next();
  };
}

app.use("/api/dhan/*", requireApplicationAuth());

function getDhanCredentials() {
  return {
    clientId: process.env.DHAN_CLIENT_ID || "",
    accessToken: process.env.DHAN_ACCESS_TOKEN || ""
  };
}

function getDhanBaseUrl() {
  return isLiveTradingEnabled() ? LIVE_BASE : SANDBOX_BASE;
}

function getDhanHeaders() {
  const { clientId, accessToken } = getDhanCredentials();
  return {
    "access-token": accessToken,
    dhanClientId: clientId,
    "Content-Type": "application/json"
  };
}

async function proxyDhan(c, path, options = {}, onResponse) {
  const { clientId, accessToken } = getDhanCredentials();
  if (!clientId || !accessToken) {
    return c.json({ error: "Dhan broker credentials are not configured server-side" }, 503);
  }

  try {
    const response = await fetch(`${getDhanBaseUrl()}${path}`, {
      ...options,
      headers: { ...getDhanHeaders(), ...(options.headers || {}) }
    });
    const data = await response.json().catch(() => null);
    if (onResponse) await onResponse(data, response);
    return c.json(data ?? { error: "Broker returned a non-JSON response" }, response.status);
  } catch {
    return c.json({ error: "Dhan broker request failed" }, 502);
  }
}

function configuredMaxOrderQty() {
  const parsed = Number.parseInt(process.env.MAX_ORDER_QTY || "1", 10);
  return Number.isSafeInteger(parsed) ? Math.min(100, Math.max(1, parsed)) : 1;
}

function positiveLimit(name) {
  const raw = process.env[name];
  if (raw === undefined || !/^(?:[0-9]+)(?:\.[0-9]+)?$/.test(raw)) return null;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : null;
}

async function getRiskStorage() {
  if (!process.env.DATABASE_URL) throw new Error("Durable risk storage is required");
  if (!riskStoragePromise) {
    riskStoragePromise = (async () => {
      const adapter = createPostgresAdapter({ connectionString: process.env.DATABASE_URL });
      await adapter.init();
      return adapter;
    })().catch((error) => {
      riskStoragePromise = null;
      throw error;
    });
  }
  return riskStoragePromise;
}

function dhanExchangeSegment(exchange) {
  return ({ NSE: "NSE_EQ", BSE: "BSE_EQ", NFO: "NSE_FNO", BFO: "BSE_FNO", MCX: "MCX_COMM" })[exchange] ?? null;
}

async function reserveLiveDhanOrder(order, idempotencyKey) {
  const maxAccountNotional = positiveLimit("MAX_PENDING_ORDER_NOTIONAL");
  const maxInstrumentNotional = positiveLimit("MAX_PENDING_INSTRUMENT_NOTIONAL");
  if (!maxAccountNotional || !maxInstrumentNotional) {
    throw new Error("Positive MAX_PENDING_ORDER_NOTIONAL and MAX_PENDING_INSTRUMENT_NOTIONAL are required for live Dhan orders");
  }
  const accountScope = process.env.TRADE_RISK_ACCOUNT_SCOPE || "dhan-primary";
  const storage = await getRiskStorage();
  const correlationId = createHash("sha256").update(idempotencyKey).digest("hex").slice(0, 24);
  const reservation = await storage.reserveRiskCapacity({
    idempotencyKey,
    accountScope,
    instrumentKey: `${order.exchange}:${order.symbolToken}`,
    notional: order.quantity * order.price,
    maxAccountNotional,
    maxInstrumentNotional,
    correlationId,
    metadata: {
      broker: "dhan",
      correlationId,
      exchange: order.exchange,
      symbolToken: order.symbolToken,
      side: order.transactionType,
      quantity: order.quantity,
      orderType: order.orderType || "MARKET"
    }
  });
  if (reservation.idempotent) {
    throw new Error("This idempotency key already has a held reservation; broker submission was not repeated");
  }
  return { ...reservation, correlationId, storage };
}

function validateOrder(order) {
  if (!order || typeof order !== "object" || Array.isArray(order)) return "Invalid order body";
  if (!["NSE", "BSE", "NFO", "BFO", "MCX"].includes(order.exchange)) return "Invalid exchange";
  if (typeof order.symbolToken !== "string" || !/^\d{1,12}$/.test(order.symbolToken)) return "Invalid symbol token";
  if (!["BUY", "SELL"].includes(order.transactionType)) return "Invalid transaction type";
  const maxQty = configuredMaxOrderQty();
  if (!Number.isSafeInteger(order.quantity) || order.quantity < 1 || order.quantity > maxQty) {
    return `Quantity must be between 1 and ${maxQty}`;
  }
  if (!["MARKET", "LIMIT", "STOP_LOSS", "STOP_LOSS_MARKET"].includes(order.orderType || "MARKET")) {
    return "Invalid order type";
  }
  if (!["CNC", "INTRADAY", "MARGIN", "CO", "BO", "MTF"].includes(order.productType || "CNC")) {
    return "Invalid product type";
  }
  if ((order.orderType === "LIMIT" || order.orderType === "STOP_LOSS") &&
      (!Number.isFinite(order.price) || order.price <= 0)) {
    return "A positive price is required for this order type";
  }
  if (order.triggerPrice !== undefined &&
      (!Number.isFinite(order.triggerPrice) || order.triggerPrice < 0)) {
    return "Invalid trigger price";
  }
  if (order.disclosedQuantity !== undefined &&
      (!Number.isSafeInteger(order.disclosedQuantity) ||
       order.disclosedQuantity < 0 || order.disclosedQuantity > order.quantity)) {
    return "Invalid disclosed quantity";
  }
  return null;
}

app.get("/api/dhan/profile", (c) => proxyDhan(c, "/v2/profile"));
app.get("/api/dhan/ltp", (c) => {
  const exchange = c.req.query("exchange");
  const symbolToken = c.req.query("symbolToken");
  if (!exchange || !symbolToken || !/^\d{1,12}$/.test(symbolToken)) {
    return c.json({ error: "Provide a valid exchange and numeric symbolToken" }, 400);
  }
  const query = new URLSearchParams({ exchange, symbolToken });
  return proxyDhan(c, `/v2/marketData/ltp?${query}`);
});
app.get("/api/dhan/quote", (c) => {
  const exchange = c.req.query("exchange");
  const symbolToken = c.req.query("symbolToken");
  if (!exchange || !symbolToken || !/^\d{1,12}$/.test(symbolToken)) {
    return c.json({ error: "Provide a valid exchange and numeric symbolToken" }, 400);
  }
  const query = new URLSearchParams({ exchange, symbolToken });
  return proxyDhan(c, `/v2/marketData/quote?${query}`);
});
app.get("/api/dhan/candles", (c) => {
  const values = ["exchange", "symbolToken", "interval", "fromDate", "toDate"];
  const params = Object.fromEntries(values.map((key) => [key, c.req.query(key)]));
  if (values.some((key) => !params[key]) || !/^\d{1,12}$/.test(params.symbolToken)) {
    return c.json({ error: "Missing or invalid candle query parameters" }, 400);
  }
  return proxyDhan(c, `/v2/marketData/candle?${new URLSearchParams(params)}`);
});

app.post("/api/dhan/orders", async (c) => {
  const order = await c.req.json().catch(() => null);
  const validationError = validateOrder(order);
  if (validationError) return c.json({ error: validationError }, 400);
  const riskError = validateOrderRisk(
    { quantity: order.quantity, price: order.price, orderType: order.orderType || "MARKET" },
    { live: isLiveTradingEnabled() }
  );
  if (riskError) return c.json({ error: riskError }, 403);

  let reservation = null;
  if (isLiveTradingEnabled()) {
    const idempotencyKey = c.req.header("Idempotency-Key") || "";
    if (!/^[A-Za-z0-9._:-]{16,128}$/.test(idempotencyKey)) {
      return c.json({ error: "A valid Idempotency-Key header (16-128 safe characters) is required for live orders" }, 400);
    }
    try {
      // Persist the correlation ID before submission so an ambiguous response
      // can be recovered through Dhan's read-only external-correlation lookup.
      reservation = await reserveLiveDhanOrder(order, idempotencyKey);
    } catch (error) {
      const duplicate = error?.code === "RISK_RESERVATION_CONFLICT" ||
        /already has a held reservation/i.test(error?.message || "");
      return c.json({
        error: duplicate ? "Order key already reserved; no duplicate broker submission was made" :
          "Live order blocked because durable risk capacity could not be reserved",
        code: duplicate ? "RISK_RESERVATION_CONFLICT" : "DURABLE_RISK_UNAVAILABLE"
      }, duplicate ? 409 : 503);
    }
  }

  const payload = {
    dhanClientId: getDhanCredentials().clientId,
    correlationId: reservation?.correlationId,
    transactionType: order.transactionType,
    exchangeSegment: dhanExchangeSegment(order.exchange),
    productType: order.productType || "CNC",
    orderType: order.orderType || "MARKET",
    validity: "DAY",
    securityId: order.symbolToken,
    quantity: String(order.quantity),
    disclosedQuantity: String(order.disclosedQuantity || 0),
    price: order.price || 0,
    triggerPrice: order.triggerPrice || 0,
    afterMarketOrder: order.afterMarketOrder === true,
    amoTime: order.amoTime || "OPEN"
  };
  return proxyDhan(
    c,
    "/v2/orders",
    { method: "POST", body: JSON.stringify(payload) },
    async (data, response) => {
      if (!reservation || !response.ok || !data || typeof data.orderId !== "string" ||
          !/^\d{1,32}$/.test(data.orderId) ||
          !["TRANSIT", "PENDING", "REJECTED", "CANCELLED", "PART_TRADED", "TRADED", "EXPIRED"].includes(data.orderStatus)) return;
      await reservation.storage.recordRiskBrokerObservation(reservation.correlationId, {
        brokerOrderId: data.orderId,
        status: data.orderStatus,
        filledQuantity: Number.isSafeInteger(data.filled_qty) ? data.filled_qty : 0,
        observedAt: new Date().toISOString(),
        source: "dhan-order-response"
      });
    }
  );
});

app.get("/api/dhan/risk-reservations/:correlationId/reconcile", async (c) => {
  const { correlationId } = c.req.param();
  if (!/^[a-f0-9]{24}$/.test(correlationId)) {
    return c.json({ error: "Invalid reservation correlation ID" }, 400);
  }
  try {
    const storage = await getRiskStorage();
    const reservation = await storage.getRiskReservationByCorrelationId(correlationId);
    if (!reservation || reservation.status !== "held") {
      return c.json({ error: "Held reservation not found" }, 404);
    }
    const { clientId, accessToken } = getDhanCredentials();
    if (!clientId || !accessToken) return c.json({ error: "Dhan credentials are unavailable" }, 503);
    const response = await fetch(
      `${getDhanBaseUrl()}/v2/orders/external/${encodeURIComponent(correlationId)}`,
      { headers: getDhanHeaders() }
    );
    const data = await response.json().catch(() => null);
    if (!response.ok || !data || typeof data !== "object") {
      return c.json({ error: "Dhan reconciliation lookup failed; reservation remains held" }, 502);
    }
    const metadata = reservation.metadata || {};
    const expectedSegment = dhanExchangeSegment(metadata.exchange);
    const identityMatches = data.correlationId === correlationId &&
      data.securityId === metadata.symbolToken &&
      data.transactionType === metadata.side &&
      data.quantity === metadata.quantity &&
      data.exchangeSegment === expectedSegment &&
      typeof data.orderId === "string" && /^\d{1,32}$/.test(data.orderId);
    if (!identityMatches) {
      return c.json({ error: "Broker evidence did not match the reserved order; reservation remains held" }, 409);
    }
    const allowedStatuses = ["TRANSIT", "PENDING", "PART_TRADED", "TRADED", "REJECTED", "CANCELLED", "EXPIRED"];
    if (!allowedStatuses.includes(data.orderStatus)) {
      return c.json({ error: "Unrecognized broker status; reservation remains held" }, 409);
    }
    const filledQuantity = Number.isSafeInteger(data.filled_qty) ? data.filled_qty : 0;
    if (filledQuantity > metadata.quantity) {
      return c.json({ error: "Broker filled quantity exceeds the reserved order quantity" }, 409);
    }
    await storage.recordRiskBrokerObservation(correlationId, {
      brokerOrderId: data.orderId,
      status: data.orderStatus,
      filledQuantity,
      observedAt: new Date().toISOString(),
      source: "dhan-correlation-lookup"
    });
    return c.json({
      correlationId,
      brokerOrderId: data.orderId,
      brokerStatus: data.orderStatus,
      filledQuantity,
      reservationStatus: "held",
      capacityReleased: false
    });
  } catch {
    return c.json({ error: "Dhan reservation reconciliation unavailable; reservation remains held" }, 503);
  }
});

app.post("/api/dhan/risk-reservations/:correlationId/release", async (c) => {
  const { correlationId } = c.req.param();
  if (!/^[a-f0-9]{24}$/.test(correlationId)) {
    return c.json({ error: "Invalid reservation correlation ID" }, 400);
  }
  const expectedOperatorToken = process.env.TRADE_RISK_OPERATOR_TOKEN || "";
  const actor = process.env.TRADE_RISK_OPERATOR_ID || "";
  if (!expectedOperatorToken || !actor) {
    return c.json({ error: "Dedicated risk-operator credentials are not configured" }, 503);
  }
  if (!constantTimeTokenMatch(c.req.header("X-Trade-Operator-Token") || "", expectedOperatorToken)) {
    return c.json({ error: "Risk-operator authorization required" }, 401);
  }
  const body = await c.req.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body) ||
      Object.keys(body).some((key) => key !== "reason") ||
      typeof body.reason !== "string" || body.reason.trim().length < 8 || body.reason.length > 500) {
    return c.json({ error: "An 8-500 character release reason is required" }, 400);
  }
  try {
    const storage = await getRiskStorage();
    await storage.releaseReconciledDhanReservation(correlationId, {
      actor,
      reason: body.reason
    });
    return c.json({ correlationId, reservationStatus: "released" });
  } catch (error) {
    const conflict = /only broker-confirmed|not found/i.test(error?.message || "");
    return c.json({
      error: conflict ? "Reservation is not eligible for release" :
        "Risk reservation release failed",
      capacityReleased: false
    }, conflict ? 409 : 503);
  }
});

app.get("/api/dhan/orders", (c) => proxyDhan(c, "/v2/orders"));
app.get("/api/dhan/orders/:orderId", (c) => {
  const { orderId } = c.req.param();
  if (!/^\d{1,32}$/.test(orderId)) return c.json({ error: "Invalid order ID" }, 400);
  return proxyDhan(c, `/v2/orders/${encodeURIComponent(orderId)}`);
});
app.put("/api/dhan/orders/:orderId", async (c) => {
  const { orderId } = c.req.param();
  if (!/^\d{1,32}$/.test(orderId)) return c.json({ error: "Invalid order ID" }, 400);
  const body = await c.req.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return c.json({ error: "Invalid modification body" }, 400);
  }
  const allowedFields = new Set(["quantity", "orderType", "productType", "price", "triggerPrice", "disclosedQuantity"]);
  if (Object.keys(body).length === 0 || Object.keys(body).some((key) => !allowedFields.has(key))) {
    return c.json({ error: "Unsupported order modification field" }, 400);
  }
  if (body.quantity !== undefined &&
      (!Number.isSafeInteger(body.quantity) || body.quantity < 1 || body.quantity > configuredMaxOrderQty())) {
    return c.json({ error: `Quantity must be between 1 and ${configuredMaxOrderQty()}` }, 400);
  }
  if (body.orderType !== undefined &&
      !["MARKET", "LIMIT", "STOP_LOSS", "STOP_LOSS_MARKET"].includes(body.orderType)) {
    return c.json({ error: "Invalid order type" }, 400);
  }
  if (body.productType !== undefined &&
      !["CNC", "INTRADAY", "MARGIN", "CO", "BO", "MTF"].includes(body.productType)) {
    return c.json({ error: "Invalid product type" }, 400);
  }
  if (body.price !== undefined && (!Number.isFinite(body.price) || body.price < 0)) {
    return c.json({ error: "Invalid order price" }, 400);
  }
  const riskError = validateOrderRisk(
    { quantity: body.quantity, price: body.price, orderType: body.orderType || "MARKET" },
    { live: isLiveTradingEnabled() }
  );
  if (riskError) return c.json({ error: riskError }, 403);
  if (isLiveTradingEnabled()) {
    return c.json({
      error: "Live order modifications are disabled until reservation adjustment and broker reconciliation are implemented",
      code: "LIVE_MODIFICATION_DISABLED"
    }, 503);
  }
  if (body.triggerPrice !== undefined && (!Number.isFinite(body.triggerPrice) || body.triggerPrice < 0)) {
    return c.json({ error: "Invalid trigger price" }, 400);
  }
  return proxyDhan(c, "/v2/orders", {
    method: "PUT",
    body: JSON.stringify({ ...body, orderId })
  });
});
app.delete("/api/dhan/orders/:orderId", (c) => {
  const { orderId } = c.req.param();
  if (!/^\d{1,32}$/.test(orderId)) return c.json({ error: "Invalid order ID" }, 400);
  return proxyDhan(c, `/v2/orders/${encodeURIComponent(orderId)}`, { method: "DELETE" });
});

app.get("/api/dhan/positions", (c) => proxyDhan(c, "/v2/positions"));
app.get("/api/dhan/holdings", (c) => proxyDhan(c, "/v2/portfolio/holdings"));
app.get("/api/dhan/margin", (c) => proxyDhan(c, "/v2/margins"));
app.get("/api/dhan/optionchain", (c) => {
  const exchange = c.req.query("exchange");
  const symbolToken = c.req.query("symbolToken");
  const expiry = c.req.query("expiry");
  if (!exchange || !symbolToken || !expiry || !/^\d{1,12}$/.test(symbolToken)) {
    return c.json({ error: "Provide exchange, numeric symbolToken and expiry" }, 400);
  }
  const query = new URLSearchParams({ exchange, symbolToken, expiry });
  return proxyDhan(c, `/v2/optionchain?${query}`);
});

app.get("/api/dhan/symbol", (c) => {
  const name = (c.req.query("name") || "").toUpperCase();
  const symbolToken = SYMBOLS[name];
  if (!symbolToken) return c.json({ error: "Symbol not found", symbol: name }, 404);
  return c.json({ symbol: name, symbolToken, exchange: "NSE" });
});
app.get("/api/dhan/symbols", (c) => c.json({
  symbols: Object.entries(SYMBOLS).map(([name, token]) => ({ name, token }))
}));

export default app;
