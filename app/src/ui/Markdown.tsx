// Agent text as formatted reading: headings, lists, tables, quotes, code. Built from marked's tokens into Solid
// elements (never innerHTML), so nothing in a message can run as code in the app. Shell code blocks get Run.

import { SecretText, splitSecrets } from "./SecretText";
import { lexer, type Token, type Tokens } from "marked";
import { createMemo, createSignal, For, Match, Show, Switch, type JSX } from "solid-js";
import { Glyph } from "./glyphs";

const SHELL_LANGS = new Set(["bash", "sh", "shell", "zsh", "console", "terminal", "powershell", "ps1", "cmd", "fish"]);

export function isShellBlock(lang: string | undefined): boolean {
  return !!lang && SHELL_LANGS.has(lang.trim().toLowerCase());
}

/** The command to run from a shell block: drops "$ " prompts and output lines of console transcripts. */
export function commandOf(code: string, lang: string | undefined): string {
  const lines = code.replace(/\s+$/, "").split("\n");
  if ((lang ?? "").toLowerCase() === "console" || lines.some((l) => /^\$\s/.test(l))) {
    return lines
      .filter((l) => /^\$\s/.test(l))
      .map((l) => l.replace(/^\$\s+/, ""))
      .join("\n");
  }
  return lines.join("\n");
}

export function safeHref(href: string): string | undefined {
  try {
    const u = new URL(href);
    return u.protocol === "http:" || u.protocol === "https:" || u.protocol === "mailto:" ? u.href : undefined;
  } catch {
    return undefined;
  }
}

export interface MarkdownProps {
  text: string;
  /** Present when commands may be run from here (the open task). */
  onRun?: (command: string) => void;
}

export function Markdown(props: MarkdownProps): JSX.Element {
  const tokens = createMemo(() => lexer(props.text ?? ""));
  return (
    <div class="md">
      <Blocks tokens={tokens()} onRun={props.onRun} />
    </div>
  );
}

function Blocks(props: { tokens: Token[]; onRun?: (c: string) => void }): JSX.Element {
  return <For each={props.tokens}>{(t) => <Block token={t} onRun={props.onRun} />}</For>;
}

function Block(props: { token: Token; onRun?: (c: string) => void }): JSX.Element {
  const t = () => props.token as Tokens.Generic;
  return (
    <Switch fallback={<p>{(t().text as string) ?? ""}</p>}>
      <Match when={t().type === "space" || t().type === "def"}>{null}</Match>
      <Match when={t().type === "paragraph"}>
        <p>
          <Inline tokens={(t() as Tokens.Paragraph).tokens} />
        </p>
      </Match>
      <Match when={t().type === "text"}>
        <p>
          <Inline tokens={(t() as Tokens.Text).tokens ?? [t()]} />
        </p>
      </Match>
      <Match when={t().type === "heading"}>
        <Heading token={t() as Tokens.Heading} />
      </Match>
      <Match when={t().type === "code"}>
        <CodeBlock code={(t() as Tokens.Code).text} lang={(t() as Tokens.Code).lang} onRun={props.onRun} />
      </Match>
      <Match when={t().type === "blockquote"}>
        <blockquote>
          <Blocks tokens={(t() as Tokens.Blockquote).tokens} onRun={props.onRun} />
        </blockquote>
      </Match>
      <Match when={t().type === "list"}>
        <List token={t() as Tokens.List} onRun={props.onRun} />
      </Match>
      <Match when={t().type === "table"}>
        <Table token={t() as Tokens.Table} />
      </Match>
      <Match when={t().type === "hr"}>
        <hr />
      </Match>
      <Match when={t().type === "html"}>
        <p>{(t() as Tokens.HTML).text}</p>
      </Match>
    </Switch>
  );
}

function Heading(props: { token: Tokens.Heading }): JSX.Element {
  const inner = () => <Inline tokens={props.token.tokens} />;
  return (
    <Switch fallback={<h5>{inner()}</h5>}>
      <Match when={props.token.depth <= 2}>
        <h3>{inner()}</h3>
      </Match>
      <Match when={props.token.depth === 3}>
        <h4>{inner()}</h4>
      </Match>
    </Switch>
  );
}

