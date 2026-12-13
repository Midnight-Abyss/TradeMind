import test from "node:test";
import assert from "node:assert/strict";
import { createReconciliationJob, parseReconciliationJob } from "../reconciliation-job.js";

const valid = {
  broker: "dhan",
  accountScope: "dhan-primary",
  correlationId: "broker-order-123456",
  idempotencyKey: "reconcile-job-123456",
  requestedAt: "2026-12-14T10:00:00.000Z",
  requestedBy: "operator-1"
};

test("creates a bounded provider-neutral reconciliation envelope", () => {
  const job = createReconciliationJob(valid);
  assert.equal(job.version, 1);
  assert.equal(job.type, "broker.reconciliation.requested");
  assert.equal(job.broker, "dhan");
  assert.equal(Object.isFrozen(job), true);
  assert.equal("accessToken" in job, false);
});

test("round trips queue payloads and rejects malformed or unsafe fields", () => {
  const job = createReconciliationJob(valid);
  assert.deepEqual(parseReconciliationJob(JSON.stringify(job)), job);
  for (const input of [
    { ...valid, broker: "unknown" },
    { ...valid, accountScope: "*" },
    { ...valid, correlationId: "short" },
    { ...valid, idempotencyKey: "short" },
    { ...valid, requestedAt: "invalid" },
    { ...valid, requestedBy: " " }
  ]) {
    assert.throws(() => createReconciliationJob(input));
  }
  assert.throws(() => parseReconciliationJob("{"));
});
