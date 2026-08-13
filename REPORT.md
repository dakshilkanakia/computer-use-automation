# Design Report

## Architecture

Single Node/TypeScript process, five layers with one-way dependencies:

```
CLI ─▶ discovery loop (LLM)  ─▶ recorder ─▶ artifact store
   ─▶ replay engine (no LLM) ────────────────────┘
            │                │
            ▼                ▼
        Surface (perceive/act seam) ─▶ Playwright ─▶ target app
            ▲                ▲
        Policy gate      SessionController (ownership)
```

Key decisions:

- **One choke point for acting.** Every page interaction — whether chosen by the
  LLM during discovery or read from an artifact during replay — goes through
  `Surface.act`, which enforces the safety policy (origin + action allowlist)
  and session ownership. Neither path can bypass it, so guardrails are a property
  of the system, not of each caller's discipline.
- **The brain is a seam.** The discovery loop depends on a `DecisionMaker`
  interface (observation in, one decision out). The Anthropic implementation
  uses tool use + vision; a deterministic mock implements the same interface for
  offline development, CI, and reviewer runs without a key. The loop, recorder,
  and evidence pipeline are identical in both modes.
- **Perception does not assume a clean DOM.** Observation = URL + title +
  visible text + a scan of interactive elements (with names derived the way a
  human reads a legacy screen, e.g. the adjacent table-cell label when no
  `<label>` exists) + a screenshot for the vision model. This biases the design
  toward surfaces where the DOM is hostile and the screen is the only truth.
- **Single process, no queues.** The interesting problems here are the artifact
  contract, determinism, and control transfer — not distributed plumbing. The
  brief explicitly discourages premature infrastructure; the seams (Surface,
  DecisionMaker, OperatorInterface, artifact store) are where services would
  split later.

## Artifact schema

An artifact is a **callable capability, not a step transcript** (`src/artifact/schema.ts`):

- **Contract first:** typed `inputs` (with `sensitive` flags), typed `outputs`,
  and `outcomes` — the set of non-success results a caller must be prepared to
  handle. A calling agent can read the JSON and know what to send, what it gets
  back, and what can happen.
- **Steps carry ranked locator candidates**, most-stable-first, each with the
  robustness rationale recorded at discovery time (`role+name` → user-facing
  attributes → unique `name`/`id` attribute selectors → visible text →
  structural CSS flagged as "fragile last resort"). This makes robustness
  reviewable, and replay degradation observable (see below).
- **Checkpoints are recorded, not assumed.** Every page-changing step gets a
  parameterized URL checkpoint (origin + path; query strings are treated as
  volatile), and the artifact ends with a `successCheckpoint` taken from
  evidence text the model saw on the final screen. Replay asserts state; it
  never infers success from "the click didn't throw".
- **Parameterization at record time.** Literal input values in fills, selects,
  and URLs become `{{param}}` templates, so one recording is invocable with new
  inputs (the demo replays with a different member and product than discovery).
- **Outcome detectors live in a per-app profile** (`config/app.meridian.json`)
  and are merged into every artifact recorded against that app. A single
  happy-path run cannot observe error states it never hit, but those states are
  stable *app* knowledge, not *flow* knowledge — so they are curated once per
  app, reviewable, and shared by all capabilities on it.
- **Versioned + provenance.** Re-recording increments the version; provenance
  points at the discovery run's evidence directory (model, run id, goal) —
  decoupled from the raw model transcript.
- Outputs the model reported without an explicit extract action get a
  **synthesized extract step** (label-relative locator preferred, numeric parse
  pattern when the value is embedded in decorated text), so replay can produce
  every declared output.

## Determinism & error handling

Replay (`src/replay/engine.ts`) executes steps with no model anywhere:

- **Locators:** candidates tried in recorded order; a candidate wins only if it
  resolves to exactly one visible element. The winning strategy index is logged
  per step — index > 0 is a drift signal you can alert on long before the flow
  actually breaks.
- **Waits:** Playwright auto-wait per action, explicit bounded waits on
  checkpoints, and at most one bounded retry per step on timeout-class errors
  (absorbing transient slowness — demonstrated with an injected 6s delay).
