import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ChiefProfile, ChiefSnapshot } from "@t3tools/contracts/chief";

export interface ChiefServer {
  readonly environmentId: EnvironmentId;
  readonly connected: boolean;
  readonly snapshot: ChiefSnapshot | null;
}

export interface ResolvedChief {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly profile: ChiefProfile;
  readonly connected: boolean;
}

/** An offline server's last snapshot still counts, so losing it does not move Chief elsewhere. */
export function resolveChief(input: {
  readonly primary: EnvironmentId | null;
  readonly servers: ReadonlyArray<ChiefServer>;
}): ResolvedChief | null {
  const chiefs = input.servers.flatMap(({ environmentId, connected, snapshot }) =>
    snapshot === null || snapshot.profile === null || snapshot.chiefThreadId === null
      ? []
      : [
          {
            environmentId,
            connected,
            threadId: snapshot.chiefThreadId,
            profile: snapshot.profile,
          },
        ],
  );
  const primary = chiefs.find((chief) => chief.environmentId === input.primary);
  if (primary !== undefined) return primary;
  return (
    chiefs.sort(
      (a, b) =>
        Date.parse(a.profile.createdAt) - Date.parse(b.profile.createdAt) ||
        a.environmentId.localeCompare(b.environmentId),
    )[0] ?? null
  );
}
