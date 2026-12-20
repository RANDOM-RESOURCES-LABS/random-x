// A modal window: traps Tab inside, closes on Escape or the backdrop, and gives focus back to where it was.

import { onCleanup, onMount, type JSX } from "solid-js";
import { Portal } from "solid-js/web";

let seq = 0;

export function Dialog(props: {
  title: string;
  onClose: () => void;
  children: JSX.Element;
  wide?: boolean;
}): JSX.Element {
  const id = `dialog-${++seq}`;
  let box: HTMLDivElement | undefined;
  const before = document.activeElement as HTMLElement | null;

  const focusables = () =>
    [
      ...(box?.querySelectorAll<HTMLElement>(
        "button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex='-1'])",
      ) ?? []),
    ].filter((el) => !el.closest("[hidden]"));

  const onKey = (e: KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      props.onClose();
      return;
    }
    if (e.key !== "Tab") return;
    const list = focusables();
    if (list.length === 0) return;
    const first = list[0];
    const last = list[list.length - 1];
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  };

  onMount(() => {
    const auto = box?.querySelector<HTMLElement>("[autofocus]") ?? focusables()[0];
    auto?.focus();
  });
  onCleanup(() => before?.focus?.());

  return (
    <Portal>
      <div class="dialog-backdrop" onClick={(e) => e.target === e.currentTarget && props.onClose()}>
        <div
          ref={box}
          class="dialog"
          classList={{ "dialog-wide": !!props.wide }}
          role="dialog"
          aria-modal="true"
          aria-labelledby={id}
          onKeyDown={onKey}
        >
          <h2 id={id} class="dialog-title">
            {props.title}
          </h2>
          {props.children}
        </div>
      </div>
    </Portal>
  );
}
