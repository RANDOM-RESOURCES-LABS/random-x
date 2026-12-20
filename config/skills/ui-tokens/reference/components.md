# Component recipes (tokens only)

Plain CSS with the tokens from `tokens.css`. Class names are examples: rename to the project's convention, or turn
each block into Tailwind utilities (`bg-accent text-on-accent rounded-md ...`) when the project uses Tailwind.
Every interactive element: `min-height: var(--tap-min)`, a visible `:focus-visible` (global rule in tokens.css),
hover, active, disabled. Labels are plain words.

## Button
```css
.btn { display: inline-flex; align-items: center; justify-content: center; gap: var(--space-2);
  min-height: var(--tap-min); padding: 0 var(--space-5); border-radius: var(--radius-md);
  font: inherit; font-weight: 600; line-height: 1; border: 1px solid transparent; cursor: pointer;
  transition: background-color var(--duration-fast) var(--ease-out), border-color var(--duration-fast) var(--ease-out),
    transform var(--duration-fast) var(--ease-out); }
.btn:active { transform: translateY(1px); }
.btn:disabled, .btn[aria-disabled="true"] { opacity: .5; cursor: not-allowed; transform: none; }
.btn-primary { background: var(--color-accent); color: var(--color-on-accent); }
.btn-primary:hover { background: var(--color-accent-hover); }
.btn-secondary { background: var(--color-surface-raised); color: var(--color-text); border-color: var(--color-border-control); }
.btn-secondary:hover { background: var(--color-surface-sunken); }
.btn-quiet { background: transparent; color: var(--color-accent-text); }
.btn-quiet:hover { background: var(--color-accent-soft); }
.btn-danger { background: var(--color-danger); color: var(--color-on-danger); }
.btn[aria-busy="true"] { pointer-events: none; }
.btn[aria-busy="true"]::before { content: ""; width: 1em; height: 1em; border-radius: 50%;
  border: 2px solid currentColor; border-right-color: transparent; animation: spin .7s linear infinite; }
@keyframes spin { to { transform: rotate(360deg); } }
```
One primary button per view. Loading keeps the label ("Saving") and sets `aria-busy="true"`. Full width on phone
for the main action of a form (`width: 100%` under 600px).

## Text input, select, textarea
```css
.field { display: grid; gap: var(--space-2); }
.field label { font-weight: 600; font-size: var(--text-sm); }
.input { font: inherit; min-height: var(--tap-min); padding: 0 var(--space-3); width: 100%;
  background: var(--color-surface-raised); color: var(--color-text);
  border: 1px solid var(--color-border-control); border-radius: var(--radius-md);
  transition: border-color var(--duration-fast) var(--ease-out), box-shadow var(--duration-fast) var(--ease-out); }
textarea.input { padding: var(--space-3); min-height: 6rem; resize: vertical; }
.input::placeholder { color: var(--color-text-subtle); }
.input:hover { border-color: var(--color-text-muted); }
.input:focus-visible { outline: none; border-color: var(--color-focus);
  box-shadow: 0 0 0 3px color-mix(in oklch, var(--color-focus) 35%, transparent); }
.input[aria-invalid="true"] { border-color: var(--color-danger); }
.hint { font-size: var(--text-sm); color: var(--color-text-muted); }
.error { font-size: var(--text-sm); color: var(--color-danger-text); }
```
Label always visible above (never placeholder-only). Error under the field, a plain sentence that says how to fix it,
linked with `aria-describedby`. Inputs use `font-size` 16px or more so phones do not zoom.

## Checkbox and radio
```css
.check { display: flex; align-items: center; gap: var(--space-3); min-height: var(--tap-min); cursor: pointer; }
.check input { width: 1.25rem; height: 1.25rem; accent-color: var(--color-accent); }
```

## List row (orders, people, messages)
```css
.list { display: grid; border: 1px solid var(--color-border); border-radius: var(--radius-lg);
  background: var(--color-surface-raised); overflow: hidden; }
.row { display: grid; grid-template-columns: 1fr auto; gap: var(--space-1) var(--space-4); align-items: center;
  padding: var(--space-4); min-height: 4rem; text-decoration: none; color: inherit; }
.row + .row { border-top: 1px solid var(--color-border); }
.row:hover { background: var(--color-surface-sunken); }
.row[aria-current="true"] { background: var(--color-accent-soft); }
.row-title { font-weight: 600; }
.row-meta { color: var(--color-text-muted); font-size: var(--text-sm); grid-column: 1; }
.row-end { grid-row: 1 / span 2; grid-column: 2; display: flex; align-items: center; gap: var(--space-2); }
```
Phones: rows, not tables. The most important fact is the title; status as a tag at the end.

