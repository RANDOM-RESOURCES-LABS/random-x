// Structured decision cards (D34): detects single/multi-choice agent questions and parses "(Recommended)" badges.

import type { FormField, FormInfo } from "./types";

export interface DecisionOption {
  value: string;
  label: string;
  recommended: boolean;
  description?: string;
  preview?: string;
}

export interface DecisionCardSpec {
  question: string;
  fieldKey: string;
  fieldType: "multiselect" | "string";
  multiple: boolean;
  options: DecisionOption[];
}

const REC_RE = /\s*\(recommended\)\s*$/i;

/** Parse "(Recommended)" suffix from an option label. */
export function parseOptionLabel(raw: string): { label: string; recommended: boolean } {
  if (REC_RE.test(raw)) {
    return { label: raw.replace(REC_RE, "").trim(), recommended: true };
  }
  return { label: raw.trim(), recommended: false };
}

type OptionLike = {
  value: string;
  label: string;
  description?: string;
  preview?: string;
};

/**
 * Convert an engine FormInfo into a DecisionCardSpec when it represents a single/multiple choice question.
 * Returns null for multi-field generic forms.
 */
export function parseDecisionCard(form: FormInfo): DecisionCardSpec | null {
  const visible = form.fields.filter((f) => !(f as FormField & { hidden?: boolean }).hidden);
  if (visible.length !== 1) return null;
  const field = visible[0];
  if (field.type !== "multiselect" && field.type !== "string") return null;

  const rawOpts = (field as { options?: OptionLike[] }).options;
  if (!Array.isArray(rawOpts) || rawOpts.length < 2) return null;

  const parsed: DecisionOption[] = rawOpts.map((o) => {
    const { label, recommended } = parseOptionLabel(o.label || o.value);
    return {
      value: o.value,
      label,
      recommended,
      ...(typeof o.description === "string" && o.description.trim() ? { description: o.description.trim() } : {}),
      ...(typeof o.preview === "string" && o.preview.trim() ? { preview: o.preview } : {}),
    };
  });

  // Put recommended option(s) first while keeping relative order.
  const options = [...parsed.filter((o) => o.recommended), ...parsed.filter((o) => !o.recommended)];
  const multiple = field.type === "multiselect" && (field.maxItems === undefined || field.maxItems > 1);

  return {
    question: (field.title?.trim() || form.title).trim(),
    fieldKey: field.key,
    fieldType: field.type,
    multiple,
    options,
  };
}
