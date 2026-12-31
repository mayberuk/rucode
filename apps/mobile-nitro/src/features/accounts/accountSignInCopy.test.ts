import type { GlancePool } from "@t3tools/client-runtime/state/account-glance";
import type { AccountSignInStep } from "@t3tools/client-runtime/state/account-sign-in-flow";
import {
  AccountKey,
  type AccountLabel,
  AccountPoolKey,
  AccountRegistryError,
  type AccountReadBack,
  type AccountRegistryEntry,
} from "@t3tools/contracts/accounts";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderAuthState } from "@t3tools/contracts/providerSetup";
import { mergeAccountFleet } from "@t3tools/shared/accountRegistry";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const fake = vi.hoisted(() => ({
  calls: [] as Array<readonly [string, unknown]>,
  replies: {} as Record<string, () => Promise<unknown>>,
  opened: [] as Array<string>,
  openResult: true,
  sheets: [] as Array<{ title: string; dismiss: () => void }>,
}));

vi.mock("@t3tools/client-runtime/state/runtime", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  runAtomCommand: (_registry: unknown, command: { name: string }, value: unknown) => {
    fake.calls.push([command.name, value]);
    const reply = fake.replies[command.name];
    if (!reply) throw new Error(`unexpected command ${command.name}`);
    return reply();
  },
}));
vi.mock("nitro-ui-renderer", () => ({
  ViewController: function ViewController() {},
  renderRoot: () => {},
}));
vi.mock("app-t3uikit", () => ({
  T3UIKit: class {
    presentSheet(
      _controller: unknown,
      title: string,
      _placeholder: string,
      _fitsContent: boolean,
      _search: unknown,
      dismiss: () => void,
    ) {
      fake.sheets.push({ title, dismiss });
    }
  },
}));
const commandsNamed = vi.hoisted(
  () => (names: ReadonlyArray<string>) => Object.fromEntries(names.map((name) => [name, { name }])),
);
vi.mock("../../state/accounts.ts", () => ({
  accountEnvironment: commandsNamed([
    "prepareSignIn",
    "readBack",
    "confirm",
    "discardSignIn",
    "recheck",
    "resolveMismatch",
  ]),
}));
vi.mock("../../state/server.ts", () => ({
  serverEnvironment: commandsNamed([
    "startProviderAuth",
    "respondProviderAuth",
    "completeProviderAuth",
    "cancelProviderAuth",
  ]),
}));
vi.mock("../../state/environments.ts", () => ({}));
vi.mock("../../platform/native.ts", () => ({
  t3Platform: () => ({
    openURL: async (url: string) => {
      fake.opened.push(url);
      return fake.openResult;
    },
  }),
}));
vi.mock("../../ui/Button.tsx", () => ({}));
vi.mock("../../ui/Icon.tsx", () => ({}));
vi.mock("../../ui/Pressable.tsx", () => ({}));
vi.mock("../../ui/ScrollPage.tsx", () => ({}));
vi.mock("../../ui/theme.ts", () => ({}));
vi.mock("../../ui/uikit.ts", () => ({}));

import { openAccountSignInSheet } from "./AccountSignInScreen.tsx";
import {
  addAccountChoices,
  addedPoolName,
  addedText,
  boundaryRefusal,
  boundaryRisk,
  callbackLine,
  chosenLabel,
  defaultLabelText,
  doneLine,
  identityLine,
  signInFooter,
  signInTitle,
  signInView,
} from "./accountSignInCopy.ts";

const devbox = EnvironmentId.make("devbox-biruk");
const instance = ProviderInstanceId.make("claude-new");
const main = AccountKey.make("claudeAgent:main:none");
const work = AccountKey.make("claudeAgent:work:org-1");
const personalClaude = AccountPoolKey.make("claudeAgent:personal");
const CALLBACK = "http://localhost:54545/callback?code=Zr8Q1x&state=s7Tn";
const CODE = "Zr8Q1x#s7Tn";
const URL_CLAUDE = "https://claude.ai/oauth/authorize?code=true&client_id=c";

const success = (value: unknown) => () => Promise.resolve(AsyncResult.success(value));
const failure = (error: unknown) => () => Promise.resolve(AsyncResult.failure(Cause.fail(error)));
const lost = () => Promise.resolve(AsyncResult.failure(Cause.interrupt()));

