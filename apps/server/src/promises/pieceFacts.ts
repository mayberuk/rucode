import type { PieceFacts } from "@t3tools/contracts/promises";

import type { DispatchInitiativeState } from "../pluginCards/dispatch/initiativeState.ts";
import { buildMark, finalGate, mergedMark, repositoryName } from "./marks.ts";
import {
  type BranchFacts,
  type BranchTip,
  clip,
  type FeedRow,
  type LedgerRows,
  type NamedRequest,
  type SyncedRequest,
} from "./readers.ts";

/** What the run feed records on one piece. */
interface PieceFeed {
  readonly startedAt: string | null;
  /** Its last run or gate. */
  readonly ranAt: string | null;
  readonly lastPassedGate?: NonNullable<FeedRow["passedGate"]> & {
    readonly previousRunAt: string | null;
  };
  readonly last: { readonly at: string; readonly what: string } | null;
}

export interface PieceRepository {
  /** Without its owner; null when neither the piece nor its initiative names one. */
  readonly name: string | null;
  readonly found: boolean;
  /** Null when nobody asked. */
  readonly branches: BranchFacts | "failed" | null;
}

export interface PieceFactsInput {
  /** Facts with a later time are left out. */
  readonly now: string;
  readonly state: Pick<DispatchInitiativeState, "parts" | "stages">;
  readonly ledger: LedgerRows;
  /** The time of last resort, for a ledger whose rows have none. */
  readonly ledgerModifiedAt: string;
  readonly feed: ReadonlyMap<string, PieceFeed>;
  readonly repositories: ReadonlyMap<string, PieceRepository>;
  readonly requests: ReadonlyArray<SyncedRequest>;
}

const RUN_EVENTS: ReadonlySet<string> = new Set(["run-opened", "gate-opened", "gate-settled"]);
const WRITTEN_PLAN: ReadonlySet<string> = new Set([
  "specced",
  "mr-open",
  "gate-pass",
  "gate-fail",
  "merged",
]);

const earliest = (times: ReadonlyArray<string | null>) =>
  times.reduce<string | null>(
    (first, at) =>
      at !== null && (first === null || Date.parse(at) < Date.parse(first)) ? at : first,
    null,
  );

const latest = (times: ReadonlyArray<string | null>) =>
  times.reduce<string | null>(
    (last, at) => (at !== null && (last === null || Date.parse(at) > Date.parse(last)) ? at : last),
    null,
  );

/**
 * The feed's rows by initiative and piece. A row that names neither an initiative nor a known run
 * belongs to the piece its folder is named after, and to none when two open initiatives have one.
 */
export function feedByPiece(
  rows: ReadonlyArray<FeedRow>,
  ledgers: ReadonlyMap<string, LedgerRows>,
  now: string,
): ReadonlyMap<string, ReadonlyMap<string, PieceFeed>> {
  const initiativeOfRun = new Map<string, string>();
  for (const { run, initiative } of rows) {
    if (run !== null && initiative !== null) initiativeOfRun.set(run, initiative);
  }
  const ledgersWith = new Map<string, Array<string>>();
  for (const [slug, { pieces }] of ledgers) {
    for (const part of pieces.keys()) {
      const slugs = ledgersWith.get(part);
      if (slugs === undefined) ledgersWith.set(part, [slug]);
      else slugs.push(slug);
    }
  }
  const owner = (row: FeedRow, time: number) => {
    const slug = row.initiative ?? (row.run === null ? undefined : initiativeOfRun.get(row.run));
    if (slug !== undefined) return row.part === null ? null : { slug, part: row.part };
    if (row.folder === null) return null;
    const open = (ledgersWith.get(row.folder) ?? []).filter((candidate) =>
      ledgers.get(candidate)?.open.some(({ from, to }) => from <= time && time < to),
    );
    return open.length === 1 ? { slug: open[0]!, part: row.folder } : null;
  };

  const found = new Map<string, Map<string, PieceFeed>>();
  const until = Date.parse(now);
  for (const row of rows) {
    const time = Date.parse(row.at);
    if (time > until) continue;
    const piece = owner(row, time);
    if (piece === null) continue;
    let pieces = found.get(piece.slug);
    if (pieces === undefined) found.set(piece.slug, (pieces = new Map()));
    const before = pieces.get(piece.part);
    const ran = RUN_EVENTS.has(row.event) ? row.at : null;
    const previous = before?.ranAt ?? null;
    const newerRun = ran !== null && (previous === null || time > Date.parse(previous));
    const passed = newerRun ? row.passedGate : before?.lastPassedGate;
    const lastPassedGate =
      passed == null
        ? {}
        : {
            lastPassedGate: {
              ...passed,
              previousRunAt: newerRun
                ? previous
                : latest([before?.lastPassedGate?.previousRunAt ?? null, ran]),
            },
          };
    pieces.set(piece.part, {
      startedAt: earliest([before?.startedAt ?? null, ran]),
      ranAt: latest([previous, ran]),
      ...lastPassedGate,
      last:
        before?.last != null && Date.parse(before.last.at) > time
          ? before.last
          : { at: row.at, what: row.what },
    });
  }
  return found;
}

