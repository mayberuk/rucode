import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  ChiefTrackResult,
  type Decision,
  type PieceRef,
  type PromiseLink,
} from "@t3tools/contracts/promises";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, expect, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import * as Store from "../persistence/CoordinatorStore.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as Entries from "./PromiseEntries.ts";

const at = "2026-12-29T12:00:00.000Z";
const later = "2026-12-29T13:00:00.000Z";
const future = DateTime.formatIso(
  DateTime.makeZonedUnsafe(
    { year: 2027, month: 1, day: 4, hour: 12 },
    { timeZone: DateTime.zoneMakeLocal(), adjustForTimeZone: true },
  ),
);
const decodeTrackResult = Schema.decodeEffect(ChiefTrackResult);
const name = "Two logins";
const threadId = ThreadId.make("chief");
const person = {
  threadId,
  messageId: MessageId.make("person"),
  text: "  Keep the work on both logins.\n\n" + "Here is the full context. ".repeat(200),
  at,
};
const button = {
  threadId,
  messageId: MessageId.make("chief-tell:chief:chief-answer:layout"),
  text: "Answered by person · Park Layout",
  at,
};
const followedUp = { threadId, messageId: MessageId.make("undo"), text: "Undo that.", at: later };
const askOne = { text: "Keep the layout", remove: false };
const askTwo = { text: "Remove the old page", remove: true };
const environmentId = EnvironmentId.make("desk");
const layout = { environmentId, kind: "piece", id: "desk/layout", ask: 1 } as const;
const page = { environmentId, kind: "piece", id: "desk/page", ask: 1 } as const;
const oldPage = { environmentId, kind: "piece", id: "desk/old-page", ask: 2 } as const;
const layoutPiece = { environmentId, initiative: "desk", part: "layout" } satisfies PieceRef;
const pr = (n: number) =>
  ({
    environmentId,
    kind: "pull-request",
    id: `https://example.test/pull/${n}`,
    ask: 1,
  }) as const;

const store = Store.layer.pipe(Layer.provide(Sqlite.layerMemory));
const deps = Layer.merge(store, NodeCrypto.layer);
const layer = Entries.layer.pipe(Layer.provideMerge(deps));
const withFile = (file: string) =>
  Entries.layer.pipe(
    Layer.provideMerge(
      Layer.merge(
        NodeCrypto.layer,
        Store.layer.pipe(
          Layer.provide(
            Layer.effectDiscard(runMigrations()).pipe(
              Layer.provideMerge(NodeSqliteClient.layer({ filename: file })),
            ),
          ),
        ),
      ),
    ),
  );

const status = Effect.fn("test.promiseStatus")(function* (id: string) {
  const records = yield* Store.CoordinatorStore;
  const row = Option.getOrThrow(yield* records.getRecord("promise", id));
  return row.status;
});

it.effect("his message is stored whole", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse(at));
    const entries = yield* Entries.PromiseEntries;
    const first = yield* entries.add([person], name, [askOne], [layout]);
    expect(first).toEqual({ say: "Tracked: Two logins", entryId: first.entryId, heard: [person] });
    expect(first.entryId).toMatch(/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/u);
    const second = yield* entries.add([person, button], name, [askOne, askTwo], [layout, oldPage]);
    expect(second).toEqual({
      say: "Tracked: Two logins",
      entryId: first.entryId,
      heard: [person, button],
    });
    const expected = {
      id: first.entryId,
      name,
      messages: [person, button],
      asks: [
        { n: 1, ...askOne },
        { n: 2, ...askTwo },
      ],
      links: [layout, oldPage],
      decisions: [],
      createdAt: at,
    };
    expect(yield* entries.get(first.entryId)).toEqual(expected);
    expect(yield* entries.open).toEqual([expected]);
    expect(yield* entries.all("TWO LOGINS", 1)).toEqual([expected]);
    expect(yield* entries.all("two logins", 2)).toEqual([]);
    expect(yield* entries.all("unrelated", 1)).toEqual([]);
    expect(yield* entries.get("missing")).toBeNull();
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "keeps separate entries when a message or name differs or the existing entry is closed",
  () =>
    Effect.gen(function* () {
      const entries = yield* Entries.PromiseEntries;
      const first = yield* entries.add([person], name, [askOne], []);
      const otherMessage = yield* entries.add(
        [{ ...person, threadId: ThreadId.make("other") }],
        name,
        [askOne],
        [],
      );
      const otherName = yield* entries.add([person], "Other work", [askOne], []);
      yield* entries.decide([button], { entryId: first.entryId }, "drop");
      const afterClose = yield* entries.add([person], name, [askOne], []);
      expect(
        new Set([first.entryId, otherMessage.entryId, otherName.entryId, afterClose.entryId]).size,
      ).toBe(4);
      expect((yield* entries.open).map(({ id }) => id).sort()).toEqual(
        [otherMessage.entryId, otherName.entryId, afterClose.entryId].sort(),
      );
      expect(yield* status(first.entryId)).toBe("closed");
    }).pipe(Effect.provide(layer)),
);

