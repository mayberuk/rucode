import type { IsoDateTime } from "@t3tools/contracts/baseSchemas";
import { ChiefError } from "@t3tools/contracts/chief";
import type {
  ChiefTrackResult,
  Decision,
  PersonMessage,
  PieceRef,
  PromiseEntry,
  PromiseLink,
} from "@t3tools/contracts/promises";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";
import * as SecureRandom from "effect/crypto/SecureRandom";

import * as Store from "../persistence/CoordinatorStore.ts";

type Ask = Omit<PromiseEntry["asks"][number], "n" | "remove"> & { readonly remove?: boolean };
type Target = { readonly entryId: string } | { readonly piece: PieceRef };
type Stored = Store.CoordinatorRecord<"promise">;

export class PromiseEntries extends Context.Service<
  PromiseEntries,
  {
    readonly add: (
      messages: ReadonlyArray<PersonMessage>,
      name: string,
      asks: ReadonlyArray<Ask>,
      links?: ReadonlyArray<PromiseLink>,
    ) => Effect.Effect<ChiefTrackResult, ChiefError>;
    readonly link: (
      entryId: string,
      links: ReadonlyArray<PromiseLink>,
      replaces?: PromiseLink,
    ) => Effect.Effect<ChiefTrackResult, ChiefError>;
    readonly decide: (
      messages: ReadonlyArray<PersonMessage>,
      target: Target,
      what: Decision["what"],
      ask?: number,
      until?: IsoDateTime,
    ) => Effect.Effect<ChiefTrackResult, ChiefError>;
    readonly undo: (
      messages: ReadonlyArray<PersonMessage>,
      decisionId: string,
      entryId?: string,
    ) => Effect.Effect<ChiefTrackResult, ChiefError>;
    readonly open: Effect.Effect<ReadonlyArray<PromiseEntry>, ChiefError>;
    readonly all: (
      query?: string,
      page?: number,
    ) => Effect.Effect<ReadonlyArray<PromiseEntry>, ChiefError>;
    readonly get: (entryId: string) => Effect.Effect<PromiseEntry | null, ChiefError>;
    readonly standing: Effect.Effect<ReadonlyArray<Decision>, ChiefError>;
  }
>()("t3/promises/PromiseEntries") {}

const invalid = (detail: string) => new ChiefError({ reason: "invalid-promise", detail });
const storeFailed = () =>
  new ChiefError({ reason: "store-failed", detail: "Could not access the promises." });
const ownActRequired = "Only the person's own message or button can decide this.";
const pageSize = 50;
const now = DateTime.now.pipe(Effect.map(DateTime.formatIso));

const sameLink = (a: PromiseLink, b: PromiseLink) =>
  a.kind === b.kind && a.id === b.id && a.environmentId === b.environmentId && a.ask === b.ask;
const sameMessage = (a: PersonMessage, b: PersonMessage) =>
  a.threadId === b.threadId && a.messageId === b.messageId;

export function liveLink(link: PromiseLink, links: ReadonlyArray<PromiseLink> = []): PromiseLink {
  const seen = new Set<string>();
  let current = link;
  while (true) {
    const { replacedBy, ...live } = current;
    const key = `${live.kind}:${live.id}`;
    if (!replacedBy || seen.has(key)) return live;
    seen.add(key);
    const next = { ...live, kind: replacedBy.kind, id: replacedBy.id };
    current = links.find((candidate) => sameLink(candidate, next)) ?? next;
  }
}

const onPiece = (link: PromiseLink, piece: PieceRef) =>
  link.kind === "piece" &&
  link.environmentId === piece.environmentId &&
  link.id === `${piece.initiative}/${piece.part}`;

const addUnique = <A>(
  existing: ReadonlyArray<A>,
  additions: ReadonlyArray<A>,
  same: (a: A, b: A) => boolean,
): ReadonlyArray<A> => {
  const all = [...existing];
  for (const item of additions) {
    if (!all.some((other) => same(other, item))) all.push(item);
  }
  return all.length === existing.length ? existing : all;
};

const activeDecisions = (entry: PromiseEntry) => entry.decisions.filter(({ undone }) => !undone);
const statusOf = (entry: PromiseEntry) => {
  const settled = activeDecisions(entry).filter(({ what }) => what === "drop" || what === "works");
  if (settled.some(({ piece, ask }) => piece === undefined && ask === undefined)) return "closed";
  if (entry.asks.length > 0) {
    return entry.asks.every(({ n }) =>
      settled.some(({ piece, ask }) => piece === undefined && ask === n),
    )
      ? "closed"
      : "open";
  }
  const first = entry.links[0];
  if (first === undefined) return "open";
  const live = liveLink(first, entry.links);
  const closed = settled.some(({ piece }) => piece !== undefined && onPiece(live, piece));
  return closed ? "closed" : "open";
};

