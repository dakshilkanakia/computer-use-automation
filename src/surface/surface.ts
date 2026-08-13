/**
 * Surface abstraction — the seam between "how we perceive/act on a surface"
 * and everything above it (agent loop, replay engine).
 *
 * The agent loop and replay engine only speak in terms of:
 *   - Observation: url/title + interactive elements with opaque refs (+ screenshot)
 *   - SurfaceAction: act on a ref (discovery) or a TargetDescriptor (replay)
 *   - Condition checks
 *
 * A legacy web app, a desktop app (via accessibility APIs), or a
 * screenshot+coordinates driver implement the same interface; artifacts and
 * the replay engine do not change. This is the heterogeneity seam described
 * in the report.
 */
import type { Condition, LocatorCandidate, TargetDescriptor } from "../artifact/schema.js";

/** One interactive element as perceived on the current screen. */
export interface ElementDigest {
  /** Opaque per-observation handle the agent uses to act ("e12"). */
  ref: string;
  tag: string;
  role: string;
  /** Best-effort human name: label text, accessible name, visible text, etc. */
  name: string;
  value?: string;
  /** Ranked locator candidates computed at perception time (most stable first). */
  candidates: LocatorCandidate[];
}

export interface Observation {
  url: string;
  title: string;
  /** Visible page text, truncated — lets the model read state without raw HTML. */
  pageText: string;
  elements: ElementDigest[];
  /** PNG base64 of the viewport, for vision models. */
  screenshotB64?: string;
}

export type SurfaceAction =
  | { action: "navigate"; url: string }
  | { action: "click"; ref: string }
  | { action: "fill"; ref: string; value: string }
  | { action: "select"; ref: string; value: string }
  | { action: "press"; key: string }
  | { action: "extract"; ref: string };

/** Who currently owns the session. Surface refuses automated actions unless owner === "agent". */
export interface ControlGate {
  readonly owner: "agent" | "human";
}

export interface Surface {
  observe(opts?: { screenshot?: boolean }): Promise<Observation>;
  /** Discovery path: act on a ref from the latest observation. Returns element info for recording. */
  act(a: SurfaceAction): Promise<{ element?: ElementDigest; extractedText?: string }>;
  /** Replay path: resolve ranked candidates to a concrete element; returns the winning strategy. */
  resolveTarget(target: TargetDescriptor): Promise<{ locatorIndex: number } | null>;
  actOnTarget(
    a: { action: "click" | "fill" | "select" | "extract"; target: TargetDescriptor; value?: string }
  ): Promise<{ locatorIndex: number; extractedText?: string }>;
  navigate(url: string): Promise<void>;
  press(key: string): Promise<void>;
  checkCondition(c: Condition): Promise<boolean>;
  waitForCondition(c: Condition, timeoutMs: number): Promise<boolean>;
  /**
   * Discovery-time helper: given a value visible on the current page, build a
   * durable TargetDescriptor for extracting it on replay (label-relative
   * locator preferred). Returns null when the value can't be located.
   */
  buildExtractTarget(value: string): Promise<TargetDescriptor | null>;
  close(): Promise<void>;
}