it.effect("keeps concurrent additions under the same message and name in one entry", () =>
  Effect.gen(function* () {
    const entries = yield* Entries.PromiseEntries;
    const [one, two] = yield* Effect.all(
      [
        entries.add([person], name, [askOne], [layout]),
        entries.add([person], name, [askTwo], [oldPage]),
      ],
      { concurrency: "unbounded" },
    );
    expect(two.entryId).toBe(one.entryId);
    const open = yield* entries.open;
    expect(open.map(({ id }) => id)).toEqual([one.entryId]);
    const [entry] = open;
    assert.isDefined(entry);
    expect(entry.asks.map(({ n }) => n)).toEqual([1, 2]);
    expect(
      entry.asks
        .map(({ text, remove }) => ({ text, remove }))
        .toSorted((a, b) => a.text.localeCompare(b.text)),
    ).toEqual([askOne, askTwo]);
    expect(entry.links.toSorted((a, b) => a.id.localeCompare(b.id))).toEqual([layout, oldPage]);
  }).pipe(Effect.provide(layer)),
);

it.effect("adds links without a person message and keeps the original decision links", () =>
  Effect.gen(function* () {
    const entries = yield* Entries.PromiseEntries;
    const { entryId } = yield* entries.add([person], name, [askOne], [layout]);
    yield* entries.decide([button], { entryId }, "drop");
    expect(yield* entries.link(entryId, [page, layout])).toEqual({
      say: "Linked: Two logins",
      entryId,
      heard: [],
    });
    expect((yield* entries.get(entryId))?.links).toEqual([layout, page]);
    expect((yield* entries.standing).map(({ links }) => links)).toEqual([[layout]]);
    expect(yield* status(entryId)).toBe("closed");
  }).pipe(Effect.provide(layer)),
);

it.effect("a link follows two replacements to the live one", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse(at));
    const entries = yield* Entries.PromiseEntries;
    const { entryId } = yield* entries.add([person], name, [askOne, askTwo], [pr(1), oldPage]);
    expect(yield* entries.link(entryId, [pr(2)], pr(1))).toEqual({
      say: "Linked: Two logins",
      entryId,
      heard: [],
    });
    yield* entries.link(entryId, [pr(3)], pr(2));
    const links: PromiseLink[] = [
      { ...pr(1), replacedBy: { kind: "pull-request", id: pr(2).id, at } },
      oldPage,
      { ...pr(2), replacedBy: { kind: "pull-request", id: pr(3).id, at } },
      pr(3),
    ];
    expect((yield* entries.get(entryId))?.links).toEqual(links);
    expect(Entries.liveLink(links[0]!)).toEqual(pr(2));
    expect(Entries.liveLink(links[0]!, links)).toEqual(pr(3));
    const drop = yield* entries.decide([person], { entryId }, "drop", 1);
    expect(drop).toEqual({ say: "Dropped: Keep the layout", entryId, heard: [person] });
    expect((yield* entries.standing).map(({ links }) => links)).toEqual([[pr(3)]]);
    yield* entries.link(entryId, [pr(1)], pr(3));
    const replaced = (yield* entries.get(entryId))?.links;
    assert.isDefined(replaced);
    expect(Entries.liveLink(replaced[0]!, replaced)).toEqual(pr(1));
    expect(Entries.liveLink(replaced[2]!, replaced)).toEqual(pr(1));
    yield* entries.decide([person], { entryId }, "works", 1);
    expect((yield* entries.standing).map(({ links }) => links)).toEqual([[pr(3)], [pr(1)]]);
  }).pipe(Effect.provide(layer)),
);

