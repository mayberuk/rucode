import * as RpcSchema from "effect/rpc/RpcSchema";
import * as Schema from "effect/Schema";
import { expect, it } from "vite-plus/test";

import {
  CHIEF_RPC_SCOPES,
  CHIEF_WS_METHODS,
  ChiefCard,
  type ChiefProfile,
  ChiefReadyToTryParameters,
  ChiefRpcs,
  ChiefSnapshot,
  ChiefUpdateInput,
} from "./index.ts";
import { PLAN_RPC_SCOPES, PLAN_WS_METHODS, PlanRpcs } from "../planCheck.ts";
import { promiseModeOf } from "../promises/index.ts";

const at = "2026-12-27T16:00:00.000Z";
const decodeChiefUpdate = Schema.decodeSync(ChiefUpdateInput);
const decodeUnknownChiefUpdate = Schema.decodeUnknownSync(ChiefUpdateInput);
const keep = { key: "keep", label: "Keep the limit", means: ["The limit stays at $40."] };
const raise = { key: "raise", label: "Raise the limit", means: ["The limit rises to $50."] };
const otherwise = { optionKey: "keep", at };
const always = { offer: "Always keep the limit", remember: "Keep the $40 limit." };

const question = {
  id: "card-1",
  kind: "question",
  workspaceId: "work",
  from: "Billing",
  short: "Raise the daily limit?",
  text: "The next part will cost $10 more.",
  why: "It cannot start under the current limit.",
  options: [keep, raise],
  otherwise,
  askAgainAt: null,
  irreversible: false,
  refs: [{ environmentId: "devbox", kind: "thread", id: "thread-1" }],
  askedAt: at,
  status: "open",
  laterUntil: null,
  answer: null,
  always,
  draft: null,
};

const decodeCard = Schema.decodeUnknownSync(Schema.toCodecJson(ChiefCard));

it("assigns every Chief, coordinator switch and plan RPC its wire name and scope", () => {
  const read = [
    "chief.subscribe",
    "chief.readMail",
    "chief.pushKey",
    "chief.switchCost",
    "chief.behindProjects",
    "plans.subscribe",
  ];
  const operate = [
    "chief.create",
    "chief.update",
    "chief.answer",
    "chief.changeAnswer",
    "chief.changeCopy",
    "chief.later",
    "chief.bringBack",
    "chief.acceptAlways",
    "chief.sendDraft",
    "chief.answerReady",
    "chief.undo",
    "chief.remember",
    "chief.forget",
    "chief.pushSubscribe",
    "chief.pushUnsubscribe",
    "coordinator.switch",
    "plans.start",
    "plans.stop",
  ];
  const methods = [...read, ...operate].sort();
  const rpcs = [...ChiefRpcs, ...PlanRpcs];
  expect(Object.values({ ...CHIEF_WS_METHODS, ...PLAN_WS_METHODS }).sort()).toStrictEqual(methods);
  expect(rpcs.map((rpc) => rpc._tag).sort()).toStrictEqual(methods);
  expect({ ...CHIEF_RPC_SCOPES, ...PLAN_RPC_SCOPES }).toStrictEqual(
    Object.fromEntries([
      ...read.map((method) => [method, "orchestration:read"]),
      ...operate.map((method) => [method, "orchestration:operate"]),
    ]),
  );
  expect(
    rpcs.filter((rpc) => RpcSchema.isStreamSchema(rpc.successSchema)).map((rpc) => rpc._tag),
  ).toStrictEqual(["chief.subscribe", "chief.behindProjects", "plans.subscribe"]);
});

it("decodes the coordinator switch command through its registered RPC", () => {
  const rpc = ChiefRpcs.find((candidate) => candidate._tag === CHIEF_WS_METHODS.coordinatorSwitch)!;
  const decode = Schema.decodeUnknownSync(Schema.toCodecJson(rpc.payloadSchema));
  expect(decode({ on: false })).toStrictEqual({ on: false });
  expect(decode({ on: true })).toStrictEqual({ on: true });
  expect(() => decode({ on: "false" })).toThrow(/on/);
});

it("requires a picture and trial instructions when Chief marks work ready", () => {
  const decode = Schema.decodeUnknownSync(ChiefReadyToTryParameters);
  const report = {
    threadId: "thread-1",
    name: "Billing",
    firstStep: "Open Billing",
    how: "Open Billing and add a card.",
    picture: "/api/assets/billing.png",
  };
  expect(decode(report)).toStrictEqual(report);
  expect(() => decode({ ...report, picture: undefined })).toThrow(/picture/);
  expect(() => decode({ ...report, picture: " " })).toThrow(/picture/);
  expect(() => decode({ ...report, how: " " })).toThrow(/how/);
});

it.each([
  ["question", {}],
  ["both a date to ask again and an automatic answer", { askAgainAt: at }],
  [
    "confirm at four options",
    {
      kind: "confirm",
      options: [keep, raise, { ...keep, key: "hold" }, { ...keep, key: "review" }],
      short: "s".repeat(60),
    },
  ],
  [
    "only a date to ask again",
    {
      otherwise: null,
      askAgainAt: at,
      options: [keep, { ...raise, label: "l".repeat(40) }],
    },
  ],
  [
    "irreversible confirmation",
    {
      kind: "confirm",
      irreversible: true,
      otherwise: null,
      askAgainAt: at,
      always: null,
    },
  ],
  [
    "message without question fields filled in",
    {
      kind: "message",
      why: "",
      options: [],
      otherwise: null,
      always: null,
    },
  ],
])("keeps a valid card with %s", (_name, fields) => {
  const card = { ...question, ...fields };
  expect(decodeCard(card)).toStrictEqual(card);
});