/** A reply held back until the test resolves it; `called` settles when the command is sent. */
function deferred() {
  let resolve!: (value: unknown) => void;
  let sent!: () => void;
  const promise = new Promise<unknown>((done) => {
    resolve = (value) => done(AsyncResult.success(value));
  });
  const called = new Promise<void>((done) => {
    sent = done;
  });
  const reply = () => {
    sent();
    return promise;
  };
  return { reply, resolve, called };
}

function entry(key: AccountKey, label: string | null = null): AccountRegistryEntry {
  const isWork = !key.endsWith(":none");
  return {
    key,
    provider: "claudeAgent",
    organizationId: isWork ? "org-1" : null,
    planKind: isWork ? "organization" : "individual",
    plan: "max_20x",
    scope: isWork ? "work" : "personal",
    label: label as AccountRegistryEntry["label"],
    icon: "house",
    color: "#9a5bd8",
    poolOverride: null,
    createdAt: DateTime.makeUnsafe("2026-12-23T10:00:00Z"),
    updatedAt: DateTime.makeUnsafe("2026-12-23T10:00:00Z"),
  };
}

function readBack(
  key: AccountKey,
  options: {
    registered?: AccountRegistryEntry;
    verdict?: AccountReadBack["machineVerdict"];
  } = {},
): AccountReadBack {
  const isWork = !key.endsWith(":none");
  return {
    instanceId: instance,
    identity: {
      provider: "claudeAgent",
      accountKey: key,
      organizationId: isWork ? "org-1" : null,
      planKind: isWork ? "organization" : "individual",
      plan: "max_20x",
      loginExpiresAt: null,
    },
    registered: options.registered ?? null,
    derivedPoolKey: personalClaude,
    machineVerdict: options.verdict ?? "allowed",
  };
}

function auth(
  flowId: string,
  phase: ProviderAuthState["phase"],
  message: string | null = null,
): ProviderAuthState {
  return {
    instanceId: instance,
    phase,
    flowId,
    authorizationUrl: null,
    expiresAt: null,
    message,
    interaction: null,
  };
}

const emptyFleet = mergeAccountFleet([]);
const sheet = () => fake.sheets.at(-1)!;
const named = (name: string) =>
  fake.calls.filter(([called]) => called === name).map(([, value]) => value);
const names = () => fake.calls.map(([called]) => called);

function openAdd() {
  return openAccountSignInSheet({
    mode: { _tag: "add", provider: "claudeAgent", environmentId: devbox },
    provider: "claudeAgent",
    machine: "devbox",
    fleet: emptyFleet,
  });
}

function openAgain() {
  return openAccountSignInSheet({
    mode: { _tag: "again", environmentId: devbox, instanceId: instance, accountKey: main },
    provider: "claudeAgent",
    machine: "devbox",
    fleet: emptyFleet,
  });
}

/** An add sheet whose CLI finished and whose account has been read back. */
async function atConfirm(back = readBack(main)) {
  const session = openAdd();
  await session.started;
  fake.replies.readBack = success(back);
  await session.followAuth(auth("flow-1", "succeeded"));
  return session;
}

beforeEach(() => {
  if (fake.sheets.length > 0) sheet().dismiss();
  fake.calls.length = 0;
  fake.opened.length = 0;
  fake.sheets.length = 0;
  fake.openResult = true;
  fake.replies = {
    prepareSignIn: success({ instanceId: instance }),
    startProviderAuth: success({ flowId: "flow-1" }),
    cancelProviderAuth: success({}),
    discardSignIn: success({}),
  };
});

