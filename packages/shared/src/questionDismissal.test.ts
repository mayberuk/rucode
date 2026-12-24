import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { isQuestionDismissedTag, questionDismissedTag } from "./questionDismissal.ts";

describe("questionDismissedTag", () => {
  it("names the run by its completion time in UTC", () => {
    expect(questionDismissedTag(DateTime.makeUnsafe("2026-06-20T09:30:00.250Z"))).toBe(
      "question-dismissed:2026-06-20T09:30:00.250Z",
    );
  });
});

describe("isQuestionDismissedTag", () => {
  it.each([
    ["question-dismissed:2026-06-20T09:30:00.250Z", true],
    ["profile:work", false],
    ["question-dismissed", false],
    ["my question-dismissed:2026-06-20T09:30:00.250Z", false],
  ])("reads %s as %s", (tag, expected) => {
    expect(isQuestionDismissedTag(tag)).toBe(expected);
  });
});
