import { createSignal, onMount, Show, type JSX } from "solid-js";
import { PhotoError, photoToAvatar } from "../settings/photo";

/** Choose / change / remove a picture for an avatar. The picture is shrunk on the device and never uploaded. */
export function PhotoPicker(props: {
  /** What the picture is of, for the buttons: "photo" or "picture". */
  noun: string;
  photo: string;
  onPhoto: (dataUrl: string) => void;
  onRemove: () => void;
  /** Gives the parent a way to open the file chooser (e.g. when "Photo" is picked and none is set yet). */
  register?: (open: () => void) => void;
}): JSX.Element {
  const [error, setError] = createSignal("");
  let input: HTMLInputElement | undefined;
  const open = () => input?.click();
  onMount(() => props.register?.(open));

  const pick = async (file: File | undefined) => {
    if (!file) return;
    setError("");
    try {
      props.onPhoto(await photoToAvatar(file));
    } catch (e) {
      setError(e instanceof PhotoError ? e.message : "That picture could not be opened.");
    }
  };

  return (
    <div class="photo-picker">
      <input
        ref={input}
        class="visually-hidden"
        type="file"
        accept="image/*"
        aria-label={`Choose a ${props.noun}`}
        onChange={(e) => {
          void pick(e.currentTarget.files?.[0]);
          e.currentTarget.value = "";
        }}
      />
      <div class="photo-actions">
        <button type="button" class="btn" onClick={open}>
          {props.photo ? `Change ${props.noun}` : `Choose ${props.noun}`}
        </button>
        <Show when={props.photo}>
          <button type="button" class="btn" onClick={() => props.onRemove()}>
            Remove {props.noun}
          </button>
        </Show>
        <span class="muted">Kept on this device only.</span>
      </div>
      <Show when={error()}>
        <p class="form-error" role="alert">
          {error()}
        </p>
      </Show>
    </div>
  );
}
