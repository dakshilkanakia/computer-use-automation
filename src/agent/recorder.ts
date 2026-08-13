/**
 * Recorder — turns a successful discovery run into a capability artifact.
 *
 * Responsibilities:
 *  - capture each executed action with the element's ranked locator candidates
 *  - parameterize: literal input values in fill/select/navigate become
 *    {{param}} templates, so the artifact is invocable with new inputs
 *  - derive checkpoints: after each page-changing action, record a
 *    parameterized URL pattern the replay can assert
 *  - mark risky steps (text matches the app profile's risky patterns)
 *  - synthesize extract steps for outputs the model reported without an
 *    explicit extract action (locating the value on the final page)
 *  - merge the app profile's outcome detectors and stamp provenance
 */
import type { AgentDecision } from "./llm.js";
import type { AppProfile } from "./profile.js";
import type { ElementDigest, Surface } from "../surface/surface.js";
import {
  CapabilityArtifact,
  SCHEMA_VERSION,
  type Condition,
  type ParamSpec,
  type Step,
  type TargetDescriptor,
} from "../artifact/schema.js";
import { nextVersion } from "../artifact/store.js";

interface RecordedAction {
  decision: Extract<AgentDecision, { type: "navigate" | "click" | "fill" | "select" | "press" | "extract" }>;
  element?: ElementDigest;
  postUrl: string;
  urlChanged: boolean;
  risky: boolean;
}

export class Recorder {
  private actions: RecordedAction[] = [];

  constructor(
    private profile: AppProfile,
    private goal: string,
    private params: Record<string, string>,
    private sensitiveParams: Set<string>,
    private modelName: string,
    private runId: string,
    private evidenceDir: string
  ) {}

  record(
    decision: RecordedAction["decision"],
    element: ElementDigest | undefined,
    preUrl: string,
    postUrl: string
  ): { risky: boolean } {
    const risky =
      decision.type === "click" &&
      !!element &&
      this.profile.riskyTextPatterns.some((p) => element.name.toLowerCase().includes(p.toLowerCase()));
    this.actions.push({ decision, element, postUrl, urlChanged: preUrl !== postUrl, risky });
    return { risky };
  }

