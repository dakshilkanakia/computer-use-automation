/**
 * Discovery loop — LLM-driven observe → decide → act until the goal is met
 * or a stopping condition fires (max steps, dead-end, operator abandon).
 *
 * The loop is the only writer of discovery evidence and the only caller of
 * the Recorder; the DecisionMaker sees observations and returns single
 * decisions. Stuck states escalate through the SessionController, handing
 * the live session to a human and resuming afterward.
 */
import type { CapabilityArtifact } from "../artifact/schema.js";
import { saveArtifact } from "../artifact/store.js";
import type { SessionController } from "../escalation/controller.js";
import { RunLogger } from "../evidence/logger.js";
import type { Policy } from "../safety/policy.js";
import type { Redactor } from "../safety/redact.js";
import type { BrowserSurface } from "../surface/browser.js";
import type { SurfaceAction } from "../surface/surface.js";
import type { AgentDecision, DecisionMaker } from "./llm.js";
import type { AppProfile } from "./profile.js";
import { Recorder } from "./recorder.js";

export interface DiscoveryOptions {
  goal: string;
  capabilityId: string;
  params: Record<string, string>;
  sensitiveParams: Set<string>;
  useScreenshots: boolean;
}

export type DiscoveryResult =
  | { status: "recorded"; artifact: CapabilityArtifact; artifactFile: string; runId: string }
  | { status: "failed"; reason: string; runId: string };

export async function runDiscovery(
  opts: DiscoveryOptions,
  deps: {
    surface: BrowserSurface;
    decisionMaker: DecisionMaker;
    profile: AppProfile;
    policy: Policy;
    controller: SessionController;
    redactor: Redactor;
    logger: RunLogger;
  }
): Promise<DiscoveryResult> {
  const { surface, decisionMaker, profile, policy, controller, logger } = deps;
  const history: string[] = [];
  const recorder = new Recorder(
    profile,
    opts.goal,
    opts.params,
    opts.sensitiveParams,
    decisionMaker.modelName,
    logger.runId,
    logger.dir
  );

  logger.log("discovery_start", { goal: opts.goal, capabilityId: opts.capabilityId, model: decisionMaker.modelName });

  // Enter the application.
  await surface.navigate(profile.entryUrl);
  recorder.record(
    { type: "navigate", url: profile.entryUrl, reasoning: "Enter the application at its configured entry URL" },
    undefined,
    "about:blank",
    surface.page.url()
  );
  await logger.screenshot(surface.page, "entry");

  let consecutiveErrors = 0;

  for (let stepNo = 0; stepNo < policy.config.maxSteps; stepNo++) {
    const observation = await surface.observe({ screenshot: opts.useScreenshots });
    logger.log("observation", {
      step: stepNo,
      url: observation.url,
      title: observation.title,
      elementCount: observation.elements.length,
    });

    let decision: AgentDecision;
    try {
      decision = await decisionMaker.decide({ goal: opts.goal, params: opts.params, history, observation });
    } catch (e) {
      logger.log("decision_error", { error: String(e) });
      return { status: "failed", reason: `Decision maker error: ${String(e)}`, runId: logger.runId };
    }
    logger.log("decision", { step: stepNo, ...decision });

    if (decision.type === "stuck") {
      await logger.screenshot(surface.page, `stuck-step${stepNo}`);
      const { outcome } = await controller.escalate(surface.page, logger, {
        capabilityOrGoal: opts.goal,
        stepId: null,
        reason: decision.reason,
      });
      if (outcome === "abandoned") {
        return { status: "failed", reason: `Stuck and abandoned by operator: ${decision.reason}`, runId: logger.runId };
      }
      history.push(`HUMAN INTERVENTION: agent was stuck (${decision.reason}); a human operator acted on the session (outcome: ${outcome}). Re-observe and continue.`);
      continue;
    }

    if (decision.type === "done") {
      // Guard against hallucinated completion: the claimed evidence must be on screen.
      const verified = await surface.checkCondition({ anyOf: [{ kind: "textVisible", text: decision.successEvidenceText }] });
      if (!verified) {
        logger.log("done_rejected", { reason: "success evidence not visible", claimed: decision.successEvidenceText });
        history.push(`Claimed completion rejected: "${decision.successEvidenceText}" is not visible on the current page.`);
        continue;
      }
      await logger.screenshot(surface.page, "final");
      const artifact = await recorder.finalize(surface, decision, opts.capabilityId);
      const artifactFile = saveArtifact(artifact);
      logger.log("discovery_complete", { artifactFile, outputs: decision.outputs, summary: decision.summary });
      return { status: "recorded", artifact, artifactFile, runId: logger.runId };
    }

    // Concrete action.
    try {
      const preUrl = surface.page.url();
      const action = toSurfaceAction(decision);
      const { element, extractedText } = await surface.act(action);

      if (decision.type === "extract") {
        history.push(`extract ${decision.outputName} = "${extractedText ?? ""}" (${decision.reasoning})`);
      } else {
        history.push(describeAction(decision, element?.name));
      }

      const { risky } = recorder.record(decision, element, preUrl, surface.page.url());
      if (risky) logger.log("risky_action_executed", { step: stepNo, element: element?.name });
      await logger.screenshot(surface.page, `step${stepNo}-${decision.type}`);
      consecutiveErrors = 0;
    } catch (e) {
      consecutiveErrors++;
      logger.log("action_error", { step: stepNo, error: String(e), consecutiveErrors });
      history.push(`ACTION FAILED: ${decision.type} — ${String(e).slice(0, 200)}`);
      if (consecutiveErrors >= 2) {
        await logger.screenshot(surface.page, `error-step${stepNo}`);
        const { outcome } = await controller.escalate(surface.page, logger, {
          capabilityOrGoal: opts.goal,
          stepId: null,
          reason: `Two consecutive action failures; last: ${String(e).slice(0, 200)}`,
        });
        if (outcome === "abandoned") {
          return { status: "failed", reason: "Repeated action failures; operator abandoned", runId: logger.runId };
        }
        history.push("HUMAN INTERVENTION after repeated failures; re-observe and continue.");
        consecutiveErrors = 0;
      }
    }
  }

  return { status: "failed", reason: `Max steps (${policy.config.maxSteps}) reached without completing the goal`, runId: logger.runId };
}

function toSurfaceAction(d: Exclude<AgentDecision, { type: "done" | "stuck" }>): SurfaceAction {
  switch (d.type) {
    case "navigate":
      return { action: "navigate", url: d.url };
    case "click":
      return { action: "click", ref: d.ref };
    case "fill":
      return { action: "fill", ref: d.ref, value: d.value };
    case "select":
      return { action: "select", ref: d.ref, value: d.value };
    case "press":
      return { action: "press", key: d.key };
    case "extract":
      return { action: "extract", ref: d.ref };
  }
}

function describeAction(d: Exclude<AgentDecision, { type: "done" | "stuck" | "extract" }>, elementName?: string): string {
  switch (d.type) {
    case "navigate":
      return `navigate to ${d.url} (${d.reasoning})`;
    case "click":
      return `click "${elementName ?? d.ref}" (${d.reasoning})`;
    case "fill":
      return `fill "${elementName ?? d.ref}" with "${d.value}" (${d.reasoning})`;
    case "select":
      return `select "${d.value}" in "${elementName ?? d.ref}" (${d.reasoning})`;
    case "press":
      return `press ${d.key} (${d.reasoning})`;
  }
}
