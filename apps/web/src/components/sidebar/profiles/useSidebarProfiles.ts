import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  parseScopedThreadKey,
  scopedThreadKey,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  type AtomCommandResult,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  profileTag,
  resolveThreadMemberships,
  type ThreadMembership,
} from "@t3tools/client-runtime/state/sidebar-profiles/membership";
import { quietThreadShellList } from "@t3tools/client-runtime/state/threads";
import {
  type EnvironmentId,
  SIDEBAR_PROFILE_TAG_PREFIX,
  type SidebarProfile,
  type ThreadId,
} from "@t3tools/contracts";
import { type AnyRouter, useRouter } from "@tanstack/react-router";
import * as Option from "effect/Option";
import { Atom, type AtomRegistry } from "effect/reactivity";
import { getMessages, msg } from "gt-react";
import { useContext, useEffect } from "react";

import { useComposerDraftStore, type DraftId } from "../../../composerDraftStore";
import { environmentCatalog } from "../../../connection/catalog";
import { coordinatorThreadIdsAtom } from "../../coordinator/useCoordinator";
import {
  readThreadRouteTarget,
  subscribeThreadRouteTarget,
} from "../../../hooks/useThreadRouteTarget";
import { withoutAssistantCitationHash } from "../../../lib/assistantCitationNavigation";
import { primaryServerSettingsAtom } from "../../../state/server";
import { environmentShell } from "../../../state/shell";
import { environmentThreadShells } from "../../../state/threads";
import type { ThreadRouteTarget } from "../../../threadRoutes";
import { stackedThreadToast, toastManager } from "../../ui/toast";
import { isAppModalPage, isShellLessPage } from "../mainAppLocation";
import {
  activateProfile,
  readActiveProfileState,
  rememberScrollTop,
  savedScrollTop,
  saveRoute,
  useActiveProfileState,
} from "./activeProfile";
import { switchTheme } from "./switchTheme";

type ScrollViewport = Pick<Element, "scrollTop">;

interface SidebarProfilesState {
  readonly profiles: ReadonlyArray<SidebarProfile>;
  /** Null only while no workspace is set up. */
  readonly active: SidebarProfile | null;
  /** Workspace id of every loaded thread, by `scopedThreadKey`. */
  readonly threadProfiles: ReadonlyMap<string, string>;
  /** Their tag is still to be written, before the thread they continue is archived. */
  readonly continuations: ReadonlyArray<Continuation>;
  readonly switchTo: (profileId: string) => void;
  /** Saves the open page as its workspace's last one. Navigation does this by itself. */
  readonly rememberRoute: () => void;
  /** Call as the thread list scrolls. */
  readonly rememberScroll: (viewport: ScrollViewport) => void;
  /** Call once the active workspace's rows are laid out. */
  readonly restoreScroll: (viewport: ScrollViewport) => void;
}

interface Continuation {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly profileId: string;
}

const NO_CONTINUATIONS: ReadonlyArray<Continuation> = [];

interface MoveThreadInput {
  readonly thread: Pick<EnvironmentThreadShell, "environmentId" | "id" | "source">;
  readonly profileId: string;
  /** `threadEnvironment.setTag`, run without its own failure report. */
  readonly setTag: (target: {
    readonly environmentId: EnvironmentId;
    readonly input: {
      readonly threadId: ThreadId;
      readonly tag: string;
      readonly tagged: boolean;
    };
  }) => Promise<AtomCommandResult<unknown, unknown>>;
}

export const sidebarProfilesAtom = Atom.make(
  (get) => get(primaryServerSettingsAtom).sidebarProfiles,
).pipe(Atom.withLabel("web-sidebar-profiles"));

// Not the visible list: a hidden or moved parent still decides where its tasks belong.
const memberThreadsAtom = quietThreadShellList(environmentThreadShells.threadShellsAtom);

const membershipsAtom = Atom.make((get) => {
  const profiles = get(sidebarProfilesAtom);
  return resolveThreadMemberships(
    get(memberThreadsAtom),
    profiles,
    profiles.length === 0 ? undefined : get(coordinatorThreadIdsAtom),
  );
}).pipe(Atom.withEquality(sameMemberships), Atom.withLabel("web-sidebar-thread-memberships"));

const threadProfilesAtom = Atom.make(
  (get) => new Map([...get(membershipsAtom)].map(([key, { profileId }]) => [key, profileId])),
).pipe(Atom.withEquality(sameEntries), Atom.withLabel("web-sidebar-thread-profiles"));