  async finalize(
    surface: Surface,
    done: Extract<AgentDecision, { type: "done" }>,
    capabilityId: string
  ): Promise<CapabilityArtifact> {
    const steps: Step[] = [];
    const extractOutputs = new Map<string, string>(); // outputName -> stepId
    let n = 0;
    const stepId = () => `s${n++}`;

    for (const a of this.actions) {
      const d = a.decision;
      switch (d.type) {
        case "navigate":
          steps.push({
            id: stepId(),
            action: "navigate",
            value: this.templateize(d.url),
            checkpoint: this.urlCheckpoint(a.postUrl),
            risky: false,
            note: d.reasoning,
          });
          break;
        case "click":
          steps.push({
            id: stepId(),
            action: "click",
            target: this.target(a.element),
            checkpoint: a.urlChanged ? this.urlCheckpoint(a.postUrl) : undefined,
            risky: a.risky,
            note: d.reasoning,
          });
          break;
        case "fill":
          steps.push({
            id: stepId(),
            action: "fill",
            target: this.target(a.element),
            value: this.templateize(d.value),
            risky: false,
            note: d.reasoning,
          });
          break;
        case "select":
          steps.push({
            id: stepId(),
            action: "select",
            target: this.target(a.element),
            value: this.templateize(d.value),
            risky: false,
            note: d.reasoning,
          });
          break;
        case "press":
          steps.push({ id: stepId(), action: "press", value: d.key, risky: false, note: d.reasoning });
          break;
        case "extract": {
          const id = stepId();
          steps.push({
            id,
            action: "extract",
            target: this.target(a.element),
            output: d.outputName,
            risky: false,
            note: d.reasoning,
          });
          extractOutputs.set(d.outputName, id);
          break;
        }
      }
    }

    // Outputs the model reported at goal_complete without an extract action:
    // synthesize an extract step against the final page so replay can produce them.
    for (const [name, value] of Object.entries(done.outputs)) {
      if (extractOutputs.has(name) || !value) continue;
      const target = await surface.buildExtractTarget(value);
      if (target) {
        const id = stepId();
        // If the value is numeric-like, the containing element may carry
        // decoration ("$4821.55"); record a parse pattern so replay returns
        // the bare value for any future input.
        const parse = /^[\d,.]+$/.test(value) ? "([\\d][\\d,.]*)" : undefined;
        steps.push({
          id,
          action: "extract",
          target,
          output: name,
          parse,
          risky: false,
          note: `Synthesized from goal_complete output "${name}" (value located on final page)`,
        });
        extractOutputs.set(name, id);
      }
    }

    const successCheckpoint: Condition = {
      anyOf: [{ kind: "textVisible", text: done.successEvidenceText }],
      description: `Success evidence reported at discovery: "${done.successEvidenceText}"`,
    };

    const mutating = this.actions.some((a) => a.risky);
    const inputs: ParamSpec[] = Object.entries(this.params).map(([name, v]) => ({
      name,
      type: "string",
      required: true,
      description: `Input parameter observed during discovery (example: ${this.sensitiveParams.has(name) ? "[REDACTED]" : v})`,
      sensitive: this.sensitiveParams.has(name),
      example: this.sensitiveParams.has(name) ? undefined : v,
    }));

    const artifact: CapabilityArtifact = {
      schemaVersion: SCHEMA_VERSION,
      id: capabilityId,
      version: nextVersion(capabilityId),
      name: capabilityId.replace(/-/g, " "),
      description: done.summary || this.goal,
      app: {
        appId: this.profile.appId,
        entryUrl: this.profile.entryUrl,
        allowedOrigins: this.profile.allowedOrigins,
      },
      inputs,
      outputs: [...extractOutputs.keys()].map((name) => ({
        name,
        type: "string",
        description: `Extracted at step ${extractOutputs.get(name)}`,
      })),
      steps,
      outcomes: this.profile.outcomes,
      successCheckpoint,
      risk: { level: mutating ? "mutating" : "read_only", riskyStepPolicy: mutating ? "confirm" : "allow" },
      provenance: {
        discoveredAt: new Date().toISOString(),
        model: this.modelName,
        runId: this.runId,
        evidenceDir: this.evidenceDir,
        goal: this.goal,
      },
    };
    return CapabilityArtifact.parse(artifact);
  }

  private target(el: ElementDigest | undefined): TargetDescriptor {
    if (!el) throw new Error("Recorded an element action without element info");
    return { description: `${el.role} "${el.name}"`, candidates: el.candidates };
  }

  /** Replace literal occurrences of input values with {{param}} templates (longest value first). */
  private templateize(s: string): string {
    let out = s;
    const entries = Object.entries(this.params).sort((a, b) => b[1].length - a[1].length);
    for (const [name, value] of entries) {
      if (value.length >= 2) out = out.split(value).join(`{{${name}}}`);
      // URL-encoded occurrences (query strings)
      const enc = encodeURIComponent(value);
      if (enc !== value && enc.length >= 2) out = out.split(enc).join(`{{${name}}}`);
    }
    return out;
  }

  /**
   * Build a parameterized URL regex checkpoint from a concrete post-action URL:
   * literal parts are regex-escaped; input values become {{param}} placeholders
   * substituted (and re-escaped) at replay time.
   */
  private urlCheckpoint(url: string): Condition {
    // Assert origin + path only: query strings carry volatile state (cache
    // busters, dismissed-dialog flags) that would make checkpoints brittle.
    const u = new URL(url);
    const templated = this.templateize(u.origin + u.pathname);
    const escaped = templated.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\\\{\\\{(\w+)\\\}\\\}/g, "{{$1}}");
    return {
      anyOf: [{ kind: "urlMatches", pattern: `^${escaped}(\\?.*)?$` }],
      description: `URL reached after this step at discovery: ${templated}`,
    };
  }
}
