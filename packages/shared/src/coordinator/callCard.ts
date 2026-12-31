import type { RaiseCallParameters } from "@t3tools/contracts/coordinator";

interface CallLintIssue {
  readonly field: string;
  readonly problem:
    | "missing"
    | "too-long"
    | "count"
    | "bare-id"
    | "command-for-person"
    | "unknown-option";
}

const HEX_RUN = /(?<![0-9a-z])[0-9a-f]{7,}(?![0-9a-z])/i;
const DISPATCH_RUN_ID = /(?<![0-9a-z])r-\d[0-9a-z-]*/i;
const HYPHENATED_TOKEN = /[\p{L}\p{N}_]+(?:-[\p{L}\p{N}_]+){2,}/gu;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const BACKTICK_SPAN = /`[^`]+`/;
const FENCE = /```/;
const SHELL_PROMPT_LINE = /^\s*\$ /m;

const hasBareId = (text: string): boolean =>
  HEX_RUN.test(text) ||
  DISPATCH_RUN_ID.test(text) ||
  (text.match(HYPHENATED_TOKEN) ?? []).some((token) => /\d/.test(token) && !ISO_DATE.test(token));

const isCommandForPerson = (text: string): boolean =>
  BACKTICK_SPAN.test(text) || FENCE.test(text) || SHELL_PROMPT_LINE.test(text);

export function lintCallCard(draft: RaiseCallParameters): ReadonlyArray<CallLintIssue> {
  const issues: CallLintIssue[] = [];
  const report = (field: string, problem: CallLintIssue["problem"]) => {
    if (!issues.some((issue) => issue.field === field && issue.problem === problem)) {
      issues.push({ field, problem });
    }
  };

  const text = (field: string, value: string, maxLength: number, required = true) => {
    if (value.trim() === "") {
      if (required) report(field, "missing");
      return;
    }
    if (value.length > maxLength || /[\r\n]/.test(value)) report(field, "too-long");
    if (hasBareId(value)) report(field, "bare-id");
    if (isCommandForPerson(value)) report(field, "command-for-person");
  };

  const source = (field: string, value: RaiseCallParameters["why"][number]["source"]) => {
    if (value.ref.trim() === "") report(`${field}.ref`, "missing");
    text(`${field}.label`, value.label, 80);
  };

  text("question", draft.question, 280);
  if (draft.outsideGrantReason !== undefined) {
    if (draft.outsideGrantReason.trim() === "") report("outsideGrantReason", "missing");
    else if (draft.outsideGrantReason.length > 280) report("outsideGrantReason", "too-long");
  }

  if (draft.options.length < 2 || draft.options.length > 4) report("options", "count");
  draft.options.forEach((option, index) => text(`options[${index}].label`, option.label, 80));
  const optionKeys = new Set(draft.options.map((option) => option.key));

  if (draft.recommended.trim() === "") report("recommended", "missing");
  else if (!optionKeys.has(draft.recommended)) report("recommended", "unknown-option");
  if (draft.chosen !== undefined && !optionKeys.has(draft.chosen)) {
    report("chosen", "unknown-option");
  }

  if (draft.why.length < 2 || draft.why.length > 3) report("why", "count");
  draft.why.forEach((reason, index) => {
    text(`why[${index}].text`, reason.text, 280);
    source(`why[${index}].source`, reason.source);
  });

  if (draft.rejected.length < 1) report("rejected", "count");
  draft.rejected.forEach((entry, index) => text(`rejected[${index}].text`, entry.text, 280));

  text("reverse.how", draft.reverse.how, 280);
  text("reverse.cost", draft.reverse.cost, 120);
  if (draft.reverse.undoEstimate !== null) {
    text("reverse.undoEstimate", draft.reverse.undoEstimate, 40, false);
  }

  draft.evidence.forEach((item, index) => {
    text(`evidence[${index}].label`, item.label, 60);
    source(`evidence[${index}].source`, item.source);
  });

  draft.comparison?.forEach((row, index) => {
    text(`comparison[${index}].label`, row.label, Number.POSITIVE_INFINITY);
    text(`comparison[${index}].unit`, row.unit, Number.POSITIVE_INFINITY, false);
  });

  return issues;
}
