import { Match, Switch, type JSX } from "solid-js";
import type { Settings } from "../settings/settings";
import { AGENT_GLYPHS, Glyph } from "./glyphs";

export function initials(name: string): string {
  const words = name
    .trim()
    .split(/[\s\-_]+/)
    .filter(Boolean);
  if (words.length === 0) return "?";
  if (words.length === 1) return [...words[0]].slice(0, 2).join("").toUpperCase();
  return ([...words[0]][0] + [...words[words.length - 1]][0]).toUpperCase();
}

type Props = { settings: Settings; size?: number } & ({ kind: "user" } | { kind: "agent"; agent: string });

/** Round (or shaped) picture for a person or an agent, drawn from the theme. */
export function Avatar(props: Props): JSX.Element {
  const size = () => props.size ?? 32;
  const isUser = () => props.kind === "user";
  const name = () => (props.kind === "user" ? props.settings.user.name : props.agent);
  const agentGlyph = () => (props.kind === "agent" ? AGENT_GLYPHS[props.agent] : undefined);
  const photo = () =>
    isUser()
      ? props.settings.user.avatar === "photo" && props.settings.user.photo
      : props.settings.agentAvatars === "photo" && props.settings.agentPhoto;
  const showGlyph = () =>
    isUser() ? props.settings.user.avatar === "glyph" : props.settings.agentAvatars === "glyph" && !!agentGlyph();

  return (
    <span
      class="avatar"
      data-kind={props.kind}
      data-shape={isUser() ? props.settings.user.shape : "rounded"}
      data-color={isUser() ? props.settings.user.color : "agent"}
      style={{ "--avatar-size": `${size()}px` }}
      role="img"
      aria-label={name()}
      title={name()}
    >
      <Switch fallback={<span class="avatar-letters">{initials(name())}</span>}>
        <Match when={photo()}>{(src) => <img class="avatar-photo" src={src()} alt="" />}</Match>
        <Match when={showGlyph() && isUser()}>
          <Glyph name={props.settings.user.glyph} size={Math.round(size() * 0.56)} />
        </Match>
        <Match when={showGlyph() && agentGlyph()}>{(g) => <Glyph name={g()} size={Math.round(size() * 0.56)} />}</Match>
      </Switch>
    </span>
  );
}
