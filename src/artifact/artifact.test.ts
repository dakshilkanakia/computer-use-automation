import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { CapabilityArtifact } from "./schema.js";
import { listArtifacts, loadArtifact } from "./store.js";

test("every artifact on disk validates against the schema", () => {
  for (const a of listArtifacts()) {
    const artifact = loadArtifact(a.file);
    CapabilityArtifact.parse(artifact);
  }
});

test("recorded artifacts are parameterized, not literal transcripts", () => {
  if (!existsSync("artifacts/open-sub-account.v1.json")) return; // recorded demo not present
  const a = loadArtifact("open-sub-account");
  const fills = a.steps.filter((s) => s.action === "fill" || s.action === "select");
  assert.ok(
    fills.every((s) => /\{\{\w+\}\}/.test(s.value ?? "")),
    "fill/select steps should reference {{param}} templates"
  );
  const risky = a.steps.filter((s) => s.risky);
  assert.equal(risky.length, 1, "exactly the final confirm should be risky");
  assert.equal(a.risk.level, "mutating");
  assert.equal(a.risk.riskyStepPolicy, "confirm");
  assert.ok(a.outcomes.some((o) => o.code === "MEMBER_NOT_FOUND" && o.classification === "business"));
});

test("artifact schema rejects malformed artifacts", () => {
  assert.throws(() => CapabilityArtifact.parse({ schemaVersion: "1.0", id: "x" }));
});
