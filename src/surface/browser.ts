/**
 * Playwright implementation of the Surface interface.
 *
 * Perception deliberately does NOT assume a clean DOM: elements are found by
 * scanning for interactive tags/roles, names are derived the way a human
 * reads a legacy screen (nearest table-cell label, value text, aria), and
 * locator candidates are ranked by expected stability with structural CSS as
 * the flagged last resort.
 *
 * Every action passes two gates before touching the page:
 *   1. Policy (allowlisted action type + origin)
 *   2. ControlGate (automation may not act while a human owns the session)
 */
import { chromium, type Browser, type Locator, type Page } from "playwright";
import type { Condition, LocatorCandidate, TargetDescriptor } from "../artifact/schema.js";
import type { Policy } from "../safety/policy.js";
import type { ControlGate, ElementDigest, Observation, Surface, SurfaceAction } from "./surface.js";

interface ScannedElement {
  ref: string;
  tag: string;
  role: string;
  name: string;
  value?: string;
  candidates: LocatorCandidate[];
}

export class BrowserSurface implements Surface {
  private constructor(
    private browser: Browser,
    public readonly page: Page,
    private policy: Policy,
    private gate: ControlGate
  ) {}

  static async launch(policy: Policy, gate: ControlGate, opts: { headed?: boolean } = {}): Promise<BrowserSurface> {
    const browser = await chromium.launch({ headless: !opts.headed });
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    // tsx/esbuild --keep-names injects a `__name` helper into serialized
    // page.evaluate functions; provide it in every page context.
    await page.addInitScript("globalThis.__name = (f) => f;");
    page.setDefaultTimeout(policy.config.actionTimeoutMs);
    return new BrowserSurface(browser, page, policy, gate);
  }

  private assertAgentOwns(): void {
    if (this.gate.owner !== "agent") {
      throw new Error("Automation attempted to act while a human owns the session");
    }
  }

  // -------------------------------------------------------------------------
  // Perception
  // -------------------------------------------------------------------------

  async observe(opts: { screenshot?: boolean } = {}): Promise<Observation> {
    const scanned = await this.scanElements();
    const pageText = (await this.page.locator("body").innerText({ timeout: 5000 }).catch(() => ""))
      .replace(/\n{3,}/g, "\n\n")
      .slice(0, 4000);
    const screenshotB64 = opts.screenshot
      ? (await this.page.screenshot({ timeout: 5000 })).toString("base64")
      : undefined;
    return { url: this.page.url(), title: await this.page.title(), pageText, elements: scanned, screenshotB64 };
  }

