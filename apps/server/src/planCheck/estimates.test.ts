import { describe, expect, it } from "vite-plus/test";

import { newestEstimate } from "./estimates.ts";

const estimate = {
  v: 1,
  type: "plan-estimate",
  planDigest: "9f2c4e1ab03d",
  scope: "plan",
  lowMinutes: 160,
  likelyMinutes: 290,
  highMinutes: 520,
  dollars: { low: 18, likely: 46, high: 118, basis: "history", samples: 40 },
  finish: null,
  parts: [
    {
      id: "billing",
      name: 'Billing "}" page {draft',
      repo: "shop",
      wave: 1,
      phases: 1,
      modelMinutes: 354,
      startMinute: 0,
      endMinute: 290,
      dollars: 46,
      steps: [
        {
          id: "1",
          name: "Invoice list",
          wave: 1,
          tier: "standard",
          engine: "claude",
          model: "claude-sonnet-5-6",
          dependsOn: [],
          startMinute: 0,
          endMinute: 180,
          dollars: 20,
        },
      ],
    },
  ],
  needs: [],
  similar: [],
  check: null,
};

const print = (value: unknown) => JSON.stringify(value, null, 2);
const printed = print(estimate);
const later = { ...estimate, planDigest: "0b7d5521c9ee", likelyMinutes: 200 };
const at = "2026-12-28T10:00:00.000Z";
const laterAt = "2026-12-28T10:05:00.000Z";
const ran = (output: string, changes: { at?: string; exitCode?: number | null } = {}) => ({
  output,
  at,
  exitCode: 0,
  ...changes,
});

describe("newestEstimate", () => {
  it("reads a complete output exactly at the storage limit", () => {
    expect(newestEstimate([ran(printed.padEnd(128 * 1024))])).toEqual({ estimate, at });
  });

  it.each([
    ["in the order they ran", [ran(printed), ran(print(later), { at: laterAt })]],
    ["in the other order", [ran(print(later), { at: laterAt }), ran(printed)]],
  ])("returns the later of two commands listed %s", (_name, commands) => {
    expect(newestEstimate(commands)).toEqual({ estimate: later, at: laterAt });
  });

  it("returns the last estimate when completion times tie", () => {
    expect(newestEstimate([ran(printed), ran(print(later))])).toEqual({ estimate: later, at });
  });

  it("returns the last of two estimates in one output", () => {
    expect(newestEstimate([ran(`${printed}\n${print(later)}`)])).toEqual({ estimate: later, at });
  });

  it.each([
    ["plain warnings", "warning: no history for tier standard\nwarning: using built-in prices\n"],
    ["a warning with an open brace and quote", 'warning: skipped "{" in spec.md, "\n'],
    ["a warning with an open bracket and quote", 'warning: skipped "[" in spec.md, "\n'],
    ["a warning with a whole object", 'warning: ignored {"tier":"huge"}\n'],
    ["a coloured warning", "\u001b[33mwarning\u001b[0m: no history\n"],
    ["a colour reset on the estimate's first line", "\u001b[0m"],
    ["a warning with a half-open range", "warning: range [0, 5) used\n"],
    ["a warning with an unclosed bracket and quote", 'warning: [3" pipe] x\n'],
    ["a warning quoting cut-off JSON", 'warning: ignored {"tier":"hu...\n'],
  ])("reads the estimate after %s", (_name, warnings) => {
    expect(newestEstimate([ran(`${warnings}${printed}`)])).toEqual({ estimate, at });
  });

  it("reads the estimate between an unclosed bracket and a stray closing brace", () => {
    const output = `warning: range [0, 5) used\n${printed}\nDone in 2s }\n`;

    expect(newestEstimate([ran(output)])).toEqual({ estimate, at });
  });

  it("reads the estimate after unmatched punctuation with a linear scan", () => {
    const output = `${"{".repeat(10_000)}\n${printed}`;
    let remainingReads = 4 * output.length;
    // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- Count character reads without relying on wall-clock timing.
    const measuredOutput = new Proxy(Object(output) as object, {
      get(target, key) {
        const value: unknown = Reflect.get(target, key, target);
        if (typeof key === "string" && /^\d+$/.test(key) && --remainingReads < 0) {
          throw new Error("The scan exceeded four character reads per input character.");
        }
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

    expect(newestEstimate([ran(measuredOutput as unknown as string)])).toEqual({ estimate, at });
  });

  it("reads the estimate before other text", () => {
    expect(newestEstimate([ran(`${printed}\nDone in 2s }\n`)])).toEqual({ estimate, at });
  });

  it("keeps nulls for hours and dollars", () => {
    const unknown = {
      ...estimate,
      lowMinutes: null,
      likelyMinutes: null,
      highMinutes: null,
      dollars: null,
    };

    expect(newestEstimate([ran(print(unknown))])).toEqual({ estimate: unknown, at });
  });

  const middle = Math.floor(printed.length / 2);
  it.each([
    ["was cut off at its end", ran(printed.slice(0, -2))],
    ["was cut off at its start", ran(printed.slice(2))],
    [
      "lost its middle to the storage limit",
      ran(
        `${printed.slice(0, middle - 40)}\n[80 characters removed]\n${printed.slice(middle + 40)}`,
      ),
    ],
    [
      "survived only in the head of truncated output",
      ran(`${printed.padEnd(65_504)}\n[80 characters removed]\n${"x".repeat(65_504)}`),
    ],
    ["came from a failed command", ran(printed, { exitCode: 1 })],
    ["has no version", ran(print({ ...estimate, v: undefined }))],
    ["is another command's JSON", ran(print({ v: 1, type: "plan-status", parts: [] }))],
    ["is an entry in another command's array", ran(print([estimate]))],
    ["sits inside another command's JSON", ran(print({ v: 1, type: "log", entries: [estimate] }))],
    [
      "sits inside another command's cut-off JSON",
      ran(print({ v: 1, type: "log", entries: [estimate] }).slice(0, -5)),
    ],
    ["sits inside another command's cut-off array", ran(print([estimate]).slice(0, -1))],
  ])("returns none when the object %s", (_name, command) => {
    expect(newestEstimate([command])).toBeNull();
  });

  it("passes over a newer command without a readable estimate", () => {
    expect(newestEstimate([ran(printed), ran(print(later).slice(0, -2), { at: laterAt })])).toEqual(
      { estimate, at },
    );
  });

  it("reads a command whose provider reports no exit code", () => {
    expect(newestEstimate([ran(printed, { exitCode: null })])).toEqual({ estimate, at });
  });

  it("returns none when no command ran", () => {
    expect(newestEstimate([])).toBeNull();
  });
});