- **Error taxonomy (the result contract):**
  - `business_outcome` — expected non-success results ("NO MATCHING MEMBER
    RECORD", validation rejection) detected by profile conditions and returned
    to the caller with a stable code. Not a failure.
  - *recoverable* — known interstitial → declared dismiss action; session
    expiry → restart the flow once from the entry URL. **Restart guard:** a
    flow that has already executed a risky step is never restarted (double-
    mutation risk); it fails loudly instead.
  - `failure` (hard) — application 500s, checkpoint misses, unresolvable
    targets. Reported with step id, expected vs. observed, and evidence
    (JSONL log + failure screenshot).
- Detectors are evaluated after every step *and* re-checked when a checkpoint
  fails, so "the checkpoint didn't hold because the app showed an error page"
  is classified as that error, not as a generic miss.
- **Success is asserted:** the final checkpoint must hold and declared outputs
  are extracted; discovery has the same guard (a `goal_complete` claim is
  rejected unless the claimed evidence text is actually on screen).
- **UI drift** (secondary, per the brief): absorbed first by candidate
  fallback; surfaced early by the degradation signal; ultimately handled by
  re-recording, which bumps the artifact version.

## Heterogeneity & multi-tenant

- **Surface abstraction:** artifacts and the replay engine speak only
  `Observation` / `TargetDescriptor` / `Condition`. The Playwright class is one
  implementation of the `Surface` interface. A desktop implementation would map
  the same contract onto an accessibility API (UIA/AX): locator strategies
  `role`/`label`/`text` transfer directly; `css` degrades to a tree-path
  strategy; `urlMatches` conditions generalize to window/screen-title
  conditions. The artifact schema already avoids web-only assumptions in its
  step vocabulary (navigate/click/fill/select/press/extract).
- **Multi-tenant reuse:** the artifact binds to an `appId` (the vendor
  product), not a tenant. Tenant-specific facts — entry URL, origins, outcome
  detector text, risky patterns — live in the app profile, so the intended
  model is *base artifact + per-tenant profile overlay*: one recording of the
  vendor product's flow, with tenant overrides for branding-dependent locator
  candidates or detector text where needed.
- **Drift detection across tenants:** the locator-degradation signal and
  checkpoint failures, aggregated per tenant/version, tell you *which* tenants
  diverge from the base recording and at which step — that's the trigger for a
  per-tenant override (or a re-record) rather than rebuilding per tenant.
- Not built (per the brief's "design, not build"): the overlay merge itself,
  tenant registry, and drift aggregation. The schema keeps them from being
  breaking changes: overrides are additional locator candidates / detector
  entries, both already arrays merged at load time.

## Escalation & handoff

- **Detecting "stuck":** during discovery — the model declares `stuck` (it is
  explicitly instructed to prefer that over guessing), or two consecutive
  action failures; during replay — a risky step under `confirm` policy, or (by
  policy) unrecoverable conditions.
- **Control-transfer model:** `SessionController` owns a single-owner state
  machine (`agent ⇄ human`) and is also the `ControlGate` the Surface consults
  before every action — while a human owns the session, automation *cannot*
  act, by construction rather than convention.
- **The handoff is real:** escalation raises an `InterventionRequest` (goal or
  capability, step, reason, current URL, screenshot), pauses the loop, and
  gives the human the *same live browser session* (run headed). In-page
  listeners record what the human does (clicks, inputs, submits, navigations)
  into the run log. The human signals `resume` / `completed` / `abandon`; on
  resume the agent re-observes the (possibly repaired) state and continues.
- **The operator UI is a mock at a clean seam:** `OperatorInterface` is
  implemented by an interactive terminal console, a scripted operator (CI /
  offline demo), and a no-operator mode for unattended runs. A production
  console (queueing, auth, screen streaming/co-browse) implements the same
  interface; nothing else changes.

## Safety

- **Allowlist enforcement:** configurable policy (allowed origins, allowed
  action types, step/timeout budgets) enforced at the single Surface choke
  point for both discovery and replay. A model deciding to navigate elsewhere
  gets a `PolicyViolation`, not a page load.
- **Risky vs. safe actions:** discovery marks steps risky by reviewable
  per-app text patterns ("confirm", "transfer", …); any risky step makes the
  artifact `mutating` with a default `confirm` policy — replay pauses for
  operator confirmation (`allow`/`block` are explicit, reviewable choices on
  the artifact). The restart-recovery guard (never restart past an executed
  risky step) closes the double-mutation hole.
- **Data handling:** artifacts store `{{param}}` templates, never runtime
  values; params marked sensitive are excluded from examples, and a process-
  wide redactor scrubs registered secret values from every log line and
  serialized object before it reaches disk.
- **Limits (honest ones):** redaction is exact-substring (a secret reworded by
  the page evades it); screenshots are not pixel-redacted; the mock LLM path
  aside, page text shown to the model may contain PII — in production the
  observation itself would pass through the redactor with field-level rules,
  and screenshot capture would be maskable per-region. The allowlist is
  origin-granular, not route-granular.

## Cuts

Deliberate, with the seam left clean:

- **Operator console UI** — mocked (terminal + scripted) behind
  `OperatorInterface`; the ownership/handoff mechanics are real.
- **Desktop/second surface** — designed (Surface interface + strategy
  degradation story), not built.
- **Tenant overlay merge & drift aggregation** — designed above; schema-ready.
- **LLM-proposed outcome detectors** — detectors are hand-curated per app;
  next step is mining them from failed/edge discovery runs and proposing
  profile entries for review.
- **Assisted fallback on replay failure** (bounded single-step LLM recovery,
  policy-checked, recorded as evidence) — next thing I'd build; the failure
  path already produces the exact context such a recovery needs.
- **Capability catalog endpoint** — artifacts are already discoverable,
  self-describing JSON; exposing them as tool definitions is a thin mapping.
- **Multi-run stability scoring, iframe/frameset support, pixel-level
  screenshot redaction, route-granular allowlists** — noted in-line above.

Time-boxed at roughly two focused days; the load-bearing pieces (schema,
replay + taxonomy, control transfer) got the depth.
