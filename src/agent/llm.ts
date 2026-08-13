/**
 * DecisionMaker — the "brain" seam of the discovery loop.
 *
 * The loop is provider-agnostic: it hands the current observation + history
 * to a DecisionMaker and gets one decision back. Implementations:
 *   - AnthropicDecisionMaker (this file): real LLM via tool use + vision.
 *   - MockDecisionMaker (mock.ts): deterministic heuristic used for offline
 *     development, tests, and reviewer runs without an API key.
 */
import Anthropic from "@anthropic-ai/sdk";
import type { Observation } from "../surface/surface.js";

export type AgentDecision =
  | { type: "navigate"; url: string; reasoning: string }
  | { type: "click"; ref: string; reasoning: string }
  | { type: "fill"; ref: string; value: string; reasoning: string }
  | { type: "select"; ref: string; value: string; reasoning: string }
  | { type: "press"; key: string; reasoning: string }
  | { type: "extract"; ref: string; outputName: string; reasoning: string }
  | { type: "done"; summary: string; outputs: Record<string, string>; successEvidenceText: string; reasoning: string }
  | { type: "stuck"; reason: string };

export interface DecisionContext {
  goal: string;
  params: Record<string, string>;
  history: string[]; // one line per prior step
  observation: Observation;
}

export interface DecisionMaker {
  readonly modelName: string;
  decide(ctx: DecisionContext): Promise<AgentDecision>;
}

// ---------------------------------------------------------------------------
// Anthropic implementation
// ---------------------------------------------------------------------------

const TOOLS: Anthropic.Tool[] = [
  {
    name: "click",
    description: "Click an interactive element identified by its ref from the element list.",
    input_schema: {
      type: "object",
      properties: {
        ref: { type: "string", description: "Element ref, e.g. e4" },
        reasoning: { type: "string", description: "Why this click advances the goal" },
      },
      required: ["ref", "reasoning"],
    },
  },
  {
    name: "fill",
    description: "Type a value into a text input or textarea.",
    input_schema: {
      type: "object",
      properties: {
        ref: { type: "string" },
        value: { type: "string" },
        reasoning: { type: "string" },
      },
      required: ["ref", "value", "reasoning"],
    },
  },
  {
    name: "select",
    description: "Choose an option in a <select> dropdown by its value or visible label.",
    input_schema: {
      type: "object",
      properties: {
        ref: { type: "string" },
        value: { type: "string" },
        reasoning: { type: "string" },
      },
      required: ["ref", "value", "reasoning"],
    },
  },
  {
    name: "navigate",
    description: "Navigate the browser to an absolute URL (must stay within the allowed origins).",
    input_schema: {
      type: "object",
      properties: {
        url: { type: "string" },
        reasoning: { type: "string" },
      },
      required: ["url", "reasoning"],
    },
  },
  {
    name: "press",
    description: "Press a keyboard key (e.g. Enter).",
    input_schema: {
      type: "object",
      properties: {
        key: { type: "string" },
        reasoning: { type: "string" },
      },
      required: ["key", "reasoning"],
    },
  },
  {
    name: "extract",
    description:
      "Read the text of an element and store it as a named output of the capability (e.g. the new account number shown on a confirmation screen).",
    input_schema: {
      type: "object",
      properties: {
        ref: { type: "string" },
        output_name: { type: "string", description: "snake_case output name, e.g. new_account_number" },
        reasoning: { type: "string" },
      },
      required: ["ref", "output_name", "reasoning"],
    },
  },
  {
    name: "goal_complete",
    description:
      "Declare the goal achieved. Call this only when the CURRENT page proves the goal state was reached (e.g. a confirmation screen).",
    input_schema: {
      type: "object",
      properties: {
        summary: { type: "string" },
        outputs: {
          type: "object",
          description: "Final values for each declared output, keyed by output name",
          additionalProperties: { type: "string" },
        },
        success_evidence_text: {
          type: "string",
          description: "Exact short text visible on the current page that proves success (used as the replay checkpoint)",
        },
        reasoning: { type: "string" },
      },
      required: ["summary", "success_evidence_text", "reasoning"],
    },
  },
  {
    name: "stuck",
    description:
      "Declare that you cannot safely proceed (unexpected state, missing element, ambiguous action, or an action you are not permitted to take). A human operator will be asked to intervene.",
    input_schema: {
      type: "object",
      properties: { reason: { type: "string" } },
      required: ["reason"],
    },
  },
];

