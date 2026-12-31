import { expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { LoginReading, PieceFacts, PieceWaitParameters } from "@t3tools/contracts/promises";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";

import * as CoordinatorStore from "../persistence/CoordinatorStore.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import { endWait, setWait } from "./pieceWaits.ts";
import { WorkReading } from "./WorkReading.ts";

const at = (time: string) => `2026-12-29T${time}:00.000Z`;
const now = (time: string) => TestClock.setTime(Date.parse(at(time)));
const coordinator = ThreadId.make("coordinator");
const target = { initiative: "invoices", part: "export" };
const id = '["invoices","export"]';
const piece: PieceFacts = {
  part: "export",
  title: "Invoice export",
  repo: "acme/app",
  repoFound: true,
  stage: 1,
  status: "building",
  dependsOn: [],
  planned: true,
  agreed: null,
  recorded: { at: at("09:00"), what: "plan approved" },
  ranAt: null,
  startedAt: null,
  finished: null,
  request: null,
  marks: { built: { state: "no" }, merged: { state: "no" }, released: { state: "no" } },
};

const reading: LoginReading = {
  environmentId: EnvironmentId.make("home"),
  label: "Home",
  readAt: at("18:00"),
  version: "1",
  failed: [],
  initiatives: [
    {
      slug: "invoices",
      title: "Invoices",
      closed: false,
      lastEventAt: at("09:00"),
      paused: "no",
      pieces: [piece],
    },
  ],
  closedEarlier: [],
  waits: [],
  chats: [],
  calls: [],
  ready: [],
  readyLostBefore: null,
  leftOut: { chats: 0, calls: 0, ready: 0 },
};

const storeLayer = CoordinatorStore.layer.pipe(Layer.provide(Sqlite.layerMemory));
const withReading = (value: LoginReading) =>
  Effect.provideService(WorkReading, { read: Effect.succeed(value) });
const stored = Effect.flatMap(CoordinatorStore.CoordinatorStore, (store) =>
  store.getRecord("piece-wait", id).pipe(Effect.map(Option.getOrUndefined)),
);
const end = { action: "end", ...target } as const;
const set = (
  until = "18:00",
  overrides: Partial<Extract<PieceWaitParameters, { action: "set" }>> = {},
) =>
  ({
    action: "set",
    ...target,
    reason: "our-piece",
    need: "Invoice import rows",
    until: at(until),
    ...overrides,
  }) as const;

it.effect(
  "records the named missing work and who set it, then ends it without moving the first set time",
  () =>
    Effect.gen(function* () {
      yield* now("10:00");
      expect(yield* setWait(coordinator, set())).toEqual({
        say: `Recorded a wait for invoices/export (our-piece, needs Invoice import rows) until ${at("18:00")}.`,
      });
      yield* now("11:00");
      expect(yield* endWait(end)).toEqual({ say: "Ended the wait for invoices/export." });
      expect((yield* stored)?.body).toEqual({
        ...target,
        firstSetAt: at("10:00"),
        waits: [
          {
            reason: "our-piece",
            need: "Invoice import rows",
            until: at("18:00"),
            setBy: coordinator,
            setAt: at("10:00"),
            endedAt: at("11:00"),
          },
        ],
      });
    }).pipe(withReading(reading), Effect.provide(storeLayer)),
);

it.effect("an ended wait still counts from the first wait when the reading fails", () =>
  Effect.gen(function* () {
    yield* now("10:00");
    yield* setWait(coordinator, set("20:00", { reason: "usage-limit" })).pipe(withReading(reading));
    yield* now("18:00");
    yield* endWait(end).pipe(withReading(reading));
    yield* now("18:01");
    const failed = {
      ...reading,
      failed: [{ source: "initiative:invoices", why: "ledger unreadable" }],
      initiatives: [],
    };
    const error = yield* setWait(coordinator, set("19:00")).pipe(withReading(failed), Effect.flip);
    const deadline = Date.parse(at("18:00"));
    const day = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" }).format(
      deadline,
    );
    const time = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit" }).format(
      deadline,
    );
    expect(error).toMatchObject({
      reason: "grant_refused",
      detail: `This wait can last until ${day} at ${time} at the latest, counted from the first wait since something was recorded. Could not read the work completely. The wait limit was not reset.`,
    });
    expect((yield* stored)?.body.firstSetAt).toBe(at("10:00"));
    expect((yield* stored)?.body.waits.map(({ endedAt }) => endedAt)).toEqual([at("18:00")]);
  }).pipe(Effect.provide(storeLayer)),
);

