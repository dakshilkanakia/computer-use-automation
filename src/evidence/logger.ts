/**
 * Evidence logger — structured JSONL per run + screenshots.
 *
 * Every run (discovery or replay) gets a directory under /evidence:
 *   evidence/<runId>/run.jsonl        structured event log (what + why)
 *   evidence/<runId>/NN-<label>.png   screenshots at key moments / on failure
 *
 * All strings pass through the Redactor before hitting disk.
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "playwright";
import { Redactor } from "../safety/redact.js";

export type RunKind = "discovery" | "replay";

export class RunLogger {
  readonly runId: string;
  readonly dir: string;
  readonly screenshots: string[] = [];
  private shotCounter = 0;

  constructor(kind: RunKind, private redactor: Redactor, baseDir = join(process.cwd(), "evidence")) {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    this.runId = `${kind}-${stamp}`;
    this.dir = join(baseDir, this.runId);
    mkdirSync(this.dir, { recursive: true });
  }

  get logFile(): string {
    return join(this.dir, "run.jsonl");
  }

  log(event: string, data: Record<string, unknown> = {}): void {
    const line = this.redactor.redact(
      JSON.stringify({ ts: new Date().toISOString(), event, ...data })
    );
    appendFileSync(this.logFile, line + "\n");
  }

  async screenshot(page: Page, label: string): Promise<string> {
    const file = join(this.dir, `${String(this.shotCounter++).padStart(2, "0")}-${label}.png`);
    try {
      await page.screenshot({ path: file, timeout: 5000 });
      this.screenshots.push(file);
      this.log("screenshot", { label, file });
    } catch (e) {
      this.log("screenshot_failed", { label, error: String(e) });
    }
    return file;
  }
}
