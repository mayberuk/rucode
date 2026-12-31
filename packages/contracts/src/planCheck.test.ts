import * as Schema from "effect/Schema";
import { expect, it } from "vite-plus/test";

import { PlanCheckState, PlanEstimate, PlanStartInput } from "./planCheck.ts";

const descriptor = { v: 1, type: "plan-estimate" };
const at = "2026-12-27T16:00:00.000Z";
const estimate = {
  ...descriptor,
  planDigest: "9f2c4e1ab03d",
  scope: "plan",
  lowMinutes: 160,
  likelyMinutes: 290,
  highMinutes: 520,
  dollars: { low: 18, likely: 46, high: 118, basis: "history", samples: 40 },
  finish: { likelyAt: at, lateAt: "2026-12-28T16:00:00.000Z", basis: "history", text: "Tomorrow" },
  parts: [
    {
      id: "billing",
      name: "Billing page",
      repo: "shop",
      wave: 1,
      phases: 3,
      modelMinutes: 354,
      startMinute: 0,
      endMinute: 290,
      dollars: 46,
      steps: [
        {
          id: "1",
          name: "Build the page",
          wave: 1,
          tier: "standard",
          engine: null,
          model: null,
          dependsOn: [],
          startMinute: 0,
          endMinute: 180,
          dollars: 20,
        },
      ],
    },
  ],
  needs: [
    {
      key: "cadence",
      part: "billing",
      kind: "decide",
      text: "Billing cadence",
      why: "Checkout",
      options: [{ key: "1", label: "Monthly" }],
      suggested: "1",
      waits: "phase 1",
      atMinute: 0,
      url: null,
    },
    {
      key: "sign-in",
      part: "billing",
      kind: "do",
      text: "Sign in",
      why: "Preview",
      atMinute: null,
    },
  ],
  similar: [
    {
      slug: "checkout",
      repo: "shop",
      parts: 3,
      steps: 9,
      activeMinutes: 410,
      holdupMinutes: 240,
      dollars: null,
    },
  ],
  check: {
    id: "c1",
    at,
    model: "haiku",
    before: { likelyMinutes: 340, highMinutes: 610, dollarsLikely: 52, dollarsHigh: 134 },
    items: [
      {
        outcome: "applied",
        finding: "Two builds",
        change: "Build once",
        why: null,
        savesMinutes: 90,
        savesDollars: 4,
      },
      {
        outcome: "kept",
        finding: "Two clients",
        change: null,
        why: "Required",
        savesMinutes: null,
        savesDollars: null,
      },
    ],
  },
};

const codec = Schema.toCodecJson(PlanEstimate);
const decodeStart = Schema.decodeSync(PlanStartInput);
const decode = Schema.decodeUnknownSync(codec);
const decodeState = Schema.decodeSync(Schema.toCodecJson(PlanCheckState));

it("round-trips the dispatch estimate with all fields filled in", () => {
  const decoded = decode(estimate);
  expect(decoded).toStrictEqual(estimate);
  expect(Schema.encodeSync(codec)(decoded)).toStrictEqual(estimate);
});

it.each([
  ["no estimate fields", {}],
  ["explicit nulls", { finish: null, check: null }],
  [
    "a built-in dollar basis",
    { dollars: { low: 18, likely: 46, high: 118, basis: "built-in", samples: 0 } },
  ],
])("keeps the estimate with %s", (_name, fields) => {
  const input = { ...descriptor, ...fields };
  expect(decode(input)).toStrictEqual(input);
});

it("ignores unknown fields and drops only the malformed estimate fields", () => {
  expect(
    decode({
      ...estimate,
      futureField: "ignore this",
      lowMinutes: "160",
      dollars: { ...estimate.dollars, basis: "guess" },
      similar: [...estimate.similar, ...estimate.similar, ...estimate.similar, ...estimate.similar],
      check: { ...estimate.check, futureField: true },
    }),
  ).toStrictEqual({
    ...descriptor,
    planDigest: estimate.planDigest,
    scope: "plan",
    likelyMinutes: 290,
    highMinutes: 520,
    finish: estimate.finish,
    parts: estimate.parts,
    needs: estimate.needs,
    check: estimate.check,
  });
});

