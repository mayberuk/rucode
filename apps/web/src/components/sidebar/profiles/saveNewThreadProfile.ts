import { profileTag } from "@t3tools/client-runtime/state/sidebar-profiles/membership";
import type { EnvironmentId, SidebarProfile, ThreadId } from "@t3tools/contracts";

export interface SaveNewThreadProfileInput {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  /** The workspace open when the person pressed send. */
  readonly activeProfileId: string | null;
  readonly profiles: ReadonlyArray<SidebarProfile>;
  /** `threadEnvironment.setTag`, run without its own failure report. */
  readonly setTag: (target: {
    readonly environmentId: EnvironmentId;
    readonly input: {
      readonly threadId: ThreadId;
      readonly tag: string;
      readonly tagged: boolean;
    };
  }) => Promise<unknown>;
}

/**
 * Saves a chat the composer just created in a workspace. A failure is dropped: the thread still
 * resolves to a workspace by its login, and a filing error would interrupt a message already sent.
 */
export async function saveNewThreadProfile({
  environmentId,
  threadId,
  activeProfileId,
  profiles,
  setTag,
}: SaveNewThreadProfileInput): Promise<void> {
  if (activeProfileId === null || profiles.length === 0) return;
  await setTag({
    environmentId,
    input: { threadId, tag: profileTag(activeProfileId), tagged: true },
  });
}