it.effect("a decision on a piece keeps that piece through new links and a restart", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-promise-entries-" });
    const file = path.join(directory, "promises.sqlite");
    yield* TestClock.setTime(Date.parse(at));
    const { entryId, parked } = yield* Effect.gen(function* () {
      const entries = yield* Entries.PromiseEntries;
      const { entryId } = yield* entries.add([person], name, [askOne], [layout, page]);
      const result = yield* entries.decide([button], { piece: layoutPiece }, "park");
      expect(result).toEqual({ say: "Parked: layout", entryId, heard: [button] });
      const [parked] = yield* entries.standing;
      assert.isDefined(parked);
      expect(parked).toEqual({
        id: parked.id,
        what: "park",
        piece: layoutPiece,
        links: [],
        messages: [button],
        at,
      });
      yield* entries.link(entryId, [{ ...layout, id: "desk/new-layout" }], layout);
      expect(yield* status(entryId)).toBe("open");
      return { entryId, parked };
    }).pipe(Effect.provide(withFile(file)));

    yield* TestClock.setTime(Date.parse(later));
    yield* Effect.gen(function* () {
      const entries = yield* Entries.PromiseEntries;
      expect(yield* entries.standing).toEqual([parked]);
      expect(yield* entries.undo([followedUp], parked.id)).toEqual({
        say: "Undone: layout",
        entryId,
        heard: [followedUp],
      });
      expect((yield* entries.get(entryId))?.decisions).toEqual([
        { ...parked, undone: { at: later, messages: [followedUp] } },
      ]);
      expect(yield* entries.standing).toEqual([]);
      expect(yield* entries.decide([followedUp], { entryId }, "works", 1)).toEqual({
        say: "Works: Keep the layout",
        entryId,
        heard: [followedUp],
      });
      expect((yield* entries.standing).map(({ links }) => links)).toEqual([
        [{ ...layout, id: "desk/new-layout" }, page],
      ]);
      expect(yield* status(entryId)).toBe("closed");
    }).pipe(Effect.provide(withFile(file)));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("an entry stays open until every ask is settled by him", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse(at));
    const entries = yield* Entries.PromiseEntries;
    const { entryId } = yield* entries.add(
      [person],
      name,
      [askOne, askTwo],
      [layout, page, oldPage],
    );
    yield* entries.decide([button], { piece: layoutPiece }, "works");
    yield* entries.decide([person], { entryId }, "drop", 2);
    expect(yield* status(entryId)).toBe("open");
    yield* entries.decide([button], { entryId }, "works", 1);
    const decisions = yield* entries.standing;
    expect(
      decisions.map(({ what, ask, piece, links, messages }) => ({
        what,
        ask,
        piece,
        links,
        messages,
      })),
    ).toEqual([
      { what: "works", piece: layoutPiece, links: [], messages: [button] },
      { what: "drop", ask: 2, links: [oldPage], messages: [person] },
      { what: "works", ask: 1, links: [layout, page], messages: [button] },
    ]);
    expect(yield* entries.open).toEqual([]);
    expect(yield* status(entryId)).toBe("closed");
    expect((yield* entries.all()).map(({ id }) => id)).toEqual([entryId]);
    const works = decisions[2]!;
    yield* TestClock.setTime(Date.parse(later));
    expect(yield* entries.undo([followedUp], works.id)).toEqual({
      say: "Undone: Keep the layout",
      entryId,
      heard: [followedUp],
    });
    expect(yield* status(entryId)).toBe("open");
    expect(yield* entries.standing).toEqual(decisions.slice(0, 2));
    expect((yield* entries.get(entryId))?.decisions).toEqual([
      ...decisions.slice(0, 2),
      { ...works, undone: { at: later, messages: [followedUp] } },
    ]);
    yield* entries.decide([person], { entryId }, "drop");
    expect(yield* status(entryId)).toBe("closed");
    expect((yield* entries.standing).at(-1)?.links).toEqual([layout, page, oldPage]);
  }).pipe(Effect.provide(layer)),
);

it.effect("puts a piece decision in the newest open entry with the exact piece", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse(at));
    const entries = yield* Entries.PromiseEntries;
    yield* entries.add([person], "Older", [askOne], [layout]);
    yield* TestClock.adjust("1 second");
    const { entryId } = yield* entries.add([person], "Newest open", [askOne], [layout]);
    yield* TestClock.adjust("1 second");
    const closed = yield* entries.add([person], "Newest closed", [askOne], [layout]);
    yield* entries.decide([button], { entryId: closed.entryId }, "drop");
    yield* TestClock.adjust("1 second");
    yield* entries.add(
      [person],
      "Different login",
      [askOne],
      [{ ...layout, environmentId: EnvironmentId.make("work") }],
    );
    expect(yield* entries.decide([button], { piece: layoutPiece }, "park")).toEqual({
      say: "Parked: layout",
      entryId,
      heard: [button],
    });
  }).pipe(Effect.provide(layer)),
);

