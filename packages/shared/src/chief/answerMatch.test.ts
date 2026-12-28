import { expect, it } from "vite-plus/test";

import { matchAnswer } from "@t3tools/shared/chief/answerMatch";

const options = [
  { key: "person", label: "I will", means: ["I'll do it", "me"] },
  { key: "rishi", label: "Rishi can", means: ["rishi", "ask rishi"] },
];

it.each([
  ["a label", "  RISHI   CAN.! ", "rishi"],
  ["the first option number", "1", "person"],
  ["the second option number with punctuation", "2!", "rishi"],
  ["an alternative meaning", "Ask Rishi", "rishi"],
  ["a curly apostrophe", "I’ll do it!", "person"],
])("matches %s to its option key", (_description, typed, key) => {
  expect(matchAnswer(options, typed)).toEqual({ kind: "option", key });
});

it.each([
  "  YOU DECIDE! ",
  "you choose",
  "you pick",
  "up to you",
  "your call",
  "whatever you think",
])("hands the question back for %s", (typed) => {
  expect(matchAnswer(options, typed)).toEqual({ kind: "you-decide" });
});

it.each([
  "Rishi can't, too busy",
  "Rishi can if he's free",
  "Rishi ca",
  "2 more",
  "ask rishi tomorrow",
  "you decide after I leave",
  "Rishi can?",
])("does not match %s", (typed) => {
  expect(matchAnswer(options, typed)).toBeNull();
});
