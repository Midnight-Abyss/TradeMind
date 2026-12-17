// TradeMind paper-trading API routes.
// Authenticated and fully offline: these routes never contact a broker or
// market-data provider and never enable live execution.

import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Hono } from "hono";
import { requireApplicationAuth } from "./dhan-routes.js";
import { PaperTradingEngine, PaperTradingError } from "./paper-trading-engine.js";
import { loadPaperSnapshot, savePaperSnapshot } from "./paper-trading-store.js";

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
const MAX_SNAPSHOT_PATH_LENGTH = 512;
const MAX_ORDER_BODY_BYTES = 16 * 1024;

function envNumber(env, key, fallback, min, max) {
  const value = Number(env[key]);
  if (!Number.isFinite(value) || value < min || value > max) return fallback;
  return value;
}

/** Bounded engine configuration for the paper account, overridable per test. */
export function paperEngineOptionsFromEnv(env = process.env) {
  return {
    initialCash: envNumber(env, "PAPER_INITIAL_CASH", 100000, 1, 1e9),
    feeRate: envNumber(env, "PAPER_FEE_RATE", 0.001, 0, 0.1),
    slippageBps: envNumber(env, "PAPER_SLIPPAGE_BPS", 5, 0, 1000),
    maxOrderNotional: envNumber(env, "PAPER_MAX_ORDER_NOTIONAL", 10000, 1, 1e7),
    maxQuoteAgeMs: Math.trunc(envNumber(env, "PAPER_MAX_QUOTE_AGE_MS", 30000, 1, 3600000))
  };
}

function boundedSnapshotPath(candidate) {
  if (typeof candidate !== "string" || !candidate.trim()
    || candidate.length > MAX_SNAPSHOT_PATH_LENGTH || candidate.includes("\0")) {
    throw new PaperTradingError("Paper snapshot path is invalid", "PAPER_SNAPSHOT_PATH_INVALID");
  }
  const target = resolve(candidate.trim());
  if (target.length > MAX_SNAPSHOT_PATH_LENGTH) {
    throw new PaperTradingError("Paper snapshot path is invalid", "PAPER_SNAPSHOT_PATH_INVALID");
  }
  return target;
}

/** Resolve the bounded snapshot file path; defaults under the API data directory. */
export function resolvePaperSnapshotPath(env = process.env) {
  const configured = typeof env.PAPER_TRADING_SNAPSHOT_PATH === "string"
    ? env.PAPER_TRADING_SNAPSHOT_PATH.trim()
    : "";
  return boundedSnapshotPath(configured || join(MODULE_DIR, "data", "paper-portfolio.json"));
}

async function readBoundedJson(c, maxBytes) {
  const contentLength = c.req.header("Content-Length");
  if (contentLength !== undefined) {
    if (!/^[0-9]+$/.test(contentLength)) {
      return { ok: false, status: 400, error: "Invalid Content-Length header" };
    }
    if (Number(contentLength) > maxBytes) {
      return { ok: false, status: 413, error: "Request body is too large" };
    }
  }

  const body = c.req.raw.body;
  if (!body) return { ok: false, status: 400, error: "Invalid JSON request body" };

  const reader = body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        return { ok: false, status: 413, error: "Request body is too large" };
      }
      chunks.push(value);
    }
  } catch {
    return { ok: false, status: 400, error: "Unable to read request body" };
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // The stream may already have been cancelled.
    }
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }

  let parsed;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return { ok: false, status: 400, error: "Invalid JSON request body" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, status: 400, error: "JSON request body must be an object" };
  }
  return { ok: true, value: parsed };
}

function paperErrorStatus(error) {
  switch (error?.code) {
    case "PAPER_SNAPSHOT_INVALID":
    case "PAPER_SNAPSHOT_TOO_LARGE":
    case "PAPER_SNAPSHOT_PATH_INVALID":
      return 500;
    case "PAPER_RISK_LIMIT":
      return 403;
    case "PAPER_INSUFFICIENT_CASH":
    case "PAPER_INSUFFICIENT_POSITION":
      return 409;
    default:
      return 400;
  }
}

function paperErrorPayload(error) {
  if (error instanceof PaperTradingError) {
    return { success: false, error: error.message, code: error.code };
  }
  return { success: false, error: "Paper trading request failed", code: "PAPER_INTERNAL_ERROR" };
}

