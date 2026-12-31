import { RegistryContext } from "@effect/atom-react";
import { accountGlance } from "@t3tools/client-runtime/state/account-glance";
import { DEFAULT_ACCOUNT_SWITCHING_SETTINGS } from "@t3tools/contracts/accountSwitching";
import {
  AccountKey,
  AccountPoolKey,
  AccountRegistryError,
  type AccountReadBack,
  type AccountRegistryEntry,
  type AccountRegistrySnapshot,
} from "@t3tools/contracts/accounts";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderAuthState } from "@t3tools/contracts/providerSetup";
import { mergeAccountFleet } from "@t3tools/shared/accountRegistry";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

type Reply = (input: { readonly input: Record<string, unknown> }) => Promise<unknown>;
interface InputProps {
  readonly accessibilityLabel: string;
  readonly value: string;
  readonly editable?: boolean;
  readonly onChangeText: (value: string) => void;
}

const fake = vi.hoisted(() => ({
  calls: [] as Array<readonly [string, Record<string, unknown>]>,
  replies: {} as Record<string, Reply>,
  defaults: {} as Record<string, Reply>,
  inputs: new Map<string, InputProps>(),
  opened: [] as Array<readonly [string, string | undefined]>,
  copied: [] as string[],
  closed: 0,
  glance: { pools: [] as unknown[], fleet: { accounts: [], pools: [] } as unknown },
  authAtom: (_instanceId: string): unknown => {
    throw new Error("auth atoms are set up below");
  },
  phaseAtom: null as unknown,
}));

vi.mock("react-native", () => ({
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Pressable: (props: {
    children?: ReactNode;
    accessibilityLabel?: string;
    disabled?: boolean;
    onPress?: () => void;
  }) => (
    <button
      type="button"
      aria-label={props.accessibilityLabel}
      disabled={props.disabled}
      onClick={props.onPress}
    >
      {props.children}
    </button>
  ),
}));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span data-text="">{children}</span>,
  AppTextInput: (props: InputProps) => {
    fake.inputs.set(props.accessibilityLabel, props);
    return (
      <input
        aria-label={props.accessibilityLabel}
        value={props.value}
        disabled={props.editable === false}
        readOnly
      />
    );
  },
}));
vi.mock("../../components/ui/AppSymbol", () => ({
  SymbolView: ({ name }: { name: string }) => <i data-symbol={name} />,
}));
vi.mock("../../components/ui/Button", () => ({
  Button: (props: {
    label: string;
    tone?: string;
    disabled?: boolean;
    loading?: boolean;
    onPress: () => void;
  }) => (
    <button
      type="button"
      aria-label={props.label}
      data-tone={props.tone ?? "secondary"}
      disabled={Boolean(props.disabled || props.loading)}
      onClick={props.onPress}
    >
      {props.label}
    </button>
  ),
}));
vi.mock("../../components/ui/FitSheet", () => ({
  FitSheet: (props: { header: ReactNode; children: ReactNode }) => (
    <div>
      {props.header}
      {props.children}
    </div>
  ),
}));
vi.mock("../../components/ui/SheetHeader", () => ({
  SheetHeader: (props: { title: string; onCancel?: () => void; onClose?: () => void }) => (
    <header data-title={props.title}>
      <button
        type="button"
        aria-label={props.onCancel ? "Cancel" : "Close"}
        onClick={props.onCancel ?? props.onClose}
      />
    </header>
  ),
}));
vi.mock("../usage/AccountGlanceRow", () => ({ AccountSwatch: () => null }));
vi.mock("../../state/accounts", () => ({
  accountEnvironment: Object.fromEntries(
    ["prepareSignIn", "readBack", "confirm", "discardSignIn", "recheck", "resolveMismatch"].map(
      (name) => [name, { name }],
    ),
  ),
  useAccountGlance: () => fake.glance,
  useEnvironmentLabel: () => (environmentId: string) =>
    environmentId === "devbox-biruk" ? "devbox" : environmentId,
}));
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    ...Object.fromEntries(
      [
        "startProviderAuth",
        "respondProviderAuth",
        "completeProviderAuth",
        "cancelProviderAuth",
      ].map((name) => [name, { name }]),
    ),
    providerAuthState: ({ input }: { input: { instanceId: string } }) =>
      fake.authAtom(input.instanceId),
  },
}));
vi.mock("../../state/query", async () => {
  const { useAtomValue } = await import("@effect/atom-react");
  const { Atom } = await import("effect/reactivity");
  const none = Atom.make(null);
  return {
    useEnvironmentQuery: (atom: Atom.Atom<unknown> | null) => ({
      data: useAtomValue(atom ?? none),
    }),
  };
});
vi.mock("../../state/presentation", () => ({
  environmentPresentations: { connectionPhaseAtom: () => fake.phaseAtom },
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand:
    (command: { name: string }, options: { reportFailure: boolean; reportDefect: boolean }) =>
    (value: { input: Record<string, unknown> }) => {
      // A reported failure is logged with its input, which can hold the pasted code.
      if (options.reportFailure || options.reportDefect) {
        throw new Error(`${command.name} would report failures`);
      }
      fake.calls.push([command.name, value.input]);
      const reply = fake.replies[command.name] ?? fake.defaults[command.name];
      if (!reply) throw new Error(`no reply for ${command.name}`);
      return reply(value);
    },
}));
vi.mock("../../lib/openExternalUrl", () => ({
  tryOpenExternalUrl: (url: string, target?: string) => {
    fake.opened.push([url, target]);
    return Promise.resolve(true);
  },
}));
vi.mock("../../lib/copyTextWithHaptic", () => ({
  tryCopyTextWithHaptic: (value: string) => {
    fake.copied.push(value);
    return Promise.resolve(true);
  },
}));
vi.mock("@react-navigation/native", () => ({
  useNavigation: () => ({
    goBack: () => {
      fake.closed += 1;
    },
  }),
}));

