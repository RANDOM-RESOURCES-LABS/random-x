// The engine's data shapes, from OpenCode's own client. Screens import types from here, never from the client
// package, so the engine underneath can be swapped (D7).

export type {
  AgentInfo,
  FileDiffInfo,
  FormField,
  FormInfo,
  ModelInfo,
  PermissionRequest,
  Project,
  SessionInfo,
  SessionMessageAssistant,
  SessionMessageAssistantTool,
  SessionMessageInfo,
  SessionMessageShell,
  SessionMessageUser,
  SessionStatus,
} from "@opencode/client";
export type { OpenCodeClient, OpenCodeEvent } from "@opencode/client";
