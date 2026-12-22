const USAGE_VIEWS = ["accounts", "cost", "tokens"] as const;
export type UsageView = (typeof USAGE_VIEWS)[number];

export const USAGE_GROUP_BY_OPTIONS = [
  "account",
  "model",
  "machine",
  "project",
  "thread",
  "initiative",
  "source",
  "day",
] as const;
export type UsageGroupByOption = (typeof USAGE_GROUP_BY_OPTIONS)[number];

export interface UsageItemRef {
  readonly groupBy: UsageGroupByOption;
  readonly key: string;
}

export interface UsageSearch {
  readonly view?: UsageView | undefined;
  readonly group?: UsageGroupByOption | undefined;
  readonly detail?: string | undefined;
  readonly filter?: string | undefined;
  /** An account key whose row opens expanded on the Accounts view. */
  readonly account?: string | undefined;
  /** A pool key whose Next 6 hours opens on the Accounts view. */
  readonly lanes?: string | undefined;
}

// Long enough for any account key, model id or thread id; a longer value is not one of ours.
const MAX_KEY_LENGTH = 300;

const oneOf = <T extends string>(options: ReadonlyArray<T>, value: unknown): T | undefined =>
  options.find((option) => option === value);

const keyOf = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" && value.length <= MAX_KEY_LENGTH ? value : undefined;

export function parseUsageItemRef(value: unknown): UsageItemRef | null {
  if (typeof value !== "string") return null;
  const separator = value.indexOf(":");
  if (separator === -1) return null;
  const groupBy = oneOf(USAGE_GROUP_BY_OPTIONS, value.slice(0, separator));
  const key = value.slice(separator + 1);
  if (groupBy === undefined || key === "" || key.length > MAX_KEY_LENGTH) return null;
  return { groupBy, key };
}

export function formatUsageItemRef(ref: UsageItemRef): string {
  return `${ref.groupBy}:${ref.key}`;
}

export function usageSearchFromUrl(raw: Record<string, unknown>): UsageSearch {
  const detail = parseUsageItemRef(raw.detail);
  const filter = parseUsageItemRef(raw.filter);
  // Every key is returned, so a rejected raw value is overwritten in the router's search merge.
  return {
    view: oneOf(USAGE_VIEWS, raw.view),
    group: oneOf(USAGE_GROUP_BY_OPTIONS, raw.group),
    detail: detail === null ? undefined : formatUsageItemRef(detail),
    filter: filter === null ? undefined : formatUsageItemRef(filter),
    account: keyOf(raw.account),
    lanes: keyOf(raw.lanes),
  };
}
