import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { SIDEBAR_PROFILE_TAG_PREFIX, type SidebarProfile } from "@t3tools/contracts/settings";

import { scopedThreadKey, scopeThreadRef } from "../../environment/scoped.ts";
import type { EnvironmentThreadShell } from "../models.ts";

interface SeedEnvironment {
  readonly environmentId: EnvironmentId;
  /** Null when the server does not report one. */
  readonly login: string | null;
  readonly hostsCoordinator: boolean;
}

export function profileTag(profileId: string): string {
  return `${SIDEBAR_PROFILE_TAG_PREFIX}${profileId}`;
}

export interface ThreadMembership {
  readonly profileId: string;
  /** "awaiting-leader": a thread it names is not listed yet, so the workspace may still change. */
  readonly basis: "own-tag" | "awaiting-leader" | "settled";
  /**
   * Continues a thread whose workspace is a tag, and carries no workspace tag itself. That thread
   * may later be archived, so the tag is to be written here. An unknown tag is never written over.
   */
  readonly needsTag: boolean;
}

/** The workspace of every given thread, by `scopedThreadKey`. Empty only when `profiles` is. */
export function resolveThreadMemberships(
  threads: ReadonlyArray<EnvironmentThreadShell>,
  profiles: ReadonlyArray<SidebarProfile>,
  coordinatorThreadIds: ReadonlyMap<EnvironmentId, ThreadId> = new Map(),
): ReadonlyMap<string, ThreadMembership> {
  const resolved = new Map<string, ThreadMembership>();
  if (profiles.length === 0) return resolved;
  const byTag = new Map(profiles.map(({ id }) => [profileTag(id), id]));
  const byKey = new Map(threads.map((thread) => [keyOf(thread), thread]));
  const departed = departedSources(threads);
  // Threads whose workspace is read from a tag, their own or a leader's.
  const fromTag = new Set<string>();

  for (const thread of threads) {
    const walked = new Set<string>();
    const followers: Array<{
      thread: EnvironmentThreadShell;
      missing: boolean;
      continued: boolean;
    }> = [];
    let current = thread;
    let end = resolved.get(keyOf(current));
    while (end === undefined) {
      const key = keyOf(current);
      walked.add(key);
      const chosen = coordinatedProfile(current, profiles, coordinatorThreadIds);
      const tagged = taggedProfile(current, byTag);
      if (chosen !== undefined) end = { profileId: chosen, basis: "settled", needsTag: false };
      else if (tagged !== undefined) {
        end = { profileId: tagged, basis: "own-tag", needsTag: false };
        fromTag.add(key);
      } else {
        const { leader, missing, continued } = leaderOf(current, byKey, departed);
        if (leader === undefined || walked.has(keyOf(leader))) {
          const { id } = profileForEnvironment(current.environmentId, profiles);
          // Until that login names its coordinator, this thread may turn out to be it.
          const mayBeCoordinator =
            !coordinatorThreadIds.has(current.environmentId) &&
            profiles.some(
              (profile) =>
                profile.id !== id && profile.coordinatorEnvironmentId === current.environmentId,
            );
          end = {
            profileId: id,
            basis: missing || mayBeCoordinator ? "awaiting-leader" : "settled",
            needsTag: false,
          };
        } else {
          followers.push({ thread: current, missing, continued });
          current = leader;
          end = resolved.get(keyOf(current));
          continue;
        }
      }
      resolved.set(key, end);
    }
    let awaiting = end.basis === "awaiting-leader";
    let tagSourced = fromTag.has(keyOf(current));
    for (const { thread: follower, missing, continued } of followers.reverse()) {
      awaiting ||= missing;
      // A tag this client does not know still says where the thread and those behind it belong.
      tagSourced &&= !hasWorkspaceTag(follower);
      if (tagSourced) fromTag.add(keyOf(follower));
      resolved.set(keyOf(follower), {
        profileId: end.profileId,
        basis: awaiting ? "awaiting-leader" : "settled",
        needsTag: continued && tagSourced,
      });
    }
  }
  return resolved;
}

export function resolveThreadProfiles(
  threads: ReadonlyArray<EnvironmentThreadShell>,
  profiles: ReadonlyArray<SidebarProfile>,
  coordinatorThreadIds?: ReadonlyMap<EnvironmentId, ThreadId>,
): ReadonlyMap<string, string> {
  return new Map(
    [...resolveThreadMemberships(threads, profiles, coordinatorThreadIds)].map(
      ([key, { profileId }]) => [key, profileId],
    ),
  );
}

/** `profiles` must not be empty. */
export function profileForEnvironment(
  environmentId: EnvironmentId,
  profiles: ReadonlyArray<SidebarProfile>,
): SidebarProfile {
  const listing = profiles.filter((profile) => profile.environmentIds.includes(environmentId));
  return listing.length === 1 ? listing[0]! : profiles[0]!;
}

