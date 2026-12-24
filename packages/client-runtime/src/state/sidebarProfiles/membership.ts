import {
  SIDEBAR_PROFILE_TAG_PREFIX,
  type EnvironmentId,
  type SidebarProfile,
  type ThreadId,
} from "@t3tools/contracts";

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

/** The workspace of every given thread, by `scopedThreadKey`. Empty only when `profiles` is. */
export function resolveThreadProfiles(
  threads: ReadonlyArray<EnvironmentThreadShell>,
  profiles: ReadonlyArray<SidebarProfile>,
  coordinatorThreadIds: ReadonlyMap<EnvironmentId, ThreadId> = new Map(),
): ReadonlyMap<string, string> {
  const resolved = new Map<string, string>();
  if (profiles.length === 0) return resolved;
  const byTag = new Map(profiles.map(({ id }) => [profileTag(id), id]));
  const byKey = new Map(threads.map((thread) => [keyOf(thread), thread]));

  for (const thread of threads) {
    const walked = new Set<string>();
    let current = thread;
    let profileId: string | undefined;
    while (profileId === undefined) {
      const key = keyOf(current);
      walked.add(key);
      profileId =
        resolved.get(key) ??
        coordinatedProfile(current, profiles, coordinatorThreadIds) ??
        taggedProfile(current, byTag);
      if (profileId !== undefined) break;
      const next = leaderOf(current, byKey);
      if (next === undefined || walked.has(keyOf(next))) {
        profileId = profileForEnvironment(current.environmentId, profiles).id;
      } else {
        current = next;
      }
    }
    for (const key of walked) resolved.set(key, profileId);
  }
  return resolved;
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

/** A move adds the new tag before it removes the old one, so the last tag is the newest. */
const taggedProfile = (thread: EnvironmentThreadShell, byTag: ReadonlyMap<string, string>) => {
  const tag = thread.source.tags?.findLast((candidate) => byTag.has(candidate));
  return tag === undefined ? undefined : byTag.get(tag);
};

/** The thread whose workspace an untagged thread takes: its parent, else its coordinator. */
const leaderOf = (
  { environmentId, lineage, delegatedFrom, source }: EnvironmentThreadShell,
  byKey: ReadonlyMap<string, EnvironmentThreadShell>,
) => {
  const refs = [
    lineage.parentThreadId && scopeThreadRef(environmentId, lineage.parentThreadId),
    delegatedFrom,
    source.overseenByThreadId && scopeThreadRef(environmentId, source.overseenByThreadId),
  ];
  for (const ref of refs) {
    const leader = ref ? byKey.get(scopedThreadKey(ref)) : undefined;
    if (leader !== undefined) return leader;
  }
  return undefined;
};

const seedLogins = (environments: ReadonlyArray<SeedEnvironment>) => {
  const [host, ...otherHosts] = environments.filter(({ hostsCoordinator }) => hostsCoordinator);
  return {
    environmentIds: environments.map(({ environmentId }) => environmentId),
    coordinatorEnvironmentId:
      host !== undefined && otherHosts.length === 0 ? host.environmentId : null,
  };
};
