/**
 * Deterministic replay engine — the production execution path.
 *
 * Given a capability artifact + typed input params, executes the recorded
 * steps with NO model in the loop:
 *
 *   - locator resolution: ranked candidates tried in order; the winning
 *     strategy index is logged per step (a drift signal when it degrades)
 *   - waits: Playwright auto-wait per action + explicit checkpoint waits;
 *     transient slowness is absorbed by bounded timeouts, and each step gets
 *     at most one bounded retry on a timeout-class error
 *   - outcome detection: after every step (and on any step failure) the
 *     artifact's outcome detectors are evaluated:
 *       business    → returned to the caller as a legitimate result
 *       recoverable → declared recovery applied (dismiss / retry / restart),
 *                     with a guard: a flow that already executed a risky step
 *                     is never restarted (double-mutation risk) — it escalates
 *       fatal       → structured failure, evidence attached
 *   - risky steps: executed per the artifact's riskyStepPolicy
 *     (allow / confirm via operator / block)
 *   - success is asserted, not assumed: the final checkpoint must hold, and
 *     declared outputs are extracted and returned.
 */
import type {
  CapabilityArtifact,
  Condition,
  OutcomeDetector,
  ReplayResult,
  Step,
} from "../artifact/schema.js";
import type { SessionController } from "../escalation/controller.js";
import { RunLogger } from "../evidence/logger.js";
import type { Policy } from "../safety/policy.js";
import type { Redactor } from "../safety/redact.js";
import type { BrowserSurface } from "../surface/browser.js";
import { TargetNotFoundError } from "../surface/browser.js";

export interface ReplayDeps {
  surface: BrowserSurface;
  policy: Policy;
  controller: SessionController;
  redactor: Redactor;
  logger: RunLogger;
}

class BusinessOutcomeSignal extends Error {
  constructor(public readonly detector: OutcomeDetector) {
    super(detector.code);
  }
}
class FatalOutcomeSignal extends Error {
  constructor(public readonly detector: OutcomeDetector, public readonly stepId: string | null) {
    super(detector.code);
  }
}
class RestartSignal extends Error {}