const incompleteCards = [
  { missing: "a blank reason", fields: { why: " " }, issue: /why/ },
  { missing: "an absent reason", fields: { why: undefined }, issue: /why/ },
  { missing: "a second option", fields: { options: [keep] }, issue: /options/ },
  { missing: "all options", fields: { options: [] }, issue: /options/ },
  {
    missing: "the otherwise field with no ask-again date",
    fields: { otherwise: undefined, askAgainAt: null },
    issue: /otherwise/,
  },
  {
    missing: "the ask-again field with no automatic answer",
    fields: { otherwise: null, askAgainAt: undefined },
    issue: /askAgainAt/,
  },
  {
    missing: "both follow-ups",
    fields: { otherwise: null, askAgainAt: null },
    issue: /otherwise.*askAgainAt/,
  },
  {
    missing: "a nonempty ask-again date",
    fields: { otherwise: null, askAgainAt: "" },
    issue: /askAgainAt/,
  },
];

it.each(
  ["question", "confirm"].flatMap((kind) => incompleteCards.map((card) => ({ kind, ...card }))),
)("names the missing field on a $kind card with $missing", ({ kind, fields, issue }) => {
  expect(() => decodeCard({ ...question, kind, ...fields })).toThrow(issue);
});

const forbiddenOffers = [
  { offer: "automatic answer", fields: { always: null }, issue: /otherwise/ },
  { offer: "standing offer", fields: { otherwise: null }, issue: /always/ },
  { offer: "both offers", fields: {}, issue: /otherwise[\s\S]*always/ },
];

it.each(
  (["question", "confirm", "message"] as const).flatMap((kind) =>
    forbiddenOffers.map((offer) => ({ kind, ...offer })),
  ),
)("refuses an irreversible $kind with $offer", ({ kind, fields, issue }) => {
  expect(() =>
    decodeCard({
      ...question,
      kind,
      options: kind === "message" ? [] : question.options,
      irreversible: true,
      askAgainAt: at,
      ...fields,
    }),
  ).toThrow(issue);
});

it.each([
  [{ options: [keep, raise, keep, raise, keep] }, /options/],
  [{ kind: "message", options: [keep] }, /options/],
  [{ options: [keep, { ...raise, label: "l".repeat(41) }] }, /label/],
  [{ short: "s".repeat(61) }, /short/],
  [{ refs: Array.from({ length: 21 }, () => question.refs[0]!) }, /refs/],
] as const)("refuses a card outside its wire bounds %j", (fields, issue) => {
  expect(() => decodeCard({ ...question, ...fields })).toThrow(issue);
});

it("round-trips the Chief snapshot through its JSON codec", () => {
  const snapshot = {
    chiefThreadId: "chief-1",
    profile: {
      on: true,
      createdAt: at,
      maySettings: false,
      notify: "questions",
    } satisfies ChiefProfile,
    cards: [question],
    comingUp: [
      {
        id: "next-1",
        at,
        title: "Check again",
        kind: "question",
        cardId: "card-1",
        workspaceId: null,
      },
    ],
    done: [
      {
        id: "done-1",
        at,
        title: "Changed model",
        why: "Tests",
        from: "Opus",
        to: "Sonnet",
        environmentId: "devbox",
        undo: "available",
      },
    ],
    finished: [
      { id: "finish-1", at, title: "Billing", environmentId: "devbox", threadId: "thread-1" },
    ],
    handedOn: [
      { messageId: "message-1", at, threads: [{ environmentId: "devbox", threadId: "thread-1" }] },
    ],
    memories: [{ id: "memory-1", text: "m".repeat(500), at, workspaceId: "work", always: true }],
  };
  const codec = Schema.toCodecJson(ChiefSnapshot);
  const decoded = Schema.decodeSync(codec)(snapshot);
  expect(decoded).toStrictEqual(snapshot);
  expect(Schema.encodeSync(codec)(decoded)).toStrictEqual(snapshot);
  expect(decodeChiefUpdate({ quiet: false })).toEqual({ quiet: false });
  expect(promiseModeOf(decoded.profile)).toBe("trial");
  expect(promiseModeOf(null)).toBe("off");
  for (const mode of ["off", "trial", "on"] as const) {
    const configured = {
      ...snapshot,
      profile: { ...snapshot.profile, promises: mode },
      listRunsOn: "Workshop",
    };
    const value = Schema.decodeSync(codec)(configured);
    expect(value).toStrictEqual(configured);
    expect(Schema.encodeSync(codec)(value)).toStrictEqual(configured);
    expect(decodeChiefUpdate({ promises: mode })).toStrictEqual({ promises: mode });
    expect(promiseModeOf(value.profile)).toBe(mode);
    expect(promiseModeOf({ ...configured.profile, on: false })).toBe("off");
  }
  expect(() => decodeUnknownChiefUpdate({ promises: "paused" })).toThrow(/promises/);
  const wakes = Array.from({ length: 400 }, (_, i) => ({
    runId: `run-${i}`,
    class: i === 0 ? null : "muted",
  }));
  const current = { ...snapshot, profile: { ...snapshot.profile, quiet: false }, wakes };
  const updated = Schema.decodeSync(codec)(current);
  expect(updated).toStrictEqual(current);
  expect(Schema.encodeSync(codec)(updated)).toStrictEqual(current);
  expect(() =>
    Schema.decodeSync(codec)({
      ...current,
      wakes: [...wakes, { runId: "extra", class: "failed" }],
    }),
  ).toThrow(/wakes/);
  expect(() =>
    Schema.decodeSync(codec)({
      ...snapshot,
      memories: [{ ...snapshot.memories[0], text: "m".repeat(501) }],
    }),
  ).toThrow(/text/);
});
