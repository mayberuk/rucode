import { ChiefError } from "@t3tools/contracts/chief";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { CoordinatorDirectory } from "../coordinator/CoordinatorDirectory.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as CoordinatorStore from "../persistence/CoordinatorStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import { ChiefDirectory } from "./services.ts";

const unreadable = () =>
  new ChiefError({ reason: "unreadable", detail: "Could not read which chat is Chief." });

const make = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const store = yield* CoordinatorStore.CoordinatorStore;
  const linked = yield* CoordinatorDirectory;

  const here = Effect.gen(function* () {
    const { chiefThreadId } = yield* settings.getSettings;
    if (chiefThreadId === null) return null;
    const thread = yield* threads.getThreadShell(chiefThreadId);
    if (thread === null || thread.archivedAt !== null || thread.deletedAt !== null) return null;
    // The setting can be pointed at another chat, which must not inherit the last Chief's profile.
    const profiled = Option.getOrNull(yield* store.getSetting("chiefThreadId"));
    const profile = Option.getOrNull(yield* store.getSetting("chiefProfile"));
    return { thread, profile: profiled === chiefThreadId ? profile : null };
  }).pipe(Effect.mapError(unreadable), Effect.withSpan("ChiefDirectory.here"));

  const find = Effect.gen(function* () {
    const local = yield* here;
    if (local !== null && local.profile?.on !== false) return { place: "here" as const };
    const [oldest] = (yield* linked.chiefs).toSorted(
      (a, b) =>
        Date.parse(a.createdAt) - Date.parse(b.createdAt) ||
        a.environmentId.localeCompare(b.environmentId),
    );
    return oldest === undefined
      ? null
      : { place: "linked" as const, environmentId: oldest.environmentId };
  }).pipe(Effect.withSpan("ChiefDirectory.find"));

  return ChiefDirectory.of({ here, find });
});

export const layer = Layer.effect(ChiefDirectory, make);
