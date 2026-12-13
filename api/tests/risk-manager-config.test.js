import test from "node:test";
import assert from "node:assert/strict";
import { getRiskLimits } from "../risk-manager.js";

test("quantity configuration rejects partial and fractional numeric strings", () => {
  for (const value of ["2shares", "2.5", "2e2", " 3", "", "NaN"]) {
    assert.equal(getRiskLimits({ MAX_ORDER_QTY: value }).maxOrderQuantity, 1);
  }
});

test("quantity configuration accepts integers and caps exposure", () => {
  assert.equal(getRiskLimits({ MAX_ORDER_QTY: "7" }).maxOrderQuantity, 7);
  assert.equal(getRiskLimits({ MAX_ORDER_QTY: "1000" }).maxOrderQuantity, 100);
});
