// Standardized JSON-Schema tool contracts and normalized execution envelopes across built-in tools,
// MCP connectors, and harness plugins.

import type { DiagnosticPayload } from "./hooks";
import type { TokenScope } from "./contracts";

export interface JsonSchemaProperty {
  type: "string" | "number" | "integer" | "boolean" | "array" | "object";
  description: string;
  enum?: readonly (string | number)[];
  items?: JsonSchemaProperty;
}

export interface ToolSchemaContract {
  name: string;
  category: "code-intel" | "artifact" | "goal" | "verification" | "browser" | "mobile" | "database" | "hitl";
  description: string;
  requiredScope: TokenScope;
  readOnly: boolean;
  inputSchema: {
    type: "object";
    properties: Record<string, JsonSchemaProperty>;
    required: string[];
    additionalProperties: false;
  };
}

export interface ToolExecutionEnvelope<T = unknown> {
  tool: string;
  callId: string;
  status: "preparing" | "running" | "completed" | "error";
  startedAt: number;
  finishedAt?: number;
  input: Record<string, unknown>;
  output?: T;
  diagnostic?: DiagnosticPayload;
  artifactIds?: string[];
}

export const HARNESS_TOOL_SCHEMAS: readonly ToolSchemaContract[] = [
  {
    name: "symbol_context_query",
    category: "code-intel",
    description:
      "Retrieve targeted AST symbol definitions, references, call-graph neighbors, ADRs, and git churn context.",
    requiredScope: "fs:read",
    readOnly: true,
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Symbol name, file path, or architectural topic to retrieve." },
        budgetTokens: { type: "integer", description: "Approximate token budget for targeted slices (default 2400)." },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "artifact_write",
    category: "artifact",
    description: "Create or update a persistent interactive artifact preview with version history.",
    requiredScope: "fs:write",
    readOnly: false,
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Stable artifact identifier." },
        title: { type: "string", description: "Human-readable artifact title." },
        kind: {
          type: "string",
          enum: ["html", "svg", "markdown", "code", "diff", "screenshot"],
          description: "Render mode for the dedicated artifact surface.",
        },
        content: { type: "string", description: "Artifact body or data URI." },
        targetPath: { type: "string", description: "Optional workspace file path for Apply to working directory." },
      },
      required: ["id", "title", "kind", "content"],
      additionalProperties: false,
    },
  },
  {
    name: "artifact_patch",
    category: "artifact",
    description: "Incrementally patch an existing artifact version and record a structured version diff.",
    requiredScope: "fs:write",
    readOnly: false,
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Existing artifact identifier." },
        target: { type: "string", description: "Exact text block to replace." },
        replacement: { type: "string", description: "Replacement text block." },
        summary: { type: "string", description: "Short description of the incremental change." },
      },
      required: ["id", "target", "replacement"],
      additionalProperties: false,
    },
  },
  {
    name: "goal_define",
    category: "goal",
    description: "Define a verifiable goal with ordered steps tied to observable evidence.",
    requiredScope: "fs:read",
    readOnly: true,
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "Goal summary." },
        stepsJson: { type: "string", description: "JSON array of {id, title, evidenceType} step definitions." },
      },
      required: ["title", "stepsJson"],
      additionalProperties: false,
    },
  },
  {
    name: "verify_gate_run",
    category: "verification",
    description:
      "Execute pre-completion verification checks (typecheck, tests, headless browser visual diff) and return a DiagnosticPayload.",
    requiredScope: "shell:safe",
    readOnly: true,
    inputSchema: {
      type: "object",
      properties: {
        directory: { type: "string", description: "Project working directory." },
        previewUrl: {
          type: "string",
          description: "Optional preview URL for headless browser click-through and screenshot diff.",
        },
      },
      required: ["directory"],
      additionalProperties: false,
    },
  },
  {
    name: "highlight_region",
    category: "hitl",
    description: "Render a non-blocking translucent bounding box and step label over a target DOM or screen region.",
    requiredScope: "hitl:annotate",
    readOnly: true,
    inputSchema: {
      type: "object",
      properties: {
        x: { type: "number", description: "Left coordinate in CSS/screen pixels." },
        y: { type: "number", description: "Top coordinate in CSS/screen pixels." },
        width: { type: "number", description: "Box width in pixels." },
        height: { type: "number", description: "Box height in pixels." },
        label: { type: "string", description: "Step instruction shown beside the highlight." },
      },
      required: ["x", "y", "width", "height", "label"],
      additionalProperties: false,
    },
  },
  {
    name: "point_to_coordinate",
    category: "hitl",
    description: "Render a directional visual pointer at an exact coordinate for human confirmation or 2FA input.",
    requiredScope: "hitl:annotate",
    readOnly: true,
    inputSchema: {
      type: "object",
      properties: {
        x: { type: "number", description: "Target X coordinate." },
        y: { type: "number", description: "Target Y coordinate." },
        label: { type: "string", description: "Action label shown next to the pointer." },
      },
      required: ["x", "y", "label"],
      additionalProperties: false,
    },
  },
];

/** Validate an input payload against a registered ToolSchemaContract. */
export function validateToolInput(contract: ToolSchemaContract, raw: unknown): { ok: boolean; errors: string[] } {
  const errors: string[] = [];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, errors: ["Tool input must be a JSON object."] };
  }
  const obj = raw as Record<string, unknown>;
  for (const req of contract.inputSchema.required) {
    if (obj[req] === undefined || obj[req] === null) errors.push(`Missing required parameter "${req}".`);
  }
  for (const [k, v] of Object.entries(obj)) {
    const spec = contract.inputSchema.properties[k];
    if (!spec) {
      errors.push(`Unknown parameter "${k}".`);
      continue;
    }
    if (spec.type === "integer" && (typeof v !== "number" || !Number.isInteger(v))) {
      errors.push(`Parameter "${k}" must be an integer.`);
    } else if (spec.type === "number" && typeof v !== "number") {
      errors.push(`Parameter "${k}" must be a number.`);
    } else if (spec.type === "string" && typeof v !== "string") {
      errors.push(`Parameter "${k}" must be a string.`);
    } else if (spec.type === "boolean" && typeof v !== "boolean") {
      errors.push(`Parameter "${k}" must be a boolean.`);
    } else if (spec.type === "array" && !Array.isArray(v)) {
      errors.push(`Parameter "${k}" must be an array.`);
    }
    if (spec.enum && !spec.enum.includes(v as string | number)) {
      errors.push(`Parameter "${k}" must be one of: ${spec.enum.join(", ")}.`);
    }
  }
  return { ok: errors.length === 0, errors };
}
