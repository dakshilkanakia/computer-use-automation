/**
 * Safety policy — a single, configurable gate every action passes through.
 *
 * Both discovery (LLM-chosen actions) and replay (recorded actions) call
 * Policy.assertAllowed before anything touches the page. There is exactly one
 * choke point, so neither path can act outside the allowlist.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

export interface PolicyConfig {
  allowedOrigins: string[];
  allowedActions: string[];
  maxSteps: number;
  actionTimeoutMs: number;
  stepSettleTimeoutMs: number;
  riskyDefaults: { discovery: "allow" | "confirm" | "block"; replay: "allow" | "confirm" | "block" };
}

export class PolicyViolation extends Error {
  constructor(public readonly reason: string) {
    super(`Policy violation: ${reason}`);
  }
}

export class Policy {
  constructor(public readonly config: PolicyConfig) {}

  static load(path = join(process.cwd(), "config", "policy.json")): Policy {
    return new Policy(JSON.parse(readFileSync(path, "utf8")));
  }

  assertActionAllowed(action: string): void {
    if (!this.config.allowedActions.includes(action)) {
      throw new PolicyViolation(`action "${action}" is not in the allowed action list`);
    }
  }

  assertUrlAllowed(url: string): void {
    let origin: string;
    try {
      origin = new URL(url).origin;
    } catch {
      throw new PolicyViolation(`"${url}" is not a valid absolute URL`);
    }
    if (!this.config.allowedOrigins.includes(origin)) {
      throw new PolicyViolation(`origin "${origin}" is not in the allowed origin list`);
    }
  }
}
