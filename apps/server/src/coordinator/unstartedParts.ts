import type { IsoDateTime } from "@t3tools/contracts/baseSchemas";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ProcessRunner from "../processRunner.ts";
import {
  type DispatchInitiativeState,
  readInitiativeState,
} from "../pluginCards/dispatch/initiativeState.ts";
import {
  dispatchInitiativesRoot,
  listLiveInitiatives,
} from "../pluginCards/dispatch/liveRegistry.ts";
import { repoRootFor } from "../pluginCards/dispatch/partRecords.ts";

export interface ReadyPart {
  readonly part: string;
  /** When it could last start, or was last touched. */
  readonly since: IsoDateTime;
  /** Changes only when the part itself moves or its stage is approved again. */
  readonly stamp: IsoDateTime;
}

export interface InitiativeParts {
  readonly ids: ReadonlyArray<string>;
  readonly ready: ReadonlyArray<ReadyPart>;
}

/** An initiative whose ledger has been quiet longer is history, such as one met after an upgrade. */
const LEDGER_HISTORY_MS = 24 * 60 * 60_000;

const latestOf = (times: ReadonlyArray<IsoDateTime | null | undefined>, first: IsoDateTime) =>
  times.reduce<IsoDateTime>(
    (latest, at) => (at && Date.parse(at) > Date.parse(latest) ? at : latest),
    first,
  );

/** Parts with a written, approved plan that everything before them allows to start. */
function readyParts(state: DispatchInitiativeState): ReadonlyArray<ReadyPart> {
  if (state.closed) return [];
  const statuses = new Map(state.parts.map(({ id, status }) => [id, status]));
  const progress = (id: string) => state.progress.findLast(({ part }) => part === id);
  const touched = (id: string) => progress(id)?.lastEventAt;
  return state.parts.flatMap(({ id, status, wave, dependsOn }) => {
    if (status !== "specced") return [];
    const approvedAt = state.stages?.find(({ number }) => number === wave)?.approval?.at;
    if (!approvedAt) return [];
    // A note may say why the part waits or that it is parked, and nothing records which.
    if (progress(id)?.noted) return [];
    // A part that names no dependency is ordered by its stage.
    const needs = dependsOn?.length
      ? dependsOn
      : state.parts
          .filter((other) => other.wave < wave && other.status !== "dropped")
          .map((other) => other.id);
    if (!needs.every((need) => statuses.get(need) === "merged")) return [];
    const stamp = latestOf([touched(id)], approvedAt);
    return [{ part: id, since: latestOf(needs.map(touched), stamp), stamp }];
  });
}

const Grant = Schema.Struct({
  state: Schema.String,
  initiative: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
const decodeGrant = Schema.decodeUnknownOption(Schema.fromJsonString(Grant));

export const makeInitiativeParts = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* dispatchInitiativesRoot;
  const context = yield* Effect.context<
    FileSystem.FileSystem | Path.Path | ProcessRunner.ProcessRunner
  >();
  /** `dp` runs only when a ledger changed since it last answered. */
  const cache = new Map<string, { version: string; state: DispatchInitiativeState }>();

  const stateOf = Effect.fnUntraced(function* (slug: string) {
    const info = yield* fs.stat(path.join(root, slug, "ledger.jsonl")).pipe(Effect.option);
    const mtime = Option.getOrNull(Option.flatMap(info, ({ mtime }) => mtime))?.getTime();
    if (Option.isNone(info) || mtime === undefined) return null;
    if ((yield* Clock.currentTimeMillis) - mtime > LEDGER_HISTORY_MS) return null;
    const version = `${mtime}:${info.value.size}`;
    const known = cache.get(slug);
    if (known?.version === version) return known.state;
    const state = yield* readInitiativeState(slug);
    if (state !== null) cache.set(slug, { version, state });
    return state;
  });

  const pauses = (slug: string, dir: string) =>
    fs.readFileString(path.join(dir, ".claude", "work", "grant.json")).pipe(
      Effect.map((text) =>
        Option.exists(
          decodeGrant(text),
          ({ state, initiative }) => state === "paused" && (initiative ?? slug) === slug,
        ),
      ),
      Effect.orElseSucceed(() => false),
    );

  /** `driverDirs` are checkouts the driver works in, where a pause may also be recorded. */
  return Effect.fn("Coordinator.initiativeParts")(function* (
    slug: string,
    driverDirs: ReadonlyArray<string>,
  ) {
    const state = yield* stateOf(slug);
    if (state === null) return null;
    const ids = state.parts.map(({ id }) => id);
    const ready = readyParts(state);
    if (ready.length === 0) return { ids, ready };
    const registry = (yield* listLiveInitiatives(root)).find((entry) => entry.slug === slug);
    const repos = registry?.repos ?? [];
    const checkouts = new Set([
      ...driverDirs,
      ...(registry?.orchestratorCwd ? [registry.orchestratorCwd] : []),
      ...repos.flatMap((repo) => [repo.root, ...repo.worktrees]),
    ]);
    for (const dir of checkouts) {
      if (yield* pauses(slug, dir)) return { ids, ready: [] };
    }
    /** A part that names no repository is in the initiative's only one. */
    const rootOf = (id: string) => {
      const name = state.parts.find((part) => part.id === id)?.repo;
      if (name) return repoRootFor(registry ?? null, path.basename(name));
      return state.initiative.repos.length <= 1 && repos.length === 1 ? repos[0]!.root : null;
    };
    return {
      ids,
      // git names a linked worktree's admin folder after it, and dp names the worktree after the
      // part. A repository dispatch has not listed cannot be checked, so its parts stay silent.
      ready: yield* Effect.filter(ready, ({ part }) => {
        const repoRoot = rootOf(part);
        return repoRoot === null
          ? Effect.succeed(false)
          : fs.exists(path.join(repoRoot, ".git", "worktrees", part)).pipe(
              Effect.map((found) => !found),
              Effect.orElseSucceed(() => false),
            );
      }),
    } satisfies InitiativeParts;
  }, Effect.provide(context));
});
