import test from "node:test";
import assert from "node:assert/strict";
import app, { latestQuote } from "../server.js";

test("latestQuote returns provider timestamp and computed percentage change", () => {
  const quote = latestQuote({
    close: [100, 105, null],
    timestamps: ["2026-12-10T00:00:00.000Z", "2026-12-11T00:00:00.000Z", "2026-12-12T00:00:00.000Z"]
  });
  assert.equal(quote.price, 105);
  assert.equal(quote.change, 5);
  assert.equal(quote.timestamp, "2026-12-11T00:00:00.000Z");
  assert.equal(quote.source, "Yahoo Finance");
});

test("latestQuote rejects empty or invalid provider data", () => {
  assert.throws(() => latestQuote({ close: [], timestamps: [] }), /empty quote series/);
  assert.throws(() => latestQuote({ close: [0, null], timestamps: ["a", "b"] }), /no valid closing price/);
});

test("static sample market signals remain disabled", async () => {
  const response = await app.request("/api/market/signals");
  assert.equal(response.status, 503);
  const body = await response.json();
  assert.equal(body.available, false);
  assert.equal(body.error, "SIGNAL_ENGINE_NOT_CONFIGURED");
});

test("unconfigured evolution, news and strategy routes do not return fabricated state", async () => {
  const checks = [
    ["/api/evolution/status", "EVOLUTION_STATE_NOT_CONFIGURED"],
    ["/api/evolution/run", "EVOLUTION_RUNNER_NOT_CONFIGURED", "POST"],
    ["/api/news", "NEWS_PROVIDER_NOT_CONFIGURED"],
    ["/api/strategy/list", "STRATEGY_REGISTRY_NOT_CONFIGURED"]
  ];
  for (const [path, error, method = "GET"] of checks) {
    const response = await app.request(path, { method });
    assert.equal(response.status, 503, path);
    const body = await response.json();
    assert.equal(body.available, false, path);
    assert.equal(body.error, error, path);
  }
});
