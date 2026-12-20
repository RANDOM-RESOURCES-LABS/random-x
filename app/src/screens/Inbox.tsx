// Inbox: every permission request and question from every task on every machine, oldest first, answered here.

import { createMemo, createSignal, For, Match, onMount, Show, Switch, type JSX } from "solid-js";
import { parseDecisionCard, type DecisionCardSpec, type DecisionOption } from "../engine/decisionCard";
import { answersToSend, checkAnswers, fieldLabel, fieldVisible, initialAnswers, type Answers } from "../engine/forms";
import { machineName } from "../engine/selectors";
import type { Engine, InboxForm, InboxItem, InboxPermission } from "../engine/store";
import { folderName, permissionQuestion, permissionSentence, sessionDirectory, sessionTitle } from "../engine/sessions";
import type { FormField } from "../engine/types";
import type { Nav } from "../nav";
import { Markdown, safeHref } from "../ui/Markdown";

export function Inbox(props: { engine: Engine; nav: Nav }): JSX.Element {
  const items = createMemo(() => Object.values(props.engine.state.inbox).sort((a, b) => a.at - b.at));
  return (
    <section class="screen" aria-labelledby="inbox-title">
      <header class="screen-head">
        <h1 id="inbox-title" class="screen-title">
          Inbox
        </h1>
      </header>
      <Show
        when={items().length > 0}
        fallback={<p class="empty-note">Nothing waits for you. Agents ask here when they need you.</p>}
      >
        <ul class="inbox-list">
          <For each={items()}>
            {(item) => (
              <li class="inbox-item">
                <ItemHead engine={props.engine} nav={props.nav} item={item} />
                <Switch>
                  <Match when={item.kind === "permission"}>
                    <PermissionCard engine={props.engine} item={item as InboxPermission} />
                  </Match>
                  <Match when={item.kind === "form"}>
                    <FormCard engine={props.engine} item={item as InboxForm} />
                  </Match>
                </Switch>
              </li>
            )}
          </For>
        </ul>
      </Show>
    </section>
  );
}

function ItemHead(props: { engine: Engine; nav: Nav; item: InboxItem }): JSX.Element {
  const sid = () => (props.item.kind === "permission" ? props.item.request.sessionID : props.item.form.sessionID);
  const session = () => props.engine.state.sessions[props.item.machineId]?.[sid()];
  return (
    <div class="inbox-head">
      <button
        type="button"
        class="link"
        onClick={() => props.nav.openSession({ machineId: props.item.machineId, sessionID: sid() })}
      >
        {session() ? sessionTitle(session()!) : "A session"}
      </button>
      <span class="muted">
        {session() ? folderName(sessionDirectory(session()!)) : ""}
        {props.engine.machines().length > 1 ? ` · ${machineName(props.engine, props.item.machineId)}` : ""}
      </span>
    </div>
  );
}

export function PermissionCard(props: { engine: Engine; item: InboxPermission }): JSX.Element {
  const [refusing, setRefusing] = createSignal(false);
  const [note, setNote] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  const r = () => props.item.request;

  const reply = async (decision: "once" | "always" | "reject") => {
    setBusy(true);
    setError("");
    try {
      await props.engine.replyPermission(props.item, decision, decision === "reject" ? note().trim() : undefined);
    } catch (e) {
      setError(e instanceof Error ? e.message : "The answer was not sent. Try again.");
      setBusy(false);
    }
  };

  const resources = () => (r().resources ?? []).filter(Boolean);
  const save = () => (r().save ?? []).filter(Boolean);
  const options = (): { key: string; label: string; run: () => void }[] => [
    { key: "1", label: "Yes", run: () => void reply("once") },
    ...(save().length > 0
      ? [
          {
            key: "2",
            label: `Yes, and don't ask again for ${save().join(", ")} in this project`,
            run: () => void reply("always"),
          },
        ]
      : []),
    {
      key: String(save().length > 0 ? 3 : 2),
      label: "No, and tell the agent what to do instead",
      run: () => setRefusing(true),
    },
  ];
  let first: HTMLButtonElement | undefined;
  onMount(() => first?.focus({ preventScroll: true }));

  // Number keys pick an option, as long as focus is inside this card and not in its text box.
  const onKey = (e: KeyboardEvent) => {
    if (busy() || e.metaKey || e.ctrlKey || e.altKey) return;
    if (refusing()) {
      if (e.key === "Escape") {
        e.preventDefault();
        setRefusing(false);
      }
      return;
    }
    const hit = options().find((o) => o.key === e.key);
    if (hit) {
      e.preventDefault();
      hit.run();
    } else if (e.key === "Escape") {
      e.preventDefault();
      setRefusing(true);
    }
  };

  return (
    <div class="perm" onKeyDown={onKey}>
      <p class="perm-question">
        {permissionQuestion(r().action, resources().length)}
        <span class="perm-why muted">
          {permissionSentence(r().action, []).replace(/^wants to /, "The agent wants to ")}
        </span>
      </p>
      <Show when={resources().length > 0}>
        <pre class="perm-target">{resources().slice(0, 3).join("\n")}</pre>
      </Show>
      <Show when={resources().length > 3}>
        <details class="fold perm-more">
          <summary>{resources().length - 3} more</summary>
          <pre class="perm-target">{resources().slice(3).join("\n")}</pre>
        </details>
      </Show>
      <Show when={r().message}>
        <p class="perm-note muted">{r().message}</p>
      </Show>
      <Show
        when={!refusing()}
        fallback={
          <form
            class="perm-refuse"
            onSubmit={(e) => {
              e.preventDefault();
              void reply("reject");
            }}
          >
            <input
              value={note()}
              placeholder="What should the agent do instead? (optional)"
              aria-label="What should the agent do instead"
              onInput={(e) => setNote(e.currentTarget.value)}
              autofocus
            />
            <button type="button" class="btn btn-small" disabled={busy()} onClick={() => setRefusing(false)}>
              Back
            </button>
            <button type="submit" class="btn btn-small btn-danger" disabled={busy()}>
              Refuse
            </button>
          </form>
        }
      >
        <div class="perm-options" role="group" aria-label="Your answer">
          <For each={options()}>
            {(o, i) => (
              <button
                type="button"
                class="perm-option"
                disabled={busy()}
                ref={(el) => {
                  if (i() === 0) first = el;
                }}
                onClick={() => o.run()}
              >
                <kbd>{o.key}</kbd>
                <span>{o.label}</span>
              </button>
            )}
          </For>
        </div>
      </Show>
      <Show when={error()}>
        <p class="form-error" role="alert">
          {error()}
        </p>
      </Show>
    </div>
  );
}

