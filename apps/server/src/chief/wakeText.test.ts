import { expect, it } from "@effect/vitest";

import { classifyChiefText, textAsks, type ChiefTextFacts } from "./wakeText.ts";

const status: ChiefTextFacts = {
  cause: "agent",
  failed: false,
  text: "Build finished.",
  cardRaised: false,
  readyToTry: false,
  dueReminder: false,
  noticeShown: false,
};

it.each([
  ["Build finished. Ship today? The checks passed.", true],
  ["> Should we ship?\nThe build passed.", true],
  ["I need your yes before the release", true],
  ["TELL ME when to proceed", true],
  ["Let me know", true],
  ["It is your call", true],
  ["Waiting for you", true],
  ["Please confirm", true],
  ["Please approve", true],
  ["Please choose", true],
  ["**Just confirm — 1. Ship today**", true],
  ["The build passed.", false],
  ["Check [this](https://example.org/build?job=1)?", true],
  ["```\n?\n```\nShip now?\n```\n?\n```", true],
  ["Use `flag ? a : b`.", true],
  ["```js\nflag ? a : b\n```", true],
  ["~~~\nplease choose\n~~~", true],
  ["`tell me` is an example.", true],
  ["See https://example.org/build?job=1", true],
  ["Checks passed. Should I merge https://github.com/a/b/pull/3?", true],
  ["Should I merge www.x.com/a?", true],
  ["Should I merge **https://example.org/build?**", true],
  ["- Example:\n    ```js\n    a ? b : c\n    ```", true],
  ["> ~~~js\n> a ? b : c\n> ~~~", true],
] as const)("recognizes asking in %s", (text, expected) => {
  expect(textAsks(text)).toBe(expected);
  expect(classifyChiefText({ ...status, text })).toBe(expected ? "question" : "muted");
});

const notice = { noticeShown: true };
const due = { ...notice, dueReminder: true };
const ready = { ...due, readyToTry: true };
const question = { ...ready, text: "Ship?" };
const failure = { ...question, failed: true };

it.each([
  ["answer", { cause: "person" }],
  ["answer", { ...failure, cause: "person" }],
  ["failed", { failed: true }],
  ["failed", failure],
  ["question", { cardRaised: true }],
  ["question", { ...ready, cardRaised: true }],
  ["question", question],
  ["ready-to-try", { readyToTry: true }],
  ["ready-to-try", ready],
  ["due-reminder", { dueReminder: true }],
  ["due-reminder", due],
  ["short-notice", notice],
  ["short-notice", { ...due, text: "  " }],
  ["muted", { dueReminder: true, text: "" }],
  ["muted", {}],
] as const)("gives %s priority for %o", (expected, facts) => {
  expect(classifyChiefText({ ...status, ...facts })).toBe(expected);
});
