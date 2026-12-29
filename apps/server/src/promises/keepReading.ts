import type {
  EnvironmentId,
  KeptReading,
  LoginReading,
  PieceFacts,
  WorkInitiative,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

export type ReadingAnswer = { readonly environmentId: EnvironmentId } & (
  | { readonly reading: LoginReading }
  | { readonly why: string }
);

const earlier = (a: string | null, b: string | null) =>
  a === null || (b !== null && Date.parse(b) < Date.parse(a)) ? b : a;
function newest<A extends { readonly at: string }>(a: A | null, b: A | null) {
  return a === null || (b !== null && Date.parse(b.at) > Date.parse(a.at)) ? b : a;
}

export function keepReading(
  kept: KeptReading,
  answer: ReadingAnswer,
  now: number,
  { local = false } = {},
): KeptReading {
  const old = kept.reading;
  const at = DateTime.formatIso(DateTime.makeUnsafe(now));
  const fail = (why: string): KeptReading => ({
    ...kept,
    failedSince: {
      ...kept.failedSince,
      login: kept.failedSince.login ?? { at: old ? at : kept.linkedSince, why: why.slice(0, 2000) },
    },
  });
  if ("why" in answer) return fail(answer.why);
  const next = answer.reading;
  if (next.environmentId !== answer.environmentId) return fail("another login answered");
  // The local reader can reuse its last result between polls.
  if (local && next.readAt === old?.readAt) return kept;
  if (!(Date.parse(next.readAt) > (old ? Date.parse(old.readAt) : -Infinity)))
    return fail("no newer reading");
  const failures = new Map(next.failed.map(({ source, why }) => [source, why]));
  const requests = new Map(Object.entries(kept.requests));
  const branchesFailed = (repo: string | null) =>
    repo !== null &&
    (failures.has("branches:" + repo) || failures.has("branches:" + repo.split("/").at(-1)));
  function mergePiece(piece: PieceFacts, previous?: PieceFacts): PieceFacts {
    if (previous && (branchesFailed(piece.repo) || branchesFailed(previous.repo))) return previous;
    const startedAt = earlier(previous?.startedAt ?? null, piece.startedAt);
    const lastRun = previous?.ranAt ?? null;
    const ranAt =
      lastRun && (!piece.ranAt || Date.parse(lastRun) > Date.parse(piece.ranAt))
        ? lastRun
        : piece.ranAt;
    let recorded = newest(piece.recorded, previous?.recorded ?? null);
    const request = failures.has("pull-requests") ? (previous?.request ?? null) : piece.request;
    if (request && !failures.has("pull-requests")) {
      const { url, state, checks, head, syncedAt } = request;
      const last = kept.requests[url];
      const changes = last
        ? [
            ...(state === last.state ? [] : ["state"]),
            ...(checks === last.checks ? [] : ["checks"]),
            ...(head === last.head ? [] : ["head"]),
          ]
        : [];
      if (Date.parse(syncedAt) <= Date.parse(next.readAt)) {
        if (changes.length)
          recorded = newest(recorded, {
            at: syncedAt,
            what: "pull request " + changes.join(", ") + " changed",
          });
        requests.set(url, {
          state,
          checks,
          head,
          changedAt: changes.length || !last ? syncedAt : last.changedAt,
        });
      }
    }
    let finished = piece.finished?.reason === "merged" ? null : piece.finished;
    for (const merge of [previous?.finished, piece.finished]) {
      if (merge?.reason !== "merged" || (ranAt && Date.parse(merge.at) < Date.parse(ranAt)))
        continue;
      if (finished?.reason !== "merged" || Date.parse(merge.at) < Date.parse(finished.at))
        finished = merge;
    }
    const marks = { ...piece.marks };
    if (finished?.reason === "merged") {
      marks.merged = { ...marks.merged, state: "yes", at: finished.at };
      if (previous && (failures.has("releases") || piece.finished?.reason !== "merged"))
        marks.released = previous.marks.released;
    } else if (piece.finished?.reason === "merged") {
      marks.merged = { state: "no" };
      marks.released = { state: "cannot-tell", detail: "not merged" };
    }
    return { ...piece, request, startedAt, ranAt, recorded, finished, marks };
  }

  const initiatives: WorkInitiative[] = [];
  const before = new Map(old?.initiatives.map((i) => [i.slug, i]));
  const closed = new Set(next.closedEarlier.map((i) => i.slug));
  if (failures.has("initiatives")) {
    initiatives.push(...before.values());
    for (const [source, value] of Object.entries(kept.failedSince)) {
      if (/^(initiative|branches|pause):/u.test(source) && !failures.has(source))
        failures.set(source, value.why);
    }
  } else {
    for (const current of next.initiatives) {
      const { slug, pieces } = current;
      const previous = before.get(slug);
      before.delete(slug);
      if (closed.has(slug)) continue;
      const source = "initiative:" + slug;
      const parts = new Set(pieces.map((p) => p.part));
      if (
        !current.closed &&
        !previous?.closed &&
        previous?.pieces.some((p) => !parts.has(p.part)) &&
        !failures.has(source)
      )
        failures.set(source, "a piece disappeared before the initiative closed");
      if (failures.has(source)) {
        if (previous) initiatives.push(previous);
        continue;
      }
      const prior = new Map(previous?.pieces.map((p) => [p.part, p]));
      initiatives.push({ ...current, pieces: pieces.map((p) => mergePiece(p, prior.get(p.part))) });
    }
    for (const [slug, previous] of before) {
      if (closed.has(slug) || previous.closed) continue;
      const source = "initiative:" + slug;
      if (!failures.has(source))
        failures.set(source, "the initiative disappeared before it closed");
      initiatives.push(previous);
    }
  }
  const failedSince = Object.fromEntries(
    [...failures].map(([source, why]) => [
      source,
      Object.hasOwn(kept.failedSince, source) ? kept.failedSince[source]! : { at, why },
    ]),
  );
  const useOld = (source: string) => old !== null && failures.has(source);
  return {
    linkedSince: kept.linkedSince,
    receivedAt: at,
    requests: Object.fromEntries(requests),
    failedSince,
    reading: {
      ...next,
      initiatives,
      closedEarlier: useOld("initiatives") ? old!.closedEarlier : next.closedEarlier,
      chats: useOld("chats") ? old!.chats : next.chats,
      calls: useOld("calls") ? old!.calls : next.calls,
      waits: useOld("waits") ? old!.waits : next.waits,
      ready: useOld("ready") ? old!.ready : next.ready,
      readyLostBefore: useOld("ready") ? old!.readyLostBefore : next.readyLostBefore,
      leftOut: {
        chats: useOld("chats") ? old!.leftOut.chats : next.leftOut.chats,
        calls: useOld("calls") ? old!.leftOut.calls : next.leftOut.calls,
        ready: useOld("ready") ? old!.leftOut.ready : next.leftOut.ready,
      },
    },
  };
}
