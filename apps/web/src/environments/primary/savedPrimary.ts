import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Schema from "effect/Schema";

import { isElectron } from "../../env";
import {
  getLocalStorageItem,
  removeLocalStorageItem,
  setLocalStorageItem,
} from "../../hooks/useLocalStorage";

const SIGNED_IN_KEY = "t3code:primary-signed-in:v1";
const ENVIRONMENT_KEY = "t3code:primary-environment:v1";

const SavedPrimary = Schema.Struct({ environmentId: EnvironmentId, label: Schema.String });
type SavedPrimary = typeof SavedPrimary.Type;

/** How long the server may take to answer before the app opens from what this browser saved. */
export const SAVED_PRIMARY_TIMEOUT_MS = 2_000;

// Storage can be blocked or full. The app then opens as it does on a new browser.
function attempt<A>(use: () => A): A | null {
  if (isElectron) return null;
  try {
    return use();
  } catch {
    return null;
  }
}

/** The server this page came from, or null unless it last told this browser it is signed in. */
export function readSavedPrimary(): SavedPrimary | null {
  return attempt(() =>
    getLocalStorageItem(SIGNED_IN_KEY, Schema.Boolean)
      ? getLocalStorageItem(ENVIRONMENT_KEY, SavedPrimary)
      : null,
  );
}

export function rememberPrimarySession(signedIn: boolean): void {
  attempt(() => {
    if (signedIn) setLocalStorageItem(SIGNED_IN_KEY, true, Schema.Boolean);
    else removeLocalStorageItem(SIGNED_IN_KEY);
  });
}

export function rememberPrimaryEnvironment({ environmentId, label }: SavedPrimary): void {
  attempt(() => setLocalStorageItem(ENVIRONMENT_KEY, { environmentId, label }, SavedPrimary));
}