/** The workspaces to offer when none are saved yet. */
export function seedProfiles(
  environments: ReadonlyArray<SeedEnvironment>,
  primaryEnvironmentId: EnvironmentId,
): ReadonlyArray<SidebarProfile> {
  const primaryLogin =
    environments.find(({ environmentId }) => environmentId === primaryEnvironmentId)?.login ?? null;
  const isPersonal = ({ environmentId, login }: SeedEnvironment) =>
    environmentId === primaryEnvironmentId || (login !== null && login === primaryLogin);
  const work = environments.filter((environment) => !isPersonal(environment));
  return [
    {
      id: "personal",
      name: "Personal",
      icon: "house",
      iconColor: "violet",
      theme: "t3-chat",
      ...seedLogins(environments.filter(isPersonal)),
    },
    ...(work.length === 0
      ? []
      : [
          {
            id: "work",
            name: "Work",
            icon: "briefcase",
            iconColor: "blue",
            theme: "ocean",
            ...seedLogins(work),
          } as const,
        ]),
  ];
}

/** The other workspace whose coordinator this login hosts; a login hosts one coordinator. */
export function coordinatorLoginTakenBy(
  profiles: ReadonlyArray<SidebarProfile>,
  profileId: string,
  environmentId: EnvironmentId,
): SidebarProfile | null {
  return (
    profiles.find(
      (profile) => profile.id !== profileId && profile.coordinatorEnvironmentId === environmentId,
    ) ?? null
  );
}

const keyOf = (thread: EnvironmentThreadShell) =>
  scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));

/**
 * The workspace that chose this thread's login for its coordinator. It outranks tags and the login,
 * which would file a shared login's coordinator elsewhere and leave it with no row anywhere.
 */
const coordinatedProfile = (
  { environmentId, id }: EnvironmentThreadShell,
  profiles: ReadonlyArray<SidebarProfile>,
  coordinatorThreadIds: ReadonlyMap<EnvironmentId, ThreadId>,
) =>
  coordinatorThreadIds.get(environmentId) === id
    ? profiles.find((profile) => profile.coordinatorEnvironmentId === environmentId)?.id
    : undefined;

const hasWorkspaceTag = (thread: EnvironmentThreadShell) =>
  thread.source.tags?.some((tag) => tag.startsWith(SIDEBAR_PROFILE_TAG_PREFIX)) === true;

/** A move adds the new tag before it removes the old one, so the last tag is the newest. */
const taggedProfile = (thread: EnvironmentThreadShell, byTag: ReadonlyMap<string, string>) => {
  const tag = thread.source.tags?.findLast((candidate) => byTag.has(candidate));
  return tag === undefined ? undefined : byTag.get(tag);
};

/** A move to another machine links only from the copy left behind, so it is read from there. */
const departedSources = (threads: ReadonlyArray<EnvironmentThreadShell>) =>
  new Map(
    threads.flatMap((thread) =>
      thread.handoff?.state === "departed"
        ? [[scopedThreadKey(thread.handoff), thread] as const]
        : [],
    ),
  );

/**
 * The thread whose workspace an untagged thread takes: its parent, else its coordinator, else the
 * thread it continues. `missing` says a thread it names ahead of that one is not listed.
 */
const leaderOf = (
  thread: EnvironmentThreadShell,
  byKey: ReadonlyMap<string, EnvironmentThreadShell>,
  departed: ReadonlyMap<string, EnvironmentThreadShell>,
) => {
  const { environmentId, lineage, delegatedFrom, handedOffFrom, source } = thread;
  const named = [
    lineage.parentThreadId && scopeThreadRef(environmentId, lineage.parentThreadId),
    delegatedFrom,
    source.overseenByThreadId && scopeThreadRef(environmentId, source.overseenByThreadId),
    handedOffFrom,
  ];
  let missing = false;
  for (const [index, ref] of named.entries()) {
    if (!ref) continue;
    const leader = byKey.get(scopedThreadKey(ref));
    if (leader !== undefined) return { leader, missing, continued: index === named.length - 1 };
    missing = true;
  }
  const leader = departed.get(keyOf(thread));
  return { leader, missing, continued: leader !== undefined };
};

const seedLogins = (environments: ReadonlyArray<SeedEnvironment>) => {
  const [host, ...otherHosts] = environments.filter(({ hostsCoordinator }) => hostsCoordinator);
  return {
    environmentIds: environments.map(({ environmentId }) => environmentId),
    coordinatorEnvironmentId:
      host !== undefined && otherHosts.length === 0 ? host.environmentId : null,
  };
};