export async function runReplay(
  artifact: CapabilityArtifact,
  params: Record<string, string>,
  deps: ReplayDeps
): Promise<ReplayResult> {
  const { surface, policy, controller, redactor, logger } = deps;

  // ---- validate inputs against the capability contract -------------------
  for (const spec of artifact.inputs) {
    if (spec.required && !(spec.name in params)) {
      return failure(logger, null, null, `required input "${spec.name}" supplied`, `input missing`);
    }
    if (spec.sensitive) redactor.register(params[spec.name]);
  }

  logger.log("replay_start", {
    capability: artifact.id,
    version: artifact.version,
    params: Object.fromEntries(
      artifact.inputs.map((i) => [i.name, i.sensitive ? "[REDACTED]" : params[i.name]])
    ),
  });

  const outputs: Record<string, string | number> = {};
  const restartBudget = { remaining: maxRestarts(artifact) };
  let executedRiskyStep = false;

  const substitute = (template: string): string =>
    template.replace(/\{\{(\w+)\}\}/g, (_m, name: string) => params[name] ?? "");

  const substitutePattern = (pattern: string): string =>
    pattern.replace(/\{\{(\w+)\}\}/g, (_m, name: string) =>
      (params[name] ?? "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    );

  const resolveCondition = (c: Condition): Condition => ({
    ...c,
    anyOf: c.anyOf.map((a) => (a.kind === "urlMatches" ? { ...a, pattern: substitutePattern(a.pattern) } : a)),
  });

  /** Evaluate outcome detectors against the current page. Throws typed signals. */
  const checkOutcomes = async (stepId: string | null): Promise<void> => {
    for (const det of artifact.outcomes) {
      if (!(await surface.checkCondition(resolveCondition(det.when)))) continue;
      logger.log("outcome_detected", { code: det.code, classification: det.classification, stepId });
      await logger.screenshot(surface.page, `outcome-${det.code}`);

      if (det.classification === "business") throw new BusinessOutcomeSignal(det);
      if (det.classification === "fatal") throw new FatalOutcomeSignal(det, stepId);

      // recoverable
      const rec = det.recovery;
      if (!rec) throw new FatalOutcomeSignal(det, stepId); // schema allows it; treat as fatal
      switch (rec.type) {
        case "dismiss": {
          for (let i = 0; i < rec.maxAttempts; i++) {
            await surface.actOnTarget({ action: "click", target: rec.target });
            if (!(await surface.checkCondition(resolveCondition(det.when)))) {
              logger.log("recovery_applied", { code: det.code, recovery: "dismiss" });
              return;
            }
          }
          throw new FatalOutcomeSignal(det, stepId);
        }
        case "retry": {
          logger.log("recovery_applied", { code: det.code, recovery: "retry", waitMs: rec.waitMs });
          await new Promise((r) => setTimeout(r, rec.waitMs));
          return; // caller retries the step
        }
        case "restart": {
          if (executedRiskyStep) {
            // Restarting after a mutation could apply it twice — never do this automatically.
            logger.log("restart_refused", { code: det.code, reason: "risky step already executed" });
            throw new FatalOutcomeSignal(det, stepId);
          }
          if (restartBudget.remaining <= 0) throw new FatalOutcomeSignal(det, stepId);
          restartBudget.remaining--;
          logger.log("recovery_applied", { code: det.code, recovery: "restart", remaining: restartBudget.remaining });
          throw new RestartSignal();
        }
      }
    }
  };

  const executeStep = async (step: Step): Promise<void> => {
    const value = step.value !== undefined ? substitute(step.value) : undefined;

    if (step.risky) {
      const policyForStep = artifact.risk.riskyStepPolicy;
      logger.log("risky_step", { stepId: step.id, policy: policyForStep });
      if (policyForStep === "block") {
        throw new StepFailure(step, "risky step permitted by policy", "riskyStepPolicy=block refuses execution");
      }
      if (policyForStep === "confirm") {
        const { outcome } = await controller.escalate(surface.page, logger, {
          capabilityOrGoal: `${artifact.id} v${artifact.version}`,
          stepId: step.id,
          reason: `Risky/irreversible step requires operator confirmation: ${step.target?.description ?? step.action}`,
        });
        if (outcome === "abandoned") {
          throw new StepFailure(step, "operator confirmation of risky step", "operator abandoned the run");
        }
        // "resumed" = approved; "human_completed" = the human performed it manually.
        if (outcome === "human_completed") {
          executedRiskyStep = true;
          return;
        }
      }
      executedRiskyStep = true;
    }

    const attempt = async (): Promise<void> => {
      switch (step.action) {
        case "navigate":
          await surface.navigate(value ?? artifact.app.entryUrl);
          break;
        case "press":
          await surface.press(value ?? "Enter");
          break;
        case "click":
        case "fill":
        case "select": {
          const res = await surface.actOnTarget({ action: step.action, target: step.target!, value });
          logger.log("locator_resolved", {
            stepId: step.id,
            strategyIndex: res.locatorIndex,
            strategy: step.target!.candidates[res.locatorIndex]?.strategy,
            degraded: res.locatorIndex > 0,
          });
          break;
        }
        case "extract": {
          const res = await surface.actOnTarget({ action: "extract", target: step.target! });
          let text = res.extractedText ?? "";
          if (step.parse) {
            const m = text.match(new RegExp(step.parse));
            text = m?.[1] ?? text;
          }
          outputs[step.output!] = text;
          logger.log("output_extracted", { stepId: step.id, output: step.output, value: text });
          break;
        }
      }
    };

    // One bounded retry on timeout-class errors (transient slowness).
    try {
      await attempt();
    } catch (e) {
      if (e instanceof TargetNotFoundError) throw e;
      if (/Timeout|timeout/.test(String(e))) {
        logger.log("transient_retry", { stepId: step.id, error: String(e).slice(0, 200) });
        await attempt();
      } else {
        throw e;
      }
    }

    await checkOutcomes(step.id);

    if (step.checkpoint) {
      const cp = resolveCondition(step.checkpoint);
      const ok = await surface.waitForCondition(cp, policy.config.stepSettleTimeoutMs);
      if (!ok) {
        // The checkpoint failing often means the app surfaced an error state —
        // give detectors one more look before reporting a bare failure.
        await checkOutcomes(step.id);
        throw new StepFailure(
          step,
          step.checkpoint.description ?? JSON.stringify(cp.anyOf),
          `url=${surface.page.url()} title="${await surface.page.title()}"`
        );
      }
    }
  };

  // ---- main loop, restartable once for session-expiry-class recoveries ----
  try {
    for (;;) {
      try {
        for (const step of artifact.steps) {
          logger.log("step_start", { stepId: step.id, action: step.action, note: step.note });
          await executeStep(step);
        }
        break; // all steps done
      } catch (e) {
        if (e instanceof RestartSignal) {
          logger.log("flow_restart", {});
          continue;
        }
        throw e;
      }
    }

    // ---- final verification: success is asserted, never assumed -----------
    const finalOk = await surface.waitForCondition(
      resolveCondition(artifact.successCheckpoint),
      policy.config.stepSettleTimeoutMs
    );
    if (!finalOk) {
      await checkOutcomes(null);
      await logger.screenshot(surface.page, "final-checkpoint-failed");
      return failure(
        logger,
        null,
        null,
        artifact.successCheckpoint.description ?? "success checkpoint",
        `not satisfied; url=${surface.page.url()}`
      );
    }

    await logger.screenshot(surface.page, "success");
    logger.log("replay_success", { outputs });
    return { status: "success", outputs, evidence: evidenceRef(logger) };
  } catch (e) {
    if (e instanceof BusinessOutcomeSignal) {
      logger.log("replay_business_outcome", { code: e.detector.code });
      return {
        status: "business_outcome",
        code: e.detector.code,
        message: e.detector.message,
        evidence: evidenceRef(logger),
      };
    }
    if (e instanceof FatalOutcomeSignal) {
      return failure(logger, e.stepId, null, "no fatal application state", `${e.detector.code}: ${e.detector.message}`, e.detector.code);
    }
    if (e instanceof StepFailure) {
      await logger.screenshot(surface.page, `failure-${e.step.id}`);
      return failure(logger, e.step.id, e.step.action, e.expected, e.observed);
    }
    if (e instanceof TargetNotFoundError) {
      await logger.screenshot(surface.page, "target-not-found");
      return failure(logger, null, null, `unique visible element for "${e.target.description}"`, String(e.message));
    }
    await logger.screenshot(surface.page, "unexpected-error");
    return failure(logger, null, null, "step to execute without error", String(e).slice(0, 500));
  }
}

class StepFailure extends Error {
  constructor(public readonly step: Step, public readonly expected: string, public readonly observed: string) {
    super(`Step ${step.id} failed: expected ${expected}; observed ${observed}`);
  }
}

function maxRestarts(artifact: CapabilityArtifact): number {
  return artifact.outcomes
    .filter((o) => o.recovery?.type === "restart")
    .reduce((m, o) => Math.max(m, o.recovery && o.recovery.type === "restart" ? o.recovery.maxAttempts : 0), 0);
}

function evidenceRef(logger: RunLogger) {
  return { runId: logger.runId, logFile: logger.logFile, screenshots: logger.screenshots };
}

function failure(
  logger: RunLogger,
  stepId: string | null,
  action: string | null,
  expected: string,
  observed: string,
  outcomeCode?: string
): ReplayResult {
  logger.log("replay_failure", { stepId, action, expected, observed, outcomeCode });
  return {
    status: "failure",
    failure: { stepId, action, expected, observed, ...(outcomeCode ? { outcomeCode } : {}) },
    evidence: evidenceRef(logger),
  };
}