## Tag / status chip
```css
.tag { display: inline-flex; align-items: center; gap: var(--space-1); min-height: 1.75rem; padding: 0 var(--space-3);
  border-radius: var(--radius-full); font-size: var(--text-sm); font-weight: 600; white-space: nowrap; }
.tag-success { background: var(--color-success-soft); color: var(--color-success-text); }
.tag-warning { background: var(--color-warning-soft); color: var(--color-warning-text); }
.tag-danger  { background: var(--color-danger-soft);  color: var(--color-danger-text); }
.tag-info    { background: var(--color-info-soft);    color: var(--color-info-text); }
.tag-neutral { background: var(--color-surface-sunken); color: var(--color-text-muted); }
```

## Table (tablet and desktop)
```css
.table { width: 100%; border-collapse: collapse; font-size: var(--text-sm); font-variant-numeric: tabular-nums; }
.table th { text-align: left; font-weight: 600; color: var(--color-text-muted); padding: var(--space-3) var(--space-4);
  border-bottom: 1px solid var(--color-border-strong); position: sticky; top: 0; background: var(--color-surface); }
.table td { padding: var(--space-3) var(--space-4); border-bottom: 1px solid var(--color-border); }
.table tr:hover td { background: var(--color-surface-sunken); }
.table .num { text-align: right; }
.table-wrap { overflow-x: auto; border: 1px solid var(--color-border); border-radius: var(--radius-lg); }
```
Numbers right-aligned with tabular figures. Under 600px switch to list rows instead of scrolling a wide table.

## Alert (inline message)
```css
.alert { display: grid; grid-template-columns: auto 1fr; gap: var(--space-3); padding: var(--space-4);
  border-radius: var(--radius-md); border: 1px solid; }
.alert-danger  { background: var(--color-danger-soft);  color: var(--color-danger-text);  border-color: color-mix(in oklch, var(--color-danger) 30%, transparent); }
.alert-success { background: var(--color-success-soft); color: var(--color-success-text); border-color: color-mix(in oklch, var(--color-success) 30%, transparent); }
.alert-title { font-weight: 600; }
```
Icon + title + one sentence + the action that fixes it. `role="alert"` only for errors that appear after an action.

## Empty state
```css
.empty { display: grid; justify-items: center; text-align: center; gap: var(--space-3);
  padding: var(--space-12) var(--space-6); color: var(--color-text-muted); }
.empty h2 { color: var(--color-text); font-size: var(--text-xl); }
```
Say what will appear here and give the one action that fills it ("No orders yet today. New orders show here as soon
as they are placed." + button). No sad illustrations unless the brand has them.

## Navigation
- Phone: bottom bar with 3-5 items, icon + label, `min-height: 3.5rem`, current item `color: var(--color-accent-text)`
  and `aria-current="page"`; or a top bar with a menu button. Sticky with `background: var(--color-surface-raised)`
  and `border-top/bottom: 1px solid var(--color-border)`.
- Desktop: side bar 15-16rem, items `min-height: 2.5rem`, current item `background: var(--color-accent-soft);
  color: var(--color-accent-text)`.

## Dialog
```css
dialog { border: 1px solid var(--color-border); border-radius: var(--radius-xl); padding: var(--space-6);
  background: var(--color-surface-raised); color: var(--color-text); box-shadow: var(--shadow-xl);
  width: min(32rem, calc(100vw - 2 * var(--space-4))); }
dialog::backdrop { background: color-mix(in oklch, var(--color-surface-inverse) 45%, transparent); }
```
Use the native `<dialog>` with `showModal()`. Only for decisions that need full attention (confirm delete). Actions
bottom-right on desktop, full-width stacked on phone, the safe choice first in reading order.

## Toast
```css
.toast { position: fixed; inset-inline: var(--space-4); bottom: var(--space-4); z-index: var(--z-toast);
  margin-inline: auto; max-width: 28rem; padding: var(--space-3) var(--space-4); border-radius: var(--radius-md);
  background: var(--color-surface-inverse); color: var(--color-text-inverse); box-shadow: var(--shadow-lg);
  display: flex; gap: var(--space-3); align-items: center; }
```
`role="status"`, short ("Order saved"), optional Undo, stays at least 5 seconds.

## Loading skeleton
```css
.skeleton { background: var(--color-surface-sunken); border-radius: var(--radius-sm);
  background-image: linear-gradient(90deg, transparent, color-mix(in oklch, var(--color-surface-raised) 70%, transparent), transparent);
  background-size: 200% 100%; animation: shimmer 1.4s var(--ease-in-out) infinite; }
@keyframes shimmer { from { background-position: 200% 0; } to { background-position: -200% 0; } }
```
Same shape as the content it replaces. Under 300 ms of waiting, show nothing.