it.effect("a decision holds after its entry closed", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse(at));
    const entries = yield* Entries.PromiseEntries;
    const recorded = yield* entries.decide([button], { piece: layoutPiece }, "park");
    expect(recorded).toEqual({ say: "Parked: layout", entryId: recorded.entryId, heard: [button] });
    expect(yield* status(recorded.entryId)).toBe("open");
    const dropped = yield* entries.decide([person], { piece: layoutPiece }, "drop");
    expect(dropped).toEqual({ say: "Dropped: layout", entryId: recorded.entryId, heard: [person] });
    expect(yield* status(recorded.entryId)).toBe("closed");
    const [park, drop] = yield* entries.standing;
    assert.isDefined(park);
    assert.isDefined(drop);
    expect(yield* entries.get(recorded.entryId)).toEqual({
      id: recorded.entryId,
      name: "layout",
      asks: [],
      messages: [button],
      links: [{ environmentId, kind: "piece", id: "desk/layout" }],
      decisions: [
        { id: park.id, what: "park", piece: layoutPiece, links: [], messages: [button], at },
        { id: drop.id, what: "drop", piece: layoutPiece, links: [], messages: [person], at },
      ],
      createdAt: at,
    });
    yield* TestClock.setTime(Date.parse(later));
    yield* entries.undo([followedUp], drop.id);
    expect(yield* status(recorded.entryId)).toBe("open");
  }).pipe(Effect.provide(layer)),
);

it.effect("a decision on the replacement piece closes its askless entry", () =>
  Effect.gen(function* () {
    const entries = yield* Entries.PromiseEntries;
    const { entryId } = yield* entries.decide([button], { piece: layoutPiece }, "park");
    const original = { environmentId, kind: "piece", id: layout.id } as const;
    const replacement = { ...original, id: page.id };
    yield* entries.link(entryId, [replacement], original);
    const result = yield* entries.decide(
      [person],
      { piece: { ...layoutPiece, part: "page" } },
      "drop",
    );
    expect(result).toEqual({ say: "Dropped: page", entryId, heard: [person] });
    expect(yield* status(entryId)).toBe("closed");
    expect(yield* entries.open).toEqual([]);
  }).pipe(Effect.provide(layer)),
);

it.effect.each(["drop", "works"] as const)(
  "a whole-entry %s closes an entry without asks",
  (what) =>
    Effect.gen(function* () {
      const entries = yield* Entries.PromiseEntries;
      const { entryId } = yield* entries.decide([button], { piece: layoutPiece }, "park");
      yield* entries.decide([person], { entryId }, what);
      expect(yield* status(entryId)).toBe("closed");
      expect(yield* entries.open).toEqual([]);

      const records = yield* Store.CoordinatorStore;
      const saved = Option.getOrThrow(yield* records.getRecord("promise", entryId));
      yield* records.putRecord({ ...saved, status: "open" });
      const reopened = yield* Effect.gen(function* () {
        const loaded = yield* Entries.PromiseEntries;
        return yield* loaded.open;
      }).pipe(Effect.provide(Entries.layer));
      expect(reopened).toEqual([]);

      const settled = (yield* entries.get(entryId))?.decisions.at(-1);
      assert.isDefined(settled);
      yield* entries.undo([followedUp], settled.id);
      expect(yield* status(entryId)).toBe("open");
    }).pipe(Effect.provide(layer)),
);

it.effect("an undone decision leaves the entry as it was", () =>
  Effect.gen(function* () {
    const entries = yield* Entries.PromiseEntries;
    const { entryId } = yield* entries.add([person], name, [askOne], [layout]);
    const before = yield* entries.get(entryId);
    const dropped = yield* entries.decide([button], { entryId }, "drop", 1);
    expect(dropped).toEqual({ say: "Dropped: Keep the layout", entryId, heard: [button] });
    expect(yield* status(entryId)).toBe("closed");
    const [decision] = yield* entries.standing;
    assert.isDefined(decision);
    expect(yield* entries.undo([followedUp], decision.id)).toEqual({
      say: "Undone: Keep the layout",
      entryId,
      heard: [followedUp],
    });
    expect(yield* entries.open).toEqual([
      {
        ...before,
        decisions: [{ ...decision, undone: expect.objectContaining({ messages: [followedUp] }) }],
      },
    ]);
    expect(yield* entries.standing).toEqual([]);
  }).pipe(Effect.provide(layer)),
);