it("keeps all three comparisons when other forecast fields are malformed", () => {
  const similar = [
    estimate.similar[0]!,
    { ...estimate.similar[0]!, slug: "sign-in" },
    { ...estimate.similar[0]!, slug: "accounts" },
  ];
  expect(
    decode({
      ...estimate,
      planDigest: "",
      scope: 2,
      likelyMinutes: -1,
      highMinutes: "520",
      finish: false,
      parts: {},
      needs: {},
      similar,
      check: "c1",
    }),
  ).toStrictEqual({
    ...descriptor,
    lowMinutes: estimate.lowMinutes,
    dollars: estimate.dollars,
    similar,
  });
});

it("keeps a decision when its optional choice or wait details are malformed", () => {
  const need = {
    key: "cadence",
    part: "billing",
    kind: "decide",
    text: "Billing cadence",
    why: "Checkout",
    atMinute: 0,
  };
  expect(
    decode({
      ...descriptor,
      needs: [{ ...need, waits: 1, options: [{ key: "1", label: false }], suggested: 1 }],
    }),
  ).toStrictEqual({ ...descriptor, needs: [need] });
});

it("keeps a need whose key and reason are whole long plan lines", () => {
  const line = "Probe: ".padEnd(1600, "a");
  const need = { ...estimate.needs[0]!, key: line, text: line, why: line };
  expect(decode({ ...estimate, needs: [need] }).needs).toStrictEqual([need]);
});

it("keeps a task and a check entry named by long plan lines", () => {
  const line = "Probe: ".padEnd(1600, "a");
  const [part] = estimate.parts;
  const input = {
    ...estimate,
    parts: [{ ...part!, name: line, steps: [{ ...part!.steps[0]!, name: line }] }],
    check: {
      id: "c1",
      at: "2026-11-01T12:00:00Z",
      model: "sonnet",
      before: { likelyMinutes: 80, highMinutes: 160, dollarsLikely: 25, dollarsHigh: 70 },
      items: [
        {
          outcome: "kept",
          finding: line,
          change: line,
          why: line,
          savesMinutes: null,
          savesDollars: null,
        },
      ],
    },
  };
  expect(decode(input)).toStrictEqual(input);
});

it("keeps a need when its optional preview link is malformed", () => {
  const need = {
    key: "sign-in",
    part: "billing",
    kind: "do",
    text: "Sign in",
    why: "Preview",
    atMinute: null,
  };
  expect(decode({ ...descriptor, needs: [{ ...need, url: 42 }] })).toStrictEqual({
    ...descriptor,
    needs: [need],
  });
});

it("keeps a task without the choice fields reserved for decisions", () => {
  const task = {
    key: "sign-in",
    part: "billing",
    kind: "do",
    text: "Sign in",
    why: "Preview",
    atMinute: null,
  };
  expect(
    decode({
      ...descriptor,
      needs: [{ ...task, options: [{ key: "go", label: "Go" }], suggested: "go" }],
    }),
  ).toStrictEqual({ ...descriptor, needs: [task] });
});

it.each([
  [{ type: "plan-estimate" }, /"v"/],
  [{ ...descriptor, v: null }, /"v"/],
  [{ ...descriptor, v: "1" }, /"v"/],
  [{ ...descriptor, v: 2 }, /"v"/],
  [{ v: 1 }, /"type"/],
  [{ ...descriptor, type: null }, /"type"/],
  [{ ...descriptor, type: "estimate" }, /"type"/],
] as const)("refuses the wrong estimate descriptor %j", (value, issue) => {
  expect(() => decode(value)).toThrow(issue);
});

it("keeps a held start and a usable estimate when streamed as plan state", () => {
  const state = {
    threadId: "thread-1",
    planKey: "plan-1",
    title: "Billing",
    estimate: { ...descriptor, highMinutes: 520 },
    stale: false,
    check: { id: "c1", state: "running", startedAt: at, endedAt: null },
    start: { state: "held", choices: [{ text: "Billing cadence", label: "Monthly" }] },
  };
  expect(
    decodeState({
      ...state,
      estimate: { ...state.estimate, lowMinutes: "broken" },
    }),
  ).toStrictEqual(state);
});

it("starts a plan whose decided question is as long as an estimate allows", () => {
  const text = "q".repeat(4096);
  const [decide] = estimate.needs;
  expect(decode({ ...descriptor, needs: [{ ...decide, text }] }).needs?.[0]?.text).toBe(text);
  const start = { threadId: "thread-1", planKey: "plan-1", choices: [{ text, label: "Monthly" }] };
  expect(decodeStart(start)).toStrictEqual(start);
});
