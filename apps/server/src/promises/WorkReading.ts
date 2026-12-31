import type { LoginReading, PieceFacts, WorkInitiative } from "@t3tools/contracts/promises";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import type { DispatchInitiativeState } from "../pluginCards/dispatch/initiativeState.ts";
import { finalGate, isReleaseRepository, releasedMark, repositoryName } from "./marks.ts";
import { feedByPiece, pieceBranch, pieceFacts, type PieceRepository } from "./pieceFacts.ts";
import {
  type BranchFacts,
  clip,
  type LedgerFile,
  type LedgerRows,
  makeReaders,
  type ReleaseTags,
  UnreadableSource,
} from "./readers.ts";

const REUSE_MS = 60_000;
const CLOSED_EARLIER_MS = 7 * 24 * 60 * 60_000;

/** The recorded facts of this login's work, read when asked. It stores nothing and judges nothing. */
export class WorkReading extends Context.Service<
  WorkReading,
  {
    /** One reading at a time, reused for a minute. A source that cannot be read is named in it. */
    readonly read: Effect.Effect<LoginReading>;
  }
>()("t3/promises/WorkReading") {}

interface OpenInitiative {
  readonly slug: string;
  readonly file: LedgerFile;
  readonly ledger: LedgerRows;
  readonly state: DispatchInitiativeState;
  readonly repositories: ReadonlyMap<string, FoundRepository>;
}

interface FoundRepository {
  readonly name: string | null;
  /** As the piece names it, its owner included. */
  readonly named: string | null;
  readonly root: string | null;
}

const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