it.effect("stores a future date with the full ask text and says the date", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse(at));
    const entries = yield* Entries.PromiseEntries;
    const { entryId } = yield* entries.add([person], name, [askOne], [layout]);
    expect(yield* entries.decide([person], { entryId }, "date", 1, future)).toEqual({
      say: "Until 4 Jan: Keep the layout",
      entryId,
      heard: [person],
    });
    const [decision] = yield* entries.standing;
    assert.isDefined(decision);
    expect(decision).toEqual({
      id: decision.id,
      what: "date",
      ask: 1,
      links: [layout],
      until: future,
      messages: [person],
      at,
    });
    expect(yield* status(entryId)).toBe("open");
  }).pipe(Effect.provide(layer)),
);

it.effect("makes a valid one-line result without shortening stored ask text", () =>
  Effect.gen(function* () {
    const entries = yield* Entries.PromiseEntries;
    const text = "Keep both:\n" + "x".repeat(1970) + "\nThen follow up.";
    const { entryId } = yield* entries.add([person], "Two\nlogins", [{ text, remove: false }], []);
    const result = yield* entries.decide([person], { entryId }, "date", 1, future);
    expect(yield* decodeTrackResult(result)).toEqual(result);
    expect((yield* entries.get(entryId))?.asks).toEqual([{ n: 1, text, remove: false }]);
  }).pipe(Effect.provide(layer)),
);

it.effect.each([undefined, at, "2026-12-28T12:00:00.000Z", "not a date"])(
  "refuses a date without a future end (%s) before creating a piece entry",
  (end) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(at));
      const entries = yield* Entries.PromiseEntries;
      expect(
        (yield* entries
          .decide([person], { piece: layoutPiece }, "date", undefined, end)
          .pipe(Effect.flip)).detail,
      ).toBe("Choose a future time for a date decision.");
      expect(yield* entries.all()).toEqual([]);
    }).pipe(Effect.provide(layer)),
);

it.effect("refuses to track a turn with no person message", () =>
  Effect.gen(function* () {
    const entries = yield* Entries.PromiseEntries;
    expect((yield* entries.add([], name, [askOne], []).pipe(Effect.flip)).detail).toBe(
      "Track what the person wrote in the turn they wrote it.",
    );
    expect(yield* entries.all()).toEqual([]);
  }).pipe(Effect.provide(layer)),
);

it.effect.each([
  ["refuses to decide without a person's own act and changes nothing", "decide"],
  ["only a turn he caused undoes a decision", "undo"],
] as const)("%s", ([, operation]) =>
  Effect.gen(function* () {
    const entries = yield* Entries.PromiseEntries;
    const { entryId } = yield* entries.add([person], name, [askOne], [layout]);
    yield* entries.decide([button], { entryId }, "park", 1);
    const before = yield* entries.get(entryId);
    assert.isNotNull(before);
    const call =
      operation === "decide"
        ? entries.decide([], { piece: { ...layoutPiece, part: "new" } }, "drop")
        : entries.undo([], before.decisions[0]!.id);
    expect((yield* call.pipe(Effect.flip)).detail).toBe(
      "Only the person's own message or button can decide this.",
    );
    expect(yield* entries.all()).toEqual([before]);
    expect(yield* status(entryId)).toBe("open");
    expect(yield* entries.standing).toEqual(before.decisions);
    if (operation === "undo") {
      yield* entries.undo([followedUp], before.decisions[0]!.id);
      expect(yield* entries.standing).toEqual([]);
    }
  }).pipe(Effect.provide(layer)),
);

