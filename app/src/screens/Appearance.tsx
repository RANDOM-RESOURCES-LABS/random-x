import { For, Show, createSignal, onCleanup, type JSX } from "solid-js";
import {
  AVATAR_COLORS,
  AVATAR_GLYPHS,
  AVATAR_SHAPES,
  type AvatarColor,
  type AvatarShape,
  type SettingsApi,
  chatBackground,
} from "../settings/settings";
import { BACKGROUNDS, findBackground, type BackdropState, type BackgroundId } from "../theme/backgrounds";
import { THEMES, findAccent, findTheme, themeVars, type Theme } from "../theme/themes";
import { Avatar } from "../ui/Avatar";
import { ChatBackdrop } from "../ui/ChatBackdrop";
import { ChatMessages, PREVIEW_MESSAGES } from "../ui/Chat";
import { Glyph } from "../ui/glyphs";
import { PhotoPicker } from "../ui/PhotoPicker";
import { SettingGroup, SettingRow, Switch } from "../ui/SettingRow";

const SHAPE_NAMES: Record<AvatarShape, string> = { circle: "Circle", rounded: "Rounded", square: "Square" };
const COLOR_NAMES: Record<AvatarColor, string> = { accent: "Accent", soft: "Soft", mono: "Plain" };

/** Pick a theme, accent, chat background, message style and avatars; everything applies at once. */
export function Appearance(props: { api: SettingsApi; themeId: string; backdrop: BackdropState }): JSX.Element {
  const s = () => props.api.settings;
  // The theme in use now: accent and background below change this one (by day or by night when following the system).
  const theme = () => findTheme(props.themeId);
  const accent = () => findAccent(theme(), s().accentByTheme[theme().id]);
  const background = () => chatBackground(s(), theme());
  const ownBackground = () => s().backgroundByTheme[theme().id] === undefined;
  const pickBackground = (id: BackgroundId | null) =>
    set((d) => {
      const next = { ...d.backgroundByTheme };
      if (id === null || id === findTheme(props.themeId).background) delete next[props.themeId];
      else next[props.themeId] = id;
      return { ...d, backgroundByTheme: next };
    });
  const motionQuery = globalThis.matchMedia?.("(prefers-reduced-motion: reduce)");
  const [systemReduce, setSystemReduce] = createSignal(motionQuery?.matches ?? false);
  if (motionQuery) {
    const onMotion = (e: MediaQueryListEvent) => setSystemReduce(e.matches);
    motionQuery.addEventListener("change", onMotion);
    onCleanup(() => motionQuery.removeEventListener("change", onMotion));
  }
  const set: SettingsApi["update"] = (fn) => props.api.update(fn);
  let openUserPhoto: (() => void) | undefined;
  let openAgentPhoto: (() => void) | undefined;

  return (
    <section class="appearance" aria-labelledby="appearance-title">
      <header class="screen-head">
        <div>
          <h1 id="appearance-title" class="screen-title">
            Appearance
          </h1>
          <p class="settings-lead">Themes, colours, backgrounds and pictures.</p>
        </div>
        <button type="button" class="btn btn-small" onClick={() => props.api.reset()}>
          Reset
        </button>
      </header>

      <div class="appearance-grid">
        <div class="appearance-controls">
          <SettingGroup>
            <SettingRow
              id="theme-follow-system"
              title="Follow the system's light and dark"
              description={
                s().themeFollowSystem
                  ? `By day ${findTheme(s().lightThemeId).name}, by night ${findTheme(s().darkThemeId).name}. Pick a light theme and a dark theme below.`
                  : "Switch between a light and a dark theme when your computer does."
              }
            >
              <Switch
                checked={s().themeFollowSystem}
                label="Follow the system's light and dark"
                onChange={(on) => set((d) => ({ ...d, themeFollowSystem: on }))}
              />
            </SettingRow>
            <SettingRow
              id="theme"
              title="Theme"
              description="Colours the sidebar and chat together."
              below={
                <div class="theme-cards" role="radiogroup" aria-label="Theme">
                  <For each={THEMES}>
                    {(t) => (
                      <ThemeCard
                        theme={t}
                        selected={
                          s().themeFollowSystem
                            ? t.id === s().lightThemeId || t.id === s().darkThemeId
                            : t.id === theme().id
                        }
                        accentId={s().accentByTheme[t.id]}
                        onPick={() =>
                          set((d) =>
                            d.themeFollowSystem
                              ? t.scheme === "dark"
                                ? { ...d, darkThemeId: t.id }
                                : { ...d, lightThemeId: t.id }
                              : { ...d, themeId: t.id },
                          )
                        }
                      />
                    )}
                  </For>
                </div>
              }
            >
              <span class="muted">{theme().name}</span>
            </SettingRow>

            <SettingRow id="accent" title="Accent colour" description="Highlight colour for the active theme.">
              <div class="swatches" role="radiogroup" aria-label="Accent colour">
                <For each={theme().accents}>
                  {(a) => (
                    <button
                      type="button"
                      role="radio"
                      class="swatch"
                      aria-checked={a.id === accent().id}
                      aria-label={a.name}
                      title={a.name}
                      style={{ "--swatch": a.color, "--swatch-on": a.on }}
                      onClick={() => set((d) => ({ ...d, accentByTheme: { ...d.accentByTheme, [theme().id]: a.id } }))}
                    >
                      <Show when={a.id === accent().id}>
                        <Glyph name="check" size={16} />
                      </Show>
                    </button>
                  )}
                </For>
              </div>
            </SettingRow>

            <SettingRow
              id="background"
              title="Chat background"
              description={`Behind the chat in ${theme().name}. Each theme keeps its own choice.`}
              below={
                <div class="bg-tiles" role="radiogroup" aria-label="Chat background">
                  <button
                    type="button"
                    role="radio"
                    class="bg-tile"
                    data-bg={theme().background}
                    aria-checked={ownBackground()}
                    title={findBackground(theme().background).blurb}
                    onClick={() => pickBackground(null)}
                  >
                    <span class="bg-name">Theme's own</span>
                  </button>
                  <For each={BACKGROUNDS}>
                    {(b) => (
                      <button
                        type="button"
                        role="radio"
                        class="bg-tile"
                        data-bg={b.id}
                        aria-checked={!ownBackground() && background() === b.id}
                        title={b.blurb}
                        onClick={() => pickBackground(b.id)}
                      >
                        <span class="bg-name">{b.name}</span>
                      </button>
                    )}
                  </For>
                </div>
              }
            >
              <span class="muted">{findBackground(background()).name}</span>
            </SettingRow>

            <SettingRow
              id="moving-background"
              title="Moving background"
              description={
                s().appearance.reduceMotion || systemReduce()
                  ? "Kept still while motion is reduced."
                  : "Let the chat background move slowly. It pauses while the window is hidden."
              }
            >
              <Switch
                checked={s().appearance.movingBackground}
                label="Moving background"
                onChange={(on) => set((d) => ({ ...d, appearance: { ...d.appearance, movingBackground: on } }))}
              />
            </SettingRow>

            <SettingRow
              id="reduce-motion"
              title="Reduce motion"
              description={
                s().appearance.reduceMotion
                  ? "Animations are calmed and the background is still."
                  : systemReduce()
                    ? "Your computer asks for less motion, so animations are calmed already."
                    : "Calm animations and keep the background still. Off follows your computer's setting."
              }
            >
              <Switch
                checked={s().appearance.reduceMotion}
                label="Reduce motion"
                onChange={(on) => set((d) => ({ ...d, appearance: { ...d.appearance, reduceMotion: on } }))}
              />
            </SettingRow>

            <SettingRow id="messages" title="Message style" description="Choose bubbles or flat message rows.">
              <Segmented
                label="Message style"
                value={s().messages}
                options={[
                  ["bubbles", "Bubbles"],
                  ["flat", "Flat"],
                ]}
                onPick={(v) => set((d) => ({ ...d, messages: v }))}
              />
            </SettingRow>

            <SettingRow id="appearance-font" title="Font" description="Typeface used for interface text.">
              <Segmented
                label="Font"
                value={s().appearance.font}
                options={[
                  ["theme", "Theme"],
                  ["system", "System"],
                  ["mono", "Mono"],
                ]}
                onPick={(font) => set((d) => ({ ...d, appearance: { ...d.appearance, font } }))}
              />
            </SettingRow>

            <SettingRow id="appearance-font-size" title="Font size" description="Base text size across the app.">
              <select
                class="select-pill"
                aria-label="Font size"
                onChange={(e) =>
                  set((d) => ({ ...d, appearance: { ...d.appearance, fontSize: Number(e.currentTarget.value) } }))
                }
              >
                <For each={[13, 14, 15, 16, 17, 18]}>
                  {(px) => (
                    <option value={px} selected={s().appearance.fontSize === px}>
                      {px} px
                    </option>
                  )}
                </For>
              </select>
            </SettingRow>

            <SettingRow id="appearance-contrast" title="Contrast" description="Raise text and border contrast.">
              <Segmented
                label="Contrast"
                value={s().appearance.contrast}
                options={[
                  ["default", "Default"],
                  ["strong", "Strong"],
                ]}
                onPick={(contrast) => set((d) => ({ ...d, appearance: { ...d.appearance, contrast } }))}
              />
            </SettingRow>
          </SettingGroup>

          <SettingGroup title="Pictures">
            <SettingRow
              id="user-picture"
              title="Your picture"
              description="Shown beside your messages and in Settings."
              below={
                <div class="setting-stack">
                  <div class="avatar-row">
                    <Avatar kind="user" settings={s()} size={56} />
                    <label class="field">
                      <span>Name</span>
                      <input
                        type="text"
                        maxLength={40}
                        value={s().user.name}
                        onChange={(e) => set((d) => ({ ...d, user: { ...d.user, name: e.currentTarget.value } }))}
                      />
                    </label>
                  </div>
                  <Show when={s().user.avatar === "photo"}>
                    <PhotoPicker
                      noun="photo"
                      photo={s().user.photo}
                      register={(open) => (openUserPhoto = open)}
                      onPhoto={(photo) => set((d) => ({ ...d, user: { ...d.user, avatar: "photo", photo } }))}
                      onRemove={() => set((d) => ({ ...d, user: { ...d.user, photo: "", avatar: "initials" } }))}
                    />
                  </Show>
                  <Show when={s().user.avatar === "glyph"}>
                    <div class="glyph-picks" role="radiogroup" aria-label="Symbol">
                      <For each={AVATAR_GLYPHS}>
                        {(g) => (
                          <button
                            type="button"
                            role="radio"
                            class="glyph-pick"
                            aria-checked={s().user.glyph === g}
                            aria-label={g}
                            onClick={() => set((d) => ({ ...d, user: { ...d.user, glyph: g } }))}
                          >
                            <Glyph name={g} />
                          </button>
                        )}
                      </For>
                    </div>
                  </Show>
                  <Segmented
                    label="Shape"
                    value={s().user.shape}
                    options={AVATAR_SHAPES.map((v) => [v, SHAPE_NAMES[v]] as const)}
                    onPick={(v) => set((d) => ({ ...d, user: { ...d.user, shape: v } }))}
                  />
                  <Show when={s().user.avatar !== "photo"}>
                    <Segmented
                      label="Colour"
                      value={s().user.color}
                      options={AVATAR_COLORS.map((v) => [v, COLOR_NAMES[v]] as const)}
                      onPick={(v) => set((d) => ({ ...d, user: { ...d.user, color: v } }))}
                    />
                  </Show>
                </div>
              }
            >
              <Segmented
                label="Picture"
                value={s().user.avatar}
                options={[
                  ["initials", "Initials"],
                  ["glyph", "Symbol"],
                  ["photo", "Photo"],
                ]}
                onPick={(v) => {
                  set((d) => ({ ...d, user: { ...d.user, avatar: v } }));
                  if (v === "photo" && !s().user.photo) openUserPhoto?.();
                }}
              />
            </SettingRow>

            <SettingRow
              id="agent-pictures"
              title="Agent pictures"
              description="How assistants appear beside their messages."
              below={
                <Show when={s().agentAvatars === "photo"}>
                  <div class="setting-stack">
                    <div class="avatar-row">
                      <Avatar kind="agent" agent="auto" settings={s()} size={56} />
                      <p class="muted">One picture for the assistant, shown beside every agent's messages.</p>
                    </div>
                    <PhotoPicker
                      noun="picture"
                      photo={s().agentPhoto}
                      register={(open) => (openAgentPhoto = open)}
                      onPhoto={(agentPhoto) => set((d) => ({ ...d, agentAvatars: "photo", agentPhoto }))}
                      onRemove={() => set((d) => ({ ...d, agentPhoto: "", agentAvatars: "glyph" }))}
                    />
                  </div>
                </Show>
              }
            >
              <Segmented
                label="Agent pictures"
                value={s().agentAvatars}
                options={[
                  ["glyph", "Symbols"],
                  ["initials", "Letters"],
                  ["photo", "Picture"],
                ]}
                onPick={(v) => {
                  set((d) => ({ ...d, agentAvatars: v }));
                  if (v === "photo" && !s().agentPhoto) openAgentPhoto?.();
                }}
              />
            </SettingRow>
          </SettingGroup>
        </div>

        <aside class="appearance-preview" aria-label="Preview">
          <p class="preview-label">Preview</p>
          <div class="chat-surface appearance-preview-chat">
            <ChatBackdrop background={background()} state={props.backdrop} accent={accent().color} class="is-preview" />
            {/* Played again on every theme change, with that theme's motion. */}
            <Show when={theme().id} keyed>
              <ChatMessages settings={s()} messages={PREVIEW_MESSAGES} enter />
            </Show>
          </div>
        </aside>
      </div>
    </section>
  );
}

