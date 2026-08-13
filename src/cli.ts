/**
 * CLI entry points.
 *
 *   discover  — LLM-driven discovery run; records a capability artifact
 *   replay    — deterministic replay of a saved artifact (no LLM)
 *   list      — list saved capabilities
 *
 * Operator modes (both commands):
 *   default          interactive terminal operator (real human handoff)
 *   --auto-approve   scripted operator approves interventions (offline demo/CI)
 *   --unattended     no operator; interventions abandon the run
 */
import { Command } from "commander";
import { loadArtifact, listArtifacts } from "./artifact/store.js";
import { SessionController, type OperatorInterface } from "./escalation/controller.js";
import { NoOperator, ScriptedOperator, TerminalOperator } from "./escalation/operator.js";
import { RunLogger } from "./evidence/logger.js";
import { runDiscovery } from "./agent/loop.js";
import { AnthropicDecisionMaker, type DecisionMaker } from "./agent/llm.js";
import { MockDecisionMaker } from "./agent/mock.js";
import { loadAppProfile } from "./agent/profile.js";
import { runReplay } from "./replay/engine.js";
import { Policy } from "./safety/policy.js";
import { Redactor } from "./safety/redact.js";
import { BrowserSurface } from "./surface/browser.js";

const program = new Command().name("cua").description("Computer-use automation: discover, record, replay");

function parseParams(pairs: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const p of pairs) {
    const i = p.indexOf("=");
    if (i < 1) throw new Error(`--param must be name=value, got "${p}"`);
    out[p.slice(0, i)] = p.slice(i + 1);
  }
  return out;
}

interface CommonOpts {
  headed?: boolean;
  autoApprove?: boolean;
  unattended?: boolean;
}

function buildOperator(opts: CommonOpts, getPage: () => import("playwright").Page): OperatorInterface {
  if (opts.unattended) return new NoOperator();
  if (opts.autoApprove) {
    // Deferred page binding: ScriptedOperator is constructed before launch completes.
    return {
      async handle(req) {
        return new ScriptedOperator(getPage(), async () => "resumed").handle(req);
      },
    };
  }
  return new TerminalOperator();
}

program
  .command("discover")
  .description("Run an LLM-driven discovery for a goal and record a capability artifact")
  .requiredOption("--goal <text>", "natural-language goal")
  .requiredOption("--capability-id <id>", "kebab-case id for the recorded capability")
  .option("--param <name=value...>", "input parameter (repeatable)", (v, acc: string[]) => [...acc, v], [])
  .option("--sensitive <name...>", "mark a parameter sensitive (never logged/persisted)", (v, acc: string[]) => [...acc, v], [])
  .option("--app <path>", "app profile JSON", "config/app.meridian.json")
  .option("--mock", "use the deterministic mock decision maker (no API key needed)")
  .option("--model <model>", "Anthropic model id (default: env ANTHROPIC_MODEL or claude-sonnet-5)")
  .option("--headed", "run the browser headed")
  .option("--no-screenshots", "do not send screenshots to the model (text-only observation)")
  .option("--auto-approve", "auto-approve interventions (offline demo/CI)")
  .option("--unattended", "no operator; interventions abandon the run")
  .action(async (opts) => {
    const params = parseParams(opts.param);
    const sensitiveParams = new Set<string>(opts.sensitive);
    const policy = Policy.load();
    const profile = loadAppProfile(opts.app);

    const redactor = new Redactor();
    for (const name of sensitiveParams) redactor.register(params[name]);
    const logger = new RunLogger("discovery", redactor);

    let decisionMaker: DecisionMaker;
    if (opts.mock) {
      decisionMaker = new MockDecisionMaker();
    } else {
      if (!process.env.ANTHROPIC_API_KEY) {
        console.error(
          "ANTHROPIC_API_KEY is not set. Real discovery needs model access.\n" +
            "Either export a key (see .env.example) or run with --mock for the offline demo."
        );
        process.exit(1);
      }
      decisionMaker = new AnthropicDecisionMaker(opts.model);
    }

    let surfaceRef: BrowserSurface | null = null;
    const operator = buildOperator(opts, () => surfaceRef!.page);
    const controller = new SessionController(operator);
    const surface = await BrowserSurface.launch(policy, controller, { headed: !!opts.headed });
    surfaceRef = surface;

    try {
      const result = await runDiscovery(
        {
          goal: opts.goal,
          capabilityId: opts.capabilityId,
          params,
          sensitiveParams,
          useScreenshots: opts.screenshots !== false && !opts.mock,
        },
        { surface, decisionMaker, profile, policy, controller, redactor, logger }
      );
      if (result.status === "recorded") {
        console.log(`\n✔ Capability recorded: ${result.artifactFile}`);
        console.log(`  Evidence: ${logger.dir}`);
        console.log(`  Replay with:\n    npm run replay -- ${result.artifact.id} ${Object.keys(params).map((k) => `--param ${k}=...`).join(" ")}`);
      } else {
        console.error(`\n✘ Discovery failed: ${result.reason}`);
        console.error(`  Evidence: ${logger.dir}`);
        process.exitCode = 2;
      }
    } finally {
      await surface.close();
    }
  });

program
  .command("replay")
  .description("Deterministically replay a saved capability (no LLM)")
  .argument("<capability>", "capability id (latest version) or path to artifact JSON")
  .option("--param <name=value...>", "input parameter (repeatable)", (v, acc: string[]) => [...acc, v], [])
  .option("--headed", "run the browser headed")
  .option("--auto-approve", "auto-approve risky-step confirmations (offline demo/CI)")
  .option("--unattended", "no operator; risky steps abandon per policy")
  .option("--inject <fault>", "before running, inject a fault into the mock app (session_timeout|interstitial|slow|server_error)")
  .action(async (capability, opts) => {
    const artifact = loadArtifact(capability);
    const params = parseParams(opts.param);
    const policy = Policy.load();

    if (opts.inject) {
      const res = await fetch(new URL("/__inject", artifact.app.entryUrl), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ fault: opts.inject }),
      });
      if (!res.ok) throw new Error(`Fault injection failed: ${res.status}`);
      console.log(`[demo] injected fault: ${opts.inject}`);
    }

    const redactor = new Redactor();
    const logger = new RunLogger("replay", redactor);

    let surfaceRef: BrowserSurface | null = null;
    const operator = buildOperator(opts, () => surfaceRef!.page);
    const controller = new SessionController(operator);
    const surface = await BrowserSurface.launch(policy, controller, { headed: !!opts.headed });
    surfaceRef = surface;

    try {
      const result = await runReplay(artifact, params, { surface, policy, controller, redactor, logger });
      console.log("\n" + JSON.stringify(result, null, 2));
      if (result.status === "failure") process.exitCode = 2;
      if (result.status === "escalated" && result.resolution === "abandoned") process.exitCode = 3;
    } finally {
      await surface.close();
    }
  });

program
  .command("list")
  .description("List saved capability artifacts")
  .action(() => {
    const all = listArtifacts();
    if (all.length === 0) {
      console.log("No artifacts recorded yet.");
      return;
    }
    for (const a of all) {
      const art = loadArtifact(a.file);
      console.log(
        `${a.id} v${a.version}  [${art.risk.level}]  inputs: ${art.inputs.map((i) => i.name).join(", ") || "-"}  outputs: ${art.outputs.map((o) => o.name).join(", ") || "-"}`
      );
    }
  });

program.parseAsync().catch((e) => {
  console.error(String(e));
  process.exit(1);
});
