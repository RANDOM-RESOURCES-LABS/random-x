// Unified 13-Row Bounded Chat Composer Card:
// Wraps the input in a unified card container with an integrated bottom action toolbar.
// Dynamically computes exact height on input to expand smoothly up to a 13-row ceiling,
// engaging internal vertical scrolling once that threshold is crossed while preserving session drafts.

import { createEffect, createSignal, For, onCleanup, onMount, Show, type JSX } from "solid-js";
import { activeToken, applySuggestion, type ActiveToken, type SuggestItem } from "../engine/composerSuggest";

export const COMPOSER_MAX_ROWS = 13;

/** Compute exact pixel ceiling for `maxRows` lines using computed textarea typography metrics. */
export function computeBoundedHeight(
  el: HTMLTextAreaElement,
  maxRows = COMPOSER_MAX_ROWS,
): { heightPx: number; maxHeightPx: number; scrollable: boolean } {
  const style = typeof window !== "undefined" ? window.getComputedStyle(el) : null;
  const fontSize = style ? parseFloat(style.fontSize) || 15 : 15;
  const parsedLineHeight = style ? parseFloat(style.lineHeight) : NaN;
  const lineHeight = Number.isFinite(parsedLineHeight) && parsedLineHeight > 0 ? parsedLineHeight : fontSize * 1.5;
  const padTop = style ? parseFloat(style.paddingTop) || 0 : 0;
  const padBottom = style ? parseFloat(style.paddingBottom) || 0 : 0;
  const maxHeightPx = Math.round(lineHeight * maxRows + padTop + padBottom);

  el.style.height = "auto";
  const scrollH = el.scrollHeight || Math.round(lineHeight + padTop + padBottom);
  const heightPx = Math.min(scrollH, maxHeightPx);
  const scrollable = scrollH > maxHeightPx + 1;
  return { heightPx, maxHeightPx, scrollable };
}