import {
  AccountSignInRouteScreen,
  type AccountSignInRouteParams,
} from "./AccountSignInRouteScreen";

const devbox = EnvironmentId.make("devbox-biruk");
const main = AccountKey.make("claudeAgent:0000000000000000:none");
const work = AccountKey.make("claudeAgent:2222222222222222:Work org");
const plus = AccountKey.make("codex:4444444444444444:none");
const pro = AccountKey.make("codex:3333333333333333:none");
const personalClaude = AccountPoolKey.make("claudeAgent:personal");
const personalCodex = AccountPoolKey.make("codex:personal");
const newClaude = ProviderInstanceId.make("claude-new");
const newCodex = ProviderInstanceId.make("codex-new");
const plusInstance = ProviderInstanceId.make("codex-plus");
const PASTED_CODE = "Kq2Xw7LvT3mZp8RbN4cY6hJ1sD9fA0uE5gW";
const CALLBACK = "http://localhost:54545/callback?code=Zr8Q1x&state=s7Tn";
const CLAUDE_URL = "https://claude.ai/oauth/authorize?code=true&client_id=c";
const CODEX_URL = "https://auth.openai.com/codex/device";
const thursday = DateTime.makeUnsafe("2026-12-24T14:05:00Z");

const success = <A,>(value: A) => Promise.resolve(AsyncResult.success(value));
const failure = (error: unknown) => Promise.resolve(AsyncResult.failure(Cause.fail(error)));
const lost = () => Promise.resolve(AsyncResult.failure(Cause.interrupt()));
const registryError = (reason: AccountRegistryError["reason"], message: string) =>
  new AccountRegistryError({ reason, message });

function entry(
  key: AccountKey,
  label: string | null,
  plan: string | null,
  icon: AccountRegistryEntry["icon"],
  color: string,
): AccountRegistryEntry {
  const [provider, , organization] = key.split(":") as ["claudeAgent" | "codex", string, string];
  const isWork = organization !== "none";
  return {
    key,
    provider,
    organizationId: isWork ? organization : null,
    planKind: isWork ? "organization" : "individual",
    plan,
    scope: isWork ? "work" : "personal",
    label: label as AccountRegistryEntry["label"],
    icon,
    color,
    poolOverride: null,
    createdAt: DateTime.makeUnsafe("2026-12-23T10:00:00Z"),
    updatedAt: DateTime.makeUnsafe("2026-12-23T10:00:00Z"),
  };
}

const plusEntry = entry(plus, "Plus", "plus", "feather", "#737a96");
const proEntry = entry(pro, "Pro", "pro", "zap", "#1597a6");

/** The fleet the sheet reads, merged and laid out by the shared functions it consumes. */
function seedFleet(entries: ReadonlyArray<AccountRegistryEntry>, expired: AccountKey | null) {
  const snapshot: AccountRegistrySnapshot = {
    environmentId: devbox,
    machineScope: "any",
    accounts: entries,
    pools: entries.length
      ? [
          {
            key: personalCodex,
            provider: "codex",
            scope: "personal",
            organizationId: null,
            name: null,
            nameUpdatedAt: null,
            accountKeys: entries.map((member) => member.key),
          },
        ]
      : [],
    signIns: entries.map((member, index) => ({
      instanceId: member.key === plus ? plusInstance : ProviderInstanceId.make(`instance-${index}`),
      accountKey: member.key,
      origin: "addAccount" as const,
      status: member.key === expired ? ("expired" as const) : ("signedIn" as const),
      mismatchKind: null,
      observedAccountKey: member.key,
      loginExpiresAt: null,
      boundaryOverride: false,
      eligibleForAutomatic: member.key !== expired,
      checkedAt: thursday,
    })),
  };
  const fleet = mergeAccountFleet(entries.length ? [snapshot] : []);
  fake.glance = {
    fleet,
    pools: accountGlance({
      fleet,
      readings: [],
      settings: DEFAULT_ACCOUNT_SWITCHING_SETTINGS,
      now: thursday,
    }) as unknown[],
  };
}

