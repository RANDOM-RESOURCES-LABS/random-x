// OpenCode adapter implementing EngineDriver (D38 N1) without changing existing OpenCode behaviour.

import type { EngineDriver } from "../driver";
import type { OpenCodeClient, OpenCodeEvent } from "../types";

export function createOpenCodeDriver(client: OpenCodeClient): EngineDriver {
  return {
    kind: "opencode",
    session: {
      list: (input) => client.session.list(input as Parameters<OpenCodeClient["session"]["list"]>[0]),
      create: (input) => client.session.create(input as Parameters<OpenCodeClient["session"]["create"]>[0]),
      get: (input) => client.session.get(input),
      update: (input) => client.session.update(input as Parameters<OpenCodeClient["session"]["update"]>[0]),
      remove: (input) => client.session.remove(input),
      prompt: (input) => client.session.prompt(input as Parameters<OpenCodeClient["session"]["prompt"]>[0]),
      interrupt: (input) => client.session.interrupt(input),
      switchAgent: (input) => client.session.switchAgent(input),
      switchModel: (input) => client.session.switchModel(input),
      diff: (input) => client.session.diff(input),
      messages: (input) => client.message.list(input),
      shell: (input) => client.session.shell(input),
      form: {
        list: (input) => client.session.form.list(input as Parameters<OpenCodeClient["session"]["form"]["list"]>[0]),
        reply: (input) => client.session.form.reply(input as Parameters<OpenCodeClient["session"]["form"]["reply"]>[0]),
        cancel: (input) => client.session.form.cancel(input),
      },
    },
    permission: {
      list: (input) => client.permission.list(input as Parameters<OpenCodeClient["permission"]["list"]>[0]),
      reply: (input) => client.permission.reply(input as Parameters<OpenCodeClient["permission"]["reply"]>[0]),
    },
    file: {
      list: (input) =>
        client.file.list(input) as unknown as Promise<{
          data: Array<{ path: string; name?: string; type: string }>;
        }>,
      read: (input) => client.file.read(input),
      write: (input) => client.experimental.file.write(input),
    },
    provider: {
      list: (input) => client.provider.list(input),
    },
    model: {
      list: (input) => client.model.list(input as Parameters<OpenCodeClient["model"]["list"]>[0]),
      default: (input) => client.model.default(input),
    },
    agent: {
      list: (input) => client.agent.list(input),
    },
    config: {
      get: () => client.config.get(),
    },
    async *events(signal?: AbortSignal): AsyncIterable<OpenCodeEvent> {
      for await (const ev of client.event.subscribe({ signal })) {
        yield ev;
      }
    },
  };
}
