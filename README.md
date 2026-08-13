# Computer-Use Automation System

An LLM discovers how to complete a task inside a real UI that has no API. The
successful run is recorded as a **typed, versioned capability artifact**. That
artifact then **replays deterministically** — no model in the loop — with typed
inputs, typed outputs, an explicit error taxonomy, and a human-escalation path
that can take over the live browser session.

The target application is a deliberately hostile mock of a legacy credit-union
back-office console (server-rendered, table layout, no test IDs, injectable
runtime faults). See [REPORT.md](REPORT.md) for the design.

```
goal ──▶ LLM discovery loop ──▶ capability artifact ──▶ deterministic replay ──▶ typed result
              │                    (reviewable JSON)         │
              └────────── human escalation & handoff ────────┘
```

## Setup

Requires Node 20+.

```bash
npm install
npx playwright install chromium
```

**API key** — only needed for real LLM discovery (`discover` without `--mock`):

```bash
export ANTHROPIC_API_KEY=sk-ant-...   # see .env.example
```

Everything else — the mock app, deterministic replay, the offline discovery
demo — runs with **no key and no network**.

## Demo path

**Terminal 1 — start the target app:**

```bash
npm run mock-app
```

**Terminal 2 — discover, then replay:**

```bash
# 1. LLM-driven discovery: the model works out the flow and records a capability.
npm run discover -- \
  --goal "Open a new sub-account for a member and reach the confirmation screen, returning the new account number" \
  --capability-id open-sub-account \
  --param memberId=1001 --param productType=SAVINGS \
  --param nickname="VACATION FUND" --param initialDeposit=25 \
  --headed

# (no API key? run the same command with --mock --auto-approve for the offline demo)

# 2. Deterministic replay with NEW inputs — no LLM involved.
#    The final "Confirm and Open" step is risky; you approve it in the terminal
#    (or pass --auto-approve to skip the prompt).
npm run replay -- open-sub-account \
  --param memberId=1002 --param productType=CHECKING \
  --param nickname="RENT ESCROW" --param initialDeposit=50 \
  --headed

# 3. Replay that hits a business outcome (member does not exist):
npm run replay -- open-sub-account \
  --param memberId=9999 --param productType=SAVINGS \
  --param nickname=X --param initialDeposit=50 --auto-approve

# 4. Replay that recovers from an injected session timeout:
npm run replay -- open-sub-account \
  --param memberId=1001 --param productType=SAVINGS \
  --param nickname=HOLIDAY --param initialDeposit=60 \
  --inject session_timeout --auto-approve

# 5. Replay that hits a hard failure (injected 500):
npm run replay -- open-sub-account \
  --param memberId=1001 --param productType=SAVINGS \
  --param nickname=W --param initialDeposit=80 \
  --inject server_error --auto-approve

# List recorded capabilities:
npm run list
```

Replay prints a structured result to stdout: `success` (with outputs),
`business_outcome` (a legitimate result like `MEMBER_NOT_FOUND`), or `failure`
(step, expected vs. observed, evidence paths).

## Human escalation demo

Run any command with `--headed` and without `--auto-approve`. When the agent is
stuck, an action repeatedly fails, or a risky step needs confirmation, the
terminal shows an intervention request (context, reason, screenshot path) and
**automation pauses — you own the live browser window**. Act directly in the
browser, then type `r` (resume), `c` (you completed it), or `a` (abandon).
Everything you did is captured in the run log. Ownership is enforced: the
automation layer refuses to act while a human owns the session.

Operator modes: interactive terminal (default) · `--auto-approve` (scripted
operator, CI/offline) · `--unattended` (no operator; interventions abandon).

## Fault injection (mock app)

```bash
curl -X POST localhost:4173/__inject -H 'content-type: application/json' \
  -d '{"fault": "session_timeout"}'   # or interstitial | slow | server_error
```

## Tests

```bash
npm run typecheck
npm test
```

## Layout

```
mock-app/          the target: legacy-style teller console with fault injection
src/surface/       perceive/act seam (Playwright impl, locator generation)
src/agent/         discovery loop, LLM + mock decision makers, recorder, app profile
src/artifact/      capability schema (zod) + store
src/replay/        deterministic replay engine (the production path)
src/safety/        policy allowlist + redaction
src/escalation/    control-transfer model + operator surfaces
src/evidence/      structured run logs + screenshots
artifacts/         recorded capabilities (JSON, reviewable)
evidence/          example runs — see evidence/README.md
config/            policy + app profile (outcome detectors, risky patterns)
```