  /**
   * Tag each interactive element with a transient data attribute and compute
   * its digest + ranked locator candidates in-page. Attributes are re-assigned
   * on every observation (they do not survive navigation, by design).
   */
  private async scanElements(): Promise<ScannedElement[]> {
    return this.page.evaluate(() => {
      const SELECTOR = 'a[href], button, input, select, textarea, [role="button"], [role="link"], [onclick]';
      const els = Array.from(document.querySelectorAll<HTMLElement>(SELECTOR)).filter((el) => {
        const r = el.getBoundingClientRect();
        const style = window.getComputedStyle(el);
        return r.width > 0 && r.height > 0 && style.visibility !== "hidden" && style.display !== "none";
      });

      const cssEscape = (s: string) => s.replace(/["\\]/g, "\\$&");
      const unique = (sel: string) => document.querySelectorAll(sel).length === 1;

      const structuralPath = (el: Element): string => {
        // nth-of-type chain, depth-limited: the fragile last resort.
        const parts: string[] = [];
        let cur: Element | null = el;
        while (cur && cur !== document.body && parts.length < 6) {
          const tag = cur.tagName.toLowerCase();
          const parent: Element | null = cur.parentElement;
          if (!parent) break;
          const sameTag = Array.from(parent.children).filter((c) => c.tagName === cur!.tagName);
          parts.unshift(sameTag.length > 1 ? `${tag}:nth-of-type(${sameTag.indexOf(cur) + 1})` : tag);
          cur = parent;
        }
        return "body " + parts.join(" > ");
      };

      /** Legacy-style label: text of the table cell immediately before this one. */
      const cellLabel = (el: Element): string => {
        const td = el.closest("td");
        const prev = td?.previousElementSibling;
        return prev?.textContent?.trim().replace(/[:*]\s*$/, "") ?? "";
      };

      return els.map((el, i) => {
        const ref = `e${i}`;
        el.setAttribute("data-cua-ref", ref);
        const tag = el.tagName.toLowerCase();
        const type = el.getAttribute("type")?.toLowerCase() ?? "";
        const explicitRole = el.getAttribute("role");
        const role =
          explicitRole ??
          (tag === "a"
            ? "link"
            : tag === "button" || type === "submit" || type === "button"
              ? "button"
              : tag === "select"
                ? "combobox"
                : tag === "input" || tag === "textarea"
                  ? "textbox"
                  : "generic");

        const text = (el.textContent ?? "").trim().replace(/\s+/g, " ").slice(0, 80);
        const valueAttr = (el as HTMLInputElement).value ?? "";
        const ariaLabel = el.getAttribute("aria-label") ?? "";
        const label = cellLabel(el);
        const name =
          ariaLabel ||
          (role === "button" || role === "link" ? text || valueAttr : label || el.getAttribute("placeholder") || el.getAttribute("name") || text);

        const candidates: { strategy: string; value: string; name?: string; rationale?: string }[] = [];
        if ((role === "button" || role === "link" || role === "combobox") && name) {
          candidates.push({
            strategy: "role",
            value: role,
            name,
            rationale: "Accessible role + name; survives markup and layout churn",
          });
        }
        const placeholder = el.getAttribute("placeholder");
        if (placeholder) {
          candidates.push({ strategy: "placeholder", value: placeholder, rationale: "Placeholder text is user-facing and stable" });
        }
        const id = el.getAttribute("id");
        if (id && unique(`#${CSS.escape(id)}`)) {
          candidates.push({ strategy: "css", value: `#${CSS.escape(id)}`, rationale: "Unique element id" });
        }
        const nameAttr = el.getAttribute("name");
        if (nameAttr) {
          const sel = `${tag}[name="${cssEscape(nameAttr)}"]`;
          if (unique(sel)) {
            candidates.push({
              strategy: "css",
              value: sel,
              rationale: label
                ? `name attribute; field labeled "${label}" in adjacent table cell (no <label> element on this legacy page)`
                : "name attribute, unique on page",
            });
          }
        }
        if ((role === "link" || role === "button") && text && text.length <= 60) {
          candidates.push({ strategy: "text", value: text, rationale: "Visible text; survives structural changes, breaks on copy changes" });
        }
        candidates.push({
          strategy: "css",
          value: structuralPath(el),
          rationale: "Structural path — fragile last resort, breaks on layout changes",
        });

        return { ref, tag, role, name: name ?? "", value: tag === "select" || tag === "input" ? valueAttr : undefined, candidates } as never;
      });
    }) as Promise<ScannedElement[]>;
  }

  // -------------------------------------------------------------------------
  // Acting — discovery path (by ref)
  // -------------------------------------------------------------------------

  async act(a: SurfaceAction): Promise<{ element?: ElementDigest; extractedText?: string }> {
    this.assertAgentOwns();
    this.policy.assertActionAllowed(a.action);

    switch (a.action) {
      case "navigate": {
        this.policy.assertUrlAllowed(a.url);
        await this.page.goto(a.url, { waitUntil: "domcontentloaded" });
        return {};
      }
      case "press": {
        await this.page.keyboard.press(a.key);
        await this.settle();
        return {};
      }
      case "click": {
        const el = await this.digestForRef(a.ref);
        await this.byRef(a.ref).click();
        await this.settle();
        return { element: el };
      }
      case "fill": {
        const el = await this.digestForRef(a.ref);
        await this.byRef(a.ref).fill(a.value);
        return { element: el };
      }
      case "select": {
        const el = await this.digestForRef(a.ref);
        await this.byRef(a.ref).selectOption({ value: a.value }).catch(async () => {
          await this.byRef(a.ref).selectOption({ label: a.value });
        });
        return { element: el };
      }
      case "extract": {
        const el = await this.digestForRef(a.ref);
        const extractedText = (await this.byRef(a.ref).innerText()).trim();
        return { element: el, extractedText };
      }
    }
  }

  private byRef(ref: string): Locator {
    return this.page.locator(`[data-cua-ref="${ref}"]`);
  }

  private async digestForRef(ref: string): Promise<ElementDigest> {
    const el = await this.byRef(ref).evaluate((node, r) => {
      void r;
      return { outer: (node as HTMLElement).outerHTML.slice(0, 200) };
    }, ref).catch(() => null);
    if (!el) throw new Error(`Stale ref "${ref}" — element no longer on page (re-observe first)`);
    // Re-scan to get fresh candidates for exactly this element.
    const scanned = await this.scanElements();
    const match = scanned.find((s) => s.ref === ref);
    if (!match) throw new Error(`Ref "${ref}" not found in current scan`);
    return match;
  }

  // -------------------------------------------------------------------------
  // Acting — replay path (by recorded TargetDescriptor)
  // -------------------------------------------------------------------------

  private candidateToLocator(c: LocatorCandidate): Locator {
    switch (c.strategy) {
      case "role":
        return this.page.getByRole(c.value as never, c.name ? { name: c.name, exact: false } : undefined);
      case "label":
        return this.page.getByLabel(c.value);
      case "placeholder":
        return this.page.getByPlaceholder(c.value);
      case "text":
        return this.page.getByText(c.value, { exact: true });
      case "css":
        return this.page.locator(c.value);
    }
  }

  /** Try candidates in recorded order; a candidate wins if it resolves to exactly one visible element. */
  async resolveTarget(target: TargetDescriptor): Promise<{ locatorIndex: number } | null> {
    for (let i = 0; i < target.candidates.length; i++) {
      const loc = this.candidateToLocator(target.candidates[i]!);
      try {
        if ((await loc.count()) === 1 && (await loc.first().isVisible())) return { locatorIndex: i };
      } catch {
        // invalid selector for this page state — try next candidate
      }
    }
    return null;
  }

  async actOnTarget(a: {
    action: "click" | "fill" | "select" | "extract";
    target: TargetDescriptor;
    value?: string;
  }): Promise<{ locatorIndex: number; extractedText?: string }> {
    this.assertAgentOwns();
    this.policy.assertActionAllowed(a.action);
    const resolved = await this.resolveTarget(a.target);
    if (!resolved) {
      throw new TargetNotFoundError(a.target);
    }
    const loc = this.candidateToLocator(a.target.candidates[resolved.locatorIndex]!);
    switch (a.action) {
      case "click":
        await loc.click();
        await this.settle();
        return resolved;
      case "fill":
        await loc.fill(a.value ?? "");
        return resolved;
      case "select":
        await loc.selectOption({ value: a.value ?? "" }).catch(async () => {
          await loc.selectOption({ label: a.value ?? "" });
        });
        return resolved;
      case "extract":
        return { ...resolved, extractedText: (await loc.innerText()).trim() };
    }
  }

  async navigate(url: string): Promise<void> {
    this.assertAgentOwns();
    this.policy.assertUrlAllowed(url);
    await this.page.goto(url, { waitUntil: "domcontentloaded" });
  }

  async press(key: string): Promise<void> {
    this.assertAgentOwns();
    await this.page.keyboard.press(key);
    await this.settle();
  }

  // -------------------------------------------------------------------------
  // Conditions
  // -------------------------------------------------------------------------

  async checkCondition(c: Condition): Promise<boolean> {
    for (const atom of c.anyOf) {
      try {
        switch (atom.kind) {
          case "urlMatches":
            if (new RegExp(atom.pattern).test(this.page.url())) return true;
            break;
          case "textVisible":
            if (await this.page.getByText(atom.text).first().isVisible({ timeout: 500 })) return true;
            break;
          case "selectorVisible":
            if (await this.page.locator(atom.selector).first().isVisible({ timeout: 500 })) return true;
            break;
        }
      } catch {
        // treat resolution errors as "condition not met"
      }
    }
    return false;
  }

  async waitForCondition(c: Condition, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await this.checkCondition(c)) return true;
      await this.page.waitForTimeout(250);
    }
    return this.checkCondition(c);
  }

