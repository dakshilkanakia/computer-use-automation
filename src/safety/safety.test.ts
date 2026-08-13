import { test } from "node:test";
import assert from "node:assert/strict";
import { Policy, PolicyViolation } from "./policy.js";
import { Redactor } from "./redact.js";

const policy = new Policy({
  allowedOrigins: ["http://localhost:4173"],
  allowedActions: ["navigate", "click", "fill"],
  maxSteps: 30,
  actionTimeoutMs: 1000,
  stepSettleTimeoutMs: 1000,
  riskyDefaults: { discovery: "allow", replay: "confirm" },
});

test("policy blocks origins outside the allowlist", () => {
  policy.assertUrlAllowed("http://localhost:4173/member/1001");
  assert.throws(() => policy.assertUrlAllowed("https://evil.example.com/"), PolicyViolation);
  assert.throws(() => policy.assertUrlAllowed("http://localhost:9999/"), PolicyViolation);
  assert.throws(() => policy.assertUrlAllowed("not-a-url"), PolicyViolation);
});

test("policy blocks actions outside the allowlist", () => {
  policy.assertActionAllowed("click");
  assert.throws(() => policy.assertActionAllowed("download"), PolicyViolation);
});

test("redactor removes registered secrets from strings and objects", () => {
  const r = new Redactor();
  r.register("123-45-6789");
  assert.equal(r.redact('typed "123-45-6789" into ssn field'), 'typed "[REDACTED]" into ssn field');
  const obj = r.redactObject({ note: "ssn=123-45-6789", nested: { v: "123-45-6789" } });
  assert.deepEqual(obj, { note: "ssn=[REDACTED]", nested: { v: "[REDACTED]" } });
});

test("redactor ignores short values that would over-redact", () => {
  const r = new Redactor();
  r.register("25"); // too short to register
  assert.equal(r.redact("deposit 25 dollars"), "deposit 25 dollars");
});