export function ComposerCard(props: {
  id: string;
  label: string;
  value: string;
  placeholder: string;
  minRows?: number;
  maxRows?: number;
  autofocus?: boolean;
  class?: string;
  onInput: (value: string) => void;
  onKeyDown?: (e: KeyboardEvent) => void;
  onPaste?: (e: ClipboardEvent) => void;
  onDropFiles?: (files: FileList) => void;
  onSubmit: (e: Event) => void;
  onBoxRef?: (el: HTMLTextAreaElement) => void;
  aboveBar?: JSX.Element;
  toolbar: JSX.Element;
  /** `@` and `/` suggestions: what to offer for the token under the caret. */
  suggest?: (token: ActiveToken) => Promise<SuggestItem[]>;
  /** After a suggestion was put in the box (e.g. attach the picked file). */
  onSuggestPick?: (item: SuggestItem, token: ActiveToken) => void;
}): JSX.Element {
  let box: HTMLTextAreaElement | undefined;
  const [dragOver, setDragOver] = createSignal(false);
  const [token, setToken] = createSignal<ActiveToken | null>(null);
  const [items, setItems] = createSignal<SuggestItem[]>([]);
  const [active, setActive] = createSignal(0);
  const listId = () => `${props.id}-suggest`;
  let asked = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => clearTimeout(timer));
  const open = () => token() !== null && items().length > 0;
  const close = () => {
    asked++;
    clearTimeout(timer);
    setToken(null);
    setItems([]);
  };
  /** Look at the caret and refresh the list (a short pause so fast typing asks once). */
  const lookAtCaret = () => {
    if (!props.suggest || !box) return;
    const t = activeToken(box.value, box.selectionStart ?? box.value.length);
    if (!t) return close();
    const same = token();
    setToken(t);
    if (same && same.trigger === t.trigger && same.query === t.query) return;
    const n = ++asked;
    clearTimeout(timer);
    timer = setTimeout(
      () => {
        void props.suggest!(t)
          .then((list) => {
            if (n !== asked) return;
            setItems(list.slice(0, 50));
            setActive(0);
          })
          .catch(() => n === asked && setItems([]));
      },
      t.trigger === "@" ? 90 : 0,
    );
  };
  const pick = (item: SuggestItem) => {
    const t = token();
    if (!t || !box) return;
    const next = applySuggestion(box.value, t, item.insert);
    close();
    props.onInput(next.text);
    box.value = next.text;
    box.setSelectionRange(next.caret, next.caret);
    box.focus();
    props.onSuggestPick?.(item, t);
    resize();
  };
  const onSuggestKey = (e: KeyboardEvent): boolean => {
    if (!open() || e.isComposing) return false;
    const n = items().length;
    if (e.key === "ArrowDown" || (e.key === "n" && e.ctrlKey)) setActive((i) => (i + 1) % n);
    else if (e.key === "ArrowUp" || (e.key === "p" && e.ctrlKey)) setActive((i) => (i - 1 + n) % n);
    else if ((e.key === "Enter" && !e.shiftKey) || e.key === "Tab") pick(items()[active()]);
    else if (e.key === "Escape") close();
    else return false;
    e.preventDefault();
    e.stopPropagation();
    return true;
  };
  const maxRows = () => props.maxRows ?? COMPOSER_MAX_ROWS;

  const resize = () => {
    if (!box) return;
    const { heightPx, maxHeightPx, scrollable } = computeBoundedHeight(box, maxRows());
    box.style.maxHeight = `${maxHeightPx}px`;
    box.style.height = `${heightPx}px`;
    box.style.overflowY = scrollable ? "auto" : "hidden";
  };

  onMount(() => resize());
  createEffect(() => {
    // Re-run whenever value changes externally (draft restore, quote insertion, clear after send).
    void props.value;
    queueMicrotask(resize);
  });

  return (
    <form
      class={props.class ? `composer-card ${props.class}` : "composer-card composer"}
      data-drag-over={dragOver() ? "true" : undefined}
      onDragOver={(e) => {
        if (!props.onDropFiles || !e.dataTransfer?.types.includes("Files")) return;
        e.preventDefault();
        setDragOver(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragOver(false);
      }}
      onDrop={(e) => {
        setDragOver(false);
        if (!props.onDropFiles || !e.dataTransfer?.files?.length) return;
        e.preventDefault();
        props.onDropFiles(e.dataTransfer.files);
      }}
      onSubmit={(e) => props.onSubmit(e)}
    >
      <label class="visually-hidden" for={props.id}>
        {props.label}
      </label>
      <textarea
        id={props.id}
        ref={(el) => {
          box = el;
          props.onBoxRef?.(el);
        }}
        class="composer-card-input"
        rows={props.minRows ?? 1}
        data-max-rows={maxRows()}
        value={props.value}
        placeholder={props.placeholder}
        autofocus={props.autofocus}
        role={props.suggest ? "combobox" : undefined}
        aria-autocomplete={props.suggest ? "list" : undefined}
        aria-expanded={props.suggest ? open() : undefined}
        aria-controls={props.suggest && open() ? listId() : undefined}
        aria-activedescendant={open() ? `${listId()}-${active()}` : undefined}
        onInput={(e) => {
          props.onInput(e.currentTarget.value);
          resize();
          lookAtCaret();
        }}
        onPaste={(e) => props.onPaste?.(e)}
        onKeyDown={(e) => {
          if (onSuggestKey(e)) return;
          props.onKeyDown?.(e);
        }}
        onKeyUp={(e) => {
          if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) lookAtCaret();
        }}
        onClick={() => lookAtCaret()}
        onBlur={() => setTimeout(close, 120)}
      />
      <Show when={open()}>
        <ul
          id={listId()}
          class="composer-suggest"
          role="listbox"
          aria-label={token()?.trigger === "@" ? "Files" : "Commands"}
        >
          <For each={items()}>
            {(item, i) => (
              <li
                id={`${listId()}-${i()}`}
                role="option"
                class="composer-suggest-item"
                aria-selected={i() === active()}
                onMouseEnter={() => setActive(i())}
                onMouseDown={(e) => {
                  e.preventDefault();
                  pick(item);
                }}
              >
                <span class="composer-suggest-label">{item.label}</span>
                <Show when={item.detail}>
                  <span class="composer-suggest-detail">{item.detail}</span>
                </Show>
                <Show when={item.tag}>
                  <span class="composer-suggest-tag">{item.tag}</span>
                </Show>
              </li>
            )}
          </For>
        </ul>
      </Show>
      {props.aboveBar}
      <div class="composer-bar composer-card-toolbar">{props.toolbar}</div>
    </form>
  );
}