/**
 * The newest commit on the branch named after a piece. A branch older than the initiative is another
 * one's, and one that stands on the default branch's own line holds no commit yet.
 */
export function pieceBranch(
  branches: BranchFacts,
  part: string,
  beganAt: string | null,
  now: string,
): BranchTip | null {
  if (beganAt === null) return null;
  return (branches.tips.get(part) ?? []).reduce<BranchTip | null>((last, tip) => {
    const time = Date.parse(tip.at);
    const counts =
      time > Date.parse(beganAt) &&
      time <= Date.parse(now) &&
      branches.held.get(tip.commit)?.direct !== true;
    return counts && (last === null || time > Date.parse(last.at)) ? tip : last;
  }, null);
}

const sameRepository = (synced: string, named: string) =>
  (named.includes("/") ? synced : repositoryName(synced)).toLowerCase() === named.toLowerCase();

const requestUrl = (url: string) =>
  url
    .replace(/[?#].*$/u, "")
    .replace(/\/+$/u, "")
    .toLowerCase();

function requestNamed(
  { named, at }: { readonly named: NamedRequest; readonly at: string | null },
  repository: string | null,
  synced: ReadonlyArray<SyncedRequest>,
  fallbackAt: string,
): SyncedRequest | null {
  if ("url" in named) {
    const url = requestUrl(named.url);
    const known = synced.find((request) => requestUrl(request.url) === url);
    if (known !== undefined) return known;
    const namedAt = at ?? fallbackAt;
    return {
      url: named.url,
      repository: repository ?? "",
      number: 0,
      state: "unknown",
      checks: "unknown",
      head: null,
      headBranch: null,
      linkedAt: namedAt,
      pushedAt: null,
      mergedAt: null,
      syncedAt: namedAt,
    };
  }
  const name = named.repository ?? repository;
  if (name === null) return null;
  return (
    synced.find(
      (request) => request.number === named.number && sameRepository(request.repository, name),
    ) ?? null
  );
}

/** Joins what every source records on each piece of one initiative. It asks nobody and judges nothing. */
export function pieceFacts(input: PieceFactsInput): ReadonlyArray<PieceFacts> {
  const { ledger, state, requests } = input;
  const until = Date.parse(input.now);
  const byNow = (at: string | null): at is string => at !== null && Date.parse(at) <= until;
  const lastAt = byNow(ledger.lastAt) ? ledger.lastAt : input.ledgerModifiedAt;

  return state.parts.map(({ id, title, wave, status, dependsOn }): PieceFacts => {
    const row = ledger.pieces.get(id);
    const feed = input.feed.get(id);
    const repository = input.repositories.get(id) ?? { name: null, found: false, branches: null };
    const branches = repository.branches === "failed" ? null : repository.branches;
    const gates = (row?.gates ?? []).filter(({ at }) => at === null || byNow(at));

    const approval = ledger.approvals.findLast(
      ({ at, covers }) => covers.has(id) && (at === null || byNow(at)),
    );
    const ledgerRanAt = latest(gates.map(({ at }) => at));
    const ranAt = latest([feed?.ranAt ?? null, ledgerRanAt]);

    const beganAt = ledger.firstAt;
    const branch = branches === null ? null : pieceBranch(branches, id, beganAt, input.now);

    const request =
      (row?.request == null
        ? null
        : requestNamed(row.request, repository.name, requests, lastAt)) ??
      requests
        .filter(
          ({ headBranch, linkedAt, repository: synced }) =>
            headBranch === id &&
            repository.name !== null &&
            sameRepository(synced, repository.name) &&
            beganAt !== null &&
            Date.parse(linkedAt) > Date.parse(beganAt),
        )
        .toSorted((a, b) => Date.parse(b.linkedAt) - Date.parse(a.linkedAt))[0] ??
      null;

    const recorded = [
      ...(row?.rows ?? []),
      ...ledger.approvals.flatMap(({ at, covers }) =>
        at !== null && covers.has(id) ? [{ at, what: "approved" }] : [],
      ),
      ...(feed?.last ? [feed.last] : []),
      ...(request === null
        ? []
        : [
            { at: request.linkedAt, what: "request opened" },
            { at: request.pushedAt, what: "request pushed to" },
            { at: request.mergedAt, what: "request merged" },
          ]),
      ...(branch === null ? [] : [{ at: branch.at, what: "commit on its branch" }]),
    ].reduce<PieceFacts["recorded"]>(
      (last, { at, what }) =>
        byNow(at) && (last === null || Date.parse(at) > Date.parse(last.at)) ? { at, what } : last,
      null,
    );

    const gate = finalGate(gates);
    const heldGate = gate?.commit == null ? undefined : branches?.held.get(gate.commit);
    const gateHeldAt = heldGate?.at ?? null;
    const ledgerMerges = row?.mergedAt ?? [];
    const merges = [
      ...(ledgerMerges.length === 0 && status === "merged" ? [lastAt] : ledgerMerges).map((at) => ({
        at,
        by: "ledger" as const,
      })),
      { at: request?.mergedAt ?? null, by: "pull-request" as const },
      { at: gateHeldAt, by: "final-gate" as const },
      {
        at: branch === null ? null : (branches?.held.get(branch.commit)?.at ?? null),
        by: "branch" as const,
      },
    ];
    // A run or gate after a merge opens the piece again.
    const stillFinished = (at: string | null): at is string =>
      byNow(at) && (ranAt === null || Date.parse(at) >= Date.parse(ranAt));
    const timedMerge = merges.reduce<{ at: string; by: (typeof merges)[number]["by"] } | null>(
      (first, { at, by }) =>
        stillFinished(at) && (first === null || Date.parse(at) < Date.parse(first.at))
          ? { at, by }
          : first,
      null,
    );
    // A fast-forward has no merge commit. The feed can update the gate's time only for the same pass.
    const passedAt = gate?.at ?? null;
    const settled = feed?.lastPassedGate;
    const samePass =
      passedAt !== null &&
      passedAt === ledgerRanAt &&
      gate?.record != null &&
      settled?.record === gate.record &&
      settled.commit === gate.commit &&
      settled.wave === gate.wave &&
      (settled.previousRunAt === null || Date.parse(settled.previousRunAt) <= Date.parse(passedAt));
    const gateTime = samePass ? latest([passedAt, feed?.ranAt ?? null]) : passedAt;
    const merge =
      timedMerge ??
      (heldGate?.direct && byNow(gateHeldAt) && stillFinished(gateTime)
        ? { at: gateTime, by: "final-gate" as const }
        : null);
    const finished: PieceFacts["finished"] =
      merge !== null
        ? { ...merge, reason: "merged" }
        : status === "dropped"
          ? { at: row?.droppedAt ?? lastAt, reason: "dropped", by: "ledger" }
          : ledger.closed !== null
            ? { at: ledger.closed.at ?? lastAt, reason: "closed", by: "ledger" }
            : null;

    return {
      part: id,
      title: clip(title, 300),
      repo: repository.name,
      repoFound: repository.found,
      stage: wave,
      status: clip(status, 256),
      dependsOn: dependsOn ?? [],
      planned: row?.planned === true || WRITTEN_PLAN.has(status),
      agreed:
        approval === undefined
          ? null
          : {
              at: approval.nearAt ?? lastAt,
              by: approval.by,
              text: approval.text === null ? null : clip(approval.text, 65_536),
              outOfDate:
                state.stages?.find(({ number }) => number === wave)?.approvalOutOfDate === true,
            },
      startedAt: earliest([
        feed?.startedAt ?? null,
        byNow(row?.startedAt ?? null) ? (row?.startedAt ?? null) : null,
      ]),
      recorded,
      ranAt,
      finished,
      request:
        request === null
          ? null
          : {
              url: request.url,
              state: request.state,
              checks: request.checks,
              head: request.head,
              syncedAt: request.syncedAt,
            },
      marks: {
        built: buildMark({
          gates,
          branchCommit: branch?.commit ?? null,
          branchesFailed: repository.branches === "failed",
        }),
        merged: mergedMark({
          finished,
          repoFound: repository.found,
          branchesFailed: repository.branches === "failed",
        }),
        // Only git can say more, and only for the repository whose releases are tracked.
        released: { state: "cannot-tell", detail: "not asked" },
      },
    };
  });
}
