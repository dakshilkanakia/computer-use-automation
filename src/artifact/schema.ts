/**
 * Capability artifact schema — the contract between discovery and replay.
 *
 * Design intent:
 *  - An artifact is a *callable capability*, not a step transcript: it declares
 *    typed inputs, typed outputs, and the outcomes a caller must handle.
 *  - It is decoupled from the model transcript. Discovery evidence (reasoning,
 *    screenshots) lives in /evidence and is referenced by provenance only.
 *  - Every element target carries *ranked locator candidates* with the
 *    reasoning recorded at discovery time, so replay can degrade gracefully
 *    and a human reviewer can judge robustness.
 *  - Outcome detectors make runtime errors first-class: a "no such member"
 *    page is a declared business outcome the caller receives, not a crash.
 */
import { z } from "zod";

export const SCHEMA_VERSION = "1.0";

// ---------------------------------------------------------------------------
// Locators
// ---------------------------------------------------------------------------

/**
 * Strategies are ordered by expected stability on legacy surfaces:
 * role/name and label survive markup churn; text survives layout changes;
 * css structural paths are the last resort and flagged as fragile.
 */
export const LocatorStrategy = z.enum(["role", "label", "placeholder", "text", "css"]);
export type LocatorStrategy = z.infer<typeof LocatorStrategy>;

export const LocatorCandidate = z.object({
  strategy: LocatorStrategy,
  /** Playwright-resolvable value. role: "role=button[name=...]" style descriptor parts. */
  value: z.string(),
  /** For role strategy: accessible name to match. */
  name: z.string().optional(),
  /** Why discovery believed this locator identifies the element (reviewer-facing). */
  rationale: z.string().optional(),
});
export type LocatorCandidate = z.infer<typeof LocatorCandidate>;

export const TargetDescriptor = z.object({
  /** Human-readable description of the element ("the member number search box"). */
  description: z.string(),
  /** Ranked candidates, most stable first. Replay tries in order. */
  candidates: z.array(LocatorCandidate).min(1),
});
export type TargetDescriptor = z.infer<typeof TargetDescriptor>;

// ---------------------------------------------------------------------------
// Conditions & waits
// ---------------------------------------------------------------------------

export const AtomicCondition = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("urlMatches"), pattern: z.string() }),
  z.object({ kind: z.literal("textVisible"), text: z.string() }),
  z.object({ kind: z.literal("selectorVisible"), selector: z.string() }),
]);
export type AtomicCondition = z.infer<typeof AtomicCondition>;

/** Satisfied when ANY listed atomic condition holds. */
export const Condition = z.object({
  anyOf: z.array(AtomicCondition).min(1),
  description: z.string().optional(),
});
export type Condition = z.infer<typeof Condition>;

// ---------------------------------------------------------------------------
// Steps
// ---------------------------------------------------------------------------

export const StepAction = z.enum(["navigate", "click", "fill", "select", "press", "extract"]);
export type StepAction = z.infer<typeof StepAction>;

export const Step = z.object({
  id: z.string(),
  action: StepAction,
  /** navigate: URL template. fill/select/press: value template. Templates may reference inputs as {{name}}. */
  value: z.string().optional(),
  target: TargetDescriptor.optional(),
  /**
   * Checkpoint asserted AFTER the action settles. Replay fails loudly here
   * instead of blindly proceeding when the app landed somewhere unexpected.
   */
  checkpoint: Condition.optional(),
  /** For action=extract: output name this step populates. */
  output: z.string().optional(),
  /** Regex with one capture group applied to extracted text (optional cleanup). */
  parse: z.string().optional(),
  /** Marked risky/irreversible (e.g. final confirm that mutates a record). */
  risky: z.boolean().default(false),
  /** Reviewer-facing note recorded at discovery time. */
  note: z.string().optional(),
});
export type Step = z.infer<typeof Step>;

// ---------------------------------------------------------------------------
// Outcomes — the error taxonomy
// ---------------------------------------------------------------------------

/**
 * business    → legitimate result the caller must handle ("no such member").
 * recoverable → replay applies the declared recovery and continues.
 * fatal       → stop; report structured failure; candidate for escalation.
 */
export const OutcomeClass = z.enum(["business", "recoverable", "fatal"]);
export type OutcomeClass = z.infer<typeof OutcomeClass>;