describe("adding an account", () => {
  it("opens a sheet for the picked provider and machine and starts its sign-in", async () => {
    const session = openAccountSignInSheet({
      mode: { _tag: "add", provider: "codex", environmentId: devbox },
      provider: "codex",
      machine: "devbox",
      fleet: emptyFleet,
    });
    await session.started;
    expect(sheet().title).toBe("Sign in to Codex on devbox");
    expect(fake.calls).toEqual([
      ["prepareSignIn", { environmentId: devbox, input: { provider: "codex" } }],
      [
        "startProviderAuth",
        { environmentId: devbox, input: { instanceId: instance, callbackMode: "client" } },
      ],
    ]);
  });

  it("sends a pasted localhost address at once", async () => {
    const session = openAdd();
    await session.started;
    fake.replies.completeProviderAuth = success({});
    await session.edit(CALLBACK);
    expect(named("completeProviderAuth")).toEqual([
      {
        environmentId: devbox,
        input: { instanceId: instance, flowId: "flow-1", callbackUrl: CALLBACK },
      },
    ]);
    expect(session.getSnapshot().sentCallback).toBe(true);
  });

  it("waits for Continue for a typed address or a pasted code", async () => {
    const session = openAdd();
    await session.started;
    for (let length = 1; length <= CALLBACK.length; length += 1) {
      await session.edit(CALLBACK.slice(0, length));
    }
    await session.edit("");
    await session.edit(CODE);
    expect(named("completeProviderAuth")).toEqual([]);
    fake.replies.completeProviderAuth = success({});
    await session.send();
    expect(named("completeProviderAuth")).toMatchObject([{ input: { callbackUrl: CODE } }]);
    expect(session.getSnapshot().sentCallback).toBe(false);
  });

  it("keeps a refused code with its message so it can be sent again", async () => {
    const session = openAdd();
    await session.started;
    await session.edit(CODE);
    fake.replies.completeProviderAuth = failure(new Error("That code has expired."));
    await session.send();
    expect(session.getSnapshot()).toMatchObject({
      draft: CODE,
      notice: "That code has expired.",
      step: { _tag: "signingIn" },
    });
  });

  it("reads the account back and confirms it into its derived pool with the default label", async () => {
    const session = await atConfirm();
    expect(named("readBack")).toEqual([{ environmentId: devbox, input: { instanceId: instance } }]);
    const step = session.getSnapshot().step as Extract<AccountSignInStep, { _tag: "confirm" }>;
    fake.replies.confirm = success(entry(main));
    await session.addAccount(false);
    expect(named("confirm")).toEqual([
      {
        environmentId: devbox,
        input: {
          instanceId: instance,
          accountKey: main,
          label: null,
          icon: step.defaults.icon,
          color: step.defaults.color,
          poolKey: personalClaude,
          poolOverride: false,
          boundaryOverride: false,
        },
      },
    ]);
    expect(session.getSnapshot().step).toEqual({ _tag: "done", entry: entry(main) });
    sheet().dismiss();
    expect(names()).not.toContain("discardSignIn");
    expect(names()).not.toContain("cancelProviderAuth");
  });

  it("confirms the label the owner typed", async () => {
    const session = await atConfirm();
    session.setLabel("  Side project ");
    fake.replies.confirm = success(entry(main, "Side project"));
    await session.addAccount(false);
    expect(named("confirm")).toMatchObject([{ input: { label: "Side project" } }]);
  });

  it("ignores the state of a flow that is not its own", async () => {
    const session = openAdd();
    await session.started;
    await session.followAuth(auth("someone-else", "succeeded"));
    expect(session.getSnapshot().step._tag).toBe("signingIn");
    expect(names()).not.toContain("readBack");
  });

  it("accepts the consent step before opening the page, and stays put if refused", async () => {
    const session = openAdd();
    await session.started;
    const consent = {
      type: "browser" as const,
      id: "step-1",
      url: URL_CLAUDE,
      requiresConsent: true,
    };
    fake.replies.respondProviderAuth = failure(new Error("Consent refused."));
    await session.openSignIn(consent);
    expect(fake.opened).toEqual([]);
    expect(session.getSnapshot().notice).toBe("Consent refused.");
    fake.replies.respondProviderAuth = success({});
    await session.openSignIn(consent);
    expect(named("respondProviderAuth")[1]).toEqual({
      environmentId: devbox,
      input: {
        instanceId: instance,
        flowId: "flow-1",
        interactionId: "step-1",
        response: { type: "browser", action: "accept" },
      },
    });
    expect(fake.opened).toEqual([URL_CLAUDE]);
    expect(session.getSnapshot().notice).toBeNull();
  });

  it("says when the sign-in page cannot be opened", async () => {
    const session = openAdd();
    await session.started;
    fake.openResult = false;
    await session.openSignIn({ type: "deviceCode", id: "d", url: URL_CLAUDE, userCode: "QX7M" });
    expect(session.getSnapshot().notice).toBe("Could not open the sign-in page.");
  });

  it("restarts with a callback flow when the browser ended on localhost", async () => {
    const session = openAdd();
    await session.started;
    fake.replies.startProviderAuth = success({ flowId: "flow-2" });
    await session.pasteAddressInstead();
    expect(fake.calls.slice(2)).toEqual([
      [
        "cancelProviderAuth",
        { environmentId: devbox, input: { instanceId: instance, flowId: "flow-1" } },
      ],
      [
        "startProviderAuth",
        { environmentId: devbox, input: { instanceId: instance, callbackMode: "server" } },
      ],
    ]);
  });
});

