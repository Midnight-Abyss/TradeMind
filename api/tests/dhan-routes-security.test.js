import test from "node:test";
import assert from "node:assert/strict";
import app from "../dhan-routes.js";

const ENV_KEYS = [
  "TRADEMIND_API_TOKEN",
  "DHAN_CLIENT_ID",
  "DHAN_ACCESS_TOKEN",
  "TRADE_EXECUTION_ENABLED",
  "TRADE_EXECUTION_MODE",
  "TRADEMIND_ENABLE_LIVE_TRADING",
  "TRADEMIND_LIVE_TRADING_ACK",
  "TRADE_KILL_SWITCH",
  "MAX_ORDER_NOTIONAL",
  "MAX_ORDER_QTY",
  "DATABASE_URL",
  "MAX_PENDING_ORDER_NOTIONAL",
  "MAX_PENDING_INSTRUMENT_NOTIONAL",
  "TRADE_RISK_ACCOUNT_SCOPE",
  "TRADE_RISK_OPERATOR_TOKEN",
  "TRADE_RISK_OPERATOR_ID"
];

async function withEnv(values, callback) {
  const previous = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  for (const key of ENV_KEYS) {
    if (Object.hasOwn(values, key)) process.env[key] = values[key];
    else delete process.env[key];
  }
  try {
    return await callback();
  } finally {
    for (const key of ENV_KEYS) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
}

async function withFetch(callback) {
  const previous = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options = {}) => {
    calls.push({ url: String(url), options });
    return new Response(JSON.stringify({ orderId: "12345", status: "OK" }), {
      status: 200,
      headers: { "Content-Type": "application/json" }
    });
  };
  try {
    return await callback(calls);
  } finally {
    globalThis.fetch = previous;
  }
}

const orderBody = {
  exchange: "NSE",
  symbolToken: "2885",
  transactionType: "BUY",
  quantity: 2,
  orderType: "MARKET",
  productType: "CNC"
};

const orderRequest = (authorization = "Bearer app-secret", body = orderBody, headers = {}) =>
  app.request("/api/dhan/orders", {
    method: "POST",
    headers: {
      Authorization: authorization,
      "Content-Type": "application/json",
      ...headers
    },
    body: JSON.stringify(body)
  });

test("Dhan routes fail closed when application authentication is not configured", async () => {
  await withEnv({}, async () => {
    const response = await orderRequest();
    assert.equal(response.status, 503);
  });
});

test("Dhan routes reject invalid application bearer tokens", async () => {
  await withEnv({ TRADEMIND_API_TOKEN: "app-secret" }, async () => {
    const response = await orderRequest("Bearer wrong");
    assert.equal(response.status, 401);
  });
});

test("Dhan routes require server-side broker credentials", async () => {
  await withEnv({ TRADEMIND_API_TOKEN: "app-secret", MAX_ORDER_QTY: "5" }, async () => {
    const response = await orderRequest();
    assert.equal(response.status, 503);
  });
});

test("Dhan order defaults to sandbox and ignores client-supplied broker credentials", async () => {
  await withEnv({
    TRADEMIND_API_TOKEN: "app-secret",
    DHAN_CLIENT_ID: "server-client",
    DHAN_ACCESS_TOKEN: "server-broker-secret",
    MAX_ORDER_QTY: "5"
  }, async () => {
    await withFetch(async (calls) => {
      const response = await orderRequest("Bearer app-secret", orderBody, {
        dhanClientId: "attacker-client",
        "access-token": "attacker-token"
      });
      assert.equal(response.status, 200);
      assert.equal(calls.length, 1);
      assert.equal(calls[0].url, "https://sandbox.dhan.co/v2/orders");
      assert.equal(calls[0].options.headers.dhanClientId, "server-client");
      assert.equal(calls[0].options.headers["access-token"], "server-broker-secret");
      const brokerPayload = JSON.parse(calls[0].options.body);
      assert.equal(brokerPayload.dhanClientId, "server-client");
      assert.equal(brokerPayload.exchangeSegment, "NSE_EQ");
      assert.equal(brokerPayload.securityId, "2885");
      assert.equal(brokerPayload.quantity, "2");
      assert.equal(brokerPayload.validity, "DAY");
      assert.equal(Object.hasOwn(brokerPayload, "symbolToken"), false);
      assert.equal(Object.hasOwn(brokerPayload, "exchange"), false);
    });
  });
});

test("Dhan live order routing requires durable risk storage before broker submission", async () => {
  await withEnv({
    TRADEMIND_API_TOKEN: "app-secret",
    DHAN_CLIENT_ID: "server-client",
    DHAN_ACCESS_TOKEN: "server-broker-secret",
    TRADE_EXECUTION_ENABLED: "true",
    TRADE_EXECUTION_MODE: "live",
    TRADEMIND_ENABLE_LIVE_TRADING: "true",
    TRADEMIND_LIVE_TRADING_ACK: "I_UNDERSTAND_LIVE_ORDERS",
    MAX_ORDER_QTY: "5"
  }, async () => {
    await withFetch(async (calls) => {
      const response = await orderRequest(
        "Bearer app-secret",
        { ...orderBody, orderType: "LIMIT", price: 100 },
        { "Idempotency-Key": "live-order-request-0001" }
      );
      assert.equal(response.status, 503);
      assert.equal((await response.json()).code, "DURABLE_RISK_UNAVAILABLE");
      assert.equal(calls.length, 0);
    });
  });
});

