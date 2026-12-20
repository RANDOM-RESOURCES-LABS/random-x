---
name: ui-tokens
description: "Design tokens and component recipes for web UI: a script that generates a complete, contrast-checked colour system (light and dark, OKLCH), type, spacing, radius, shadow and motion scales as CSS custom properties (plus Tailwind v4), and exact recipes for buttons, inputs, lists, tables, alerts, empty states and navigation. Use when starting a project's visual system, when a project has no tokens or uses raw hex values, when colours look muddy or fail contrast, when adding dark mode, or when building components that must look finished."
---

# UI tokens

Good interfaces come from a small, strict system applied everywhere, not from picking colours per screen.
This skill gives you the system. **Do not do colour maths in your head**: run the script, it checks every pair.

## 1. Does the project already have tokens?
Look for CSS custom properties (`--color-*`, `--space-*`), a Tailwind config or `@theme`, a theme file, `DESIGN.md`.
- **Yes:** use them. Map any missing role onto them (see the role list below) instead of adding a second system.
  If they fail contrast or are raw hex scattered in components, propose regenerating with the script and ask first.
- **No:** generate them (step 2), save to the project's styles folder (e.g. `src/styles/tokens.css`), import it once
  at the root, and record the command in `DESIGN.md` so anyone can regenerate.

## 2. Generate
```
python3 ~/.config/opencode/skills/ui-tokens/scripts/tokens.py --hue <deg> [options] \
  --out <project>/src/styles/tokens.css --preview <project>/.design-shots/tokens.html
```
Pick options from the brief, and say why in one line each:
| Choice | Option | Guide |
|---|---|---|
| Accent hue | `--hue` | From the product's meaning or existing brand colour, not habit. 25 red, 50 orange, 75 amber, 110 olive, 145 green, 185 teal, 230 blue, 265 indigo, 300 violet, 340 pink. Brand hex given? Convert it to OKLCH hue (oklch.com) and use that. |
| Colourfulness | `--accent-chroma` | 0.08 calm/serious (money, health, admin), 0.16 clear (default), 0.24 loud (games, youth, promos) |
| Grey tint | `--neutral-chroma`, `--neutral-hue` | 0 neutral/technical, 0.012 slight warmth from the accent (default), 0.03 strong mood. Warm greys (hue 50-80) feel friendly; cool (230-260) feel precise |
| Density | `--density` | compact for staff tools and tables, regular default, airy for marketing and reading |
| Corners | `--radius` | sharp = serious/data, soft = default, round = friendly/consumer |
| Type | `--scale`, `--base`, `--font-body`, `--font-display` | 1.2 for dense apps, 1.25 default, 1.333 for marketing. Base 16 minimum (17-18 for low-literacy or older users) |

Fonts (self-host, open licence): body Inter, IBM Plex Sans, Source Sans 3, DM Sans, Manrope, Atkinson Hyperlegible
(best for low vision and low literacy), Noto Sans (many scripts). Display: Fraunces, Newsreader, Space Grotesk,
Bricolage Grotesque, or the body font in a heavier weight. Mono: JetBrains Mono. One family is often best.

The script exits 1 and names the pair if anything fails; change hue or chroma and run again. Then open the preview
with `design_shots` (and `colorScheme: "dark"`) and look at it before using the tokens.

## 3. Roles (use these names in components; never raw hex, never the ramps for everyday UI)
- Surfaces: `--color-surface` (page), `-surface-raised` (panels, inputs, menus), `-surface-sunken` (wells, table
  stripes, code), `-surface-inverse` (tooltips, toasts).
- Text: `--color-text`, `-text-muted` (secondary, 4.5:1 safe), `-text-subtle` (only large text, icons, placeholders
  you also label), `-text-inverse`.
- Lines: `--color-border` (dividers), `-border-strong` (emphasised dividers), `-border-control` (inputs, checkboxes:
  3:1 so the control is visible).
- Action: `--color-accent` + `--color-on-accent` (primary button), `-accent-hover`, `-accent-soft` + `-accent-text`
  (selected rows, tags, links), `--color-focus` (focus ring), `--color-selection`.
- Status: `success`, `warning`, `danger`, `info`, each with `-soft` (background), `-text` (text on soft) and the solid
  plus `on-*`. Status colour always comes with words or an icon, never colour alone.
- Scales: `--text-xs..4xl`, `--leading-*`, `--space-0..13` (0, 2, 4, 8, 12, 16, 20, 24, 32, 40, 48, 64, 80, 96 px at
  regular density), `--radius-xs..xl`, `--shadow-sm..xl`, `--duration-fast/base/slow`, `--ease-out/in-out/spring`,
  `--z-*`, `--tap-min` (44px).

## 4. Rules that make it look designed
- **One accent, used rarely:** the primary action and selection. Most of the screen is surface and text. If everything
  is coloured, nothing stands out.
- **Hierarchy by size, weight and space first, colour last.** Headings use `--leading-tight` and `text-wrap: balance`.
- **Spacing rhythm:** inside a group use small steps (`--space-2/3`), between groups jump two steps
  (`--space-6/8`), between sections more (`--space-10/12`). More space above a heading than below it.
- **Depth:** raised things use `--color-surface-raised` + `--color-border` + at most `--shadow-sm/md`. Overlays
  `--shadow-lg/xl`. In dark mode, raise by lighter surface, not by shadow.
- **Line length** `max-width: var(--measure)` for paragraphs.
- **Tap targets** `min-height: var(--tap-min)` for every button, link-as-button and input.
- **Motion:** `--duration-fast` for hover/press, `--duration-base` for panels, `--ease-out` for entering. The tokens
  file already turns motion off for reduced-motion users.
- **Dark mode is designed, not inverted:** the script builds it; check the dark preview for glare (large accent areas
  get `-soft` instead of solid).
- The generated file themes text selection, focus rings, caret, links, scrollbars and tabular numbers. Keep that block.

## 5. Components
Copy the recipes in `reference/components.md` (button, input, select, checkbox, list row, table, alert, empty state,
navigation, dialog, toast, skeleton). They use only tokens and include hover, focus, active, disabled, loading and
error states. Adapt the markup to the project's framework; keep the token usage.