function readBackOf(
  instanceId: ProviderInstanceId,
  accountKey: AccountKey,
  plan: string | null,
  options: {
    readonly registered?: AccountRegistryEntry | null;
    readonly verdict?: AccountReadBack["machineVerdict"];
    readonly pool?: AccountPoolKey;
  } = {},
): AccountReadBack {
  const [provider, , organization] = accountKey.split(":") as [
    "claudeAgent" | "codex",
    string,
    string,
  ];
  const isWork = organization !== "none";
  return {
    instanceId,
    identity: {
      provider,
      accountKey,
      organizationId: isWork ? organization : null,
      planKind: isWork ? "organization" : "individual",
      plan,
      loginExpiresAt: null,
    },
    registered: options.registered ?? null,
    derivedPoolKey: options.pool ?? (provider === "codex" ? personalCodex : personalClaude),
    machineVerdict: options.verdict ?? "allowed",
  };
}

function authState(
  instanceId: ProviderInstanceId,
  flowId: string | null,
  phase: ProviderAuthState["phase"],
  interaction: ProviderAuthState["interaction"] = null,
  message: string | null = null,
): ProviderAuthState {
  return {
    instanceId,
    phase,
    flowId,
    authorizationUrl: null,
    expiresAt: null,
    message,
    interaction,
  } as ProviderAuthState;
}

const claudeBrowser = (id = "claude-paste") => ({
  type: "browser" as const,
  id,
  url: CLAUDE_URL,
  requiresConsent: false,
  acceptsCallback: true,
});
const codexDevice = {
  type: "deviceCode" as const,
  id: "codex-device",
  url: CODEX_URL,
  userCode: "QX7M-4KD2",
};

const authSources = new Map<string, Atom.Writable<ProviderAuthState | null>>();
fake.authAtom = (instanceId) => {
  const source = authSources.get(instanceId) ?? Atom.make<ProviderAuthState | null>(null);
  authSources.set(instanceId, source);
  return source;
};
const phase = Atom.make<string>("connected");
fake.phaseAtom = phase;
let registry = AtomRegistry.make();
let flows = 0;

function resetDefaults() {
  flows = 0;
  fake.defaults = {
    prepareSignIn: () =>
      success({
        instanceId: fake.calls.at(-1)?.[1].provider === "codex" ? newCodex : newClaude,
        homePath: "/home/biruk/.t3/accounts/new",
      }),
    startProviderAuth: ({ input }) => {
      flows += 1;
      return success(
        authState(input.instanceId as ProviderInstanceId, `flow-${flows}`, "starting"),
      );
    },
    respondProviderAuth: ({ input }) =>
      success(authState(input.instanceId as ProviderInstanceId, null, "waiting")),
    completeProviderAuth: ({ input }) =>
      success(authState(input.instanceId as ProviderInstanceId, null, "verifying")),
    cancelProviderAuth: ({ input }) =>
      success(authState(input.instanceId as ProviderInstanceId, null, "cancelled")),
    discardSignIn: () => success(undefined),
    recheck: () => success(undefined),
  };
}

afterEach(() => {
  registry = AtomRegistry.make();
  fake.calls = [];
  fake.replies = {};
  fake.inputs = new Map();
  fake.opened = [];
  fake.copied = [];
  fake.closed = 0;
  authSources.clear();
  vi.restoreAllMocks();
});

async function settle() {
  await act(async () => {
    for (let index = 0; index < 20; index += 1) await Promise.resolve();
  });
}

async function render(params: AccountSignInRouteParams) {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  resetDefaults();
  registry.set(phase, "connected");
  const container = document.createElement("div");
  const root = createRoot(container);
  act(() => {
    root.render(
      <RegistryContext.Provider value={registry}>
        <AccountSignInRouteScreen route={{ params }} />
      </RegistryContext.Provider>,
    );
  });
  await settle();
  let mounted = true;
  const unmount = () => {
    if (mounted) act(() => root.unmount());
    mounted = false;
  };
  return {
    container,
    unmount,
    async auth(instanceId: ProviderInstanceId, state: ProviderAuthState) {
      act(() => registry.set(fake.authAtom(instanceId) as Atom.Writable<ProviderAuthState>, state));
      await settle();
    },
    async press(label: string) {
      const button = [...container.querySelectorAll("button")].find(
        (candidate) => candidate.getAttribute("aria-label") === label,
      );
      if (!button) throw new Error(`no button "${label}" in ${JSON.stringify(lines(container))}`);
      if (button.disabled) throw new Error(`"${label}" is disabled`);
      act(() => button.click());
      await settle();
    },
    async type(label: string, value: string) {
      const input = fake.inputs.get(label);
      if (!input) throw new Error(`no field "${label}"`);
      act(() => input.onChangeText(value));
      await settle();
    },
    button(label: string) {
      return (
        [...container.querySelectorAll("button")].find(
          (candidate) => candidate.getAttribute("aria-label") === label,
        ) ?? null
      );
    },
    [Symbol.dispose]: unmount,
  };
}

