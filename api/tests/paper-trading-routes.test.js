import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  createPaperTradingApp,
  paperEngineOptionsFromEnv,
  resolvePaperSnapshotPath
} from "../paper-trading-routes.js";
import serverApp from "../server.js";

const NOW = Date.parse("2026-12-16T00:00:00.000Z");
const TOKEN = "paper-route-test-secret";
const ENV_KEYS = ["TRADEMIND_API_TOKEN", "PAPER_TRADING_SNAPSHOT_PATH"];

let orderSequence = 0;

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

async function withTempDir(callback) {
  const directory = await mkdtemp(join(tmpdir(), "rowan-paper-routes-"));
  try {
    return await callback(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function createApp(snapshotPath) {
  return createPaperTradingApp({
    snapshotPath,
    clock: () => NOW,
    idFactory: () => `paper-route-order-${++orderSequence}`,
    engineOptions: {
      initialCash: 10000,
      feeRate: 0.01,
      slippageBps: 100,
      maxOrderNotional: 5000,
      maxQuoteAgeMs: 30000
    }
  });
}

const quote = (price = 100, overrides = {}) => ({
  symbol: "INFY",
  price,
  source: "route-test-fixture",
  timestamp: new Date(NOW).toISOString(),
  ...overrides
});

const order = (overrides = {}) => ({
  symbol: "INFY",
  side: "BUY",
  quantity: 1,
  idempotencyKey: "paper-route-key-0001",
  ...overrides
});

const postOrder = (app, body, { token = TOKEN, headers = {} } = {}) =>
  app.request("/api/paper/order", {
    method: "POST",
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      "Content-Type": "application/json",
      ...headers
    },
    body: typeof body === "string" ? body : JSON.stringify(body)
  });

const getPortfolio = (app, token = TOKEN) =>
  app.request("/api/paper/portfolio", {
    headers: token ? { Authorization: `Bearer ${token}` } : {}
  });

test("paper routes are mounted on the API server and fail closed without auth", async () => {
  await withEnv({}, async () => {
    const response = await serverApp.request("/api/paper/portfolio");
    assert.equal(response.status, 503);
  });
});

test("paper routes require the application bearer token", async () => {
  await withEnv({ TRADEMIND_API_TOKEN: TOKEN }, async () => {
    await withTempDir(async (directory) => {
      const app = createApp(join(directory, "paper.json"));
      assert.equal((await getPortfolio(app, null)).status, 401);
      assert.equal((await getPortfolio(app, "wrong-token")).status, 401);
      assert.equal((await postOrder(app, { order: order(), quote: quote() }, { token: null })).status, 401);
    });
  });
});

test("paper order submit fills offline, persists a snapshot and updates the portfolio", async () => {
  await withEnv({ TRADEMIND_API_TOKEN: TOKEN }, async () => {
    await withTempDir(async (directory) => {
      const path = join(directory, "paper.json");
      const app = createApp(path);

      const originalFetch = globalThis.fetch;
      globalThis.fetch = async () => {
        throw new Error("paper routes must not use the network");
      };
      try {
        const response = await postOrder(app, { order: order(), quote: quote(100) });
        assert.equal(response.status, 200);
        const payload = await response.json();
        assert.equal(payload.success, true);
        assert.equal(payload.accepted, true);
        assert.equal(payload.status, "filled");
        assert.equal(payload.order.symbol, "INFY");
        assert.equal(payload.order.fillPrice, 101);
        assert.equal(payload.order.quoteSource, "route-test-fixture");

        const portfolio = await (await getPortfolio(app)).json();
        assert.equal(portfolio.success, true);
        assert.equal(portfolio.positions.INFY.quantity, 1);
        assert.equal(portfolio.orderCount, 1);
        assert.ok(portfolio.cash < 10000);

        const persisted = JSON.parse(await readFile(path, "utf8"));
        assert.equal(persisted.schemaVersion, 1);
        assert.equal(persisted.orders.length, 1);
      } finally {
        globalThis.fetch = originalFetch;
      }
    });
  });
});

test("paper state reloads from the snapshot after a restart", async () => {
  await withEnv({ TRADEMIND_API_TOKEN: TOKEN }, async () => {
    await withTempDir(async (directory) => {
      const path = join(directory, "paper.json");
      const before = createApp(path);
      const accepted = await (await postOrder(before, {
        order: order({ idempotencyKey: "restart-key-000001" }),
        quote: quote(100)
      })).json();
      const beforeRestart = await (await getPortfolio(before)).json();

      // A fresh app instance with the same path is a process restart: all
      // state must come back from disk, not from the previous instance.
      const restarted = createApp(path);
      const portfolio = await (await getPortfolio(restarted)).json();
      assert.equal(portfolio.orderCount, 1);
      assert.equal(portfolio.tradeCount, 1);
      assert.equal(portfolio.positions.INFY.quantity, 1);
      assert.equal(portfolio.cash, beforeRestart.cash);
      assert.deepEqual(portfolio.positions, beforeRestart.positions);

      const replay = await (await postOrder(restarted, {
        order: order({ idempotencyKey: "restart-key-000001" }),
        quote: quote(999)
      })).json();
      assert.deepEqual(replay.order, accepted.order);

      const sell = await postOrder(restarted, {
        order: order({ side: "SELL", idempotencyKey: "restart-key-000002" }),
        quote: quote(110)
      });
      assert.equal(sell.status, 200);
      const afterSell = await (await getPortfolio(restarted)).json();
      assert.deepEqual(afterSell.positions, {});
      assert.equal(afterSell.tradeCount, 2);
      assert.ok(afterSell.realizedPnl > 0);
    });
  });
});

test("paper routes reject a tampered snapshot and never overwrite it", async () => {
  await withEnv({ TRADEMIND_API_TOKEN: TOKEN }, async () => {
    await withTempDir(async (directory) => {
      const path = join(directory, "paper.json");
      const app = createApp(path);
      assert.equal((await postOrder(app, { order: order(), quote: quote(100) })).status, 200);

      const snapshot = JSON.parse(await readFile(path, "utf8"));
      snapshot.cash += 500;
      const tampered = JSON.stringify(snapshot);
      await writeFile(path, tampered);

      const restarted = createApp(path);
      const portfolioResponse = await getPortfolio(restarted);
      assert.equal(portfolioResponse.status, 500);
      const portfolioError = await portfolioResponse.json();
      assert.equal(portfolioError.code, "PAPER_SNAPSHOT_INVALID");
      assert.match(portfolioError.error, /reconcile/i);

      const orderResponse = await postOrder(restarted, {
        order: order({ idempotencyKey: "tampered-key-0001" }),
        quote: quote(100)
      });
      assert.equal(orderResponse.status, 500);
      assert.equal((await orderResponse.json()).code, "PAPER_SNAPSHOT_INVALID");
      assert.equal(await readFile(path, "utf8"), tampered);
    });
  });
});

test("paper routes reject malformed snapshot JSON through the route", async () => {
  await withEnv({ TRADEMIND_API_TOKEN: TOKEN }, async () => {
    await withTempDir(async (directory) => {
      const path = join(directory, "paper.json");
      await writeFile(path, "{not-json");
      const response = await getPortfolio(createApp(path));
      assert.equal(response.status, 500);
      const payload = await response.json();
      assert.equal(payload.code, "PAPER_SNAPSHOT_INVALID");
      assert.match(payload.error, /malformed/i);
    });
  });
});

test("invalid orders and stale quotes are rejected without persisting state", async () => {
  await withEnv({ TRADEMIND_API_TOKEN: TOKEN }, async () => {
    await withTempDir(async (directory) => {
      const path = join(directory, "paper.json");
      const app = createApp(path);

      const empty = await (await getPortfolio(app)).json();
      assert.equal(empty.cash, 10000);
      assert.deepEqual(empty.positions, {});

      const badQuantity = await postOrder(app, {
        order: order({ quantity: 0 }),
        quote: quote(100)
      });
      assert.equal(badQuantity.status, 400);
      assert.equal((await badQuantity.json()).code, "PAPER_ORDER_INVALID");

      const stale = await postOrder(app, {
        order: order({ idempotencyKey: "stale-quote-key-001" }),
        quote: quote(100, { timestamp: new Date(NOW - 60000).toISOString() })
      });
      assert.equal(stale.status, 400);
      assert.equal((await stale.json()).code, "PAPER_QUOTE_STALE");

      await assert.rejects(readFile(path, "utf8"), (error) => error.code === "ENOENT");
    });
  });
});

test("a failed snapshot write rolls the ledger back instead of acknowledging the order", async () => {
  await withEnv({ TRADEMIND_API_TOKEN: TOKEN }, async () => {
    await withTempDir(async (directory) => {
      const path = join(directory, "paper.json");
      const app = createApp(path);
      assert.equal((await postOrder(app, {
        order: order({ idempotencyKey: "persisted-before-failure-01" }),
        quote: quote(100)
      })).status, 200);
      const beforeFailure = await (await getPortfolio(app)).json();

      // Replace the snapshot file with a directory so the next atomic rename
      // must fail, simulating a crash/disk failure during persistence.
      await rm(path);
      await mkdir(path);

      const response = await postOrder(app, {
        order: order({ idempotencyKey: "fails-to-persist-key-01" }),
        quote: quote(100)
      });
      assert.equal(response.status, 500);
      assert.equal((await response.json()).code, "PAPER_PERSISTENCE_FAILED");

      const portfolio = await (await getPortfolio(app)).json();
      assert.equal(portfolio.orderCount, beforeFailure.orderCount);
      assert.equal(portfolio.tradeCount, beforeFailure.tradeCount);
      assert.deepEqual(portfolio.positions, beforeFailure.positions);
      assert.equal(portfolio.cash, beforeFailure.cash);
    });
  });
});

test("concurrent paper orders serialize and leave one complete snapshot", async () => {
  await withEnv({ TRADEMIND_API_TOKEN: TOKEN }, async () => {
    await withTempDir(async (directory) => {
      const path = join(directory, "paper.json");
      const app = createApp(path);
      const responses = await Promise.all([
        postOrder(app, { order: order({ quantity: 1, idempotencyKey: "concurrent-key-0001" }), quote: quote(100) }),
        postOrder(app, { order: order({ quantity: 2, idempotencyKey: "concurrent-key-0002" }), quote: quote(101) })
      ]);
      assert.deepEqual(responses.map((response) => response.status), [200, 200]);

      const restarted = createApp(path);
      const portfolio = await (await getPortfolio(restarted)).json();
      assert.equal(portfolio.orderCount, 2);
      assert.equal(portfolio.tradeCount, 2);
      assert.equal(portfolio.positions.INFY.quantity, 3);
    });
  });
});

test("paper order bodies are bounded", async () => {
  await withEnv({ TRADEMIND_API_TOKEN: TOKEN }, async () => {
    await withTempDir(async (directory) => {
      const app = createApp(join(directory, "paper.json"));
      const response = await postOrder(app, JSON.stringify({
        order: order(),
        quote: quote(),
        padding: "x".repeat(17 * 1024)
      }));
      assert.equal(response.status, 413);
    });
  });
});

test("snapshot path comes from the environment when configured", async () => {
  await withTempDir(async (directory) => {
    const path = join(directory, "env-paper.json");
    await withEnv({ TRADEMIND_API_TOKEN: TOKEN, PAPER_TRADING_SNAPSHOT_PATH: path }, async () => {
      const app = createPaperTradingApp({
        clock: () => NOW,
        engineOptions: {
          initialCash: 10000,
          feeRate: 0.01,
          slippageBps: 100,
          maxOrderNotional: 5000,
          maxQuoteAgeMs: 30000
        }
      });
      assert.equal((await postOrder(app, { order: order(), quote: quote(100) })).status, 200);
      const persisted = JSON.parse(await readFile(path, "utf8"));
      assert.equal(persisted.orders.length, 1);
    });
  });
});

test("snapshot path is bounded and defaults under the API data directory", () => {
  const fallback = resolvePaperSnapshotPath({});
  assert.ok(fallback.endsWith(join("data", "paper-portfolio.json")));
  assert.equal(
    resolvePaperSnapshotPath({ PAPER_TRADING_SNAPSHOT_PATH: "relative/paper.json" }),
    resolve("relative/paper.json")
  );
  assert.throws(
    () => resolvePaperSnapshotPath({ PAPER_TRADING_SNAPSHOT_PATH: "x".repeat(600) }),
    (error) => error.code === "PAPER_SNAPSHOT_PATH_INVALID"
  );
});

test("paper engine options from the environment are bounded to safe ranges", () => {
  const defaults = paperEngineOptionsFromEnv({});
  assert.equal(defaults.initialCash, 100000);
  assert.equal(defaults.maxOrderNotional, 10000);

  const clamped = paperEngineOptionsFromEnv({
    PAPER_INITIAL_CASH: "-5",
    PAPER_FEE_RATE: "5",
    PAPER_SLIPPAGE_BPS: "not-a-number",
    PAPER_MAX_ORDER_NOTIONAL: "0",
    PAPER_MAX_QUOTE_AGE_MS: "99999999"
  });
  assert.deepEqual(clamped, defaults);
});