/** Threads whose workspace is known only through the thread they continue. */
const continuationsAtom = Atom.make((get): ReadonlyArray<Continuation> => {
  if (get(sidebarProfilesAtom).length < 2) return NO_CONTINUATIONS;
  const memberships = get(membershipsAtom);
  return get(memberThreadsAtom).flatMap(({ environmentId, id: threadId }) => {
    const membership = memberships.get(scopedThreadKey(scopeThreadRef(environmentId, threadId)));
    return membership?.continued && membership.basis === "settled"
      ? [{ environmentId, threadId, profileId: membership.profileId }]
      : [];
  });
}).pipe(Atom.withEquality(sameContinuations), Atom.withLabel("web-sidebar-continuations"));

export function useSidebarProfiles(): SidebarProfilesState {
  const router = useRouter();
  const registry = useContext(RegistryContext);
  const profiles = useAtomValue(sidebarProfilesAtom);
  const threadProfiles = useAtomValue(threadProfilesAtom);
  const continuations = useAtomValue(continuationsAtom);
  const active = activeProfileOf(profiles, useActiveProfileState().activeId);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- follows the router, which a notification, a link or the command menu can move without this hook
  useEffect(() => {
    const syncSettled = () => {
      if (isSettled(router)) syncWithRoute(router, registry);
    };
    syncSettled();
    // The router announces a page just before it marks it settled.
    const unsubscribeRoute = subscribeThreadRouteTarget(
      router,
      () => syncWithRoute(router, registry),
      registry,
    );
    const unsubscribeThreads = registry.subscribe(threadProfilesAtom, syncSettled);
    return () => {
      unsubscribeRoute();
      unsubscribeThreads();
    };
  }, [registry, router]);

  return {
    profiles,
    active,
    threadProfiles,
    continuations,
    switchTo: (profileId) => {
      const next = profiles.find(({ id }) => id === profileId);
      if (next === undefined) return;
      if (isSettled(router)) syncWithRoute(router, registry);
      activateProfile(profileId);
      switchTheme(next.theme);
      void router.navigate({ href: hrefToOpen(registry, profileId) });
    },
    rememberRoute: () => {
      if (isSettled(router)) syncWithRoute(router, registry);
    },
    rememberScroll: (viewport) => {
      if (active !== null) rememberScrollTop(active.id, viewport.scrollTop);
    },
    restoreScroll: (viewport) => {
      if (active !== null) viewport.scrollTop = savedScrollTop(active.id);
    },
  };
}

/** Moves only the thread's workspace tag. Resolves false when the move was not saved. */
export async function moveThreadToProfile({
  thread,
  profileId,
  setTag,
}: MoveThreadInput): Promise<boolean> {
  const { environmentId, id: threadId } = thread;
  const tag = profileTag(profileId);
  const saved = await setTag({ environmentId, input: { threadId, tag, tagged: true } });
  if (saved._tag === "Failure") return reportFailedMove(saved);
  const tags = thread.source.tags ?? [];
  const held = tags.indexOf(tag);
  let moved = true;
  for (const [index, other] of tags.entries()) {
    if (other === tag || !other.startsWith(SIDEBAR_PROFILE_TAG_PREFIX)) continue;
    const removed = await setTag({ environmentId, input: { threadId, tag: other, tagged: false } });
    // The newest workspace tag wins, and adding a tag the thread already has leaves it in place.
    if (removed._tag === "Failure" && held !== -1 && index > held && moved) {
      moved = await reportFailedMove(removed);
    }
  }
  return moved;
}

async function reportFailedMove(result: AtomCommandResult<unknown, unknown>): Promise<false> {
  if (result._tag !== "Failure") return false;
  const m = await getMessages();
  toastManager.add(
    stackedThreadToast({
      type: "error",
      title: m(msg("Failed to move thread")),
      description:
        thrownErrorMessage(squashAtomCommandFailure(result), m) ?? m(msg("An error occurred.")),
    }),
  );
  return false;
}

const activeProfileOf = (profiles: ReadonlyArray<SidebarProfile>, activeId: string | null) =>
  profiles.find(({ id }) => id === activeId) ?? profiles[0] ?? null;

function sameEntries(left: ReadonlyMap<string, string>, right: ReadonlyMap<string, string>) {
  return left.size === right.size && [...left].every(([key, value]) => right.get(key) === value);
}

function sameMemberships(
  left: ReadonlyMap<string, ThreadMembership>,
  right: ReadonlyMap<string, ThreadMembership>,
) {
  return (
    left.size === right.size &&
    [...left].every(([key, value]) => {
      const other = right.get(key);
      return (
        other?.profileId === value.profileId &&
        other.basis === value.basis &&
        other.continued === value.continued
      );
    })
  );
}

