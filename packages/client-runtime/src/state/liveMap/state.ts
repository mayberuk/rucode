import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { RemoteThread } from "@t3tools/contracts/coordinator";
import type { EnvironmentMachineKind } from "@t3tools/contracts/environment";

import type { EnvironmentThreadShell } from "../models.ts";
import type { LiveMapHelpers } from "./helper.ts";

export interface LiveMapCoordinator {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly name: string;
  readonly remoteThreads: ReadonlyArray<RemoteThread>;
  readonly remoteThreadTotal: number;
  readonly feedReadable: boolean;
}

export interface LiveMapChief {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly on: boolean;
}

export interface LiveMapServer {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly machine: EnvironmentMachineKind;
  readonly contact: "live" | "connecting" | "offline";
  /** Epoch milliseconds contact was lost, once that is a minute ago. */
  readonly since: number | null;
  readonly sendsFollowers: boolean;
  readonly chiefAnswered: boolean;
  readonly coordinatorsAnswered: boolean;
}

export interface LiveMapState {
  /** Open chats: neither settled nor snoozed. */
  readonly chats: ReadonlyArray<EnvironmentThreadShell>;
  readonly coordinators: ReadonlyArray<LiveMapCoordinator>;
  readonly chief: LiveMapChief | null;
  readonly servers: ReadonlyArray<LiveMapServer>;
  /** Project titles by `scopedProjectKey`. */
  readonly projects: ReadonlyMap<string, string>;
  /** The sidebar workspace's name for a coordinator, which its card shows before its own. */
  readonly workspaceNames: ReadonlyMap<EnvironmentId, string>;
  /** `scopedThreadKey` of each chat that waits for the person. */
  readonly asks: ReadonlySet<string>;
  /** `scopedThreadKey` of each chat with nothing left to do. */
  readonly done: ReadonlySet<string>;
  /** By the `scopedThreadKey` of the chat that started them. A chat with none running is absent. */
  readonly helpers: ReadonlyMap<string, LiveMapHelpers>;
}
