import { UsageProviderKind } from "@t3tools/contracts/usage";
import * as Schema from "effect/Schema";

import { getLocalStorageItem, setLocalStorageItem } from "../../hooks/useLocalStorage";
import type { UsageView } from "./usageSearch";

const STORAGE_KEY = "t3code:usage-page-preferences:v1";
// "limits" is what the Accounts view was saved as before it was renamed.
const StoredPreferencesSchema = Schema.Struct({
  metric: Schema.Literals(["accounts", "cost", "tokens", "limits"]),
  windowDays: Schema.Literals([1, 7, 30, 90]),
  hiddenProviders: Schema.optional(Schema.Array(UsageProviderKind)),
});
type StoredPreferences = typeof StoredPreferencesSchema.Type;
export interface UsagePagePreferences extends Omit<StoredPreferences, "metric"> {
  readonly metric: UsageView;
}

const DEFAULT_PREFERENCES: UsagePagePreferences = { metric: "accounts", windowDays: 30 };

export function readUsagePagePreferences(): UsagePagePreferences {
  try {
    const stored = getLocalStorageItem(STORAGE_KEY, StoredPreferencesSchema);
    if (stored === null) return DEFAULT_PREFERENCES;
    return { ...stored, metric: stored.metric === "limits" ? "accounts" : stored.metric };
  } catch (error) {
    console.error("Could not read Usage page preferences.", error);
    return DEFAULT_PREFERENCES;
  }
}

export function saveUsagePagePreferences(preferences: UsagePagePreferences): void {
  try {
    setLocalStorageItem(STORAGE_KEY, preferences, StoredPreferencesSchema);
  } catch (error) {
    console.error("Could not save Usage page preferences.", error);
  }
}
