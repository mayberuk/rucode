import * as Schema from "effect/Schema";
import { expect, it } from "vite-plus/test";

import { EnvironmentId } from "../baseSchemas.ts";
import {
  ChiefListParameters,
  ChiefListResult,
  ChiefTrackParameters,
  ChiefTrackResult,
  ChiefWorkReadingResult,
  Decision,
  ListEvent,
  PieceWaitParameters,
  PieceWaitResult,
  PieceWaits,
  PromiseEntry,
  listRunsOn,
} from "./index.ts";

const at = "2026-12-29T16:00:00.000Z";
const earlier = "2026-12-29T15:00:00.000Z";
const later = "2026-12-29T17:00:00.000Z";
const piece = { environmentId: "desk", initiative: "billing", part: "layout" };
const link = { environmentId: "desk", kind: "piece", id: "billing/layout", ask: 1 };
const message = { threadId: "chief", messageId: "message-1", text: "x".repeat(60_000), at };

const decodeDecision = Schema.decodeUnknownSync(Decision);
const decodeList = Schema.decodeUnknownSync(ChiefListParameters);
const decodeTrack = Schema.decodeUnknownSync(ChiefTrackParameters);
const decodeWait = Schema.decodeUnknownSync(PieceWaitParameters);
const decodeWaitResult = Schema.decodeSync(PieceWaitResult);
const decodeWorkReading = Schema.decodeUnknownSync(ChiefWorkReadingResult);

it("reads the known work facts from a newer server", () => {
  const recorded = { at, what: "Gate passed" };
  const part = {
    part: "layout",
    title: "Layout",
    repo: "billing",
    repoFound: true,
    stage: 1,
    status: "building",
    dependsOn: ["design"],
    planned: true,
    agreed: { at: earlier, by: "person", text: "Keep the old layout", outOfDate: false },
    startedAt: earlier,
    recorded,
    ranAt: at,
    finished: null,
    request: {
      url: "https://example.com/pull/1",
      state: "open",
      checks: "passing",
      head: null,
      syncedAt: at,
    },
    marks: {
      built: { state: "yes", at },
      merged: { state: "no" },
      released: { state: "cannot-tell" },
    },
  };
  const initiative = {
    slug: "billing",
    title: "Billing",
    closed: false,
    lastEventAt: at,
    paused: "no",
    pieces: [part],
  };
  const reading = {
    environmentId: "desk",
    label: "Desk",
    readAt: at,
    version: "1.0.0",
    failed: [],
    initiatives: [initiative],
    closedEarlier: [{ slug: "older", at: earlier }],
    waits: [],
    chats: [
      {
        threadId: "chat",
        title: "Layout",
        working: false,
        at,
        asks: { text: "Keep it?", askedAt: at },
      },
    ],
    calls: [{ id: "call-1", threadId: null, title: "Billing", question: "Keep it?", askedAt: at }],
    ready: [
      {
        threadId: "chat",
        name: "Billing",
        reportedAt: at,
        doneAt: null,
        places: [{ place: "Desk", item: "RuCode", ok: true }],
      },
    ],
    readyLostBefore: earlier,
    leftOut: { chats: 1, calls: 0, ready: 0 },
  };
  expect(
    decodeWorkReading({
      ...reading,
      newerLoginField: true,
      initiatives: [
        { ...initiative, pieces: [{ ...part, recorded: { ...recorded, revision: "abc" } }] },
      ],
    }),
  ).toStrictEqual(reading);
});

