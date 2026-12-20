// EngineDriver interface (D38 N1): decouples the app from OpenCode's client so a native Rust engine can plug in.

import type {
  AgentInfo,
  FileDiffInfo,
  FormInfo,
  ModelInfo,
  OpenCodeEvent,
  PermissionRequest,
  SessionInfo,
  SessionMessageInfo,
} from "./types";

export interface DriverLocation {
  directory: string;
}

export interface EngineDriver {
  readonly kind: "opencode" | "native";
  session: {
    list(input?: { location?: DriverLocation; archived?: boolean; limit?: number }): Promise<{ data: SessionInfo[] }>;
    create(input: {
      location: DriverLocation;
      permissions?: { action: string; resource: string; effect: "allow" | "deny" | "ask" }[];
      agent?: string;
      model?: { id: string; providerID: string; variant?: string };
    }): Promise<SessionInfo>;
    get(input: { sessionID: string }): Promise<SessionInfo>;
    update(input: {
      sessionID: string;
      title?: string;
      metadata?: Record<string, unknown>;
      archived?: boolean;
    }): Promise<unknown>;
    remove(input: { sessionID: string }): Promise<unknown>;
    prompt(input: {
      sessionID: string;
      text: string;
      delivery?: "steer" | "queue";
      files?: { uri: string; source?: { type: "inline" }; name?: string }[];
    }): Promise<unknown>;
    interrupt(input: { sessionID: string }): Promise<unknown>;
    switchAgent(input: { sessionID: string; agent: string }): Promise<unknown>;
    switchModel(input: {
      sessionID: string;
      model: { id: string; providerID: string; variant?: string };
    }): Promise<unknown>;
    diff(input: { sessionID: string }): Promise<FileDiffInfo[]>;
    messages(input: { sessionID: string; limit?: number }): Promise<{ data: SessionMessageInfo[] }>;
    shell(input: { sessionID: string; command: string }): Promise<unknown>;
    form: {
      list(input?: { location?: DriverLocation }): Promise<FormInfo[]>;
      reply(input: { sessionID: string; formID: string; answer: Record<string, unknown> }): Promise<unknown>;
      cancel(input: { sessionID: string; formID: string }): Promise<unknown>;
    };
  };
  permission: {
    list(input?: { location?: DriverLocation }): Promise<PermissionRequest[]>;
    reply(input: { requestID: string; decision: "once" | "always" | "reject"; message?: string }): Promise<unknown>;
  };
  file: {
    list(input: {
      location: DriverLocation;
      path?: string;
    }): Promise<{ data: Array<{ path: string; name?: string; type: string }> }>;
    read(input: { location: DriverLocation; path: string }): Promise<Uint8Array>;
    write(input: { location: DriverLocation; path: string; payload: Uint8Array }): Promise<unknown>;
  };
  provider: {
    list(input: { location: DriverLocation }): Promise<{ data: Array<{ id: string; name?: string }> }>;
  };
  model: {
    list(input: { location: DriverLocation; types?: string[] }): Promise<{ data: ModelInfo[] }>;
    default(input: { location?: DriverLocation }): Promise<{ data: ModelInfo | null }>;
  };
  agent: {
    list(input: { location: DriverLocation }): Promise<{ data: AgentInfo[] }>;
  };
  config: {
    get(): Promise<unknown>;
  };
  events(signal?: AbortSignal): AsyncIterable<OpenCodeEvent>;
}