function ThemeCard(props: { theme: Theme; selected: boolean; accentId?: string; onPick: () => void }): JSX.Element {
  const vars = () => themeVars(props.theme, findAccent(props.theme, props.accentId));
  return (
    <button
      type="button"
      role="radio"
      class="theme-card"
      aria-checked={props.selected}
      style={vars()}
      onClick={() => props.onPick()}
    >
      <span class="mini" data-bg={props.theme.background} aria-hidden="true">
        <span class="mini-side">
          <span class="mini-dot" />
          <span class="mini-line" />
          <span class="mini-line short" />
        </span>
        <span class="mini-chat">
          <span class="mini-bubble agent" />
          <span class="mini-bubble user" />
          <span class="mini-bubble agent short" />
        </span>
      </span>
      <span class="theme-name">{props.theme.name}</span>
      <span class="theme-blurb">{props.theme.blurb}</span>
    </button>
  );
}

function Segmented<T extends string>(props: {
  label: string;
  value: T;
  options: readonly (readonly [T, string])[];
  onPick: (v: T) => void;
}): JSX.Element {
  return (
    <div class="segmented-row">
      <span class="segmented-label">{props.label}</span>
      <div class="segmented" role="radiogroup" aria-label={props.label}>
        <For each={props.options}>
          {([v, text]) => (
            <button type="button" role="radio" aria-checked={props.value === v} onClick={() => props.onPick(v)}>
              {text}
            </button>
          )}
        </For>
      </div>
    </div>
  );
}