export function FormCard(props: { engine: Engine; item: InboxForm }): JSX.Element {
  const decision = createMemo(() => parseDecisionCard(props.item.form));
  return (
    <Show when={decision()} fallback={<GenericFormCard engine={props.engine} item={props.item} />}>
      {(spec) => <DecisionCard engine={props.engine} item={props.item} spec={spec()} />}
    </Show>
  );
}

function DecisionCard(props: { engine: Engine; item: InboxForm; spec: DecisionCardSpec }): JSX.Element {
  const [selected, setSelected] = createSignal<string[]>([]);
  const [focusedIdx, setFocusedIdx] = createSignal(0);
  const [otherOpen, setOtherOpen] = createSignal(false);
  const [otherText, setOtherText] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  let otherInput: HTMLInputElement | undefined;

  const focusedOption = (): DecisionOption | undefined => props.spec.options[focusedIdx()];
  const hasAnyPreview = () => props.spec.options.some((o) => !!o.preview);

  const sendAnswer = async (values: string[]) => {
    if (busy() || values.length === 0) return;
    setBusy(true);
    setError("");
    const payload: Answers =
      props.spec.fieldType === "string" ? { [props.spec.fieldKey]: values[0] } : { [props.spec.fieldKey]: values };
    try {
      await props.engine.replyForm(props.item, payload);
    } catch (err) {
      setError(err instanceof Error ? err.message : "The answer was not sent. Try again.");
      setBusy(false);
    }
  };

  const toggleOrSend = (opt: DecisionOption, idx: number) => {
    setFocusedIdx(idx);
    if (props.spec.multiple) {
      setSelected((prev) => (prev.includes(opt.value) ? prev.filter((v) => v !== opt.value) : [...prev, opt.value]));
    } else {
      void sendAnswer([opt.value]);
    }
  };

  const openOther = () => {
    setOtherOpen(true);
    queueMicrotask(() => otherInput?.focus());
  };

  const onKey = (e: KeyboardEvent) => {
    if (busy() || otherOpen()) {
      if (e.key === "Escape" && otherOpen()) {
        e.preventDefault();
        setOtherOpen(false);
      }
      return;
    }
    const n = Number(e.key);
    if (Number.isInteger(n) && n >= 1 && n <= props.spec.options.length) {
      e.preventDefault();
      const idx = n - 1;
      toggleOrSend(props.spec.options[idx], idx);
      return;
    }
    if (e.key === "Escape") {
      e.preventDefault();
      openOther();
    } else if (e.key === "Enter" && props.spec.multiple && selected().length > 0) {
      e.preventDefault();
      void sendAnswer(selected());
    }
  };

  return (
    <div class="perm decision" classList={{ "has-preview": hasAnyPreview() }} onKeyDown={onKey}>
      <div class="decision-main">
        <p class="perm-question">{props.spec.question}</p>
        <div class="perm-options" role="group" aria-label={props.spec.question}>
          <For each={props.spec.options}>
            {(opt, idx) => {
              const checked = () => selected().includes(opt.value);
              return (
                <button
                  type="button"
                  class="perm-option decision-option"
                  data-checked={checked() ? "true" : undefined}
                  disabled={busy()}
                  onFocus={() => setFocusedIdx(idx())}
                  onMouseEnter={() => setFocusedIdx(idx())}
                  onClick={() => toggleOrSend(opt, idx())}
                >
                  <Show when={props.spec.multiple} fallback={<kbd>{idx() + 1}</kbd>}>
                    <input type="checkbox" tabIndex={-1} checked={checked()} readOnly aria-hidden="true" />
                  </Show>
                  <span class="decision-option-body">
                    <span class="decision-option-head">
                      <strong>{opt.label}</strong>
                      <Show when={opt.recommended}>
                        <span class="badge-soft decision-rec">Recommended</span>
                      </Show>
                    </span>
                    <Show when={opt.description}>
                      <span class="decision-option-desc">{opt.description}</span>
                    </Show>
                  </span>
                </button>
              );
            }}
          </For>
          <Show
            when={!otherOpen()}
            fallback={
              <form
                class="perm-refuse"
                onSubmit={(e) => {
                  e.preventDefault();
                  const v = otherText().trim();
                  if (v) void sendAnswer(props.spec.multiple ? [...selected(), v] : [v]);
                }}
              >
                <input
                  ref={otherInput}
                  value={otherText()}
                  placeholder="Write your own answer…"
                  aria-label="Write your own answer"
                  onInput={(e) => setOtherText(e.currentTarget.value)}
                />
                <button type="button" class="btn btn-small" disabled={busy()} onClick={() => setOtherOpen(false)}>
                  Back
                </button>
                <button type="submit" class="btn btn-small btn-primary" disabled={busy() || !otherText().trim()}>
                  Send
                </button>
              </form>
            }
          >
            <button type="button" class="perm-option" disabled={busy()} onClick={openOther}>
              <kbd>{props.spec.options.length + 1}</kbd>
              <span>Other…</span>
            </button>
          </Show>
        </div>
        <Show when={props.spec.multiple}>
          <div class="inbox-actions">
            <button
              type="button"
              class="btn btn-small btn-primary"
              disabled={busy() || selected().length === 0}
              onClick={() => void sendAnswer(selected())}
            >
              Send
            </button>
          </div>
        </Show>
        <Show when={error()}>
          <p class="form-error" role="alert">
            {error()}
          </p>
        </Show>
      </div>
      <Show when={focusedOption()?.preview}>
        {(preview) => (
          <div class="decision-preview" aria-label="Option preview">
            <Markdown text={preview()} />
          </div>
        )}
      </Show>
    </div>
  );
}