/**
 * Build the paper-trading Hono app. Each instance owns one in-memory engine
 * backed by one snapshot file, so creating a new instance against the same
 * path reproduces a process restart.
 */
export function createPaperTradingApp(options = {}) {
  const app = new Hono();
  app.use("/api/paper/*", requireApplicationAuth());

  const clock = typeof options.clock === "function" ? options.clock : () => Date.now();
  const idFactory = typeof options.idFactory === "function" ? options.idFactory : randomUUID;
  let config = null;
  let engine = null;
  let engineLoad = null;
  let fatalError = null;
  let queue = Promise.resolve();

  function getConfig() {
    if (!config) {
      config = {
        snapshotPath: options.snapshotPath === undefined
          ? resolvePaperSnapshotPath()
          : boundedSnapshotPath(options.snapshotPath),
        engineOptions: {
          ...paperEngineOptionsFromEnv(),
          ...(options.engineOptions || {}),
          clock,
          idFactory
        }
      };
    }
    return config;
  }

  async function loadEngine() {
    const { snapshotPath, engineOptions } = getConfig();
    try {
      engine = await loadPaperSnapshot(snapshotPath, engineOptions);
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
      engine = new PaperTradingEngine(engineOptions);
    }
    return engine;
  }

  async function getEngine() {
    if (engine) return engine;
    // A snapshot that fails validation is fatal until restart: never reset it.
    if (fatalError) throw fatalError;
    if (!engineLoad) {
      engineLoad = loadEngine()
        .catch((error) => {
          fatalError = error;
          throw error;
        })
        .finally(() => {
          engineLoad = null;
        });
    }
    return engineLoad;
  }

  function withLock(task) {
    const run = queue.then(task, task);
    queue = run.then(() => undefined, () => undefined);
    return run;
  }

  app.post("/api/paper/order", async (c) => {
    const parsed = await readBoundedJson(c, MAX_ORDER_BODY_BYTES);
    if (!parsed.ok) {
      return c.json({ success: false, error: parsed.error }, parsed.status);
    }

    const body = parsed.value;
    const nested = body.order;
    const order = nested && typeof nested === "object" && !Array.isArray(nested)
      ? { ...nested }
      : {
          symbol: body.symbol,
          side: body.side,
          quantity: body.quantity,
          orderType: body.orderType,
          idempotencyKey: body.idempotencyKey
        };
    if (order.idempotencyKey === undefined) {
      const headerKey = c.req.header("Idempotency-Key");
      if (headerKey) order.idempotencyKey = headerKey;
    }

    try {
      const result = await withLock(async () => {
        const paper = await getEngine();
        const { snapshotPath, engineOptions } = getConfig();
        const checkpoint = paper.snapshot();
        const accepted = paper.submitMarketOrder(order, body.quote);
        try {
          await mkdir(dirname(snapshotPath), { recursive: true });
          await savePaperSnapshot(paper, snapshotPath);
        } catch (error) {
          // The fill was not persisted: roll the in-memory ledger back so a
          // crash or disk failure can never acknowledge an unpersisted order.
          engine = PaperTradingEngine.fromSnapshot(checkpoint, engineOptions);
          throw error;
        }
        return accepted;
      });
      return c.json({ success: true, ...result });
    } catch (error) {
      if (error instanceof PaperTradingError) {
        return c.json(paperErrorPayload(error), paperErrorStatus(error));
      }
      return c.json(
        { success: false, error: "Paper snapshot could not be persisted", code: "PAPER_PERSISTENCE_FAILED" },
        500
      );
    }
  });

  app.get("/api/paper/portfolio", async (c) => {
    try {
      const portfolio = await withLock(async () => {
        const state = (await getEngine()).snapshot();
        return {
          schemaVersion: state.schemaVersion,
          initialCash: state.initialCash,
          cash: state.cash,
          realizedPnl: state.realizedPnl,
          positions: state.positions,
          orderCount: state.orders.length,
          tradeCount: state.trades.length,
          recentTrades: state.trades.slice(-20)
        };
      });
      return c.json({ success: true, ...portfolio });
    } catch (error) {
      if (error instanceof PaperTradingError) {
        return c.json(paperErrorPayload(error), paperErrorStatus(error));
      }
      return c.json(
        { success: false, error: "Paper snapshot could not be loaded", code: "PAPER_SNAPSHOT_INVALID" },
        500
      );
    }
  });

  return app;
}
