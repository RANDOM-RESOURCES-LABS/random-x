// "Save" for a picture or file in a message. In the desktop app it goes into Downloads (never over a file already
// there) with "Show in folder" beside it; in a browser (remote control) the browser downloads it.

import { createSignal, Show, type JSX } from "solid-js";
import { invoke } from "../platform/ipc";
import { desktop } from "../engine/platform";

/** The browser's own download, for remote control and the web build. */
export function browserDownload(dataUrl: string, name: string | undefined): void {
  const a = document.createElement("a");
  a.href = dataUrl;
  a.download = name?.trim() || "file";
  a.rel = "noreferrer";
  document.body.append(a);
  a.click();
  a.remove();
}

export function SaveFileButton(props: { uri: string; name?: string; label?: string }): JSX.Element {
  const [savedAt, setSavedAt] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");

  const save = async () => {
    setError("");
    if (!desktop()) {
      browserDownload(props.uri, props.name);
      return;
    }
    setBusy(true);
    try {
      setSavedAt(await invoke<string>("chat_file_save", { name: props.name ?? null, dataUrl: props.uri }));
    } catch (e) {
      setError(typeof e === "string" ? e : e instanceof Error ? e.message : "The file could not be saved.");
    } finally {
      setBusy(false);
    }
  };

  const reveal = async () => {
    try {
      await invoke("chat_file_reveal", { path: savedAt() });
    } catch (e) {
      setError(typeof e === "string" ? e : "The folder could not be opened.");
    }
  };

  const savedName = () => savedAt().split(/[\\/]/).pop() ?? "";

  return (
    <span class="save-file">
      <Show
        when={savedAt()}
        fallback={
          <button
            type="button"
            class="msg-act"
            disabled={busy()}
            title={`Save ${props.name ?? "this file"} to Downloads`}
            onClick={() => void save()}
          >
            {busy() ? "Saving…" : (props.label ?? "Save")}
          </button>
        }
      >
        <span class="muted save-file-done" title={savedAt()}>
          Saved to Downloads as {savedName()}
        </span>
        <button type="button" class="msg-act" onClick={() => void reveal()}>
          Show in folder
        </button>
      </Show>
      <Show when={error()}>
        <span class="save-file-error" role="alert">
          {error()}
        </span>
      </Show>
    </span>
  );
}