function sameContinuations(left: ReadonlyArray<Continuation>, right: ReadonlyArray<Continuation>) {
  return (
    left.length === right.length &&
    left.every(({ threadId, profileId }, index) => {
      const other = right[index];
      return other?.threadId === threadId && other.profileId === profileId;
    })
  );
}

/** While a navigation loads, the location already names the next page and the matches do not. */
const isSettled = (router: AnyRouter) =>
  router.state.resolvedLocation?.href === router.state.location.href;

/**
 * The page each router last synced with, shared by every mounted hook. A thread is followed only
 * when it is opened: moving the open thread, or switching in another tab, must not switch this one.
 */
const syncedTargets = new WeakMap<
  AnyRouter,
  {
    readonly threadKey: string | null;
    readonly draftId: DraftId | null;
    /** The workspace followed while the thread's own parent or coordinator is not listed yet. */
    readonly guess?: string | null;
    /** A page without a thread, and the workspace that was active when this tab arrived. */
    readonly page?: { readonly href: string; readonly ownerId: string };
  }
>();

/** Makes the open thread's workspace active, then saves the page as that workspace's last one. */
function syncWithRoute(router: AnyRouter, registry: AtomRegistry.AtomRegistry): void {
  const profiles = registry.get(sidebarProfilesAtom);
  const active = activeProfileOf(profiles, readActiveProfileState().activeId);
  const { href, pathname } = router.state.location;
  if (active === null || isAppModalPage(pathname) || isShellLessPage(pathname)) return;

  const target = readThreadRouteTarget(router, registry);
  const threadKey = target?.kind === "server" ? scopedThreadKey(target.threadRef) : null;
  const synced = syncedTargets.get(router);
  let ownerId = active.id;
  if (threadKey !== null) {
    const profileId = registry.get(threadProfilesAtom).get(threadKey);
    if (profileId === undefined) return;
    const sameThread = synced?.threadKey === threadKey;
    const opened = !sameThread && !isDraftOf(synced?.draftId, target);
    // A switch made since the guess stands.
    const guessed = sameThread && synced.guess === active.id;
    const basis = opened || guessed ? registry.get(membershipsAtom).get(threadKey)?.basis : null;
    if (profileId !== active.id && (opened || (guessed && basis !== "own-tag"))) {
      activateProfile(profileId);
      switchTheme(profiles.find(({ id }) => id === profileId)?.theme ?? null);
      ownerId = profileId;
    }
    const guess = basis === "awaiting-leader" ? ownerId : null;
    syncedTargets.set(router, { threadKey, draftId: null, guess });
    if (profileId !== ownerId) return;
  } else {
    // Another tab may have switched since, and this page is not that workspace's.
    if (synced?.page?.href === href && synced.page.ownerId !== active.id) return;
    syncedTargets.set(router, {
      threadKey,
      draftId: target?.kind === "draft" ? target.draftId : null,
      page: { href, ownerId: active.id },
    });
  }
  saveRoute(ownerId, { href: withoutAssistantCitationHash(href), threadKey });
}

/** A new chat's thread arrives before its workspace tag, and was started here, not opened. */
const isDraftOf = (draftId: DraftId | null | undefined, target: ThreadRouteTarget | null) => {
  if (draftId == null || target?.kind !== "server") return false;
  const started = useComposerDraftStore.getState().getPromotedDraftRedirect(draftId);
  return started !== null && scopedThreadKey(started) === scopedThreadKey(target.threadRef);
};

function hrefToOpen(registry: AtomRegistry.AtomRegistry, profileId: string): string {
  const route = readActiveProfileState().places[profileId]?.route;
  // Storage is editable, and the router leaves the app for an absolute URL.
  if (!route || !/^\/(?!\/)/.test(route.href)) return "/";
  if (route.threadKey === null) return route.href;
  const threadProfileId = registry.get(threadProfilesAtom).get(route.threadKey);
  if (threadProfileId !== undefined) return threadProfileId === profileId ? route.href : "/";
  return isThreadGone(registry, route.threadKey) ? "/" : route.href;
}

/** False while the thread may only be unlisted; its own page then loads it or goes to `/`. */
function isThreadGone(registry: AtomRegistry.AtomRegistry, threadKey: string): boolean {
  const ref = parseScopedThreadKey(threadKey);
  if (ref === null) return true;
  const catalog = registry.get(environmentCatalog.catalogValueAtom);
  if (catalog.isReady && !catalog.entries.has(ref.environmentId)) return true;
  const { status, snapshot } = registry.get(environmentShell.stateValueAtom(ref.environmentId));
  const olderSettled = Option.getOrUndefined(snapshot)?.olderSettled;
  return status === "live" && !olderSettled?.counts.some(({ count }) => count > 0);
}