describe("closing before confirming", () => {
  const cancelled = { environmentId: devbox, input: { instanceId: instance, flowId: "flow-1" } };
  const discarded = { environmentId: devbox, input: { instanceId: instance } };

  it("cancels the flow and discards the pending sign-in exactly once", async () => {
    const session = openAdd();
    await session.started;
    sheet().dismiss();
    sheet().dismiss();
    session.release();
    expect(named("cancelProviderAuth")).toEqual([cancelled]);
    expect(named("discardSignIn")).toEqual([discarded]);
  });

  it("discards at the confirm step without cancelling the finished flow", async () => {
    await atConfirm();
    sheet().dismiss();
    expect(named("cancelProviderAuth")).toEqual([]);
    expect(named("discardSignIn")).toEqual([discarded]);
  });

  it("discards a preparation that finishes after the close", async () => {
    const preparing = deferred();
    fake.replies.prepareSignIn = preparing.reply;
    const session = openAdd();
    sheet().dismiss();
    preparing.resolve({ instanceId: instance });
    await session.started;
    expect(names()).toEqual(["prepareSignIn", "discardSignIn"]);
    expect(named("discardSignIn")).toEqual([discarded]);
  });

  it("cancels a flow that starts after the close", async () => {
    const starting = deferred();
    fake.replies.startProviderAuth = starting.reply;
    const session = openAdd();
    await starting.called;
    sheet().dismiss();
    starting.resolve({ flowId: "flow-1" });
    await session.started;
    expect(named("cancelProviderAuth")).toEqual([cancelled]);
    expect(named("discardSignIn")).toEqual([discarded]);
  });
});

describe("the machine boundary", () => {
  it("confirms only after the risk is revealed, with the override", async () => {
    const session = await atConfirm(readBack(main, { verdict: "outsideBoundary" }));
    await session.addAccount(false);
    await session.addAccount(true);
    expect(named("confirm")).toEqual([]);
    expect(session.getSnapshot().step).toMatchObject({ showOverride: false });
    session.revealOverride();
    expect(session.getSnapshot().step).toMatchObject({ showOverride: true });
    expect(named("confirm")).toEqual([]);
    fake.replies.confirm = success(entry(main));
    await session.addAccount(true);
    expect(named("confirm")).toMatchObject([{ input: { boundaryOverride: true } }]);
  });
});

describe("signing in again", () => {
  it("runs on the account's instance, re-checks it and never discards it", async () => {
    const session = openAgain();
    await session.started;
    expect(names()).toEqual(["startProviderAuth"]);
    fake.replies.readBack = success(readBack(main, { registered: entry(main) }));
    fake.replies.recheck = success({});
    await session.followAuth(auth("flow-1", "succeeded"));
    expect(named("recheck")).toEqual([{ environmentId: devbox, input: { instanceId: instance } }]);
    expect(session.getSnapshot().step._tag).toBe("done");
    sheet().dismiss();
    expect(names()).not.toContain("discardSignIn");
  });

  it("offers a different account as a new one, or signs in again", async () => {
    const session = openAgain();
    await session.started;
    fake.replies.readBack = success(readBack(work));
    await session.followAuth(auth("flow-1", "succeeded"));
    expect(session.getSnapshot().step).toMatchObject({ _tag: "mismatch" });
    expect(names()).not.toContain("recheck");
    await session.retry();
    expect(named("startProviderAuth")).toHaveLength(2);
    await session.followAuth(auth("flow-1", "succeeded"));
    fake.replies.resolveMismatch = success(entry(work));
    await session.registerAsNewAccount();
    expect(named("resolveMismatch")).toEqual([
      { environmentId: devbox, input: { instanceId: instance, resolution: "registerAsNew" } },
    ]);
    expect(session.getSnapshot().step).toEqual({ _tag: "done", entry: entry(work) });
  });
});