export const Recovery = z.discriminatedUnion("type", [
  /** Click something to dismiss a known interstitial/dialog, then re-check state. */
  z.object({ type: z.literal("dismiss"), target: TargetDescriptor, maxAttempts: z.number().int().min(1).default(1) }),
  /** Wait and retry the current step (transient slowness). */
  z.object({ type: z.literal("retry"), waitMs: z.number().int().min(0), maxAttempts: z.number().int().min(1).default(2) }),
  /** Restart the whole flow from the entry URL once (session expiry). */
  z.object({ type: z.literal("restart"), maxAttempts: z.number().int().min(1).default(1) }),
]);
export type Recovery = z.infer<typeof Recovery>;

export const OutcomeDetector = z.object({
  /** Stable machine code the caller switches on, e.g. "MEMBER_NOT_FOUND". */
  code: z.string(),
  classification: OutcomeClass,
  /** Page condition that signals this outcome. Checked after every step. */
  when: Condition,
  /** Caller-facing explanation. */
  message: z.string(),
  /** Required when classification=recoverable. */
  recovery: Recovery.optional(),
});
export type OutcomeDetector = z.infer<typeof OutcomeDetector>;

// ---------------------------------------------------------------------------
// Capability contract
// ---------------------------------------------------------------------------

export const ParamSpec = z.object({
  name: z.string(),
  type: z.enum(["string", "number"]),
  required: z.boolean().default(true),
  description: z.string(),
  /** Sensitive params are never persisted or logged in clear text. */
  sensitive: z.boolean().default(false),
  example: z.string().optional(),
});
export type ParamSpec = z.infer<typeof ParamSpec>;

export const OutputSpec = z.object({
  name: z.string(),
  type: z.enum(["string", "number"]),
  description: z.string(),
});
export type OutputSpec = z.infer<typeof OutputSpec>;

export const CapabilityArtifact = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  /** Stable capability identity; version increments on re-record. */
  id: z.string(),
  version: z.number().int().min(1),
  name: z.string(),
  description: z.string(),

  /** Target application binding. */
  app: z.object({
    appId: z.string(),
    entryUrl: z.string(),
    /** Origins replay is allowed to touch; also enforced by global policy. */
    allowedOrigins: z.array(z.string()).min(1),
  }),

  inputs: z.array(ParamSpec),
  outputs: z.array(OutputSpec),
  steps: z.array(Step).min(1),
  outcomes: z.array(OutcomeDetector),

  /** Final condition proving the goal state was actually reached. */
  successCheckpoint: Condition,

  risk: z.object({
    level: z.enum(["read_only", "mutating"]),
    /**
     * How replay treats steps marked risky:
     *  - "allow": proceed (approved capability)
     *  - "confirm": pause + require operator confirmation (default for mutating)
     *  - "block": refuse to execute
     */
    riskyStepPolicy: z.enum(["allow", "confirm", "block"]).default("confirm"),
  }),

  /** Where this came from — pointer to evidence, never the transcript itself. */
  provenance: z.object({
    discoveredAt: z.string(),
    model: z.string(),
    runId: z.string(),
    evidenceDir: z.string(),
    goal: z.string(),
  }),
});
export type CapabilityArtifact = z.infer<typeof CapabilityArtifact>;

// ---------------------------------------------------------------------------
// Replay result contract — what a calling agent receives
// ---------------------------------------------------------------------------

export interface EvidenceRef {
  runId: string;
  logFile: string;
  screenshots: string[];
}

export type ReplayResult =
  | { status: "success"; outputs: Record<string, string | number>; evidence: EvidenceRef }
  | {
      /** Legitimate result of executing the capability — not an error. */
      status: "business_outcome";
      code: string;
      message: string;
      evidence: EvidenceRef;
    }
  | {
      status: "failure";
      failure: {
        stepId: string | null;
        action: string | null;
        expected: string;
        observed: string;
        outcomeCode?: string;
      };
      evidence: EvidenceRef;
    }
  | {
      /** Run was handed to a human; resolution says how it ended. */
      status: "escalated";
      resolution: "human_completed" | "human_resumed_then_success" | "abandoned";
      outputs?: Record<string, string | number>;
      evidence: EvidenceRef;
    };
