import { For, type JSX } from "solid-js";
import type { Settings } from "../settings/settings";
import { Avatar } from "./Avatar";

export interface ChatMessage {
  from: "user" | "agent";
  /** Agent name (config/agents) when from = agent. */
  agent?: string;
  text: string;
}

/** `enter` plays the theme's entry motion on each message, one after another. */
export function ChatMessages(props: { settings: Settings; messages: ChatMessage[]; enter?: boolean }): JSX.Element {
  return (
    <ol class="chat-list" data-style={props.settings.messages}>
      <For each={props.messages}>
        {(m, i) => (
          <li
            class="msg"
            data-from={m.from}
            data-enter={props.enter ? "" : undefined}
            style={props.enter ? { "--enter-index": String(i()) } : undefined}
          >
            {m.from === "user" ? (
              <Avatar kind="user" settings={props.settings} />
            ) : (
              <Avatar kind="agent" agent={m.agent ?? "auto"} settings={props.settings} />
            )}
            <div class="msg-body">
              <span class="msg-name">{m.from === "user" ? props.settings.user.name : (m.agent ?? "auto")}</span>
              <p class="msg-text">{m.text}</p>
            </div>
          </li>
        )}
      </For>
    </ol>
  );
}

/** Example conversation for the Appearance screen, so a look can be judged before it is kept. */
export const PREVIEW_MESSAGES: ChatMessage[] = [
  { from: "user", text: "Add a dark mode switch to the settings page." },
  {
    from: "agent",
    agent: "plan",
    text: "Plan: one switch in Settings, saved per device, following the system by default.",
  },
  { from: "agent", agent: "build", text: "Done. Three files changed; the tests pass." },
  { from: "agent", agent: "reviewer", text: "Looks good. One note: the switch needs a visible label." },
  { from: "user", text: "Fix the label, then commit." },
];
