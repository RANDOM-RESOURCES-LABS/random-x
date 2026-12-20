import type { JSX } from "solid-js";
import { STATE_LABEL, type SessionState } from "../engine/sessions";

export function StateBadge(props: { state: SessionState }): JSX.Element {
  return (
    <span class="badge" data-state={props.state}>
      {STATE_LABEL[props.state]}
    </span>
  );
}