const decisionName = (entry: PromiseEntry, decision: Pick<Decision, "ask" | "piece">) =>
  decision.piece?.part ?? entry.asks.find(({ n }) => n === decision.ask)?.text ?? entry.name;

const displayDate = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short" });
const decisionVerb = { drop: "Dropped", park: "Parked", works: "Works" } as const;

const result = (
  label: string,
  title: string,
  entryId: string,
  heard: ReadonlyArray<PersonMessage>,
) => ({
  say: `${label}: ${title.replace(/[\r\n\u2028\u2029]+/gu, " ")}`.slice(0, 2000),
  entryId,
  heard,
});

const make = Effect.gen(function* () {
  const store = yield* Store.CoordinatorStore;
  const random = yield* SecureRandom.SecureRandom;
  const exclusive = (yield* Semaphore.make(1)).withPermits(1);
  const initial = yield* store.listRecords({ kind: "promise", limit: -1 }).pipe(
    Effect.tapError((error) => Effect.logWarning("Could not read the promises.", { error })),
    Effect.mapError(storeFailed),
    Effect.result,
  );
  const rows = new Map<string, Stored>();
  const decisions = new Map<string, ReadonlyArray<Decision>>();
  const remember = (row: Stored) => {
    rows.set(row.id, row);
    const active = activeDecisions(row.body);
    if (active.length) decisions.set(row.id, active);
    else decisions.delete(row.id);
  };
  if (initial._tag === "Success") {
    for (const row of initial.success) remember({ ...row, status: statusOf(row.body) });
  }
  const available: Effect.Effect<void, ChiefError> =
    initial._tag === "Success" ? Effect.void : Effect.fail(initial.failure);
  const find = Effect.fn("PromiseEntries.find")(function* (id: string) {
    yield* available;
    const row = rows.get(id);
    if (!row) return yield* invalid("That promise is missing.");
    return row.body;
  });
  const ordered = () =>
    [...rows.values()].toSorted(
      (a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id),
    );

  const persist = Effect.fn("PromiseEntries.persist")(function* (
    body: PromiseEntry,
    at: IsoDateTime,
  ) {
    if (rows.get(body.id)?.body === body) return;
    const row = yield* store
      .inTransaction(
        Effect.gen(function* () {
          const row = {
            kind: "promise",
            id: body.id,
            status: statusOf(body),
            threadId: null,
            createdAt: body.createdAt,
            updatedAt: at,
            body,
          } satisfies Stored;
          yield* store.putRecord(row);
          return row;
        }),
      )
      .pipe(Effect.mapError(storeFailed));
    remember(row);
  }, Effect.uninterruptible);

  const add = Effect.fn("PromiseEntries.add")(function* (
    messages: ReadonlyArray<PersonMessage>,
    name: string,
    asks: ReadonlyArray<Ask>,
    links: ReadonlyArray<PromiseLink> = [],
  ) {
    if (messages.length === 0)
      return yield* invalid("Track what the person wrote in the turn they wrote it.");
    yield* available;
    const at = yield* now;
    const existing = ordered().find(
      (row) =>
        row.status === "open" &&
        row.body.name === name &&
        row.body.messages.some((message) => messages.some((other) => sameMessage(message, other))),
    )?.body;
    const base: PromiseEntry = existing ?? {
      id: yield* random.uuidV4(),
      name,
      messages: [],
      asks: [],
      links: [],
      decisions: [],
      createdAt: at,
    };
    const nextMessages = addUnique(base.messages, messages, sameMessage);
    const nextLinks = addUnique(base.links, links, sameLink);
    const nextAsks = [...base.asks];
    for (const ask of asks) {
      const remove = ask.remove ?? false;
      if (!nextAsks.some((other) => ask.text === other.text && remove === other.remove))
        nextAsks.push({ n: nextAsks.length + 1, text: ask.text, remove });
    }
    if (
      nextMessages !== base.messages ||
      nextLinks !== base.links ||
      nextAsks.length !== base.asks.length
    )
      yield* persist({ ...base, messages: nextMessages, asks: nextAsks, links: nextLinks }, at);
    return result("Tracked", base.name, base.id, messages);
  }, exclusive);

  const link = Effect.fn("PromiseEntries.link")(function* (
    entryId: string,
    links: ReadonlyArray<PromiseLink>,
    replaces?: PromiseLink,
  ) {
    const entry = yield* find(entryId);
    const at = yield* now;
    let next = addUnique(entry.links, links, sameLink);
    if (replaces !== undefined) {
      const old = entry.links.find((candidate) => sameLink(candidate, replaces));
      if (!old) return yield* invalid("The link to replace is missing.");
      const [replacement] = links;
      if (links.length !== 1 || replacement === undefined)
        return yield* invalid("Choose one replacement for the link.");
      if (
        replacement.environmentId !== old.environmentId ||
        (replacement.ask !== undefined && replacement.ask !== old.ask)
      )
        return yield* invalid("A replacement must stay on the same login and ask.");
      const successor = old.ask === undefined ? replacement : { ...replacement, ask: old.ask };
      next = addUnique(entry.links, [successor], sameLink).map((candidate) => {
        if (sameLink(candidate, successor)) {
          const { replacedBy, ...live } = candidate;
          return replacedBy === undefined ? candidate : live;
        }
        return candidate === old
          ? { ...old, replacedBy: { kind: successor.kind, id: successor.id, at } }
          : candidate;
      });
    }
    if (next !== entry.links) yield* persist({ ...entry, links: next }, at);
    return result("Linked", entry.name, entry.id, []);
  }, exclusive);

  const decide = Effect.fn("PromiseEntries.decide")(function* (
    messages: ReadonlyArray<PersonMessage>,
    target: Target,
    what: Decision["what"],
    ask?: number,
    until?: IsoDateTime,
  ) {
    if (messages.length === 0) return yield* invalid(ownActRequired);
    yield* available;
    const at = yield* now;
    let verb: string;
    if (what === "date") {
      const end = until === undefined ? NaN : Date.parse(until);
      if (!(end > Date.parse(at)))
        return yield* invalid("Choose a future time for a date decision.");
      verb = `Until ${displayDate.format(end)}`;
    } else {
      if (until !== undefined) return yield* invalid("Only a date decision has an end.");
      verb = decisionVerb[what];
    }

    let entry: PromiseEntry;
    let links: ReadonlyArray<PromiseLink> = [];
    const piece = "piece" in target ? target.piece : undefined;
    if ("entryId" in target) {
      entry = yield* find(target.entryId);
      if (ask !== undefined && !entry.asks.some(({ n }) => n === ask))
        return yield* invalid("That ask is missing.");
      const source =
        ask === undefined ? entry.links : entry.links.filter((link) => link.ask === ask);
      links = addUnique(
        [],
        source.map((link) => liveLink(link, source)),
        sameLink,
      );
    } else {
      if (ask !== undefined) return yield* invalid("A decision on a piece cannot name an ask.");
      const piece = target.piece;
      entry = ordered().find(
        (row) =>
          row.status === "open" &&
          row.body.links.some((link) => onPiece(liveLink(link, row.body.links), piece)),
      )?.body ?? {
        id: yield* random.uuidV4(),
        name: piece.part.slice(0, 60),
        messages,
        asks: [],
        links: [
          {
            environmentId: piece.environmentId,
            kind: "piece",
            id: `${piece.initiative}/${piece.part}`,
          },
        ],
        decisions: [],
        createdAt: at,
      };
    }
    const decision = {
      id: yield* random.uuidV4(),
      what,
      ...(piece === undefined ? {} : { piece }),
      ...(ask === undefined ? {} : { ask }),
      links,
      ...(until === undefined ? {} : { until }),
      messages,
      at,
    } satisfies Decision;
    yield* persist({ ...entry, decisions: [...entry.decisions, decision] }, at);
    return result(verb, decisionName(entry, decision), entry.id, messages);
  }, exclusive);

  const undo = Effect.fn("PromiseEntries.undo")(function* (
    messages: ReadonlyArray<PersonMessage>,
    decisionId: string,
    entryId?: string,
  ) {
    if (messages.length === 0) return yield* invalid(ownActRequired);
    yield* available;
    const entry =
      entryId === undefined
        ? [...rows.values()].find(({ body }) => body.decisions.some(({ id }) => id === decisionId))
            ?.body
        : yield* find(entryId);
    const decision = entry?.decisions.find(({ id }) => id === decisionId);
    if (!entry || !decision) return yield* invalid("That decision is missing.");
    if (decision.undone) return yield* invalid("That decision has already been undone.");
    const at = yield* now;
    yield* persist(
      {
        ...entry,
        decisions: entry.decisions.map((item) =>
          item === decision ? { ...item, undone: { at, messages } } : item,
        ),
      },
      at,
    );
    return result("Undone", decisionName(entry, decision), entry.id, messages);
  }, exclusive);

  return PromiseEntries.of({
    add,
    link,
    decide,
    undo,
    open: available.pipe(
      Effect.map(() =>
        ordered()
          .filter(({ status }) => status === "open")
          .map(({ body }) => body),
      ),
    ),
    all: Effect.fn("PromiseEntries.all")(function* (query = "", page = 1) {
      yield* available;
      const search = query.trim().toLowerCase();
      const start = (page - 1) * pageSize;
      return ordered()
        .map(({ body }) => body)
        .filter((entry) => entry.name.toLowerCase().includes(search))
        .slice(start, start + pageSize);
    }),
    get: Effect.fn("PromiseEntries.get")((entryId: string) =>
      available.pipe(Effect.map(() => rows.get(entryId)?.body ?? null)),
    ),
    standing: available.pipe(Effect.map(() => [...decisions.values()].flat())),
  });
});

export const layer = Layer.effect(PromiseEntries, make);