/** Each outermost text, in reading order. */
function lines(container: ParentNode): string[] {
  return [...container.querySelectorAll("[data-text]")]
    .filter((element) => !element.parentElement?.closest("[data-text]"))
    .map((element) => element.textContent ?? "");
}

const title = (container: HTMLElement) =>
  container.querySelector("header")?.getAttribute("data-title");
const callsTo = (name: string) =>
  fake.calls.filter(([called]) => called === name).map(([, input]) => input);
const FIELD = "Paste the code, or the address the browser ended on";
const FOOTER =
  "The sign-in runs on devbox. RuCode hands the code or address to the CLI; it never sees your password.";
const HELPER = "If the page didn't load (localhost:…), copy its address from the address bar.";

/** Opens Add account → Claude on devbox, up to the paste field. */
async function claudeAtPaste() {
  const screen = await render({ mode: "add", provider: "claudeAgent", environmentId: devbox });
  await screen.auth(newClaude, authState(newClaude, "flow-1", "waiting", claudeBrowser()));
  return screen;
}

describe("Add account → Claude", () => {
  it("prepares a new sign-in on the machine and shows Open claude.ai with one field", async () => {
    seedFleet([], null);
    using screen = await render({ mode: "add", provider: "claudeAgent", environmentId: devbox });
    expect(title(screen.container)).toBe("Sign in to Claude on devbox");
    expect(callsTo("prepareSignIn")).toEqual([{ provider: "claudeAgent" }]);
    expect(callsTo("startProviderAuth")).toEqual([
      { instanceId: newClaude, callbackMode: "client" },
    ]);
    expect(lines(screen.container)).toEqual(["Starting sign-in on devbox…", FOOTER]);

    await screen.auth(newClaude, authState(newClaude, "flow-1", "waiting", claudeBrowser()));
    expect(lines(screen.container)).toEqual([FIELD, HELPER, FOOTER]);
    expect(screen.button("Open claude.ai")?.dataset.tone).toBe("primary");
    expect(screen.button("Continue")?.disabled).toBe(true);
    expect(fake.inputs.has(FIELD)).toBe(true);
  });

  it("walks a pasted code through confirm to done, then closes without discarding", async () => {
    seedFleet([], null);
    fake.replies.readBack = () => success(readBackOf(newClaude, main, "max_20x"));
    fake.replies.confirm = ({ input }) =>
      success({ ...entry(main, input.label as string | null, "max_20x", "house", "#9a5bd8") });
    using screen = await claudeAtPaste();

    await screen.press("Open claude.ai");
    expect(fake.opened).toEqual([[CLAUDE_URL, "provider-auth"]]);

    await screen.type(FIELD, PASTED_CODE);
    expect(callsTo("completeProviderAuth")).toEqual([]);
    expect(screen.button("Continue")?.dataset.tone).toBe("primary");
    expect(screen.button("Open claude.ai")?.dataset.tone).toBe("secondary");
    expect(lines(screen.container)).not.toContain("Callback link · finishing sign-in on devbox");
    await screen.press("Continue");
    expect(callsTo("completeProviderAuth")).toEqual([
      { instanceId: newClaude, flowId: "flow-1", callbackUrl: PASTED_CODE },
    ]);

    await screen.auth(newClaude, authState(newClaude, "flow-1", "verifying"));
    expect(lines(screen.container)).toEqual(["Finishing sign-in on devbox…", FOOTER]);
    await screen.auth(newClaude, authState(newClaude, "flow-1", "succeeded"));
    expect(callsTo("readBack")).toEqual([{ instanceId: newClaude }]);
    expect(lines(screen.container)).toEqual(["Claude · Max 20x · Personal accounts", "Label"]);
    expect(fake.inputs.get("Label")?.value).toBe("Personal");

    await screen.type("Label", "Main");
    await screen.press("Add account");
    expect(callsTo("confirm")).toEqual([
      {
        instanceId: newClaude,
        accountKey: main,
        label: "Main",
        icon: "house",
        color: expect.stringMatching(/^#[0-9a-f]{6}$/),
        poolKey: personalClaude,
        poolOverride: false,
        boundaryOverride: false,
      },
    ]);
    expect(lines(screen.container)).toEqual(["Main · Max 20x added to Personal Claude"]);
    expect(screen.button("Close")).not.toBeNull();

    await screen.press("Done");
    expect(fake.closed).toBe(1);
    screen.unmount();
    expect(callsTo("discardSignIn")).toEqual([]);
  });

  it("registers no label when the prefilled default is kept", async () => {
    seedFleet([], null);
    fake.replies.readBack = () => success(readBackOf(newClaude, main, "max_20x"));
    fake.replies.confirm = () => success(entry(main, null, "max_20x", "house", "#9a5bd8"));
    using screen = await claudeAtPaste();
    await screen.type(FIELD, PASTED_CODE);
    await screen.press("Continue");
    await screen.auth(newClaude, authState(newClaude, "flow-1", "succeeded"));
    await screen.press("Add account");
    expect(callsTo("confirm")).toMatchObject([{ label: null }]);
    expect(lines(screen.container)).toEqual(["Personal · Max 20x added to Personal Claude"]);
  });

  it("sends a pasted localhost address at once and names the machine finishing it", async () => {
    seedFleet([], null);
    using screen = await claudeAtPaste();
    await screen.type(FIELD, CALLBACK);
    expect(callsTo("completeProviderAuth")).toEqual([
      { instanceId: newClaude, flowId: "flow-1", callbackUrl: CALLBACK },
    ]);
    expect(lines(screen.container)).toEqual([
      FIELD,
      "Callback link · finishing sign-in on devbox",
      FOOTER,
    ]);
    expect(screen.container.querySelector('[data-symbol="clock"]')).not.toBeNull();
    await screen.auth(newClaude, authState(newClaude, "flow-1", "verifying"));
    expect(lines(screen.container)).toEqual([
      "Callback link · finishing sign-in on devbox",
      FOOTER,
    ]);
  });

  it("waits for Continue while an address is typed a character at a time", async () => {
    seedFleet([], null);
    using screen = await claudeAtPaste();
    let typed = "";
    for (const character of "http://localhost:5") {
      typed += character;
      await screen.type(FIELD, typed);
    }
    expect(callsTo("completeProviderAuth")).toEqual([]);
  });

  it("accepts the sign-in's consent step before opening the page", async () => {
    seedFleet([], null);
    using screen = await render({ mode: "add", provider: "claudeAgent", environmentId: devbox });
    await screen.auth(
      newClaude,
      authState(newClaude, "flow-1", "waiting", { ...claudeBrowser(), requiresConsent: true }),
    );
    await screen.press("Open claude.ai");
    expect(callsTo("respondProviderAuth")).toEqual([
      {
        instanceId: newClaude,
        flowId: "flow-1",
        interactionId: "claude-paste",
        response: { type: "browser", action: "accept" },
      },
    ]);
    expect(fake.opened).toEqual([[CLAUDE_URL, "provider-auth"]]);
  });
});

describe("Add account → Codex", () => {
  it("shows the device code with Copy code, Open sign-in page and a waiting line that ends on completion", async () => {
    seedFleet([], null);
    fake.replies.readBack = () => success(readBackOf(newCodex, pro, "pro"));
    using screen = await render({ mode: "add", provider: "codex", environmentId: devbox });
    expect(title(screen.container)).toBe("Sign in to Codex on devbox");
    expect(callsTo("startProviderAuth")).toEqual([
      { instanceId: newCodex, callbackMode: "client" },
    ]);
    await screen.auth(newCodex, authState(newCodex, "flow-1", "waiting", codexDevice));
    expect(lines(screen.container)).toEqual([
      "Enter this code at auth.openai.com/codex/device.",
      "QX7M-4KD2",
      "Waiting for you to finish in the browser. This closes on its own.",
      "Browser ended on localhost:1455? Paste the address instead",
      FOOTER,
    ]);
    await screen.press("Copy code");
    expect(fake.copied).toEqual(["QX7M-4KD2"]);
    await screen.press("Open sign-in page");
    expect(fake.opened).toEqual([[CODEX_URL, "provider-auth"]]);

    await screen.auth(newCodex, authState(newCodex, "flow-1", "succeeded"));
    expect(lines(screen.container)).not.toContain(
      "Waiting for you to finish in the browser. This closes on its own.",
    );
    expect(lines(screen.container)).toEqual(["Codex · ChatGPT Pro · Personal accounts", "Label"]);
  });

  it("switches to the callback flow and shows the same field when the browser ended on localhost", async () => {
    seedFleet([], null);
    using screen = await render({ mode: "add", provider: "codex", environmentId: devbox });
    await screen.auth(newCodex, authState(newCodex, "flow-1", "waiting", codexDevice));
    await screen.press("Paste the address the browser ended on");
    expect(callsTo("cancelProviderAuth")).toEqual([{ instanceId: newCodex, flowId: "flow-1" }]);
    expect(callsTo("startProviderAuth")).toEqual([
      { instanceId: newCodex, callbackMode: "client" },
      { instanceId: newCodex, callbackMode: "server" },
    ]);
    // The first flow reporting its cancellation is not this sheet's failure.
    await screen.auth(newCodex, authState(newCodex, "flow-1", "cancelled"));
    await screen.auth(
      newCodex,
      authState(newCodex, "flow-2", "waiting", {
        type: "browser",
        id: "codex-browser",
        url: "https://auth.openai.com/oauth/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A1455",
        requiresConsent: false,
        acceptsCallback: true,
      }),
    );
    expect(lines(screen.container)).toEqual([FIELD, HELPER, FOOTER]);
    expect(screen.button("Open sign-in page")).not.toBeNull();
    await screen.type(FIELD, "http://localhost:1455/auth/callback?code=Pq&state=Tz");
    expect(callsTo("completeProviderAuth")).toEqual([
      {
        instanceId: newCodex,
        flowId: "flow-2",
        callbackUrl: "http://localhost:1455/auth/callback?code=Pq&state=Tz",
      },
    ]);
  });
});

describe("closing before confirming", () => {
  it("discards the pending sign-in and cancels its flow exactly once on Cancel", async () => {
    seedFleet([], null);
    using screen = await claudeAtPaste();
    await screen.press("Cancel");
    expect(callsTo("discardSignIn")).toEqual([{ instanceId: newClaude }]);
    expect(callsTo("cancelProviderAuth")).toEqual([{ instanceId: newClaude, flowId: "flow-1" }]);
    expect(fake.closed).toBe(1);
    screen.unmount();
    expect(callsTo("discardSignIn")).toHaveLength(1);
  });

  it("discards once when the sheet is swiped away at the confirm step", async () => {
    seedFleet([], null);
    fake.replies.readBack = () => success(readBackOf(newClaude, main, "max_20x"));
    using screen = await claudeAtPaste();
    await screen.auth(newClaude, authState(newClaude, "flow-1", "succeeded"));
    screen.unmount();
    expect(callsTo("discardSignIn")).toEqual([{ instanceId: newClaude }]);
    expect(callsTo("cancelProviderAuth")).toEqual([]);
  });

  it("discards a sign-in whose preparation finishes after the sheet closed", async () => {
    seedFleet([], null);
    let finish: (value: unknown) => void = () => {};
    fake.replies.prepareSignIn = () =>
      new Promise((resolve) => {
        finish = resolve;
      });
    using screen = await render({ mode: "add", provider: "claudeAgent", environmentId: devbox });
    await screen.press("Cancel");
    expect(callsTo("discardSignIn")).toEqual([]);
    await act(async () =>
      finish(AsyncResult.success({ instanceId: newClaude, homePath: "/home/biruk/.t3/a" })),
    );
    await settle();
    expect(callsTo("discardSignIn")).toEqual([{ instanceId: newClaude }]);
    expect(callsTo("startProviderAuth")).toEqual([]);
  });
});

describe("machine boundary", () => {
  it("blocks Add account until Sign in anyway, which states the risk and confirms with the override", async () => {
    seedFleet([], null);
    fake.replies.readBack = () =>
      success(readBackOf(newClaude, main, "max_20x", { verdict: "outsideBoundary" }));
    fake.replies.confirm = () => success(entry(main, null, "max_20x", "house", "#9a5bd8"));
    using screen = await claudeAtPaste();
    await screen.auth(newClaude, authState(newClaude, "flow-1", "succeeded"));
    const refusal = "devbox only takes work accounts, so this personal account isn't added there.";
    const risk =
      "Its login would sit on a work machine, where your employer may be able to read it. Work threads still never use it.";
    expect(lines(screen.container)).toEqual([
      "Claude · Max 20x · Personal accounts",
      "Label",
      refusal,
      "Sign in anyway…",
    ]);
    expect(screen.button("Add account")?.disabled).toBe(true);
    expect(screen.button("Sign in anyway")).toBeNull();

    await screen.press("Sign in anyway…");
    expect(lines(screen.container)).toEqual([
      "Claude · Max 20x · Personal accounts",
      "Label",
      refusal,
      risk,
      "Sign in anyway",
    ]);
    expect(screen.button("Add account")?.disabled).toBe(true);
    expect(callsTo("confirm")).toEqual([]);
    await screen.press("Sign in anyway");
    expect(callsTo("confirm")).toMatchObject([{ accountKey: main, boundaryOverride: true }]);
    expect(lines(screen.container)).toEqual(["Personal · Max 20x added to Personal Claude"]);
  });
});

describe("Sign in again", () => {
  const again = {
    mode: "again",
    environmentId: devbox,
    instanceId: plusInstance,
    accountKey: plus,
  } as const;

  it("keeps the account under the title, runs the sign-in on its instance and re-checks it", async () => {
    seedFleet([proEntry, plusEntry], plus);
    fake.replies.readBack = () =>
      success(readBackOf(plusInstance, plus, "plus", { registered: plusEntry }));
    using screen = await render(again);
    expect(title(screen.container)).toBe("Sign in to Codex on devbox");
    expect(callsTo("prepareSignIn")).toEqual([]);
    expect(callsTo("startProviderAuth")).toEqual([
      { instanceId: plusInstance, callbackMode: "client" },
    ]);
    expect(lines(screen.container).slice(0, 2)).toEqual(["Plus", "ChatGPT Plus"]);
    await screen.auth(plusInstance, authState(plusInstance, "flow-1", "succeeded"));
    expect(callsTo("readBack")).toEqual([{ instanceId: plusInstance }]);
    expect(callsTo("recheck")).toEqual([{ instanceId: plusInstance }]);
    expect(callsTo("confirm")).toEqual([]);
    expect(lines(screen.container)).toEqual(["Plus", "ChatGPT Plus", "Signed in again"]);
    await screen.press("Done");
    screen.unmount();
    expect(callsTo("discardSignIn")).toEqual([]);
  });

  it("offers a different account as a new one instead of re-checking", async () => {
    seedFleet([proEntry, plusEntry], plus);
    const spareCodex = AccountKey.make("codex:5555555555555555:none");
    fake.replies.readBack = () => success(readBackOf(plusInstance, spareCodex, "plus"));
    fake.replies.resolveMismatch = () =>
      success(entry(spareCodex, null, "plus", "star", "#4f7ee0"));
    using screen = await render(again);
    await screen.auth(plusInstance, authState(plusInstance, "flow-1", "succeeded"));
    expect(callsTo("recheck")).toEqual([]);
    expect(lines(screen.container)).toEqual([
      "Plus",
      "ChatGPT Plus",
      "A different account signed in on devbox.",
    ]);
    await screen.press("Use as a new account");
    expect(callsTo("resolveMismatch")).toEqual([
      { instanceId: plusInstance, resolution: "registerAsNew" },
    ]);
    expect(lines(screen.container)).toEqual([
      "Plus",
      "ChatGPT Plus",
      "Personal 3 · ChatGPT Plus added to Personal Codex",
    ]);
  });

  it("signs in again from the start when a different account is not wanted", async () => {
    seedFleet([proEntry, plusEntry], plus);
    fake.replies.readBack = () =>
      success(readBackOf(plusInstance, AccountKey.make("codex:5555555555555555:none"), "plus"));
    using screen = await render(again);
    await screen.auth(plusInstance, authState(plusInstance, "flow-1", "succeeded"));
    await screen.press("Try again");
    expect(callsTo("startProviderAuth")).toEqual([
      { instanceId: plusInstance, callbackMode: "client" },
      { instanceId: plusInstance, callbackMode: "client" },
    ]);
  });

  it("cancels its running flow on Cancel and keeps the account's instance", async () => {
    seedFleet([proEntry, plusEntry], plus);
    using screen = await render(again);
    await screen.auth(plusInstance, authState(plusInstance, "flow-1", "waiting", codexDevice));
    await screen.press("Cancel");
    expect(callsTo("cancelProviderAuth")).toEqual([{ instanceId: plusInstance, flowId: "flow-1" }]);
    expect(callsTo("discardSignIn")).toEqual([]);
  });
});

describe("failures", () => {
  it("shows the flow's message with Try again, which starts a new flow", async () => {
    seedFleet([], null);
    using screen = await claudeAtPaste();
    await screen.auth(
      newClaude,
      authState(
        newClaude,
        "flow-1",
        "failed",
        null,
        "Claude Code stopped before it showed a sign-in link.",
      ),
    );
    expect(lines(screen.container)).toEqual([
      "Claude Code stopped before it showed a sign-in link.",
    ]);
    await screen.press("Try again");
    expect(callsTo("startProviderAuth")).toHaveLength(2);
    expect(lines(screen.container)).toEqual(["Starting sign-in on devbox…", FOOTER]);
  });

  it("shows a failed start with Try again", async () => {
    seedFleet([], null);
    fake.replies.startProviderAuth = () => failure(new Error("Claude Code is not installed."));
    using screen = await render({ mode: "add", provider: "claudeAgent", environmentId: devbox });
    expect(lines(screen.container)).toEqual(["Claude Code is not installed."]);
    expect(screen.button("Try again")).not.toBeNull();
  });

  it("shows a failed preparation with Try again, which prepares again", async () => {
    seedFleet([], null);
    fake.replies.prepareSignIn = () =>
      failure(registryError("probeFailed", "devbox did not answer."));
    using screen = await render({ mode: "add", provider: "claudeAgent", environmentId: devbox });
    expect(lines(screen.container)).toEqual(["devbox did not answer."]);
    delete fake.replies.prepareSignIn;
    await screen.press("Try again");
    expect(callsTo("prepareSignIn")).toHaveLength(2);
    expect(callsTo("startProviderAuth")).toEqual([
      { instanceId: newClaude, callbackMode: "client" },
    ]);
  });

  it("shows a failed read back with Try again, which reads it back again", async () => {
    seedFleet([], null);
    fake.replies.readBack = () =>
      failure(registryError("probeFailed", "Could not read the account."));
    using screen = await claudeAtPaste();
    await screen.auth(newClaude, authState(newClaude, "flow-1", "succeeded"));
    expect(lines(screen.container)).toEqual(["Could not read the account."]);
    fake.replies.readBack = () => success(readBackOf(newClaude, main, "max_20x"));
    await screen.press("Try again");
    expect(callsTo("readBack")).toHaveLength(2);
    expect(lines(screen.container)).toEqual(["Claude · Max 20x · Personal accounts", "Label"]);
  });

  it("shows a refused confirm with its message and no Try again it cannot honour", async () => {
    seedFleet([], null);
    fake.replies.readBack = () => success(readBackOf(newClaude, main, "max_20x"));
    fake.replies.confirm = () =>
      failure(registryError("unsupportedLogin", "This login type can't be added."));
    using screen = await claudeAtPaste();
    await screen.auth(newClaude, authState(newClaude, "flow-1", "succeeded"));
    await screen.press("Add account");
    expect(lines(screen.container)).toEqual(["This login type can't be added."]);
    expect(screen.button("Try again")).toBeNull();
  });

  it("keeps a refused code in view with its message and lets it be sent again", async () => {
    seedFleet([], null);
    fake.replies.completeProviderAuth = () =>
      failure(new Error("Paste the code that claude.ai shows, then try again."));
    using screen = await claudeAtPaste();
    await screen.type(FIELD, PASTED_CODE);
    await screen.press("Continue");
    expect(lines(screen.container)).toEqual([
      FIELD,
      HELPER,
      "Paste the code that claude.ai shows, then try again.",
      FOOTER,
    ]);
    expect(screen.button("Continue")?.disabled).toBe(false);
  });
});

describe("a confirm whose reply was lost", () => {
  async function atConfirm(registeredAfter: AccountRegistryEntry | null) {
    seedFleet([], null);
    let reads = 0;
    fake.replies.readBack = () => {
      reads += 1;
      return success(
        readBackOf(newClaude, main, "max_20x", {
          registered: reads === 1 ? null : registeredAfter,
        }),
      );
    };
    fake.replies.confirm = () => lost();
    const screen = await claudeAtPaste();
    await screen.auth(newClaude, authState(newClaude, "flow-1", "succeeded"));
    act(() => registry.set(phase, "reconnecting"));
    await screen.press("Add account");
    return screen;
  }
  const unknown =
    "The connection to devbox dropped before it answered. Checking again once it reconnects.";

  it("reads the account back on reconnect and shows it added, without confirming again", async () => {
    using screen = await atConfirm(entry(main, null, "max_20x", "house", "#9a5bd8"));
    expect(lines(screen.container)).toEqual([
      "Claude · Max 20x · Personal accounts",
      "Label",
      unknown,
    ]);
    expect(screen.button("Add account")?.disabled).toBe(true);
    expect(callsTo("readBack")).toHaveLength(1);
    act(() => registry.set(phase, "connected"));
    await settle();
    expect(callsTo("readBack")).toHaveLength(2);
    expect(callsTo("confirm")).toHaveLength(1);
    expect(lines(screen.container)).toEqual(["Personal · Max 20x added to Personal Claude"]);
  });

  it("offers Try again when the read back shows nothing was added", async () => {
    using screen = await atConfirm(null);
    act(() => registry.set(phase, "connected"));
    await settle();
    expect(callsTo("confirm")).toHaveLength(1);
    expect(lines(screen.container)).toEqual([
      "Claude · Max 20x · Personal accounts",
      "Label",
      "devbox didn't add the account.",
    ]);
    fake.replies.confirm = () => success(entry(main, null, "max_20x", "house", "#9a5bd8"));
    await screen.press("Try again");
    expect(callsTo("confirm")).toHaveLength(2);
    expect(lines(screen.container)).toEqual(["Personal · Max 20x added to Personal Claude"]);
  });
});

describe("privacy", () => {
  it("shows no email address or organization name on a work account's confirm step", async () => {
    seedFleet([], null);
    fake.replies.readBack = () =>
      success(
        readBackOf(newClaude, work, "team", {
          pool: AccountPoolKey.make("claudeAgent:org:Work org"),
        }),
      );
    using screen = await claudeAtPaste();
    await screen.auth(newClaude, authState(newClaude, "flow-1", "succeeded"));
    expect(lines(screen.container)).toEqual(["Claude · Team · Work org", "Label"]);
    expect(fake.inputs.get("Label")?.value).toBe("Work");
    const shown = screen.container.textContent ?? "";
    expect(shown).not.toContain("@");
    expect(shown).not.toContain("2222222222222222");
  });

  it("never puts the pasted text in a log or an error string", async () => {
    seedFleet([], null);
    const logged: unknown[] = [];
    for (const level of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, level).mockImplementation((...args) => logged.push(...args));
    }
    fake.replies.completeProviderAuth = () => failure(new Error("The code was not accepted."));
    using screen = await claudeAtPaste();
    await screen.type(FIELD, PASTED_CODE);
    await screen.press("Continue");
    await screen.type(FIELD, CALLBACK);
    const shownOutsideField = lines(screen.container).join("\n");
    expect(shownOutsideField).toContain("The code was not accepted.");
    expect(shownOutsideField).not.toContain(PASTED_CODE);
    expect(shownOutsideField).not.toContain("Zr8Q1x");
    expect(JSON.stringify(logged.map(String))).not.toContain(PASTED_CODE);
    expect(JSON.stringify(logged.map(String))).not.toContain("Zr8Q1x");
  });
});