it("keeps the oldest Chief's server, using environment id to break a tie", () => {
  const own = { environmentId: EnvironmentId.make("desk"), createdAt: at };
  const olderChief = {
    environmentId: EnvironmentId.make("work"),
    label: "Work",
    createdAt: earlier,
  };
  const youngestChief = {
    environmentId: EnvironmentId.make("alpha"),
    label: "Alpha",
    createdAt: later,
  };
  const tiedBefore = { ...youngestChief, createdAt: at };
  const tiedAfter = { ...olderChief, createdAt: at };
  expect(listRunsOn(own, { chiefs: [] })).toBeNull();
  expect(listRunsOn(own, { chiefs: [youngestChief, olderChief] })).toStrictEqual({
    environmentId: olderChief.environmentId,
    label: "Work",
  });
  expect(listRunsOn(own, { chiefs: [youngestChief, tiedAfter] })).toBeNull();
  expect(listRunsOn(own, { chiefs: [olderChief, tiedBefore] })).toStrictEqual({
    environmentId: olderChief.environmentId,
    label: "Work",
  });
  expect(listRunsOn(own, { chiefs: [tiedAfter, tiedBefore] })).toStrictEqual({
    environmentId: tiedBefore.environmentId,
    label: "Alpha",
  });
});

it("records decisions for a piece or for the links of an entry or ask", () => {
  const decision = { id: "decision-1", what: "drop", messages: [message], at };
  const onPiece = { ...decision, piece, links: [] };
  const onAsk = { ...decision, ask: 1, links: [link], undone: { at: later, messages: [message] } };
  const onEntry = { ...decision, what: "date", until: later, links: [link] };
  expect(decodeDecision(onPiece)).toStrictEqual(onPiece);
  expect(decodeDecision(onAsk)).toStrictEqual(onAsk);
  expect(decodeDecision(onEntry)).toStrictEqual(onEntry);
  expect(() => decodeDecision({ ...onPiece, ask: 1 })).toThrow();
  expect(() => decodeDecision({ ...onPiece, links: [link] })).toThrow();
  expect(() => decodeDecision({ ...onAsk, until: later })).toThrow();
});

it("accepts names through 60 characters", () => {
  const entry = {
    id: "promise-1",
    name: "x".repeat(60),
    messages: [message],
    asks: [{ n: 1, text: "Keep the layout", remove: false }],
    links: [link],
    decisions: [],
    createdAt: at,
  };
  const decode = Schema.decodeUnknownSync(PromiseEntry);
  expect(decode(entry)).toStrictEqual(entry);
  const decodeResult = Schema.decodeUnknownSync(ChiefListResult);
  const list = { text: "Billing", leftOut: 2 };
  const detail = { text: message.text, leftOut: 0, entry };
  expect(decodeResult(list)).toStrictEqual(list);
  expect(decodeResult(detail)).toStrictEqual(detail);
  expect(() => decode({ ...entry, name: "x".repeat(61) })).toThrow(/name/);
});

it("defaults to the current list and accepts the selectors for each view", () => {
  expect(decodeList({})).toStrictEqual({ view: "now" });
  for (const input of [
    { view: "now" },
    { view: "all", page: 1 },
    { view: "entry", entryId: "promise-1" },
    { view: "initiative", environmentId: "desk", initiative: "billing" },
    { view: "trial", from: earlier, to: later },
  ])
    expect(decodeList(input)).toStrictEqual(input);
  expect(() => decodeList({ page: 0 })).toThrow(/page/);
  expect(() => decodeList({ view: "latest" })).toThrow(/view/);
  expect(() => decodeList({ view: "initiative", initiative: "../billing" })).toThrow(/initiative/);
});

it("accepts one to twenty asks and keeps the complete words heard", () => {
  const add = {
    action: "add",
    name: "Billing",
    asks: [{ text: "Keep the layout", remove: true }],
    links: [link],
  };
  const full = { ...add, asks: Array.from({ length: 20 }, (_, i) => ({ text: `Ask ${i + 1}` })) };
  expect(decodeTrack(add)).toStrictEqual(add);
  expect(decodeTrack(full)).toStrictEqual(full);
  expect(() => decodeTrack({ ...add, asks: [] })).toThrow(/asks/);
  expect(() => decodeTrack({ ...full, asks: [...full.asks, { text: "One too many" }] })).toThrow(
    /asks/,
  );
  const result = { say: "Added Billing", entryId: "promise-1", heard: [message] };
  const decodeResult = Schema.decodeUnknownSync(ChiefTrackResult);
  expect(decodeResult(result)).toStrictEqual(result);
  expect(() => decodeResult({ ...result, say: "Added Billing\nSecond line" })).toThrow(/say/);
});