describe("a failed sign-in", () => {
  it("shows the flow's message and Try again starts a new flow", async () => {
    const session = openAdd();
    await session.started;
    await session.followAuth(auth("flow-1", "failed", "Sign-in was denied."));
    expect(session.getSnapshot()).toMatchObject({
      failure: "Sign-in was denied.",
      step: { _tag: "failed", retryable: true },
    });
    await session.retry();
    expect(session.getSnapshot()).toMatchObject({ failure: null, step: { _tag: "signingIn" } });
    expect(named("startProviderAuth")).toHaveLength(2);
  });

  it.each(["prepareSignIn", "startProviderAuth"])(
    "shows a failed %s and tries it again",
    async (command) => {
      const reply = fake.replies[command]!;
      fake.replies[command] = failure(new Error("The CLI did not answer."));
      const session = openAdd();
      await session.started;
      expect(session.getSnapshot()).toMatchObject({
        failure: "The CLI did not answer.",
        step: { _tag: "failed", retryable: true },
      });
      fake.replies[command] = reply;
      await session.retry();
      expect(session.getSnapshot().step._tag).toBe("signingIn");
      expect(named(command)).toHaveLength(2);
    },
  );

  it("shows a refused confirm with no Try again it cannot honour", async () => {
    const session = await atConfirm();
    fake.replies.confirm = failure(
      new AccountRegistryError({
        reason: "unsupportedLogin",
        message: "API keys are not supported.",
      }),
    );
    await session.addAccount(false);
    expect(session.getSnapshot().step).toMatchObject({ _tag: "failed", retryable: false });
    expect(session.getSnapshot().failure).toContain("API keys are not supported.");
    await session.retry();
    expect(named("confirm")).toHaveLength(1);
    expect(named("readBack")).toHaveLength(1);
  });

  it("shows a failed read back and reads it again", async () => {
    const session = openAdd();
    await session.started;
    fake.replies.readBack = failure(new Error("The CLI did not answer."));
    await session.followAuth(auth("flow-1", "succeeded"));
    expect(session.getSnapshot().step).toMatchObject({ _tag: "failed", retryable: true });
    fake.replies.readBack = success(readBack(main));
    await session.retry();
    expect(session.getSnapshot().step._tag).toBe("confirm");
    expect(named("readBack")).toHaveLength(2);
  });
});

describe("a confirm whose reply was lost", () => {
  async function lostConfirm() {
    const session = await atConfirm();
    fake.replies.confirm = lost;
    await session.addAccount(false);
    expect(session.getSnapshot().outcome).toBe("unknown");
    return session;
  }

  it("reads the account back and shows it added without confirming again", async () => {
    const session = await lostConfirm();
    fake.replies.readBack = success(readBack(main, { registered: entry(main) }));
    await session.recoverConfirm();
    expect(session.getSnapshot().step).toEqual({ _tag: "done", entry: entry(main) });
    expect(named("confirm")).toHaveLength(1);
  });

  it("reports nothing added when the read back shows none", async () => {
    const session = await lostConfirm();
    fake.replies.readBack = success(readBack(main));
    await session.recoverConfirm();
    expect(session.getSnapshot()).toMatchObject({ outcome: "notAdded", step: { _tag: "confirm" } });
  });
});

