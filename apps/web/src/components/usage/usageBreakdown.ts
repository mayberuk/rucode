<<<<<<< HEAD
import type { EnvironmentId, UsageTokenSplit } from "@t3tools/contracts";
import { formatTokens, formatUsd } from "@t3tools/shared/usageFormat";
import * as DateTime from "effect/DateTime";
import { msg, useLocale, useMessages, type Msg } from "gt-react";
=======
import type { UsageTokenTotals } from "@t3tools/contracts";
import {
  isModelCostUnknown,
  splitOutputTokens,
  type CategoryCost,
  type ModelTotals,
  type SpeedCost,
} from "@t3tools/shared/usageMerge";
import { formatDateTimeShort, formatHourShort } from "@t3tools/shared/usageFormat";

import { msg } from "gt-react";
>>>>>>> refs/upstream-sync/pin

import { useAccountFleet } from "../../state/accounts";
import type { ShareSegment } from "./UsageShareBar";
import {
  neutralInk,
  removedAccountOrdinals,
  tokenTypeRows,
  type LabelContext,
  type SpendMetric,
  type TokenTypeRow,
} from "./usageSpend.logic";

const TYPE_COLORS: Record<TokenTypeRow["type"], string> = {
  input: neutralInk(60),
  cacheRead: neutralInk(40),
  cacheWrite: neutralInk(72),
  output: neutralInk(100),
};

export const TOKEN_TYPE_LABELS: Record<TokenTypeRow["type"], string | Msg> = {
  input: msg({ context: "input tokens" })`Input`,
  output: msg("Output"),
  cacheRead: msg("Cache read"),
  cacheWrite: msg("Cache write"),
};

export const tokenTypeColor = (type: TokenTypeRow["type"]) => TYPE_COLORS[type];

export function tokenTypeSegments(tokens: UsageTokenSplit): readonly ShareSegment[] {
  // The share bar reads input-side tokens first, as the old Tokens by type bar did.
  const order: ReadonlyArray<TokenTypeRow["type"]> = ["input", "cacheRead", "cacheWrite", "output"];
  const rows = tokenTypeRows(tokens);
  return order.map((type) => ({
    label: TOKEN_TYPE_LABELS[type],
    value: rows.find((row) => row.type === type)?.tokens ?? 0,
    color: TYPE_COLORS[type],
  }));
}

<<<<<<< HEAD
export function formatMetric(metric: SpendMetric, value: number, locale?: string): string {
  return metric === "cost" ? formatUsd(value, locale) : formatTokens(value, locale);
=======
export function tokenTypeSegments(tokens: UsageTokenTotals): readonly ShareSegment[] {
  const { thinking, otherOutput } = splitOutputTokens(tokens);
  return [
    {
      label: msg({ context: "input tokens" })`Input`,
      value: tokens.uncachedInputTokens,
      color: TYPE_COLORS.input,
    },
    { label: msg("Cache read"), value: tokens.cachedInputTokens, color: TYPE_COLORS.cacheRead },
    { label: msg("Cache write"), value: tokens.cacheCreationTokens, color: TYPE_COLORS.cacheWrite },
    { label: msg("Thinking"), value: thinking, color: TYPE_COLORS.other },
    {
      label: thinking > 0 ? msg("Other output") : msg("Output"),
      value: otherOutput,
      color: TYPE_COLORS.output,
    },
  ];
>>>>>>> refs/upstream-sync/pin
}

export function formatClock(
  at: DateTime.Utc,
  options: { readonly timeZone: string; readonly hour12: boolean; readonly locale?: string },
): string {
  return new Intl.DateTimeFormat(options.locale, {
    hour: "numeric",
    minute: "2-digit",
    hour12: options.hour12,
    timeZone: options.timeZone,
  }).format(DateTime.toEpochMillis(at));
}

/**
 * Labels for grouped rows, from the merged account fleet of every connected machine. While
 * `accountKeysLoading`, a removed account has no number yet and reads as loading.
 */
export function useUsageLabelContext(
  accountKeys: ReadonlyArray<string>,
  accountKeysLoading = false,
): LabelContext & {
  readonly labelOfEnvironment: (environmentId: EnvironmentId) => string;
} {
  const { fleet, load, labelOf } = useAccountFleet();
  const resolve = useMessages();
  const locale = useLocale();
  return {
    fleet,
    registry: {
      loading: load.loading.length > 0 || accountKeysLoading,
      failed: load.failed.length > 0,
    },
    removedOrdinals: removedAccountOrdinals(accountKeys, fleet),
    locale,
    resolve,
    labelOfEnvironment: labelOf,
  };
}