function GenericFormCard(props: { engine: Engine; item: InboxForm }): JSX.Element {
  // eslint-disable-next-line solid/reactivity -- starting answers only
  const [answers, setAnswers] = createSignal<Answers>(initialAnswers(props.item.form));
  const [errors, setErrors] = createSignal<Record<string, string>>({});
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  const set = (key: string, v: Answers[string] | undefined) =>
    setAnswers((a) => {
      const next = { ...a };
      if (v === undefined) delete next[key];
      else next[key] = v;
      return next;
    });

  const submit = async (e: Event) => {
    e.preventDefault();
    const found = checkAnswers(props.item.form, answers());
    setErrors(found);
    if (Object.keys(found).length > 0) return;
    setBusy(true);
    setError("");
    try {
      await props.engine.replyForm(props.item, answersToSend(props.item.form, answers()));
    } catch (err) {
      setError(err instanceof Error ? err.message : "The answer was not sent. Try again.");
      setBusy(false);
    }
  };
  const skip = async () => {
    setBusy(true);
    try {
      await props.engine.cancelForm(props.item);
    } catch (err) {
      setError(err instanceof Error ? err.message : "That did not work. Try again.");
      setBusy(false);
    }
  };

  return (
    <form class="inbox-body form" onSubmit={(e) => void submit(e)}>
      <p class="inbox-question">{props.item.form.title}</p>
      <For each={props.item.form.fields}>
        {(field) => (
          <Show when={field.type === "external" || fieldVisible(field, answers())}>
            <FieldInput
              field={field}
              value={answers()[field.key]}
              error={errors()[field.key]}
              onChange={(v) => set(field.key, v)}
            />
          </Show>
        )}
      </For>
      <Show when={error()}>
        <p class="form-error" role="alert">
          {error()}
        </p>
      </Show>
      <div class="inbox-actions">
        <button type="submit" class="btn btn-primary" disabled={busy()}>
          Send answer
        </button>
        <button type="button" class="btn" disabled={busy()} onClick={() => void skip()}>
          Skip question
        </button>
      </div>
    </form>
  );
}