test("Dhan route remains sandboxed when any live acknowledgement is missing", async () => {
  await withEnv({
    TRADEMIND_API_TOKEN: "app-secret",
    DHAN_CLIENT_ID: "server-client",
    DHAN_ACCESS_TOKEN: "server-broker-secret",
    TRADE_EXECUTION_ENABLED: "true",
    TRADE_EXECUTION_MODE: "live",
    TRADEMIND_ENABLE_LIVE_TRADING: "true",
    MAX_ORDER_QTY: "5"
  }, async () => {
    await withFetch(async (calls) => {
      const response = await orderRequest();
      assert.equal(response.status, 200);
      assert.equal(calls[0].url, "https://sandbox.dhan.co/v2/orders");
    });
  });
});

test("Dhan order quantity is bounded before contacting the broker", async () => {
  await withEnv({
    TRADEMIND_API_TOKEN: "app-secret",
    DHAN_CLIENT_ID: "server-client",
    DHAN_ACCESS_TOKEN: "server-broker-secret",
    MAX_ORDER_QTY: "1"
  }, async () => {
    await withFetch(async (calls) => {
      const response = await orderRequest("Bearer app-secret", { ...orderBody, quantity: 2 });
      assert.equal(response.status, 400);
      assert.equal(calls.length, 0);
    });
  });
});

test("Dhan live order modification is blocked until reservation adjustment exists", async () => {
  await withEnv({
    TRADEMIND_API_TOKEN: "app-secret",
    DHAN_CLIENT_ID: "server-client",
    DHAN_ACCESS_TOKEN: "server-broker-secret",
    TRADE_EXECUTION_ENABLED: "true",
    TRADE_EXECUTION_MODE: "live",
    TRADEMIND_ENABLE_LIVE_TRADING: "true",
    TRADEMIND_LIVE_TRADING_ACK: "I_UNDERSTAND_LIVE_ORDERS",
    MAX_ORDER_QTY: "5"
  }, async () => {
    await withFetch(async (calls) => {
      const response = await app.request("/api/dhan/orders/12345", {
        method: "PUT",
        headers: { Authorization: "Bearer app-secret", "Content-Type": "application/json" },
        body: JSON.stringify({ quantity: 1, orderType: "LIMIT", price: 100 })
      });
      assert.equal(response.status, 503);
      assert.equal((await response.json()).code, "LIVE_MODIFICATION_DISABLED");
      assert.equal(calls.length, 0);
    });
  });
});

test("Dhan reservation release requires a separately configured operator identity", async () => {
  await withEnv({ TRADEMIND_API_TOKEN: "app-secret" }, async () => {
    const response = await app.request(
      "/api/dhan/risk-reservations/0123456789abcdef01234567/release",
      {
        method: "POST",
        headers: { Authorization: "Bearer app-secret", "Content-Type": "application/json" },
        body: JSON.stringify({ reason: "Broker confirmed no order was filled" })
      }
    );
    assert.equal(response.status, 503);
  });
});

test("Dhan reservation release rejects an invalid operator token before database access", async () => {
  await withEnv({
    TRADEMIND_API_TOKEN: "app-secret",
    TRADE_RISK_OPERATOR_TOKEN: "separate-operator-secret",
    TRADE_RISK_OPERATOR_ID: "risk-operator-1"
  }, async () => {
    const response = await app.request(
      "/api/dhan/risk-reservations/0123456789abcdef01234567/release",
      {
        method: "POST",
        headers: {
          Authorization: "Bearer app-secret",
          "X-Trade-Operator-Token": "wrong",
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ reason: "Broker confirmed no order was filled" })
      }
    );
    assert.equal(response.status, 401);
  });
});

test("Dhan order cancellation remains sandboxed by default", async () => {
  await withEnv({
    TRADEMIND_API_TOKEN: "app-secret",
    DHAN_CLIENT_ID: "server-client",
    DHAN_ACCESS_TOKEN: "server-broker-secret"
  }, async () => {
    await withFetch(async (calls) => {
      const response = await app.request("/api/dhan/orders/12345", {
        method: "DELETE",
        headers: { Authorization: "Bearer app-secret" }
      });
      assert.equal(response.status, 200);
      assert.equal(calls[0].url, "https://sandbox.dhan.co/v2/orders/12345");
      assert.equal(calls[0].options.method, "DELETE");
    });
  });
});


test("Dhan order modification enforces quantity limits and cannot override path order ID", async () => {
  await withEnv({
    TRADEMIND_API_TOKEN: "app-secret",
    DHAN_CLIENT_ID: "server-client",
    DHAN_ACCESS_TOKEN: "server-broker-secret",
    MAX_ORDER_QTY: "2"
  }, async () => {
    await withFetch(async (calls) => {
      const invalid = await app.request("/api/dhan/orders/12345", {
        method: "PUT",
        headers: { Authorization: "Bearer app-secret", "Content-Type": "application/json" },
        body: JSON.stringify({ quantity: 3 })
      });
      assert.equal(invalid.status, 400);
      assert.equal(calls.length, 0);

      const tampered = await app.request("/api/dhan/orders/12345", {
        method: "PUT",
        headers: { Authorization: "Bearer app-secret", "Content-Type": "application/json" },
        body: JSON.stringify({ orderId: "99999", quantity: 2 })
      });
      assert.equal(tampered.status, 400);
      assert.equal(calls.length, 0);

      const valid = await app.request("/api/dhan/orders/12345", {
        method: "PUT",
        headers: { Authorization: "Bearer app-secret", "Content-Type": "application/json" },
        body: JSON.stringify({ quantity: 2 })
      });
      assert.equal(valid.status, 200);
      assert.equal(calls[0].url, "https://sandbox.dhan.co/v2/orders");
      assert.equal(JSON.parse(calls[0].options.body).orderId, "12345");
    });
  });
});