  /**
   * Find the deepest element whose exact text equals `value` and build a
   * replay-durable extract target for it. Preference order:
   *   1. label-relative: the cell following a row-label cell ("New Account No.")
   *      — survives layout shifts as long as the label copy holds;
   *   2. structural path — fragile fallback.
   */
  async buildExtractTarget(value: string): Promise<import("../artifact/schema.js").TargetDescriptor | null> {
    const found = await this.page.evaluate((val) => {
      const all = Array.from(document.querySelectorAll<HTMLElement>("body *"));
      // Prefer an exact text match; fall back to the smallest element that
      // contains the value (e.g. "$4821.55" containing "4821.55").
      const deepest = (pred: (t: string) => boolean) =>
        all.filter((el) => {
          const t = el.innerText?.trim() ?? "";
          return pred(t) && !Array.from(el.children).some((c) => pred(((c as HTMLElement).innerText ?? "").trim()));
        });
      const el =
        deepest((t) => t === val)[0] ??
        deepest((t) => t.includes(val) && t.length <= val.length + 40)[0];
      if (!el) return null;
      const td = el.closest("td");
      const labelCell = td?.previousElementSibling as HTMLElement | null;
      const label = labelCell?.innerText?.trim() ?? "";
      const parts: string[] = [];
      let cur: Element | null = td ?? el;
      while (cur && cur !== document.body && parts.length < 6) {
        const parent: Element | null = cur.parentElement;
        if (!parent) break;
        const tag = cur.tagName.toLowerCase();
        const sameTag = Array.from(parent.children).filter((c) => c.tagName === cur!.tagName);
        parts.unshift(sameTag.length > 1 ? `${tag}:nth-of-type(${sameTag.indexOf(cur) + 1})` : tag);
        cur = parent;
      }
      return { label, structural: "body " + parts.join(" > ") };
    }, value);
    if (!found) return null;

    const candidates: import("../artifact/schema.js").LocatorCandidate[] = [];
    if (found.label) {
      candidates.push({
        strategy: "css",
        value: `td:text-is("${found.label}") + td`,
        rationale: `Cell adjacent to the row label "${found.label}" — survives layout changes while the label copy holds`,
      });
    }
    candidates.push({
      strategy: "css",
      value: found.structural,
      rationale: "Structural path — fragile last resort",
    });
    return { description: found.label ? `Value cell labeled "${found.label}"` : `Element containing "${value.slice(0, 30)}"`, candidates };
  }

  private async settle(): Promise<void> {
    await this.page.waitForLoadState("domcontentloaded", { timeout: this.policy.config.stepSettleTimeoutMs }).catch(() => {});
  }

  async close(): Promise<void> {
    await this.browser.close();
  }
}

export class TargetNotFoundError extends Error {
  constructor(public readonly target: TargetDescriptor) {
    super(
      `No locator candidate resolved to a unique visible element for "${target.description}" ` +
        `(tried: ${target.candidates.map((c) => `${c.strategy}=${c.value}`).join(", ")})`
    );
  }
}