it.effect.each([
  [
    "missing work",
    { need: "merge" },
    "Name what is missing from that piece, or build ahead on its own branch.",
  ],
  [
    "the piece's own title",
    { need: "Invoice export!" },
    "Name what is missing from that piece, or build ahead on its own branch.",
  ],
  [
    "another person without a check",
    { reason: "other-person", person: "Sam" },
    "Name the person and set a next check within 24 hours.",
  ],
  [
    "another person's next check beyond 24 hours",
    { reason: "other-person", person: "Sam", nextCheckAt: "2026-12-30T10:01:00.000Z" },
    "Name the person and set a next check within 24 hours.",
  ],
  ["an invalid end time", { until: "tonight" }, "Give a valid end time for this wait."],
  ["an end in the past", { until: at("09:59") }, "Give an end time after now for this wait."],
  [
    "a piece absent from a good reading",
    { part: "missing" },
    "This login has no piece invoices/missing.",
  ],
] as const)("refuses %s without saving a wait", ([, fields, detail]) =>
  Effect.gen(function* () {
    yield* now("10:00");
    const error = yield* setWait(coordinator, set("18:00", fields)).pipe(Effect.flip);
    expect(error).toMatchObject({ reason: "grant_refused", detail });
    const store = yield* CoordinatorStore.CoordinatorStore;
    expect(yield* store.listRecords({ kind: "piece-wait", limit: -1 })).toEqual([]);
  }).pipe(withReading(reading), Effect.provide(storeLayer)),
);

it.effect("refuses to end an expired wait and keeps its record intact", () =>
  Effect.gen(function* () {
    yield* now("10:00");
    yield* setWait(coordinator, set());
    const before = yield* stored;
    yield* now("18:00");
    expect(yield* endWait(end).pipe(Effect.flip)).toMatchObject({
      reason: "grant_refused",
      detail: "There is no active wait for invoices/export.",
    });
    expect(yield* stored).toEqual(before);
  }).pipe(withReading(reading), Effect.provide(storeLayer)),
);

it.effect(
  "keeps the last 50 waits and resets the limit only after a newer fact is successfully read",
  () =>
    Effect.gen(function* () {
      yield* now("10:00");
      for (let index = 0; index < 51; index++) {
        yield* setWait(coordinator, set("17:00", { need: `Invoice import batch ${index}` })).pipe(
          withReading(reading),
        );
        yield* TestClock.adjust("1 second");
      }
      const before = (yield* stored)?.body;
      expect(before?.firstSetAt).toBe(at("10:00"));
      expect(before?.waits.map(({ need }) => need)).toEqual(
        Array.from({ length: 50 }, (_, index) => `Invoice import batch ${index + 1}`),
      );
      yield* now("11:00");
      const updated = {
        ...reading,
        initiatives: reading.initiatives.map((initiative) => ({
          ...initiative,
          pieces: [{ ...piece, recorded: { at: at("10:59"), what: "gate passed" } }],
        })),
      };
      const failed = { ...updated, failed: [{ source: "feed", why: "cannot read feed" }] };
      expect((yield* setWait(coordinator, set("17:00")).pipe(withReading(failed))).say).toBe(
        `Recorded a wait for invoices/export (our-piece, needs Invoice import rows) until ${at("17:00")}. Could not read the work completely. The wait limit was not reset.`,
      );
      expect((yield* stored)?.body.firstSetAt).toBe(at("10:00"));
      yield* setWait(coordinator, set("19:00")).pipe(withReading(updated));
      expect((yield* stored)?.body.firstSetAt).toBe(at("11:00"));
      expect((yield* stored)?.body.waits.at(-1)?.until).toBe(at("19:00"));
    }).pipe(Effect.provide(storeLayer)),
);
