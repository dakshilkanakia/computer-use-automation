/**
 * MockDecisionMaker — deterministic stand-in for the LLM.
 *
 * Purpose: (1) develop/test the loop, recorder, and replay end-to-end without
 * network or keys; (2) let reviewers run the full demo offline. It navigates
 * the mock Teller Console the way a competent agent would, using only the
 * same Observation the real model sees (no privileged access).
 *
 * The graded discovery evidence in /evidence comes from a real LLM run —
 * this class exists for the "run without live services" path in the README.
 */
import type { AgentDecision, DecisionContext, DecisionMaker } from "./llm.js";

export class MockDecisionMaker implements DecisionMaker {
  readonly modelName = "mock-scripted-v1";

  async decide(ctx: DecisionContext): Promise<AgentDecision> {
    const { observation: obs, params, goal } = ctx;
    const text = obs.pageText;
    const find = (pred: (name: string, role: string) => boolean) =>
      obs.elements.find((e) => pred(e.name.toLowerCase(), e.role));

    // Home page → search for the member.
    if (text.includes("MEMBER LOOKUP") && !text.includes("NO MATCHING")) {
      const box = find((n, r) => r === "textbox");
      const btn = find((n, r) => r === "button" && n.includes("search"));
      if (box && (box.value ?? "") === "") {
        return { type: "fill", ref: box.ref, value: params.memberId ?? "", reasoning: "Enter the member number into the lookup field" };
      }
      if (btn) return { type: "click", ref: btn.ref, reasoning: "Submit the member lookup" };
    }

    if (text.includes("NO MATCHING MEMBER RECORD")) {
      return { type: "stuck", reason: "Member lookup returned no matching record" };
    }

    // Member profile.
    if (text.includes("MEMBER PROFILE")) {
      if (/balance/i.test(goal)) {
        // Read-only goal: the savings balance is in the accounts table (page text), so extraction
        // targets the table; simplest robust extract = whole accounts table row text.
        return {
          type: "done",
          summary: "Member profile shows the accounts table with the savings balance",
          outputs: { savings_balance: text.match(/SAVINGS[^$]*\$([\d,.]+)/)?.[1] ?? "" },
          successEvidenceText: "ACCOUNTS",
          reasoning: "Balance visible on profile",
        };
      }
      const link = find((n, r) => r === "link" && n.includes("open new sub-account"));
      if (link) return { type: "click", ref: link.ref, reasoning: "Open the new sub-account form" };
    }

    // Sub-account form.
    if (text.includes("OPEN NEW SUB-ACCOUNT")) {
      const sel = find((_n, r) => r === "combobox");
      const nick = obs.elements.find((e) => e.role === "textbox" && e.candidates.some((c) => c.value.includes('name="nick"')));
      const dep = obs.elements.find((e) => e.role === "textbox" && e.candidates.some((c) => c.value.includes('name="dep"')));
      const cont = find((n, r) => r === "button" && n.includes("continue"));
      if (sel && (sel.value ?? "") === "") {
        return { type: "select", ref: sel.ref, value: params.productType ?? "SAVINGS", reasoning: "Choose the product type" };
      }
      if (nick && (nick.value ?? "") === "") {
        return { type: "fill", ref: nick.ref, value: params.nickname ?? "", reasoning: "Enter the account nickname" };
      }
      if (dep && (dep.value ?? "") === "") {
        return { type: "fill", ref: dep.ref, value: params.initialDeposit ?? "", reasoning: "Enter the initial deposit" };
      }
      if (cont) return { type: "click", ref: cont.ref, reasoning: "Continue to the review screen" };
    }

    // Review screen → confirm (the risky step).
    if (text.includes("REVIEW NEW SUB-ACCOUNT")) {
      const confirm = find((n, r) => r === "button" && n.includes("confirm"));
      if (confirm) {
        return { type: "click", ref: confirm.ref, reasoning: "Details match the parameters; confirm and open the account" };
      }
    }

    // Confirmation page → extract the new account number, then declare done.
    if (text.includes("SUB-ACCOUNT OPENED SUCCESSFULLY")) {
      const already = ctx.history.some((h) => h.includes("extract"));
      if (!already) {
        // The account number cell is bold text within the summary table — extract via page text instead.
        const acct = text.match(/New Account No\.\s*\n?\s*([\w-]+)/)?.[1] ?? "";
        return {
          type: "done",
          summary: "Sub-account opened; confirmation screen reached",
          outputs: { new_account_number: acct },
          successEvidenceText: "SUB-ACCOUNT OPENED SUCCESSFULLY",
          reasoning: "Confirmation screen shows the new account number",
        };
      }
    }

    return { type: "stuck", reason: `Mock policy has no rule for this page: ${obs.title}` };
  }
}
