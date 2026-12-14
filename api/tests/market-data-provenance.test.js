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
