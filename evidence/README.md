# Evidence

Each directory is one run: a structured `run.jsonl` event log (every observation,
decision, action, outcome, and recovery — with reasoning) plus screenshots at key
moments and on failure.

| Directory | What it shows |
|---|---|
| `discovery-llm-run/` | **Real LLM-driven discovery run** (Claude via tool use + vision) that recorded `open-sub-account`. The `decision` events carry the model's reasoning per step. *(Generated with live model access — see README for the exact command.)* |
| `discovery-mock-demo/` | The same discovery flow driven by the deterministic mock decision maker (the offline/no-key path). |
| `discovery-mock-demo-lookup/` | Mock discovery of the read-only `lookup-savings-balance` capability. |
| `replay-success/` | Deterministic replay of `open-sub-account` with **different inputs** than discovery (member 1002, CHECKING). Returns the extracted `new_account_number`. Includes the operator confirmation of the risky final step. |
| `replay-business-outcome-member-not-found/` | Replay with `memberId=9999`. The engine detects the "NO MATCHING MEMBER RECORD" state and returns a structured `business_outcome` (`MEMBER_NOT_FOUND`) — a legitimate result, not a crash. |
| `replay-recovered-session-timeout/` | Replay with an injected session-expiry fault. The engine detects `SESSION_EXPIRED` (recoverable), restarts the flow once from the entry URL (allowed because no risky step had executed yet), and completes successfully. |

Notes:

- Screenshots and logs pass through the redactor; parameters marked sensitive
  never appear in clear text.
- Faults are injected via the mock app's `POST /__inject` endpoint (see
  `mock-app/server.ts`) to simulate errors that legitimately occur at runtime.