function List(props: { token: Tokens.List; onRun?: (c: string) => void }): JSX.Element {
  const items = () => (
    <For each={props.token.items}>
      {(item) => (
        <li>
          <Show when={item.task}>
            <input
              type="checkbox"
              checked={!!item.checked}
              disabled
              aria-label={item.checked ? "Done" : "Not done"}
            />{" "}
          </Show>
          <Blocks tokens={item.tokens} onRun={props.onRun} />
        </li>
      )}
    </For>
  );
  return (
    <Show when={props.token.ordered} fallback={<ul>{items()}</ul>}>
      <ol start={typeof props.token.start === "number" ? props.token.start : undefined}>{items()}</ol>
    </Show>
  );
}

function Table(props: { token: Tokens.Table }): JSX.Element {
  return (
    <div class="md-table">
      <table>
        <thead>
          <tr>
            <For each={props.token.header}>
              {(c) => (
                <th style={{ "text-align": c.align ?? undefined }}>
                  <Inline tokens={c.tokens} />
                </th>
              )}
            </For>
          </tr>
        </thead>
        <tbody>
          <For each={props.token.rows}>
            {(row) => (
              <tr>
                <For each={row}>
                  {(c) => (
                    <td style={{ "text-align": c.align ?? undefined }}>
                      <Inline tokens={c.tokens} />
                    </td>
                  )}
                </For>
              </tr>
            )}
          </For>
        </tbody>
      </table>
    </div>
  );
}

function Inline(props: { tokens: Token[] | undefined }): JSX.Element {
  return (
    <For each={props.tokens ?? []}>
      {(tok) => {
        const t = tok as Tokens.Generic;
        switch (t.type) {
          case "strong":
            return (
              <strong>
                <Inline tokens={(t as Tokens.Strong).tokens} />
              </strong>
            );
          case "em":
            return (
              <em>
                <Inline tokens={(t as Tokens.Em).tokens} />
              </em>
            );
          case "del":
            return (
              <del>
                <Inline tokens={(t as Tokens.Del).tokens} />
              </del>
            );
          case "codespan": {
            const code = unescape((t as Tokens.Codespan).text);
            return splitSecrets(code).some((x) => x.secret) ? <SecretText text={code} /> : <code>{code}</code>;
          }
          case "br":
            return <br />;
          case "link": {
            const l = t as Tokens.Link;
            const href = safeHref(l.href);
            return href ? (
              <a href={href} target="_blank" rel="noreferrer noopener">
                <Inline tokens={l.tokens} />
              </a>
            ) : (
              <Inline tokens={l.tokens} />
            );
          }
          case "image":
            return <span>{(t as Tokens.Image).text}</span>;
          case "text":
            return (t as Tokens.Text).tokens ? (
              <Inline tokens={(t as Tokens.Text).tokens} />
            ) : (
              <SecretText text={unescape(t.text as string)} />
            );
          case "escape":
            return <>{t.text as string}</>;
          default:
            return <>{unescape((t.raw as string) ?? "")}</>;
        }
      }}
    </For>
  );
}

/** marked escapes &, <, >, " and ' in text tokens; Solid escapes again, so undo marked's. */
function unescape(s: string): string {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");
}

export function CodeBlock(props: { code: string; lang?: string; onRun?: (c: string) => void }): JSX.Element {
  const [copied, setCopied] = createSignal(false);
  const shell = () => isShellBlock(props.lang);
  const copy = async () => {
    await navigator.clipboard.writeText(shell() ? commandOf(props.code, props.lang) || props.code : props.code);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };
  return (
    <div class="code-block" data-shell={shell() ? "" : undefined}>
      <div class="code-head">
        <span class="code-lang">{props.lang || "text"}</span>
        <span class="code-actions">
          <Show when={shell() && props.onRun && commandOf(props.code, props.lang)}>
            <button
              type="button"
              class="btn btn-small btn-primary"
              onClick={() => props.onRun!(commandOf(props.code, props.lang))}
            >
              <Glyph name="play" size={14} /> Run
            </button>
          </Show>
          <button type="button" class="btn btn-small" onClick={() => void copy()}>
            {copied() ? "Copied" : "Copy"}
          </button>
        </span>
      </div>
      <pre>
        <code>
          <SecretText text={props.code} />
        </code>
      </pre>
    </div>
  );
}
