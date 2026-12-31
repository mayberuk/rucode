import { expect, it } from "vite-plus/test";

import { ThreadId } from "../baseSchemas.ts";
import { CHIEF_NOTICES_PER_DAY, CHIEF_NOTICE_MAX_CHARS, chiefTellKey, isQuiet } from "./index.ts";

const threadId = ThreadId.make("thread:chief");

it.each([
  ["chief-tell:thread:chief:watch:reminder:1", "watch:reminder:1"],
  ["chief-answer:by-time:1", "chief-answer:by-time:1"],
  ["chief-tell:thread:chief2:chief-answer:1", null],
  ["message:chief-answer:1", null],
  ["held:1", null],
] as const)("reads the key for %s only in the addressed chat", (id, expected) => {
  expect(chiefTellKey(id, threadId)).toBe(expected);
});

it("defaults to quiet until explicitly switched off", () => {
  const profile = {
    on: true,
    createdAt: "2026-12-27T16:00:00.000Z",
    maySettings: true,
    notify: "questions",
  } as const;
  expect(isQuiet(null)).toBe(true);
  expect(isQuiet(profile)).toBe(true);
  expect(isQuiet({ ...profile, quiet: false })).toBe(false);
  expect(isQuiet({ ...profile, quiet: true })).toBe(true);
});

it("allows six notices a day of at most 300 characters", () => {
  expect(CHIEF_NOTICES_PER_DAY).toBe(6);
  expect(CHIEF_NOTICE_MAX_CHARS).toBe(300);
});
