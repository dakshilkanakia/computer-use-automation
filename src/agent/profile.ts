/**
 * App profile — curated, reviewable knowledge about one target application:
 * entry point, allowed origins, which action text marks a step risky, and the
 * outcome detectors (business / recoverable / fatal) merged into every
 * artifact recorded against the app.
 *
 * Outcome detectors are deliberately profile-level rather than inferred from
 * a single happy-path run: one discovery run cannot observe error states it
 * never hit, but the states themselves are stable app knowledge that a human
 * (or a future detector-mining process) curates once per app.
 */
import { readFileSync } from "node:fs";
import { z } from "zod";
import { OutcomeDetector } from "../artifact/schema.js";

export const AppProfile = z.object({
  appId: z.string(),
  entryUrl: z.string(),
  allowedOrigins: z.array(z.string()).min(1),
  riskyTextPatterns: z.array(z.string()),
  outcomes: z.array(OutcomeDetector),
});
export type AppProfile = z.infer<typeof AppProfile>;

export function loadAppProfile(path: string): AppProfile {
  return AppProfile.parse(JSON.parse(readFileSync(path, "utf8")));
}