it.effect.each([
  [
    "missing entry",
    "That promise is missing.",
    (e: Entries.PromiseEntries["Service"]) => e.decide([person], { entryId: "missing" }, "drop"),
  ],
  [
    "missing ask",
    "That ask is missing.",
    (e: Entries.PromiseEntries["Service"], id: string) =>
      e.decide([person], { entryId: id }, "works", 2),
  ],
  [
    "missing decision",
    "That decision is missing.",
    (e: Entries.PromiseEntries["Service"]) => e.undo([person], "missing"),
  ],
  [
    "missing link",
    "The link to replace is missing.",
    (e: Entries.PromiseEntries["Service"], id: string) => e.link(id, [pr(2)], pr(1)),
  ],
  [
    "missing link entry",
    "That promise is missing.",
    (e: Entries.PromiseEntries["Service"]) => e.link("missing", [pr(2)]),
  ],
  [
    "ambiguous replacement",
    "Choose one replacement for the link.",
    (e: Entries.PromiseEntries["Service"], id: string) => e.link(id, [pr(2), pr(3)], layout),
  ],
  [
    "replacement from another login",
    "A replacement must stay on the same login and ask.",
    (e: Entries.PromiseEntries["Service"], id: string) =>
      e.link(id, [{ ...pr(2), environmentId: EnvironmentId.make("work") }], layout),
  ],
  [
    "replacement for another ask",
    "A replacement must stay on the same login and ask.",
    (e: Entries.PromiseEntries["Service"], id: string) =>
      e.link(id, [{ ...pr(2), ask: 2 }], layout),
  ],
  [
    "until on a drop",
    "Only a date decision has an end.",
    (e: Entries.PromiseEntries["Service"], id: string) =>
      e.decide([person], { entryId: id }, "drop", undefined, future),
  ],
  [
    "ask on a piece decision",
    "A decision on a piece cannot name an ask.",
    (e: Entries.PromiseEntries["Service"]) => e.decide([person], { piece: layoutPiece }, "park", 1),
  ],
  [
    "invalid record",
    "Could not access the promises.",
    (e: Entries.PromiseEntries["Service"], id: string) => e.link(id, [{ ...layout, id: "" }]),
  ],
] as const)("refuses %s without rewriting the stored entry", ([, detail, call]) =>
  Effect.gen(function* () {
    const entries = yield* Entries.PromiseEntries;
    const { entryId } = yield* entries.add([person], name, [askOne], [layout]);
    const before = yield* entries.get(entryId);
    expect((yield* call(entries, entryId).pipe(Effect.flip)).detail).toBe(detail);
    expect(yield* entries.all()).toEqual([before]);
    expect(
      (yield* (yield* Store.CoordinatorStore).getRecord("promise", entryId)).pipe(
        Option.map(({ body }) => body),
      ),
    ).toEqual(Option.some(before));
  }).pipe(Effect.provide(layer)),
);

it.effect("refuses a second undo without changing who undid the decision", () =>
  Effect.gen(function* () {
    const entries = yield* Entries.PromiseEntries;
    const { entryId } = yield* entries.add([person], name, [askOne], []);
    yield* entries.decide([button], { entryId }, "drop");
    const [decision] = yield* entries.standing;
    assert.isDefined(decision);
    yield* entries.undo([person], decision.id, entryId);
    const before = yield* entries.get(entryId);
    expect((yield* entries.undo([followedUp], decision.id).pipe(Effect.flip)).detail).toBe(
      "That decision has already been undone.",
    );
    expect(yield* entries.get(entryId)).toEqual(before);
  }).pipe(Effect.provide(layer)),
);

it.effect("reads all standing decisions once and does no store reads in an idle minute", () =>
  Effect.gen(function* () {
    const records = yield* Store.CoordinatorStore;
    const decision = {
      id: "prior-decision",
      what: "drop",
      links: [layout],
      messages: [button],
      at,
    } satisfies Decision;
    yield* records.putRecord({
      kind: "promise",
      id: "prior",
      status: "closed",
      threadId: null,
      createdAt: at,
      updatedAt: at,
      body: {
        id: "prior",
        name,
        asks: [{ n: 1, ...askOne }],
        messages: [person],
        links: [layout],
        decisions: [decision],
        createdAt: at,
      },
    });
    const reads: unknown[] = [];
    const observed: Store.CoordinatorStore["Service"] = {
      ...records,
      listRecords: (input) => {
        reads.push(input);
        return records.listRecords(input);
      },
      getRecord: (kind, id) => {
        reads.push({ kind, id });
        return records.getRecord(kind, id);
      },
    };
    yield* Effect.gen(function* () {
      const entries = yield* Entries.PromiseEntries;
      expect(yield* entries.standing).toEqual([decision]);
      yield* TestClock.adjust("1 minute");
      expect(yield* entries.standing).toEqual([decision]);
      yield* entries.undo([followedUp], decision.id);
      expect(yield* entries.standing).toEqual([]);
      expect(reads).toEqual([{ kind: "promise", limit: -1 }]);
    }).pipe(
      Effect.provide(
        Entries.layer.pipe(
          Layer.provide(
            Layer.merge(NodeCrypto.layer, Layer.succeed(Store.CoordinatorStore, observed)),
          ),
        ),
      ),
    );
  }).pipe(Effect.provide(store)),
);
