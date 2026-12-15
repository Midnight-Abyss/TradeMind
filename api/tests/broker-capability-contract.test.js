import test from "node:test";
import assert from "node:assert/strict";
import { DhanBroker } from "../broker.js";

test("DhanBroker getQuotes delegates to the implemented quote endpoint", async () => {
  const broker = new DhanBroker("client", "token", true);
  let received;
  broker.adapter.getQuote = async (...args) => {
    received = args;
    return { quote: "fixture" };
  };

  const result = await broker.getQuotes("NSE_EQ", "1333");
  assert.deepEqual(received, ["NSE_EQ", "1333"]);
  assert.deepEqual(result, { quote: "fixture" });
});

test("DhanBroker reports option-chain capability as unavailable", async () => {
  const broker = new DhanBroker("client", "token", true);
  const result = await broker.getOptionChain("NSE_FNO", "13", "2026-12-31");
  assert.equal(result.available, false);
  assert.equal(result.error, "OPTION_CHAIN_NOT_IMPLEMENTED");
});
