// Questions an agent asks (engine "forms"): which fields show, starting answers, and checking an answer before it
// is sent. Pure, so it is unit-tested.

import type { FormField, FormInfo } from "./types";

export type AnswerValue = string | number | boolean | string[];
export type Answers = Record<string, AnswerValue>;

type When = { key: string; op: "eq" | "neq"; value: unknown };

/** A field shows when it is not hidden and every "when" rule holds for the answers so far. */
export function fieldVisible(field: FormField, answers: Answers): boolean {
  const f = field as FormField & { hidden?: boolean; when?: When[] };
  if (f.hidden) return false;
  return (f.when ?? []).every((w) => (w.op === "eq" ? answers[w.key] === w.value : answers[w.key] !== w.value));
}

const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

export function initialAnswers(form: FormInfo): Answers {
  const out: Answers = {};
  for (const field of form.fields) {
    switch (field.type) {
      case "string":
        if (field.default !== undefined) out[field.key] = field.default;
        break;
      case "number":
      case "integer": {
        const d = num((field as { default?: unknown }).default);
        if (d !== undefined) out[field.key] = d;
        break;
      }
      case "boolean":
        out[field.key] = field.default ?? false;
        break;
      case "multiselect":
        out[field.key] = [...(field.default ?? [])];
        break;
    }
  }
  return out;
}

export function fieldLabel(field: FormField): string {
  return field.title?.trim() || field.key;
}

/** Plain-words problems per field key; empty when the answer can be sent. */
export function checkAnswers(form: FormInfo, answers: Answers): Record<string, string> {
  const errors: Record<string, string> = {};
  for (const field of form.fields) {
    if (field.type === "external" || !fieldVisible(field, answers)) continue;
    const v = answers[field.key];
    const required = (field as { required?: boolean }).required;
    const empty = v === undefined || v === "" || (Array.isArray(v) && v.length === 0);
    if (empty) {
      if (required) errors[field.key] = "Please answer this.";
      continue;
    }
    switch (field.type) {
      case "string": {
        const s = String(v);
        if (field.minLength !== undefined && s.length < field.minLength)
          errors[field.key] = `Use at least ${field.minLength} characters.`;
        else if (field.maxLength !== undefined && s.length > field.maxLength)
          errors[field.key] = `Use at most ${field.maxLength} characters.`;
        else if (field.pattern && !safeTest(field.pattern, s)) errors[field.key] = "This does not look right.";
        else if (field.options?.length && !field.custom && !field.options.some((o) => o.value === s))
          errors[field.key] = "Pick one of the choices.";
        break;
      }
      case "number":
      case "integer": {
        const n = typeof v === "number" ? v : Number.NaN;
        const min = num((field as { minimum?: unknown }).minimum);
        const max = num((field as { maximum?: unknown }).maximum);
        if (!Number.isFinite(n)) errors[field.key] = "Enter a number.";
        else if (field.type === "integer" && !Number.isInteger(n)) errors[field.key] = "Enter a whole number.";
        else if (min !== undefined && n < min) errors[field.key] = `Enter ${min} or more.`;
        else if (max !== undefined && n > max) errors[field.key] = `Enter ${max} or less.`;
        break;
      }
      case "multiselect": {
        const list = Array.isArray(v) ? v : [];
        if (field.minItems !== undefined && list.length < field.minItems)
          errors[field.key] = `Pick at least ${field.minItems}.`;
        else if (field.maxItems !== undefined && list.length > field.maxItems)
          errors[field.key] = `Pick at most ${field.maxItems}.`;
        break;
      }
    }
  }
  return errors;
}

/** Only the answers of fields that show (hidden fields keep their defaults). */
export function answersToSend(form: FormInfo, answers: Answers): Answers {
  const out: Answers = {};
  for (const field of form.fields) {
    if (field.type === "external") continue;
    const v = answers[field.key];
    if (v === undefined || v === "") continue;
    if (fieldVisible(field, answers) || (field as { hidden?: boolean }).hidden) out[field.key] = v;
  }
  return out;
}

function safeTest(pattern: string, s: string): boolean {
  try {
    return new RegExp(pattern, "u").test(s);
  } catch {
    return true;
  }
}
