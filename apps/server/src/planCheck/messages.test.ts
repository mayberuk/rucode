import { expect, it } from "vite-plus/test";

import { checkMessage } from "./messages.ts";

const at = "2026-12-28T12:00:00.000Z";
const estimate = {
  v: 1,
  type: "plan-estimate",
  likelyMinutes: 90,
  highMinutes: 150,
  dollars: { low: 1, likely: 5.5, high: 12, basis: "history", samples: 30 },
} as const;
const header = `Time and cost check
- Check: c1 — at: 2026-12-28T12:00:00.000Z — model: example
- Before: likely 90m, high 150m, USD 5.5–12`;

it("sends just the check header and figures when nothing should change", () => {
  expect(checkMessage("c1", at, "example", estimate, [])).toBe(header);
});

it("keeps each finding on one line with unambiguous separators and complete savings", () => {
  expect(
    checkMessage("c1", at, "example", estimate, [
      {
        question: 2,
        found: "B waits\nfor A — unnecessarily",
        change: "Start B\r\nnow — alongside A",
        saves: { minutes: 10, dollars: 0 },
      },
      {
        question: 4,
        found: "C costs extra",
        change: "Use a smaller model",
        saves: { minutes: null, dollars: 5 },
      },
      {
        question: 3,
        found: "D is tiny",
        change: "Combine C and D",
        saves: { minutes: 4, dollars: null },
      },
    ]),
  ).toBe(`${header}
- Finding: B waits for A - unnecessarily — change: Start B now - alongside A — saves: 10m, USD 0
- Finding: C costs extra — change: Use a smaller model
- Finding: D is tiny — change: Combine C and D`);
});