function FieldInput(props: {
  field: FormField;
  value: Answers[string] | undefined;
  error: string | undefined;
  onChange: (v: Answers[string] | undefined) => void;
}): JSX.Element {
  const f = () => props.field;
  const id = () => `form-field-${f().key}`;
  const describe = () => (props.error ? `${id()}-error` : undefined);
  const required = () => !!(f() as { required?: boolean }).required;
  return (
    <div class="field">
      <Switch>
        <Match when={f().type === "boolean"}>
          <label class="check">
            <input
              type="checkbox"
              checked={props.value === true}
              onChange={(e) => props.onChange(e.currentTarget.checked)}
              aria-describedby={describe()}
            />
            <span>{fieldLabel(f())}</span>
          </label>
        </Match>
        <Match when={f().type === "multiselect"}>
          <fieldset class="check-group" aria-describedby={describe()}>
            <legend>
              {fieldLabel(f())}
              {required() ? " *" : ""}
            </legend>
            <For each={(f() as { options: { value: string; label: string }[] }).options}>
              {(o) => {
                const list = () => (Array.isArray(props.value) ? props.value : []);
                return (
                  <label class="check">
                    <input
                      type="checkbox"
                      checked={list().includes(o.value)}
                      onChange={(e) =>
                        props.onChange(
                          e.currentTarget.checked ? [...list(), o.value] : list().filter((x) => x !== o.value),
                        )
                      }
                    />
                    <span>{o.label}</span>
                  </label>
                );
              }}
            </For>
          </fieldset>
        </Match>
        <Match when={f().type === "external"}>
          <span>{fieldLabel(f())}</span>
          <Show when={safeHref((f() as { url: string }).url)} fallback={<code>{(f() as { url: string }).url}</code>}>
            {(href) => (
              <a href={href()} target="_blank" rel="noreferrer noopener">
                Open the page
              </a>
            )}
          </Show>
        </Match>
        <Match when={f().type === "number" || f().type === "integer"}>
          <label for={id()}>
            {fieldLabel(f())}
            {required() ? " *" : ""}
          </label>
          <input
            id={id()}
            type="number"
            inputMode={f().type === "integer" ? "numeric" : "decimal"}
            step={f().type === "integer" ? 1 : "any"}
            value={typeof props.value === "number" ? String(props.value) : ""}
            onInput={(e) => {
              const raw = e.currentTarget.value.trim();
              props.onChange(raw === "" ? undefined : Number(raw));
            }}
            aria-invalid={!!props.error}
            aria-describedby={describe()}
          />
        </Match>
        <Match when={f().type === "string"}>
          <label for={id()}>
            {fieldLabel(f())}
            {required() ? " *" : ""}
          </label>
          <StringInput
            field={f() as StringField}
            id={id()}
            value={props.value}
            invalid={!!props.error}
            describe={describe()}
            onChange={props.onChange}
          />
        </Match>
      </Switch>
      <Show when={(f() as { description?: string }).description}>
        <small class="muted">{(f() as { description?: string }).description}</small>
      </Show>
      <Show when={props.error}>
        <small id={`${id()}-error`} class="form-error">
          {props.error}
        </small>
      </Show>
    </div>
  );
}

type StringField = Extract<FormField, { type: "string" }>;

function StringInput(props: {
  field: StringField;
  id: string;
  value: Answers[string] | undefined;
  invalid: boolean;
  describe: string | undefined;
  onChange: (v: Answers[string] | undefined) => void;
}): JSX.Element {
  const v = () => (typeof props.value === "string" ? props.value : "");
  const options = () => props.field.options ?? [];
  return (
    <Show
      when={options().length > 0 && !props.field.custom}
      fallback={
        <>
          <input
            id={props.id}
            type={
              props.field.format === "email"
                ? "email"
                : props.field.format === "uri"
                  ? "url"
                  : props.field.format === "date"
                    ? "date"
                    : "text"
            }
            list={options().length > 0 ? `${props.id}-options` : undefined}
            value={v()}
            placeholder={props.field.placeholder ?? ""}
            onInput={(e) => props.onChange(e.currentTarget.value)}
            aria-invalid={props.invalid}
            aria-describedby={props.describe}
          />
          <Show when={options().length > 0}>
            <datalist id={`${props.id}-options`}>
              <For each={options()}>{(o) => <option value={o.value}>{o.label}</option>}</For>
            </datalist>
          </Show>
        </>
      }
    >
      <select
        id={props.id}
        value={v()}
        onChange={(e) => props.onChange(e.currentTarget.value || undefined)}
        aria-invalid={props.invalid}
        aria-describedby={props.describe}
      >
        <option value="">Choose…</option>
        <For each={options()}>{(o) => <option value={o.value}>{o.label}</option>}</For>
      </select>
    </Show>
  );
}