describe("sheet content for a flow step", () => {
  const device = {
    type: "deviceCode" as const,
    id: "d",
    url: "https://auth.openai.com/codex/device",
    userCode: "QX7M-4KD2",
  };
  const browser = {
    type: "browser" as const,
    id: "b",
    url: URL_CLAUDE,
    requiresConsent: false,
  };
  const signingIn: AccountSignInStep = { _tag: "signingIn", instanceId: instance };
  const view = (
    step: AccountSignInStep,
    flow: Pick<ProviderAuthState, "phase" | "interaction"> | null,
    provider: "claudeAgent" | "codex" = "claudeAgent",
    sentCallback = false,
  ) => signInView({ step, flow, provider, machine: "devbox", sentCallback });

  it.each<[string, ReturnType<typeof view>, object]>([
    ["preparing", view({ _tag: "preparing" }, null), { line: "Starting sign-in on devbox…" }],
    ["no flow state yet", view(signingIn, null), { line: "Starting sign-in on devbox…" }],
    [
      "reading back",
      view({ _tag: "readingBack", instanceId: instance }, null),
      { line: "Reading the account on devbox…" },
    ],
    [
      "verifying",
      view(signingIn, { phase: "verifying", interaction: null }),
      { line: "Finishing sign-in on devbox…" },
    ],
    [
      "verifying a pasted address",
      view(signingIn, { phase: "verifying", interaction: null }, "claudeAgent", true),
      { line: "Callback link · finishing sign-in on devbox" },
    ],
  ])("is a status line while %s", (_name, actual, expected) => {
    expect(actual).toEqual({ _tag: "status", ...expected });
  });

  it("shows the device code, or the browser page with the paste field when it takes one", () => {
    expect(view(signingIn, { phase: "waiting", interaction: device }, "codex")).toEqual({
      _tag: "deviceCode",
      interaction: device,
      linkLabel: "auth.openai.com/codex/device",
    });
    expect(view(signingIn, { phase: "waiting", interaction: browser })).toEqual({
      _tag: "browser",
      interaction: browser,
      openLabel: "Open claude.ai",
      paste: true,
    });
    const noCallback = { ...browser, acceptsCallback: false };
    expect(view(signingIn, { phase: "waiting", interaction: noCallback }, "codex")).toEqual({
      _tag: "browser",
      interaction: noCallback,
      openLabel: "Open sign-in page",
      paste: false,
    });
  });

  it.each(["confirm", "mismatch", "failed", "done"] as const)("passes %s through", (tag) => {
    expect(view({ _tag: tag } as AccountSignInStep, null)).toEqual({ _tag: tag });
  });
});

const personalMain = AccountKey.make("claudeAgent:0000000000000000:none");
const spare = AccountKey.make("claudeAgent:1111111111111111:none");
const orgWork = AccountKey.make("claudeAgent:2222222222222222:Work org");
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
    key: orgWork,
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
      [pool(personalClaude, "personal", [personalMain, spare])],
      "Personal Claude",
    ],
    [
      "its personal pool before the fleet lists the account",
      spareEntry,
      [pool(workClaude, "work", [orgWork]), pool(personalClaude, "personal", [personalMain])],
      "Personal Claude",
    ],
    [
      "its organization's pool before the fleet lists the account",
      workEntry,
      [pool(personalClaude, "personal", [personalMain]), pool(workClaude, "work", [])],
      "Work Claude",
    ],
    [
      "the pool an override names",
      { ...spareEntry, poolOverride: workClaude },
      [pool(personalClaude, "personal", [personalMain]), pool(workClaude, "work", [orgWork])],
      "Work Claude",
    ],
    [
      "a pool's own name",
      spareEntry,
      [pool(personalClaude, "personal", [personalMain, spare], "Late night")],
      "Late night",
    ],
    [
      "a new pool next to one of its kind",
      otherOrgEntry,
      [pool(workClaude, "work", [orgWork])],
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

describe("the done line and the Add account menu", () => {
  it("names the added account by its label and pool", () => {
    expect(
      doneLine({
        entry: entry(main, "Spare"),
        mode: { _tag: "add", provider: "claudeAgent", environmentId: devbox },
        fleet: emptyFleet,
        pools: [],
      }),
    ).toBe("Spare · Max 20x added to Personal Claude");
  });

  it.each([
    ["the same account", entry(main)],
    ["no registry entry", null],
  ])("says signed in again for %s", (_name, added) => {
    expect(
      doneLine({
        entry: added,
        mode: { _tag: "again", environmentId: devbox, instanceId: instance, accountKey: main },
        fleet: emptyFleet,
        pools: [],
      }),
    ).toBe("Signed in again");
  });

  it("offers Claude and Codex on each machine, naming the machine when there is more than one", () => {
    const mac = { environmentId: EnvironmentId.make("mac"), label: "MacBook" };
    const box = { environmentId: devbox, label: "devbox" };
    expect(addAccountChoices([box])).toEqual([
      { id: "claudeAgent:devbox-biruk", title: "Claude", provider: "claudeAgent", machine: box },
      { id: "codex:devbox-biruk", title: "Codex", provider: "codex", machine: box },
    ]);
    expect(addAccountChoices([box, mac]).map((c) => [c.id, c.subtitle])).toEqual([
      ["claudeAgent:devbox-biruk", "devbox"],
      ["codex:devbox-biruk", "devbox"],
      ["claudeAgent:mac", "MacBook"],
      ["codex:mac", "MacBook"],
    ]);
  });
});
