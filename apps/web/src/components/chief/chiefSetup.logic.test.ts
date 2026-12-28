import {
  type AccountPoolBook,
  AccountPoolKey,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type SidebarProfile,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { ProviderInstanceEntry } from "../../providerInstances";
import { setupAccounts, type SetupChat, setupChats } from "./chiefSetup.logic";

const devbox = EnvironmentId.make("devbox");
const stamp = { at: 10, by: devbox };
const claude = ProviderDriverKind.make("claudeAgent");

const pool = (id: string, owner: string | null) => ({
  id: AccountPoolKey.make(id),
  provider: "claudeAgent" as const,
  existence: { removed: false, stamp, replacedBy: null },
  settings: {
    name: null,
    owner,
    switchAutomatically: true,
    keep: { _tag: "percent" as const, left: 2 },
    stamp,
  },
});
const instance = (instanceId: string, poolId: string, sharesLoginOf: string | null = null) => ({
  environmentId: devbox,
  instanceId: ProviderInstanceId.make(instanceId),
  accountKey: null,
  poolId: AccountPoolKey.make(poolId),
  sharesLoginOf: sharesLoginOf === null ? null : ProviderInstanceId.make(sharesLoginOf),
  stamp,
});
/** The machine's own saved default is the personal pool, as on the real work machine. */
const book: AccountPoolBook = {
  version: 1,
  accounts: [],
  pools: [pool("claude:personal", null), pool("claude:acme", "org:acme"), pool("mine", "personal")],
  memberships: [],
  machineDefaults: [
    {
      environmentId: devbox,
      provider: "claudeAgent",
      poolId: AccountPoolKey.make("claude:personal"),
      stamp,
    },
  ],
  instances: [
    instance("home", "claude:personal"),
    instance("acme", "claude:acme"),
    instance("mine", "mine"),
    instance("driver", "claude:acme", "acme"),
  ],
};
const entry = (instanceId: string) =>
  ({
    instanceId: ProviderInstanceId.make(instanceId),
    driverKind: claude,
    displayName: instanceId,
    enabled: true,
    installed: true,
    isAvailable: true,
    models: [{ slug: "opus", name: "Claude Opus" }],
  }) as unknown as ProviderInstanceEntry;
const entries = ["driver", "home", "mine", "acme"].map(entry);
const workspace = (id: string) => ({ id, name: id }) as SidebarProfile;

const picked = (id: string) =>
  setupAccounts(book, devbox, workspace(id), entries).map((account) => account.providerInstanceId);

describe("setupAccounts", () => {
  it("offers a work machine only its company account, whatever its saved default is", () => {
    expect(picked("work")).toEqual(["acme"]);
  });

  it("puts a personal machine's own accounts first", () => {
    expect(picked("personal")).toEqual(["home", "mine", "acme"]);
  });

  it("falls back to the signed-in providers on a server without account pools", () => {
    const accounts = setupAccounts(null, devbox, null, [entry("claude")]);
    expect(accounts).toMatchObject([{ providerInstanceId: "claude", name: "claude" }]);
  });
});

describe("setupChats", () => {
  const chat = (id: string, fields: Partial<SetupChat> = {}): SetupChat => ({
    id,
    name: "Chief",
    model: "opus",
    instanceId: "acme",
    poolId: null,
    pinned: false,
    watched: false,
    ...fields,
  });
  const offered = (chats: ReadonlyArray<SetupChat>, id = "personal") =>
    setupChats(chats, book, devbox, workspace(id)).map((entry_) => entry_.id);

  it("leads with the pinned chat called Chief, then the newest one", () => {
    const chats = [
      chat("plan", { name: "Release plan", pinned: true }),
      chat("newest"),
      chat("older"),
      chat("pinned", { pinned: true }),
    ];
    expect(offered(chats)).toEqual(["pinned", "newest", "older", "plan"]);
  });

  it("leaves out a work machine's chat that runs on a personal account", () => {
    const chats = [chat("home", { instanceId: "home" }), chat("driver", { instanceId: "driver" })];
    expect(offered(chats, "work")).toEqual(["driver"]);
    expect(offered(chats)).toEqual(["home", "driver"]);
  });
});
