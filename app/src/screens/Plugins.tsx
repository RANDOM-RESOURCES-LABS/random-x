// Plugins: everything that adds abilities to agents in one place, as in Antigravity's Plugins screen — connectors
// (outside services over MCP), plugins and skills — each on its own tab. The tabs reuse the sections that used to sit
// in Settings → Tools, so nothing is lost; Settings links to these tabs.

import { For, Match, Switch, type JSX } from "solid-js";
import type { Engine } from "../engine/store";
import type { PluginsTab } from "../nav";
import type { SettingsApi } from "../settings/settings";
import { Glyph, type GlyphName } from "../ui/glyphs";
import { ConnectorsSection, PluginsSection, SkillsSection } from "./Settings";

export const PLUGIN_TABS: { id: PluginsTab; label: string; icon: GlyphName; hint: string }[] = [
  { id: "connectors", label: "Connectors", icon: "globe", hint: "Outside services agents can use" },
  { id: "plugins", label: "Plugins", icon: "wrench", hint: "Extra tools and behaviour" },
  { id: "skills", label: "Skills", icon: "brain", hint: "Know-how agents load when it fits" },
];

export function Plugins(props: {
  api: SettingsApi;
  engine: Engine;
  tab: PluginsTab;
  onTab: (t: PluginsTab) => void;
}): JSX.Element {
  return (
    <div class="plugins-screen">
      <div class="plugins-tabs" role="tablist" aria-label="Plugins">
        <For each={PLUGIN_TABS}>
          {(t) => (
            <button
              type="button"
              role="tab"
              class="plugins-tab"
              aria-selected={props.tab === t.id}
              title={t.hint}
              onClick={() => props.onTab(t.id)}
            >
              <Glyph name={t.icon} size={15} />
              <span>{t.label}</span>
            </button>
          )}
        </For>
      </div>
      <div role="tabpanel" class="plugins-panel">
        <Switch>
          <Match when={props.tab === "connectors"}>
            <ConnectorsSection engine={props.engine} />
          </Match>
          <Match when={props.tab === "plugins"}>
            <PluginsSection engine={props.engine} />
          </Match>
          <Match when={props.tab === "skills"}>
            <SkillsSection api={props.api} engine={props.engine} />
          </Match>
        </Switch>
      </div>
    </div>
  );
}