const make = Effect.gen(function* () {
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const path = yield* Path.Path;
  const scope = yield* Effect.scope;
  const readers = yield* makeReaders;
  let tagsHolding = new Map<string, ReadonlySet<string>>();

  const gather = Effect.fn("WorkReading.gather")(function* () {
    const descriptor = yield* environment.getDescriptor;
    const failures = new Map<string, string>();
    const fail = (source: string, why: string) => {
      if (!failures.has(source)) failures.set(source, clip(why, 2000));
    };
    const readOr = <A, B, R>(
      source: string,
      read: Effect.Effect<A, UnreadableSource, R>,
      otherwise: B,
    ) =>
      read.pipe(
        Effect.catchTags({
          UnreadableSource: (error) =>
            Effect.sync(() => {
              fail(source, error.message);
              return otherwise;
            }),
        }),
        Effect.catchDefect((defect) =>
          Effect.logError("A source of the work reading broke", { source, defect }).pipe(
            Effect.map(() => {
              fail(source, "reading it broke; the server log says how");
              return otherwise;
            }),
          ),
        ),
      );

    const { found, live } = yield* Effect.all({
      found: readOr("initiatives", readers.initiatives(), {
        ledgers: new Map<string, LedgerFile>(),
        failures: new Map<string, UnreadableSource>(),
      }),
      live: readOr("initiatives", readers.liveEntries(), { entries: new Map() }),
    });
    for (const [slug, error] of found.failures) fail(`initiative:${slug}`, error.message);

    const ledgers = new Map<string, LedgerRows>();
    const closedEarlier: Array<LoginReading["closedEarlier"][number]> = [];
    const current: Array<{ slug: string; file: LedgerFile; ledger: LedgerRows }> = [];
    const askedAt = yield* Clock.currentTimeMillis;
    for (const [slug, file] of found.ledgers) {
      const ledger = file.rows;
      if (ledger === null) {
        fail(`initiative:${slug}`, "Could not read ledger.jsonl: a line in it is damaged");
        continue;
      }
      ledgers.set(slug, ledger);
      const closedAt = ledger.closed === null ? null : (ledger.closed.at ?? file.modifiedAt);
      if (closedAt !== null && askedAt - Date.parse(closedAt) > CLOSED_EARLIER_MS) {
        closedEarlier.push({ slug, at: closedAt });
      } else if (live.entries.get(slug) === null) {
        fail(`initiative:${slug}`, "Could not read its list of repositories");
      } else {
        current.push({ slug, file, ledger });
      }
    }

    const findRepository = Effect.fnUntraced(function* (
      slug: string,
      state: DispatchInitiativeState,
      repo: string,
    ) {
      const own = live.entries.get(slug)?.roots ?? [];
      const listed = state.initiative.repos;
      // A piece that names no repository is in the initiative's only one.
      const named = repo || (listed.length === 1 ? listed[0]! : "");
      if (repo === "" && listed.length <= 1 && own.length === 1) {
        const name = path.basename(own[0]!);
        const root = yield* readers.existingRoot(own);
        return { name, named: named || name, root } satisfies FoundRepository;
      }
      if (named === "") return { name: null, named: null, root: null } satisfies FoundRepository;
      const name = repositoryName(named);
      const others = [...live.entries.values()].flatMap((entry) => entry?.roots ?? []);
      const root = yield* readers.existingRoot(
        [...own, ...others].filter((candidate) => path.basename(candidate) === name),
      );
      return { name, named, root } satisfies FoundRepository;
    });

    const [states, feed, requests, chats, waits, calls, ready] = yield* Effect.all(
      [
        Effect.forEach(
          current,
          Effect.fnUntraced(function* ({ slug, file, ledger }) {
            const state = yield* readOr(
              `initiative:${slug}`,
              readers.initiativeState(slug, file.version),
              null,
            );
            if (state === null) return [];
            const byName = new Map<string, FoundRepository>();
            const repositories = new Map<string, FoundRepository>();
            for (const { id, repo } of state.parts) {
              const known = byName.get(repo) ?? (yield* findRepository(slug, state, repo));
              byName.set(repo, known);
              repositories.set(id, known);
            }
            return [{ slug, file, ledger, state, repositories } satisfies OpenInitiative];
          }),
          { concurrency: 2 },
        ).pipe(Effect.map((read) => read.flat())),
        readOr("feed", readers.feed(), []),
        readOr("pull-requests", readers.requests(), []),
        readOr("chats", readers.chats(), { rows: [], leftOut: 0 }),
        readOr("waits", readers.waits(), []),
        readOr("calls", readers.calls(), { rows: [], leftOut: 0 }),
        readOr("ready", readers.ready(), { rows: [], leftOut: 0, lostBefore: null }),
      ],
      { concurrency: "unbounded" },
    );

    /** By the folder of the repository. */
    const branches = new Map<string, BranchFacts | "failed">();
    const unfound = new Set<string>();
    const join = (now: string) => {
      const ran = feedByPiece(feed, ledgers, now);
      return states.map((initiative) => ({
        ...initiative,
        facts: pieceFacts({
          now,
          state: initiative.state,
          ledger: initiative.ledger,
          ledgerModifiedAt: initiative.file.modifiedAt,
          feed: ran.get(initiative.slug) ?? new Map(),
          repositories: new Map(
            [...initiative.repositories].map(
              ([part, { name, root }]): [string, PieceRepository] => [
                part,
                {
                  name,
                  found: root !== null,
                  branches:
                    root !== null
                      ? (branches.get(root) ?? null)
                      : name !== null && unfound.has(name)
                        ? "failed"
                        : null,
                },
              ],
            ),
          ),
          requests,
        }),
      }));
    };

    const someLiveUnreadable = [...live.entries.values()].includes(null);
    const wanted = new Set<string>();
    for (const { facts, repositories } of join(yield* nowIso)) {
      for (const piece of facts) {
        const repository = repositories.get(piece.part);
        if (repository === undefined || (piece.agreed === null && piece.startedAt === null))
          continue;
        const merged = piece.finished?.reason === "merged";
        if (repository.root !== null) {
          if (!merged || isReleaseRepository(repository.named)) wanted.add(repository.root);
        } else if (someLiveUnreadable && piece.finished === null && repository.name !== null) {
          unfound.add(repository.name);
          fail(
            `branches:${repository.name}`,
            "It was found nowhere, and a list of repositories could not be read",
          );
        }
      }
    }

    yield* Effect.forEach(
      wanted,
      Effect.fnUntraced(function* (root) {
        const names = new Set<string>();
        const commits = new Set<string>();
        for (const { ledger, repositories } of states) {
          for (const [part, repository] of repositories) {
            if (repository.root !== root) continue;
            names.add(part);
            const gate = finalGate(ledger.pieces.get(part)?.gates ?? []);
            if (gate?.commit != null) commits.add(gate.commit);
          }
        }
        const read = yield* readOr(
          `branches:${path.basename(root)}`,
          readers.branches(root, names, commits),
          "failed" as const,
        );
        branches.set(root, read);
      }),
      { concurrency: 2, discard: true },
    );

    const readAt = yield* nowIso;
    const joined = join(readAt);

    const tagLists = new Map<string, ReleaseTags | null>();
    const heldBefore = tagsHolding;
    tagsHolding = new Map();
    const released = Effect.fnUntraced(function* (
      { ledger, repositories }: OpenInitiative,
      piece: PieceFacts,
    ) {
      const { root = null, named = null } = repositories.get(piece.part) ?? {};
      const merged = piece.finished?.reason === "merged" ? piece.finished.at : null;
      let tags: ReleaseTags | null = null;
      if (root !== null && merged !== null && isReleaseRepository(named)) {
        if (!tagLists.has(root)) {
          tagLists.set(root, yield* readOr("releases", readers.releaseTags(root), null));
        }
        tags = tagLists.get(root) ?? null;
      }
      const facts = root === null ? undefined : branches.get(root);
      const commits =
        facts === undefined || facts === "failed"
          ? []
          : [
              finalGate(ledger.pieces.get(piece.part)?.gates ?? [])?.commit,
              pieceBranch(facts, piece.part, ledger.firstAt, readAt)?.commit,
            ].flatMap((commit) => {
              const held = commit == null ? undefined : facts.held.get(commit);
              return held === undefined ? [] : [held.commit];
            });
      return yield* releasedMark({
        repository: named,
        mergedAt: merged,
        commits: [...new Set(commits)],
        tags,
        tagsWith: Effect.fnUntraced(function* (commit) {
          const key = `${root} ${commit} ${tags?.version}`;
          const names =
            tagsHolding.get(key) ??
            heldBefore.get(key) ??
            (yield* readers
              .tagsWith(root ?? "", commit)
              .pipe(
                Effect.tapError(({ message }) => Effect.sync(() => fail("releases", message))),
              ));
          tagsHolding.set(key, names);
          return names;
        }),
      });
    });

    const initiatives = yield* Effect.forEach(
      joined,
      Effect.fnUntraced(function* (initiative) {
        const { slug, file, ledger, state, facts } = initiative;
        const closed = ledger.closed !== null;
        const pause = closed ? null : yield* readers.paused(slug, live.entries.get(slug) ?? null);
        if (pause?.failed) fail(`pause:${slug}`, "Could not read its dispatch grant.json");
        return {
          slug,
          title: clip(state.initiative.title, 300),
          closed,
          lastEventAt: ledger.lastAt ?? file.modifiedAt,
          paused: pause?.paused ? "yes" : pause?.failed ? "failed" : "no",
          pieces: yield* Effect.forEach(facts, (piece) =>
            Effect.map(released(initiative, piece), (mark) => ({
              ...piece,
              marks: { ...piece.marks, released: mark },
            })),
          ),
        } satisfies WorkInitiative;
      }),
    );

    return {
      environmentId: descriptor.environmentId,
      label: clip(descriptor.label, 200),
      readAt,
      version: clip(descriptor.serverVersion, 64),
      failed: [...failures]
        .map(([source, why]) => ({ source: clip(source, 256), why }))
        .toSorted((a, b) => (a.source < b.source ? -1 : 1)),
      initiatives,
      closedEarlier,
      waits,
      chats: chats.rows,
      calls: calls.rows,
      ready: ready.rows,
      readyLostBefore: ready.lostBefore,
      leftOut: { chats: chats.leftOut, calls: calls.leftOut, ready: ready.leftOut },
    } satisfies LoginReading;
  });

  const deciding = yield* Semaphore.make(1);
  let last: { readonly startedMs: number; readonly fiber: Fiber.Fiber<LoginReading> } | null = null;
  const current = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const exit = last?.fiber.pollUnsafe();
    const usable =
      last !== null &&
      (exit === undefined || (exit._tag === "Success" && now - last.startedMs < REUSE_MS));
    // It runs in the layer's scope, so that a caller who gives up does not stop it for the others.
    if (!usable) last = { startedMs: now, fiber: yield* Effect.forkIn(gather(), scope) };
    return last!.fiber;
  }).pipe(deciding.withPermits(1), Effect.uninterruptible);

  return WorkReading.of({ read: Effect.flatMap(current, Fiber.join) });
});

export const layer = Layer.effect(WorkReading, make);
