import { describe, expect, it } from "vite-plus/test";

import { parseUsageItemRef, usageSearchFromUrl } from "./usageSearch";

describe("usageSearchFromUrl", () => {
  it.each([
    [
      "every valid key",
      { view: "tokens", group: "initiative", detail: "account:acct-main", filter: "model:opus-5" },
      { view: "tokens", group: "initiative", detail: "account:acct-main", filter: "model:opus-5" },
    ],
    [
      "unknown view and group",
      { view: "limits", group: "session", detail: undefined, filter: undefined },
      { view: undefined, group: undefined, detail: undefined, filter: undefined },
    ],
    [
      "a detail whose kind is not a Group by value",
      { detail: "session:abc", filter: "provider:claude" },
      { view: undefined, group: undefined, detail: undefined, filter: undefined },
    ],
    [
      "a detail with no separator or an empty key",
      { detail: "account", filter: "thread:" },
      { view: undefined, group: undefined, detail: undefined, filter: undefined },
    ],
    [
      "non-string values",
      { view: 3, group: ["account"], detail: { groupBy: "account" }, filter: 7 },
      { view: undefined, group: undefined, detail: undefined, filter: undefined },
    ],
  ])("%s", (_name, raw, expected) => {
    expect(usageSearchFromUrl(raw)).toEqual(expected);
  });

  it("returns every key so a rejected value is overwritten", () => {
    expect(Object.keys(usageSearchFromUrl({}))).toEqual(["view", "group", "detail", "filter"]);
  });
});

describe("parseUsageItemRef", () => {
  it("splits on the first colon only, so a key may hold colons", () => {
    expect(parseUsageItemRef("account:claudeAgent:acct:1")).toEqual({
      groupBy: "account",
      key: "claudeAgent:acct:1",
    });
  });

  it("drops a key longer than any id the page links to", () => {
    expect(parseUsageItemRef(`thread:${"x".repeat(301)}`)).toBeNull();
    expect(parseUsageItemRef(`thread:${"x".repeat(300)}`)).toEqual({
      groupBy: "thread",
      key: "x".repeat(300),
    });
  });
});
