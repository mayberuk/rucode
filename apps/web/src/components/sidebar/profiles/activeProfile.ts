import * as Schema from "effect/Schema";

import {
  readLocalStorageValue,
  useLocalStorage,
  writeLocalStorageValue,
} from "../../../hooks/useLocalStorage";

export const ACTIVE_PROFILE_STORAGE_KEY = "t3code:sidebar:active-profile";

const SavedRoute = Schema.Struct({
  href: Schema.String,
  /** The thread the route opens, by `scopedThreadKey`; null for a draft or another page. */
  threadKey: Schema.NullOr(Schema.String),
});
export type SavedRoute = typeof SavedRoute.Type;

const ActiveProfileState = Schema.Struct({
  activeId: Schema.NullOr(Schema.String),
  /** By workspace id. */
  places: Schema.Record(
    Schema.String,
    Schema.Struct({ route: Schema.NullOr(SavedRoute), scrollTop: Schema.Finite }),
  ),
});
export type ActiveProfileState = typeof ActiveProfileState.Type;

const NOTHING_SAVED: ActiveProfileState = { activeId: null, places: {} };

// Scroll events come every frame, and each write to storage re-renders every reader.
const unsavedScrollTops = new Map<string, number>();
let savingOnPageHide = false;

export function useActiveProfileState(): ActiveProfileState {
  return useLocalStorage(ACTIVE_PROFILE_STORAGE_KEY, NOTHING_SAVED, ActiveProfileState)[0];
}

export function readActiveProfileState(): ActiveProfileState {
  return readLocalStorageValue(ACTIVE_PROFILE_STORAGE_KEY, NOTHING_SAVED, ActiveProfileState);
}

/** Also saves the scroll offsets remembered so far. */
export function activateProfile(profileId: string): void {
  write((state) => ({ ...withScrollTops(state), activeId: profileId }));
  unsavedScrollTops.clear();
}

export function saveRoute(profileId: string, route: SavedRoute): void {
  const saved = readActiveProfileState().places[profileId]?.route;
  if (saved?.href === route.href && saved.threadKey === route.threadKey) return;
  write((state) => withPlace(state, profileId, { route }));
}

/** Kept in memory until the workspace changes or the page goes away. */
export function rememberScrollTop(profileId: string, scrollTop: number): void {
  unsavedScrollTops.set(profileId, scrollTop);
  if (savingOnPageHide || typeof window === "undefined") return;
  savingOnPageHide = true;
  window.addEventListener("pagehide", saveScrollTops);
}

export function savedScrollTop(profileId: string): number {
  return (
    unsavedScrollTops.get(profileId) ?? readActiveProfileState().places[profileId]?.scrollTop ?? 0
  );
}

function saveScrollTops(): void {
  if (unsavedScrollTops.size === 0) return;
  write(withScrollTops);
  unsavedScrollTops.clear();
}

const withScrollTops = (state: ActiveProfileState) =>
  [...unsavedScrollTops].reduce(
    (current, [profileId, scrollTop]) => withPlace(current, profileId, { scrollTop }),
    state,
  );

const withPlace = (
  state: ActiveProfileState,
  profileId: string,
  change: Partial<ActiveProfileState["places"][string]>,
): ActiveProfileState => ({
  ...state,
  places: {
    ...state.places,
    [profileId]: { route: null, scrollTop: 0, ...state.places[profileId], ...change },
  },
});

function write(update: (state: ActiveProfileState) => ActiveProfileState): void {
  // Switching has to work in this session even where the browser refuses to store it.
  writeLocalStorageValue(ACTIVE_PROFILE_STORAGE_KEY, update, NOTHING_SAVED, ActiveProfileState, {
    keepRejected: true,
  });
}
