/**
 * Operator surfaces — deliberately minimal, mocked at a clean seam.
 *
 * The OperatorInterface contract (present request → human acts on the live
 * session → signal outcome) is the real mechanism. What renders it is
 * swappable:
 *
 *  - TerminalOperator: interactive console. The browser runs headed; the
 *    intervention request (context, reason, screenshot path) prints to the
 *    terminal; the human acts directly in the live browser window and then
 *    types the outcome. This is a real, working handoff.
 *
 *  - ScriptedOperator: non-interactive stand-in for CI / offline demo runs.
 *    It "performs" the manual step itself via Playwright (simulating the
 *    human) and then signals the outcome — so escalation is exercised
 *    end-to-end even with nobody at the keyboard.
 *
 * A production operator console (queueing, auth, screen streaming) would
 * implement the same interface; see REPORT.md → Escalation & handoff.
 */
import { createInterface } from "node:readline/promises";
import type { Page } from "playwright";
import type { InterventionOutcome, InterventionRequest, OperatorInterface } from "./controller.js";

export class TerminalOperator implements OperatorInterface {
  async handle(req: InterventionRequest): Promise<InterventionOutcome> {
    const banner = `
==================== HUMAN INTERVENTION REQUIRED ====================
 Run:        ${req.runId}
 Capability: ${req.capabilityOrGoal}
 Step:       ${req.stepId ?? "(discovery)"}
 Reason:     ${req.reason}
 Current URL: ${req.url}
 Screenshot: ${req.screenshotFile}

 You now OWN the live browser session. Automation is paused and cannot
 act until you hand control back. Perform any manual steps directly in
 the browser window, then choose:

   [r] resume    — hand control back; automation continues from here
   [c] completed — you finished the task yourself; automation verifies + wraps up
   [a] abandon   — stop the run
=====================================================================`;
    console.log(banner);
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      for (;;) {
        const answer = (await rl.question("operator> ")).trim().toLowerCase();
        if (answer === "r") return "resumed";
        if (answer === "c") return "human_completed";
        if (answer === "a") return "abandoned";
        console.log("Please answer r, c, or a.");
      }
    } finally {
      rl.close();
    }
  }
}

/** Simulates a human operator for offline/CI demos. */
export class ScriptedOperator implements OperatorInterface {
  constructor(
    private page: Page,
    private script: (page: Page, req: InterventionRequest) => Promise<InterventionOutcome>
  ) {}

  async handle(req: InterventionRequest): Promise<InterventionOutcome> {
    console.log(`[scripted-operator] intervention: ${req.reason} @ ${req.url}`);
    return this.script(this.page, req);
  }
}

/** Operator that always abandons — used when running unattended with no operator available. */
export class NoOperator implements OperatorInterface {
  async handle(req: InterventionRequest): Promise<InterventionOutcome> {
    console.error(`[no-operator] intervention required but no operator attached: ${req.reason}`);
    return "abandoned";
  }
}
