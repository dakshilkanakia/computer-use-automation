/**
 * Control-transfer model for human-in-the-loop escalation.
 *
 * The session has exactly one owner at a time:
 *
 *      agent ──escalate()──▶ human ──resume()──▶ agent
 *
 * - SessionController is the single source of truth for ownership. The
 *   Surface holds it as a ControlGate and refuses automated actions while
 *   owner === "human", so an agent bug cannot act during a handoff.
 * - escalate() raises an InterventionRequest carrying full context (goal,
 *   step, reason, screenshot), installs in-page listeners that record what
 *   the human does in the SAME live session, and blocks until the operator
 *   signals resume.
 * - resume() removes the listeners, returns ownership, and hands back a
 *   record of the human's actions for the evidence log.
 *
 * The operator surface itself is intentionally minimal (see operator.ts):
 * the handoff mechanism and ownership model are the real thing; the console
 * is a mock at a clean seam.
 */
import type { Page } from "playwright";
import type { RunLogger } from "../evidence/logger.js";
import type { ControlGate } from "../surface/surface.js";

export interface InterventionRequest {
  runId: string;
  capabilityOrGoal: string;
  stepId: string | null;
  reason: string;
  url: string;
  screenshotFile: string;
  raisedAt: string;
}

export interface HumanAction {
  ts: string;
  type: string; // click | input | submit | navigate
  detail: string;
}

export type InterventionOutcome = "resumed" | "human_completed" | "abandoned";

export interface OperatorInterface {
  /**
   * Present the intervention request to a human and block until they decide.
   * Returns how the intervention ended.
   */
  handle(req: InterventionRequest): Promise<InterventionOutcome>;
}

export class SessionController implements ControlGate {
  private _owner: "agent" | "human" = "agent";
  private humanActions: HumanAction[] = [];

  constructor(private operator: OperatorInterface) {}

  get owner(): "agent" | "human" {
    return this._owner;
  }

  /**
   * Hand the live session to a human. Blocks until the operator signals an
   * outcome. Returns the outcome and everything the human did meanwhile.
   */
  async escalate(
    page: Page,
    logger: RunLogger,
    ctx: { capabilityOrGoal: string; stepId: string | null; reason: string }
  ): Promise<{ outcome: InterventionOutcome; humanActions: HumanAction[] }> {
    const screenshotFile = await logger.screenshot(page, "escalation");
    const req: InterventionRequest = {
      runId: logger.runId,
      capabilityOrGoal: ctx.capabilityOrGoal,
      stepId: ctx.stepId,
      reason: ctx.reason,
      url: page.url(),
      screenshotFile,
      raisedAt: new Date().toISOString(),
    };

    this._owner = "human";
    this.humanActions = [];
    logger.log("escalation_raised", { ...req });

    await this.installHumanRecorder(page);
    const outcome = await this.operator.handle(req);
    await this.removeHumanRecorder(page).catch(() => {});

    this._owner = "agent";
    logger.log("escalation_resolved", { outcome, humanActions: this.humanActions });
    return { outcome, humanActions: [...this.humanActions] };
  }

  /**
   * Record what the human does in the live session: clicks, typed values
   * (redacted downstream), form submits, and navigations.
   */
  private async installHumanRecorder(page: Page): Promise<void> {
    await page.exposeBinding("__cuaHumanAction", (_source, type: string, detail: string) => {
      // Programmatic (agent) actions also fire DOM events; only record while a human owns the session.
      if (this._owner === "human") {
        this.humanActions.push({ ts: new Date().toISOString(), type, detail });
      }
    }).catch(() => {}); // binding may already exist from a prior escalation

    const installer = () => {
      const w = window as unknown as { __cuaHumanAction?: (t: string, d: string) => void; __cuaRecorderInstalled?: boolean };
      if (w.__cuaRecorderInstalled) return;
      w.__cuaRecorderInstalled = true;
      const describe = (el: Element | null): string => {
        if (!el) return "?";
        const e = el as HTMLElement;
        const txt = (e.innerText ?? "").trim().slice(0, 40);
        return `${e.tagName.toLowerCase()}${e.getAttribute("name") ? `[name=${e.getAttribute("name")}]` : ""}${txt ? ` "${txt}"` : ""}`;
      };
      document.addEventListener("click", (ev) => w.__cuaHumanAction?.("click", describe(ev.target as Element)), true);
      document.addEventListener("change", (ev) => {
        const t = ev.target as HTMLInputElement;
        w.__cuaHumanAction?.("input", `${describe(t)} = "${t.value}"`);
      }, true);
      document.addEventListener("submit", (ev) => w.__cuaHumanAction?.("submit", describe(ev.target as Element)), true);
    };
    await page.evaluate(installer).catch(() => {});
    // Re-install after each navigation the human performs, and record it.
    await page.addInitScript(installer).catch(() => {});
    page.on("framenavigated", (frame) => {
      if (frame === page.mainFrame() && this._owner === "human") {
        this.humanActions.push({ ts: new Date().toISOString(), type: "navigate", detail: frame.url() });
      }
    });
  }

  private async removeHumanRecorder(page: Page): Promise<void> {
    await page.evaluate(() => {
      (window as unknown as { __cuaRecorderInstalled?: boolean }).__cuaRecorderInstalled = false;
    });
  }
}
