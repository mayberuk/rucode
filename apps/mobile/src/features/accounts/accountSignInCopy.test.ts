import type { GlancePool } from "@t3tools/client-runtime/state/account-glance";
import { AccountKey, AccountPoolKey, type AccountLabel } from "@t3tools/contracts/accounts";
import { describe, expect, it } from "vite-plus/test";

import {
  addedPoolName,
  addedText,
  boundaryRefusal,
  boundaryRisk,
  callbackLine,
  chosenLabel,
  defaultLabelText,
  identityLine,
  signInFooter,
  signInTitle,
} from "./accountSignInCopy";

const main = AccountKey.make("claudeAgent:0000000000000000:none");
const spare = AccountKey.make("claudeAgent:1111111111111111:none");
const work = AccountKey.make("claudeAgent:2222222222222222:Work org");
const personalClaude = AccountPoolKey.make("claudeAgent:personal");
const workClaude = AccountPoolKey.make("claudeAgent:org:Work org");

// Only the fields the pool name reads; the rest of a glance pool does not change it.
function pool(
  key: AccountPoolKey,
  scope: "personal" | "work",
  members: ReadonlyArray<AccountKey>,
  name: string | null = null,
  ordinal = 1,
): GlancePool {
  return {
    key,
    provider: "claudeAgent",
    scope,
    name: name as AccountLabel | null,
    defaultName: { scope, provider: "claudeAgent", ordinal },
    rows: members.map((accountKey) => ({ accountKey })),
  } as unknown as GlancePool;
}

describe("sheet lines", () => {
  it("names the provider and the machine in the title", () => {
    expect(signInTitle("claudeAgent", "devbox")).toBe("Sign in to Claude on devbox");
    expect(signInTitle("codex", "devbox")).toBe("Sign in to Codex on devbox");
  });

  it("says where the sign-in runs and that RuCode never sees the password", () => {
    expect(signInFooter("devbox")).toBe(
      "The sign-in runs on devbox. RuCode hands the code or address to the CLI; it never sees your password.",
    );
  });

  it("names the machine finishing a pasted callback", () => {
    expect(callbackLine("devbox")).toBe("Callback link · finishing sign-in on devbox");
  });
});

describe("identityLine", () => {
  it.each([
    [
      "a personal Claude plan",
      "claudeAgent",
      "max_20x",
      "personal",
      "Claude · Max 20x · Personal accounts",
    ],
    ["a work Claude plan", "claudeAgent", "team", "work", "Claude · Team · Work org"],
    [
      "a personal Codex plan",
      "codex",
      "plus",
      "personal",
      "Codex · ChatGPT Plus · Personal accounts",
    ],
    ["no plan", "codex", null, "personal", "Codex · Personal accounts"],
  ] as const)("reads %s without the organization's name", (_case, provider, plan, scope, text) => {
    expect(identityLine({ provider, plan }, scope)).toBe(text);
  });
});

describe("labels", () => {
  it.each([
    ["the first personal default", { label: null, scope: "personal", labelOrdinal: 1 }, "Personal"],
    ["a later personal default", { label: null, scope: "personal", labelOrdinal: 2 }, "Personal 2"],
    ["the first work default", { label: null, scope: "work", labelOrdinal: 1 }, "Work"],
    ["a registered label", { label: "Main", scope: "personal", labelOrdinal: 1 }, "Main"],
  ] as const)("prefills %s", (_case, defaults, text) => {
    expect(defaultLabelText(defaults)).toBe(text);
  });

  const unnamed = { label: null, scope: "personal", labelOrdinal: 2 } as const;
  const named = { label: "Main" as AccountLabel, scope: "personal", labelOrdinal: 1 } as const;
  it.each([
    ["an untouched field", null, unnamed, null],
    ["the default left as prefilled", "Personal 2", unnamed, null],
    ["an emptied field", "   ", unnamed, null],
    ["a typed name, trimmed", "  Spare ", unnamed, "Spare"],
    ["an emptied field over a registered label", "", named, "Main"],
    ["a new name over a registered label", "Late night", named, "Late night"],
  ] as const)("registers %s", (_case, typed, defaults, label) => {
    expect(chosenLabel(typed, defaults)).toBe(label);
  });
});

describe("done", () => {
  it("names the account, its plan and the pool it joined", () => {
    expect(addedText("Main", "Max 20x", "Personal Claude")).toBe(
      "Main · Max 20x added to Personal Claude",
    );
    expect(addedText("Personal 2", null, "Personal Claude")).toBe(
      "Personal 2 added to Personal Claude",
    );
  });

  const personal = { scope: "personal", planKind: "individual", organizationId: null } as const;
  const spareEntry = {
    key: spare,
    provider: "claudeAgent",
    poolOverride: null,
    ...personal,
  } as const;
  const workEntry = {
    key: work,
    provider: "claudeAgent",
    scope: "work",
    planKind: "organization",
    organizationId: "Work org",
    poolOverride: null,
  } as const;
  const otherOrgEntry = {
    ...workEntry,
    key: AccountKey.make("claudeAgent:3333333333333333:Other org"),
    organizationId: "Other org",
  } as const;
  it.each([
    [
      "the pool that lists the account",
      spareEntry,
      [pool(personalClaude, "personal", [main, spare])],
      "Personal Claude",
    ],
    [
      "its personal pool before the fleet lists the account",
      spareEntry,
      [pool(workClaude, "work", [work]), pool(personalClaude, "personal", [main])],
      "Personal Claude",
    ],
    [
      "its organization's pool before the fleet lists the account",
      workEntry,
      [pool(personalClaude, "personal", [main]), pool(workClaude, "work", [])],
      "Work Claude",
    ],
    [
      "the pool an override names",
      { ...spareEntry, poolOverride: workClaude },
      [pool(personalClaude, "personal", [main]), pool(workClaude, "work", [work])],
      "Work Claude",
    ],
    [
      "a pool's own name",
      spareEntry,
      [pool(personalClaude, "personal", [main, spare], "Late night")],
      "Late night",
    ],
    [
      "a new pool next to one of its kind",
      otherOrgEntry,
      [pool(workClaude, "work", [work])],
      "Work Claude 2",
    ],
    ["the first pool of its kind", spareEntry, [], "Personal Claude"],
  ] as const)("names %s", (_case, entry, pools, name) => {
    expect(addedPoolName(entry, pools)).toBe(name);
  });
});

describe("machine boundary", () => {
  it("refuses a personal account on a work machine, then states the risk", () => {
    expect(boundaryRefusal("personal", "devbox · work")).toBe(
      "devbox · work only takes work accounts, so this personal account isn't added there.",
    );
    expect(boundaryRisk("personal")).toBe(
      "Its login would sit on a work machine, where your employer may be able to read it. Work threads still never use it.",
    );
  });

  it("refuses a work account on a personal machine, then states the risk", () => {
    expect(boundaryRefusal("work", "devbox · biruk")).toBe(
      "devbox · biruk only takes personal accounts, so this work account isn't added there.",
    );
    expect(boundaryRisk("work")).toBe(
      "Its login would sit on a personal machine, outside your employer's control. Personal threads still never use it.",
    );
  });
});