it("links work, decides on one target, and undoes a decision", () => {
  const onAsk = { action: "decide", entryId: "promise-1", what: "date", ask: 1, until: later };
  const onPiece = { action: "decide", piece, what: "park" };
  for (const input of [
    { action: "link", entryId: "promise-1", links: [link], replaces: link },
    onAsk,
    onPiece,
    { action: "undo", entryId: "promise-1", decisionId: "decision-1" },
  ])
    expect(decodeTrack(input)).toStrictEqual(input);
  expect(() => decodeTrack({ ...onAsk, piece })).toThrow();
  expect(() => decodeTrack({ action: "decide", what: "park" })).toThrow();
  expect(() => decodeTrack({ ...onPiece, ask: 1 })).toThrow();
  expect(() => decodeTrack({ action: "undo", entryId: "promise-1" })).toThrow(/decisionId/);
});

it("rejects an end date on non-date decisions in Chief track input", () => {
  const entry = { action: "decide", entryId: "promise-1", what: "drop", until: later };
  const onPiece = { action: "decide", piece, what: "park", until: later };

  expect(() => decodeTrack(entry)).toThrow("Only a date decision has an end.");
  expect(() => decodeTrack(onPiece)).toThrow("Only a date decision has an end.");
});

it("accepts the five wait reasons and refuses others for both input and storage", () => {
  const target = { initiative: "billing", part: "layout" };
  const set = { ...target, action: "set", until: later };
  const wait = { setAt: at, until: later, setBy: "coordinator" };
  const stored = { ...target, firstSetAt: at };
  const decodeStored = Schema.decodeUnknownSync(PieceWaits);
  for (const reason of [
    "your-answer",
    "other-person",
    "usage-limit",
    "machine-slot",
    "our-piece",
  ]) {
    const details =
      reason === "other-person"
        ? { person: "Pat", nextCheckAt: later }
        : reason === "our-piece"
          ? { need: "The approved design" }
          : {};
    expect(decodeWait({ ...set, reason, ...details })).toStrictEqual({
      ...set,
      reason,
      ...details,
    });
    const row = { ...stored, waits: [{ ...wait, reason, ...details }] };
    expect(decodeStored(row)).toStrictEqual(row);
  }
  expect(decodeWait({ ...target, action: "end" })).toStrictEqual({ ...target, action: "end" });
  expect(decodeWaitResult({ say: "Ended the wait" })).toStrictEqual({
    say: "Ended the wait",
  });
  expect(() => decodeWait({ ...set, reason: "parked" })).toThrow(/reason/);
  expect(() => decodeWait({ ...target, action: "set", reason: "your-answer" })).toThrow(/until/);
  expect(() => decodeStored({ ...stored, waits: [{ ...wait, reason: "parked" }] })).toThrow(
    /reason/,
  );
  const full = Array.from({ length: 50 }, () => ({ ...wait, reason: "machine-slot" }));
  expect(decodeStored({ ...stored, waits: full })).toStrictEqual({ ...stored, waits: full });
  expect(() => decodeStored({ ...stored, waits: [...full, full[0]] })).toThrow(/waits/);
});

it("decodes every list event and restricts a warning to first or second", () => {
  const warning = {
    key: "layout",
    piece,
    nth: 2,
    quietSince: earlier,
    dueAt: at,
    line: "Layout is still quiet.",
  };
  const decode = Schema.decodeUnknownSync(ListEvent);
  for (const input of [
    { type: "warning", at, items: [warning], to: "chief" },
    { type: "recorded", piece, at, what: "Gate passed" },
    {
      type: "outage",
      environmentId: "desk",
      source: "feed",
      startedAt: at,
      endedAt: null,
      why: "Read failed",
    },
    { type: "cut", at, shown: 15, leftOut: 1 },
  ])
    expect(decode(input)).toStrictEqual(input);
  expect(() => decode({ type: "warning", at, items: [{ ...warning, nth: 3 }] })).toThrow(/nth/);
});