const SYSTEM_PROMPT = `You are the discovery agent of a computer-use automation system for bank back-office applications.

You operate a real UI one action at a time to accomplish a stated goal. Each turn you receive:
- the goal and its input parameters
- a history of actions already taken
- the current page: URL, title, visible text, a numbered list of interactive elements (ref, role, name), and a screenshot

Rules:
- Take exactly ONE tool action per turn.
- Act only on elements from the current element list, by ref.
- Use the provided input parameters verbatim where the task needs them.
- Before a final, irreversible submission (e.g. "Confirm"), make sure the on-screen data matches the parameters.
- If the page shows an unexpected error, a state you cannot interpret, or the element you need is missing, call "stuck" rather than guessing.
- When the goal state is visibly reached, extract any requested outputs first, then call "goal_complete" with success_evidence_text set to distinctive text on the final page.
- Never invent data. Never navigate outside the application.`;

export class AnthropicDecisionMaker implements DecisionMaker {
  private client: Anthropic;
  readonly modelName: string;

  constructor(model?: string) {
    this.client = new Anthropic(); // resolves ANTHROPIC_API_KEY / ambient auth
    this.modelName = model ?? process.env.ANTHROPIC_MODEL ?? "claude-sonnet-5";
  }

  async decide(ctx: DecisionContext): Promise<AgentDecision> {
    const elementList = ctx.observation.elements
      .map((e) => `  ${e.ref} [${e.role}] ${e.name}${e.value ? ` (value: "${e.value}")` : ""}`)
      .join("\n");

    const textBlock = `GOAL: ${ctx.goal}

INPUT PARAMETERS:
${Object.entries(ctx.params).map(([k, v]) => `  ${k} = ${v}`).join("\n") || "  (none)"}

ACTIONS TAKEN SO FAR:
${ctx.history.map((h, i) => `  ${i + 1}. ${h}`).join("\n") || "  (none)"}

CURRENT PAGE:
  URL: ${ctx.observation.url}
  Title: ${ctx.observation.title}

VISIBLE TEXT (truncated):
${ctx.observation.pageText}

INTERACTIVE ELEMENTS:
${elementList}`;

    const content: Anthropic.ContentBlockParam[] = [{ type: "text", text: textBlock }];
    if (ctx.observation.screenshotB64) {
      content.push({
        type: "image",
        source: { type: "base64", media_type: "image/png", data: ctx.observation.screenshotB64 },
      });
    }

    const response = await this.client.messages.create({
      model: this.modelName,
      max_tokens: 2048,
      system: SYSTEM_PROMPT,
      tools: TOOLS,
      tool_choice: { type: "any" },
      messages: [{ role: "user", content }],
    });

    const tool = response.content.find((b): b is Anthropic.ToolUseBlock => b.type === "tool_use");
    if (!tool) return { type: "stuck", reason: "Model returned no tool call" };
    return toDecision(tool.name, tool.input as Record<string, unknown>);
  }
}

function toDecision(name: string, input: Record<string, unknown>): AgentDecision {
  const s = (k: string) => String(input[k] ?? "");
  switch (name) {
    case "click":
      return { type: "click", ref: s("ref"), reasoning: s("reasoning") };
    case "fill":
      return { type: "fill", ref: s("ref"), value: s("value"), reasoning: s("reasoning") };
    case "select":
      return { type: "select", ref: s("ref"), value: s("value"), reasoning: s("reasoning") };
    case "navigate":
      return { type: "navigate", url: s("url"), reasoning: s("reasoning") };
    case "press":
      return { type: "press", key: s("key"), reasoning: s("reasoning") };
    case "extract":
      return { type: "extract", ref: s("ref"), outputName: s("output_name"), reasoning: s("reasoning") };
    case "goal_complete":
      return {
        type: "done",
        summary: s("summary"),
        outputs: (input.outputs as Record<string, string>) ?? {},
        successEvidenceText: s("success_evidence_text"),
        reasoning: s("reasoning"),
      };
    case "stuck":
      return { type: "stuck", reason: s("reason") };
    default:
      return { type: "stuck", reason: `Model called unknown tool "${name}"` };
  }
}
