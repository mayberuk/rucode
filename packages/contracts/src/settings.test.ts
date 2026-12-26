import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import { DEFAULT_READ_ALOUD_SETTINGS } from "./readAloud.ts";
import { type CommandId, ProjectId } from "./baseSchemas.ts";
import {
  ProviderDriverKind,
  ProviderInstanceEnvironment,
  ProviderInstanceId,
} from "./providerInstance.ts";
import {
  ClientSettingsPatch,
  ClientSettingsSchema,
  ClaudeSettings,
  DEFAULT_CLIENT_SETTINGS,
  DEFAULT_SERVER_SETTINGS,
  requiredScopesForProjectMutation,
  requiredScopesForServerSettingsPatch,
  resolveIdleCompaction,
  resolveProjectProviderInstanceEnabled,
  resolveProviderInstanceEnabled,
  resolveReportedProviderEnabled,
  ServerSettings,
  ServerSettingsPatch,
  withIdleCompaction,
} from "./settings.ts";

const decodeClientSettings = Schema.decodeUnknownSync(ClientSettingsSchema);
const decodeClientSettingsPatch = Schema.decodeUnknownSync(ClientSettingsPatch);
const encodeClientSettings = Schema.encodeSync(ClientSettingsSchema);
const decodeServerSettings = Schema.decodeUnknownSync(ServerSettings);
const encodeProviderInstanceEnvironment = Schema.encodeSync(ProviderInstanceEnvironment);
const decodeProviderInstanceEnvironment = Schema.decodeSync(ProviderInstanceEnvironment);
// The environment variable shape builds released before secret references decode.
const decodeStringOnlyEnvironment = Schema.decodeUnknownSync(
  Schema.Array(
    Schema.Struct({ name: Schema.String, value: Schema.String, sensitive: Schema.Boolean }),
  ),
);
const decodeServerSettingsPatch = Schema.decodeUnknownSync(ServerSettingsPatch);
const encodeServerSettings = Schema.encodeSync(ServerSettings);
const encodeServerSettingsPatch = Schema.encodeSync(ServerSettingsPatch);
const decodeClaudeSettings = Schema.decodeUnknownSync(ClaudeSettings);

describe("server settings compatibility", () => {
  it("defaults missing settings and leaves them absent from an empty patch", () => {
    expect(decodeServerSettings({})).toMatchObject({
      threadGroupsEnabled: false,
      mcpGatewayEnabled: false,
      dismissedMcpSignIns: [],
      reviewdeskQueueCardEnabled: false,
      threadRecapModelSelection: null,
    });
    expect(decodeServerSettingsPatch({})).toStrictEqual({});
  });

  it.each([
    { threadGroupsEnabled: true },
    { threadGroupsEnabled: false },
    { mcpGatewayEnabled: false, reviewdeskQueueCardEnabled: true },
    { mcpGatewayEnabled: true, reviewdeskQueueCardEnabled: false },
    { dismissedMcpSignIns: ["work", "personal", "work"] },
    { dismissedMcpSignIns: [] },
    { threadRecapModelSelection: { instanceId: "codex", model: "gpt-6-luna" } },
    { threadRecapModelSelection: null },
  ])("preserves the settings in %j and patches only the supplied keys", (input) => {
    const settings = decodeServerSettings(input);
    expect(settings).toMatchObject(input);
    expect(encodeServerSettings(settings)).toMatchObject(input);
    expect(decodeServerSettingsPatch(input)).toStrictEqual(input);
  });

  it.each([
    { threadGroupsEnabled: "true" },
    { mcpGatewayEnabled: 1 },
    { reviewdeskQueueCardEnabled: null },
    { dismissedMcpSignIns: "work" },
    { dismissedMcpSignIns: ["work", 1] },
    { threadRecapModelSelection: { model: "gpt-6-luna" } },
  ])("rejects malformed settings and patches %j", (input) => {
    expect(() => decodeServerSettings(input)).toThrow();
    expect(() => decodeServerSettingsPatch(input)).toThrow();
  });
});

const DEFAULT_SWITCHING_RULES = {
  automatic: true,
  moveAtFiveHourLeftPercent: 5,
  moveAtWeeklyLeftPercent: 2,
  moveWhenIdleLeftPercent: 10,
  idleAfterMinutes: 60,
  waitIfResetWithinMinutes: 15,
  extraRoomPercent: 15,
  compactOverTokens: 200_000,
};

describe("ServerSettings.accountSwitching", () => {
  it("defaults missing rules and leaves them absent from an empty patch", () => {
    expect(decodeServerSettings({}).accountSwitching).toStrictEqual(DEFAULT_SWITCHING_RULES);
    expect(decodeServerSettingsPatch({})).not.toHaveProperty("accountSwitching");
  });

  it("patches the whole struct", () => {
    const accountSwitching = { ...DEFAULT_SWITCHING_RULES, automatic: false, idleAfterMinutes: 90 };
    expect(decodeServerSettingsPatch({ accountSwitching })).toStrictEqual({ accountSwitching });
  });

  it.each([
    { moveAtFiveHourLeftPercent: 51 },
    { idleAfterMinutes: 4 },
    { compactOverTokens: 49_999 },
  ])("rejects a patch with %j", (change) => {
    const accountSwitching = { ...DEFAULT_SWITCHING_RULES, ...change };
    expect(() => decodeServerSettingsPatch({ accountSwitching })).toThrow();
  });
});

it("defaults missing or blank Slack commands and accepts trimmed executable paths", () => {
  expect(DEFAULT_SERVER_SETTINGS.slack.command).toBe("mcp-gateway");
  expect(decodeServerSettings({}).slack.command).toBe("mcp-gateway");
  expect(decodeServerSettings({ slack: {} }).slack.command).toBe("mcp-gateway");
  expect(decodeServerSettings({ slack: { command: "" } }).slack.command).toBe("mcp-gateway");
  expect(decodeServerSettings({ slack: { command: "  " } }).slack.command).toBe("mcp-gateway");
  expect(decodeServerSettings({ slack: { command: " /opt/bin/mcp-gateway " } }).slack.command).toBe(
    "/opt/bin/mcp-gateway",
  );
  expect(decodeServerSettingsPatch({ slack: { command: "/opt/bin/mcp-gateway" } })).toEqual({
    slack: { command: "/opt/bin/mcp-gateway" },
  });
  expect(decodeServerSettingsPatch({ slack: { command: "  " } })).toEqual({
    slack: { command: "" },
  });
  expect(() => decodeServerSettings({ slack: null })).toThrow();
  expect(() => decodeServerSettings({ slack: { command: 123 } })).toThrow();
});

describe("storage cleanup settings", () => {
  it("keeps cleanup disabled for existing installations", () => {
    expect(decodeServerSettings({}).worktreeCleanup).toBeNull();
    expect(decodeServerSettings({}).storageCleanup).toEqual({
      worktreeAfterDays: null,
      worktreeSettledAfterDays: null,
      worktreeOnMerge: false,
      worktreeOnDelete: false,
      worktreeUnchanged: false,
      worktreeKeepWhen: "uncommitted-changes",
      browserArtifactsAfterDays: null,
      logsAfterDays: null,
    });
  });

  it("decodes older custom rules with the default local-file policy", () => {
    const settings = decodeServerSettings({
      worktreeCleanup: {
        mode: "custom",
        rules: {
          worktreeAfterDays: 8,
          worktreeOnMerge: false,
          worktreeOnDelete: false,
          worktreeUnchanged: false,
        },
      },
    });
    expect(settings.worktreeCleanup).toMatchObject({
      rules: { worktreeKeepWhen: "uncommitted-changes" },
    });
    expect(
      decodeServerSettingsPatch({ storageCleanup: { worktreeKeepWhen: "tracked-changes" } }),
    ).toEqual({ storageCleanup: { worktreeKeepWhen: "tracked-changes" } });
    expect(() =>
      decodeServerSettingsPatch({ storageCleanup: { worktreeKeepWhen: "unknown" } }),
    ).toThrow();
  });
});

describe("ClientSettings sidebar layout", () => {
  const decodeStoredClientSettingsJson = Schema.decodeSync(
    Schema.fromJsonString(ClientSettingsSchema),
  );

  it("defaults to separate grouping and sidebar folders disabled", () => {
    const settings = decodeClientSettings({});
    expect(settings.sidebarProjectGroupingMode).toBe("separate");
    expect(settings).toHaveProperty("boringSidebarEnabled", false);
    expect(settings).not.toHaveProperty("sidebarLayout");
    expect(settings).not.toHaveProperty("sidebarNeedsYouFirst");
    expect(decodeClientSettingsPatch({})).not.toHaveProperty("boringSidebarEnabled");
  });

  it.each([
    [{}, false],
    [{ sidebarWorkingShelfEnabled: true }, true],
    [{ sidebarWorkingShelfEnabled: false }, false],
  ] as const)("decodes stored %j to a Working shelf of %s", (stored, shown) => {
    expect(decodeClientSettings(stored)).toHaveProperty("sidebarWorkingShelfEnabled", shown);
  });

  it.each([false, true])("keeps boringSidebarEnabled set to %s", (boringSidebarEnabled) => {
    const stored = { boringSidebarEnabled, boringSidebarMultilineRows: true };
    for (const settings of [
      decodeClientSettings(stored),
      decodeStoredClientSettingsJson(JSON.stringify(stored)),
    ]) {
      expect(settings.boringSidebarMultilineRows).toBe(true);
      expect(settings).toHaveProperty("boringSidebarEnabled", boringSidebarEnabled);
      expect(encodeClientSettings(settings)).toHaveProperty(
        "boringSidebarEnabled",
        boringSidebarEnabled,
      );
    }
    expect(decodeClientSettingsPatch({ boringSidebarEnabled })).toEqual({ boringSidebarEnabled });
  });

  it.each([
    { stored: { sidebarLayout: "projects" }, folders: true },
    { stored: { sidebarLayout: "projects", boringSidebarEnabled: false }, folders: false },
    { stored: { sidebarLayout: "projects", boringSidebarEnabled: true }, folders: true },
    { stored: { sidebarLayout: "list" }, folders: false },
    { stored: { sidebarLayout: "list", boringSidebarEnabled: true }, folders: true },
    { stored: { sidebarLayout: "grid" }, folders: false },
    { stored: { sidebarLayout: null }, folders: false },
    { stored: { sidebarLayout: 0 }, folders: false },
    { stored: { sidebarNeedsYouFirst: false }, folders: false },
  ])("decodes $stored to boringSidebarEnabled $folders", ({ stored, folders }) => {
    for (const settings of [
      decodeClientSettings(stored),
      decodeStoredClientSettingsJson(JSON.stringify(stored)),
    ]) {
      expect(settings.boringSidebarEnabled).toBe(folders);
      expect(settings).not.toHaveProperty("sidebarLayout");
      expect(settings).not.toHaveProperty("sidebarNeedsYouFirst");
    }
  });

  it("encodes neither retired key and keeps the mapped value on a round trip", () => {
    const decoded = decodeClientSettings({ sidebarLayout: "projects", sidebarNeedsYouFirst: true });
    const encoded = encodeClientSettings(decoded);
    expect(encoded).not.toHaveProperty("sidebarLayout");
    expect(encoded).not.toHaveProperty("sidebarNeedsYouFirst");
    expect(encoded).toHaveProperty("boringSidebarEnabled", true);
    expect(decodeClientSettings(encoded).boringSidebarEnabled).toBe(true);
  });

  it("ignores a retired sidebar layout in a client settings patch", () => {
    expect(decodeClientSettingsPatch({ sidebarLayout: "projects" })).toEqual({});
  });

  it("keeps the struct fields on the schema", () => {
    expect(Object.keys(ClientSettingsSchema.fields)).toContain("boringSidebarEnabled");
    expect(Object.keys(ClientSettingsSchema.fields)).not.toContain("sidebarLayout");
    expect(Object.keys(ClientSettingsSchema.fields)).not.toContain("sidebarNeedsYouFirst");
  });

  it("rejects a non-boolean sidebar folders setting", () => {
    const input = { boringSidebarEnabled: "false" };
    expect(() => decodeClientSettings(input)).toThrow();
    expect(() => decodeClientSettingsPatch(input)).toThrow();
  });
});

describe("thread recap offer settings", () => {
  it("defaults missing thresholds to one hour and leaves empty patches empty", () => {
    expect(decodeClientSettings({}).threadRecapOfferAfter).toBe("1h");
    expect(DEFAULT_CLIENT_SETTINGS.threadRecapOfferAfter).toBe("1h");
    expect(decodeClientSettingsPatch({})).toStrictEqual({});
  });

  it.each(["off", "30m", "1h", "4h", "1d"])("preserves the threshold %s", (threshold) => {
    const input = { threadRecapOfferAfter: threshold };
    expect(decodeClientSettings(input).threadRecapOfferAfter).toBe(threshold);
    expect(decodeClientSettingsPatch(input)).toStrictEqual(input);
  });

  it("rejects an unsupported threshold", () => {
    const input = { threadRecapOfferAfter: "2h" };
    expect(() => decodeClientSettings(input)).toThrow(/threadRecapOfferAfter/);
    expect(() => decodeClientSettingsPatch(input)).toThrow(/threadRecapOfferAfter/);
  });
});

describe("ServerSettings secret providers", () => {
  it("stores a provider environment secret reference in a layout older builds still decode", () => {
    const providerInstances = (secret: unknown) => ({
      codex: {
        driver: "codex",
        environment: [
          { name: "OPENAI_API_KEY", sensitive: true, value: "", secret },
          { name: "BASE_URL", value: "https://example.test" },
        ],
      },
    });
    const secret = { provider: "personal", reference: "op://Private/OpenAI/credential" };
    const environment = decodeServerSettings({ providerInstances: providerInstances(secret) })
      .providerInstances[ProviderInstanceId.make("codex")]?.environment;
    expect(environment).toEqual([
      { name: "OPENAI_API_KEY", value: secret, sensitive: true },
      { name: "BASE_URL", value: "https://example.test", sensitive: false },
    ]);

    const encoded = encodeProviderInstanceEnvironment(environment ?? []);
    expect(encoded).toEqual([
      { name: "OPENAI_API_KEY", value: "", sensitive: true, secret },
      { name: "BASE_URL", value: "https://example.test", sensitive: false },
    ]);
    expect(decodeProviderInstanceEnvironment(encoded)).toEqual(environment);
    expect(decodeStringOnlyEnvironment(encoded)).toEqual([
      { name: "OPENAI_API_KEY", value: "", sensitive: true },
      { name: "BASE_URL", value: "https://example.test", sensitive: false },
    ]);

    for (const invalid of [
      { provider: "My Vault", reference: "op://a/b/c" },
      { provider: "personal", reference: " " },
      { provider: "personal", reference: "op://Private/OpenAI\n/credential" },
      { provider: "personal", reference: "x".repeat(1025) },
    ]) {
      expect(() =>
        decodeServerSettings({ providerInstances: providerInstances(invalid) }),
      ).toThrow();
    }
  });
});

describe("custom model settings", () => {
  const capabilities = {
    optionDescriptors: [
      {
        id: "effort",
        label: "Reasoning",
        type: "select",
        options: [{ id: "high", label: "High", isDefault: true }],
      },
    ],
  };

  it("accepts legacy bare slugs alongside full entries", () => {
    const decoded = decodeClaudeSettings({
      customModels: ["bare-slug", { slug: "named", name: "Named", capabilities }],
    });
    expect(decoded.customModels).toEqual([
      "bare-slug",
      { slug: "named", name: "Named", capabilities },
    ]);
  });
});

describe("resolveIdleCompaction", () => {
  it("lets a Claude instance override the global default", () => {
    const settings = decodeServerSettings({
      idleCompaction: "off",
      providerInstances: {
        claude_work: { driver: "claudeAgent", config: { idleCompaction: "onReturn" } },
        claude_personal: { driver: "claudeAgent" },
      },
    });
    expect(resolveIdleCompaction(settings, ProviderInstanceId.make("claude_work"))).toBe(
      "onReturn",
    );
    expect(resolveIdleCompaction(settings, ProviderInstanceId.make("claude_personal"))).toBe("off");
    expect(resolveIdleCompaction(settings, ProviderInstanceId.make("claudeAgent"))).toBe("off");
  });

  it("keeps the legacy switch a boolean, as shipped clients decode it", () => {
    const encode = Schema.encodeSync(Schema.toCodecJson(ServerSettings));
    for (const mode of ["onReturn", "beforeCacheExpires", "off"] as const) {
      const encoded = encode(withIdleCompaction(DEFAULT_SERVER_SETTINGS, mode)) as {
        readonly compactIdleThreads: unknown;
        readonly idleCompaction: unknown;
      };
      expect(encoded.compactIdleThreads).toBe(mode === "beforeCacheExpires");
      expect(encoded.idleCompaction).toBe(mode);
    }
  });
});

describe("ClientSettings quit confirmation", () => {
  it.each([
    [true, "hold"],
    [false, "direct"],
  ] as const)("migrates the legacy %s value to %s", (legacyValue, mode) => {
    const settings = decodeClientSettings({ confirmQuit: legacyValue });

    expect(settings.confirmQuit).toBe(mode);
    expect(encodeClientSettings(settings).confirmQuit).toBe(mode);
  });
});

describe("provider enabled defaults", () => {
  it("resolves instance enabled state with explicit false winning", () => {
    const cursor = ProviderDriverKind.make("cursor");
    const codex = ProviderDriverKind.make("codex");
    expect(resolveProviderInstanceEnabled({ driver: cursor, config: {} })).toBe(false);
    expect(resolveProviderInstanceEnabled({ driver: codex, config: {} })).toBe(true);
    expect(
      resolveProviderInstanceEnabled({ driver: ProviderDriverKind.make("ollama"), config: {} }),
    ).toBe(true);
    expect(resolveProviderInstanceEnabled({ driver: cursor, enabled: true, config: {} })).toBe(
      true,
    );
    expect(resolveProviderInstanceEnabled({ driver: codex, enabled: false, config: {} })).toBe(
      false,
    );
    expect(resolveProviderInstanceEnabled({ driver: cursor, config: { enabled: true } })).toBe(
      true,
    );
    expect(
      resolveProviderInstanceEnabled({ driver: cursor, enabled: true, config: { enabled: false } }),
    ).toBe(false);
    expect(
      resolveProviderInstanceEnabled({ driver: codex, enabled: false, config: { enabled: true } }),
    ).toBe(false);
  });
});

describe("ServerSettings notes directory", () => {
  it.each([
    { name: "absent", input: {}, expected: {} },
    {
      name: "a single character",
      input: { notesDirectory: "~" },
      expected: { notesDirectory: "~" },
    },
    {
      name: "a path with surrounding whitespace",
      input: { notesDirectory: " /work/project notes/ " },
      expected: { notesDirectory: "/work/project notes/" },
    },
    { name: "empty", input: { notesDirectory: "" }, expected: null },
    { name: "blank", input: { notesDirectory: " \t\n " }, expected: null },
    { name: "undefined", input: { notesDirectory: undefined }, expected: null },
    { name: "a number", input: { notesDirectory: 0 }, expected: null },
  ])("decodes a notes directory that is $name in settings and patches", ({ input, expected }) => {
    if (expected === null) {
      expect(() => decodeServerSettings(input)).toThrow();
      expect(() => decodeServerSettingsPatch(input)).toThrow();
      return;
    }

    const settings = decodeServerSettings(input);
    expect(Object.hasOwn(settings, "notesDirectory")).toBe(
      Object.hasOwn(expected, "notesDirectory"),
    );
    expect(settings.notesDirectory).toBe(expected.notesDirectory);
    expect(decodeServerSettingsPatch(input)).toStrictEqual(expected);
  });

  it("accepts null in a patch to clear the notes directory", () => {
    expect(decodeServerSettingsPatch({ notesDirectory: null })).toStrictEqual({
      notesDirectory: null,
    });
  });

  it("trims a non-null patch value and rejects one that is empty after trimming", () => {
    expect(decodeServerSettingsPatch({ notesDirectory: "  /notes  " })).toStrictEqual({
      notesDirectory: "/notes",
    });
    expect(() => decodeServerSettingsPatch({ notesDirectory: "   " })).toThrow();
  });

  it("never decodes stored settings to a null notes directory", () => {
    expect(() => decodeServerSettings({ notesDirectory: null })).toThrow();
  });

  it.each(["~/Notes", "/home/a/Notes", "C:\\Users\\a\\Notes", "D:/Notes", "\\\\nas\\share\\Notes"])(
    "accepts the absolute folder %s in a patch",
    (notesDirectory) => {
      expect(decodeServerSettingsPatch({ notesDirectory })).toStrictEqual({ notesDirectory });
    },
  );

  it.each(["Notes", "./notes", "notes/../x", "~Notes", "C:", "C:notes", "/", "//", "C:\\", "\\\\"])(
    "refuses the relative or root folder %s in a patch",
    (notesDirectory) => {
      expect(() => decodeServerSettingsPatch({ notesDirectory })).toThrow();
    },
  );

  it("still decodes a relative folder an older server stored, which the tracker refuses", () => {
    expect(decodeServerSettings({ notesDirectory: "Notes" }).notesDirectory).toBe("Notes");
  });

  it("needs the filesystem scopes to choose a notes folder, but not to clear it", () => {
    expect(
      new Set(requiredScopesForServerSettingsPatch({ notesDirectory: "/home/a/Notes" })),
    ).toEqual(new Set(["settings:write", "filesystem:read", "filesystem:write"]));
    expect(requiredScopesForServerSettingsPatch({ notesDirectory: null })).toEqual([
      "settings:write",
    ]);
    expect(requiredScopesForServerSettingsPatch({ worktreesDirectory: "/trees" })).toEqual([
      "settings:write",
    ]);
  });
});

describe("ServerSettings.linkAddress", () => {
  it("needs access authority, since everyone's copied links lead there", () => {
    expect(requiredScopesForServerSettingsPatch({ linkAddress: "https://box.example" })).toEqual([
      "access:write",
    ]);
  });

  it("accepts only web addresses, and never fails the settings file on a hand edit", () => {
    for (const linkAddress of ["", "https://box.example", "http://10.0.0.4:3773/"]) {
      expect(decodeServerSettingsPatch({ linkAddress })).toEqual({ linkAddress });
    }
    for (const linkAddress of ["box.example", "javascript:alert(1)", "https://a@b.example"]) {
      expect(() => decodeServerSettingsPatch({ linkAddress })).toThrow();
    }
    expect(decodeServerSettings({ linkAddress: "box.example" }).linkAddress).toBe("box.example");
  });
});

describe("ServerSettings.sourceControlWritingStyle", () => {
  it.each([
    { legacy: "", mode: "repo_conventions", customInstructions: "" },
    {
      legacy: "  Prefer concise wording.\nKeep issue references.  ",
      mode: "custom",
      customInstructions: "Prefer concise wording.\nKeep issue references.",
    },
  ])("normalizes legacy writing style $legacy in snapshots only", ({ legacy, ...expected }) => {
    const style = { ...expected, followChangeRequestTemplates: true };
    for (const [input, normalized] of [
      [{ sourceControlWritingStyle: legacy }, { sourceControlWritingStyle: style }],
      [
        { projectSettingsOverrides: { project: { sourceControlWritingStyle: legacy } } },
        { projectSettingsOverrides: { project: { sourceControlWritingStyle: style } } },
      ],
    ] as const) {
      const settings = decodeServerSettings(input);
      expect(settings).toMatchObject(normalized);
      expect(encodeServerSettings(settings)).toMatchObject(normalized);
      expect(() => decodeServerSettingsPatch(input)).toThrow();
    }
  });
});

const decodeDeviceHostSettings = Schema.decodeSync(ServerSettings);

it("validates remote device hosts and rejects ambiguous host ids", () => {
  // test-policy: allow fixed-port — port is decoded settings data, never bound
  const host = { id: "mini", label: "Mac mini", target: "user@mini", port: 2222 };
  // Hosts saved before Expo hosts existed have no `kind`; they are SSH hosts.
  expect(decodeDeviceHostSettings({ deviceHosts: [host] }).deviceHosts).toEqual([
    { kind: "ssh", ...host },
  ]);
  expect(() => decodeDeviceHostSettings({ deviceHosts: [host, host] })).toThrow();
  expect(() => decodeDeviceHostSettings({ deviceHosts: [{ ...host, id: "local" }] })).toThrow();
  expect(() =>
    decodeDeviceHostSettings({ deviceHosts: [{ ...host, target: "-oProxyCommand=bad" }] }),
  ).toThrow();
  expect(() => decodeDeviceHostSettings({ deviceHosts: [{ ...host, port: 0 }] })).toThrow();
});

describe("ServerSettings project overrides across versions", () => {
  it("sends back an override key from a newer server when an older client edits the entry", () => {
    const projectId = ProjectId.make("project-a");
    // As an older client reads a newer server's settings, with one key it does not know.
    const entry = decodeServerSettings({
      projectSettingsOverrides: {
        [projectId]: { defaultAutoPull: true, addedByNewerServer: { mode: "kept" } },
      },
    }).projectSettingsOverrides[projectId];

    const sent = encodeServerSettingsPatch({
      projectSettingsOverrides: { [projectId]: { ...entry, defaultAutoPull: false } },
    });

    expect(decodeServerSettingsPatch(sent).projectSettingsOverrides?.[projectId]).toEqual({
      defaultAutoPull: false,
      addedByNewerServer: { mode: "kept" },
    });
  });
});

describe("resolveReportedProviderEnabled", () => {
  const instanceId = ProviderInstanceId.make("grok");
  const projectId = ProjectId.make("project-a");
  const grok = { driver: ProviderDriverKind.make("grok"), enabled: true };
  const settings: ServerSettings = {
    ...DEFAULT_SERVER_SETTINGS,
    providerInstances: { [instanceId]: grok },
  };
  // Older servers omit `availability`.
  const live = {
    instanceId,
    driver: "grok",
    enabled: true,
    installed: true,
    auth: { status: "authenticated" },
  };

  it("keeps a legacy Grok an older server still runs selectable", () => {
    expect(resolveReportedProviderEnabled(settings, null, live)).toBe(true);
    expect(
      resolveReportedProviderEnabled(settings, null, { ...live, auth: { status: "unknown" } }),
    ).toBe(true);
    expect(
      resolveReportedProviderEnabled(settings, null, {
        ...live,
        auth: { status: "unauthenticated" },
      }),
    ).toBe(false);
    expect(
      resolveReportedProviderEnabled(settings, null, {
        ...live,
        installed: false,
        availability: "unavailable",
      }),
    ).toBe(false);
  });

  it("still honors every off switch for a live legacy Grok", () => {
    const off = (instance: ServerSettings["providerInstances"][ProviderInstanceId]) =>
      resolveReportedProviderEnabled(
        { ...settings, providerInstances: { [instanceId]: instance } },
        null,
        live,
      );
    expect(off({ ...grok, enabled: false })).toBe(false);
    expect(off({ driver: grok.driver, config: { enabled: false } })).toBe(false);
    expect(
      resolveReportedProviderEnabled(
        {
          ...settings,
          projectSettingsOverrides: {
            [projectId]: { providerInstances: { [instanceId]: { enabled: false } } },
          },
        },
        projectId,
        live,
      ),
    ).toBe(false);
  });
});

describe("resolveProjectProviderInstanceEnabled", () => {
  const projectId = "project-a" as ProjectId;
  const instanceId = ProviderInstanceId.make("codex_work");

  it("lets a project disable an instance the machine enabled", () => {
    const settings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        [instanceId]: { driver: ProviderDriverKind.make("codex"), enabled: true },
      },
      projectSettingsOverrides: {
        [projectId]: { providerInstances: { [instanceId]: { enabled: false } } },
      },
    };
    expect(resolveProjectProviderInstanceEnabled(settings, projectId, instanceId)).toBe(false);
  });
});

describe("requiredScopesForProjectMutation", () => {
  it("adds the settings scope only when a mutation carries scripts", () => {
    const projectId = "project-1" as ProjectId;
    const commandId = "command-1" as CommandId;
    expect(
      requiredScopesForProjectMutation({ type: "project.update", commandId, projectId }),
    ).toEqual(["orchestration:operate"]);
    expect(
      requiredScopesForProjectMutation({
        type: "project.update",
        commandId,
        projectId,
        scripts: [],
      }),
    ).toEqual(["orchestration:operate", "settings:write"]);
  });
});

describe("ServerSettings outbound defaults", () => {
  it("keeps review asks off for settings without a saved preference", () => {
    expect(decodeServerSettings({}).reviewAskEnabled).toBe(false);
  });

  it("defaults GitLab stream hosts to an empty map", () => {
    expect(DEFAULT_SERVER_SETTINGS.gitlabStreamHosts).toEqual({});
    expect(decodeServerSettings({}).gitlabStreamHosts).toEqual({});
    expect(decodeServerSettingsPatch({})).not.toHaveProperty("gitlabStreamHosts");
  });

  it("keeps the upstream model list and version lookups off until the user switches them on", () => {
    expect(decodeServerSettings({}).enableProviderUpdateChecks).toBe(false);
    expect(DEFAULT_SERVER_SETTINGS.enableProviderUpdateChecks).toBe(false);
    expect(decodeServerSettingsPatch({})).not.toHaveProperty("enableProviderUpdateChecks");
  });

  it.each([false, true])("keeps provider update checks set to %s", (enableProviderUpdateChecks) => {
    const input = { enableProviderUpdateChecks };
    expect(decodeServerSettings(input).enableProviderUpdateChecks).toBe(enableProviderUpdateChecks);
    expect(decodeServerSettingsPatch(input)).toEqual(input);
  });

  it("rejects a non-boolean provider update checks setting", () => {
    const input = { enableProviderUpdateChecks: "false" };
    expect(() => decodeServerSettings(input)).toThrow();
    expect(() => decodeServerSettingsPatch(input)).toThrow();
  });
});

describe("server model preferences", () => {
  it("distinguishes unmigrated lists from deliberately cleared lists", () => {
    expect(decodeServerSettings({})).toMatchObject({
      favorites: null,
      providerModelPreferences: null,
    });
    const input = { favorites: [], providerModelPreferences: {} };
    expect(encodeServerSettings(decodeServerSettings(input))).toMatchObject(input);
    expect(decodeServerSettingsPatch(input)).toEqual(input);
  });
});

it.each(["chatgpt", "openai"])(
  "disables retired %s read aloud without resetting other preferences",
  (provider) => {
    const settings = decodeClientSettings({
      speechCorrectionWord: "correct",
      readAloud: {
        ...DEFAULT_READ_ALOUD_SETTINGS,
        provider,
        speed: 1.25,
        backgroundPlayback: false,
      },
    });
    expect(settings.readAloud).toEqual({
      ...DEFAULT_READ_ALOUD_SETTINGS,
      provider: "off",
      speed: 1.25,
      backgroundPlayback: false,
    });
    expect(settings.speechCorrectionWord).toBe("correct");
  },
);

describe("ServerSettings sidebar workspaces", () => {
  const icons = [
    "house",
    "briefcase",
    "sparkles",
    "cpu",
    "folder",
    "monitor",
    "laptop",
    "hash",
  ] as const;
  const colors = ["violet", "teal", "blue", "green", "amber", "rose"] as const;
  const work = {
    id: "work",
    name: "Work",
    icon: "briefcase",
    iconColor: "blue",
    theme: null,
    environmentIds: ["env-work"],
    coordinatorEnvironmentId: "env-work",
  };
  const personal = {
    ...work,
    id: "personal",
    name: "Personal",
    icon: "house",
    theme: "t3-chat",
    environmentIds: [],
    coordinatorEnvironmentId: null,
  };
  const numbered = (count: number) =>
    Array.from({ length: count }, (_, index) => ({
      ...personal,
      id: `space-${index}`,
      icon: icons[index % icons.length],
      iconColor: colors[index % colors.length],
    }));
  const malformed = [
    ["an unknown icon", { ...work, id: "bad", icon: "rocket" }],
    ["an unknown icon colour", { ...work, id: "bad", iconColor: "pink" }],
    ["a 41 character name", { ...work, id: "bad", name: "n".repeat(41) }],
    ["a blank name", { ...work, id: "bad", name: "   " }],
    ["a 41 character id", { ...work, id: "a".repeat(41) }],
    ["an upper case id", { ...work, id: "Work" }],
    ["an id starting with a dash", { ...work, id: "-work" }],
    ["a missing field", { id: "bad", name: "Bad" }],
    ["a value that is not an object", "work"],
  ] as const;

  it("reads an absent list as empty", () => {
    expect(decodeServerSettings({}).sidebarProfiles).toEqual([]);
  });

  it.each(malformed)("drops a saved entry with %s and keeps the rest", (_label, bad) => {
    const settings = decodeServerSettings({
      sidebarProfiles: [work, bad, personal],
      hideTaggedThreads: true,
    });
    expect(settings.sidebarProfiles).toEqual([work, personal]);
    expect(settings.hideTaggedThreads).toBe(true);
  });

  it("keeps the first of two saved entries that share an id", () => {
    expect(
      decodeServerSettings({ sidebarProfiles: [work, { ...personal, id: "work" }, personal] })
        .sidebarProfiles,
    ).toEqual([work, personal]);
  });

  it("accepts a change at every limit", () => {
    const limits = [{ ...personal, id: "a".repeat(40), name: "n".repeat(40) }, ...numbered(7)];
    expect(decodeServerSettingsPatch({ sidebarProfiles: limits }).sidebarProfiles).toEqual(limits);
  });

  it.each<readonly [string, ReadonlyArray<unknown>]>([
    ...malformed.map(([label, bad]) => [label, [work, bad]] as const),
    ["nine entries", numbered(9)],
    ["a repeated id", [work, { ...personal, id: "work" }]],
    ["one coordinator login twice", [work, { ...personal, coordinatorEnvironmentId: "env-work" }]],
  ])("refuses a change with %s", (_label, sidebarProfiles) => {
    expect(() => decodeServerSettingsPatch({ sidebarProfiles })).toThrow();
  });
});

describe("ServerSettings Chief and quiet hours", () => {
  const stored = {
    chiefThreadId: "thread-chief",
    phoneQuietHoursEnabled: false,
    phoneQuietHoursFrom: "23:15",
    phoneQuietHoursTo: "06:30",
    hideTaggedThreads: true,
  };

  it("reads a settings file without them as no Chief and quiet from 22:00 to 07:00", () => {
    expect(decodeServerSettings({})).toMatchObject({
      chiefThreadId: null,
      phoneQuietHoursEnabled: true,
      phoneQuietHoursFrom: "22:00",
      phoneQuietHoursTo: "07:00",
    });
  });

  it.each([
    stored,
    { ...stored, phoneQuietHoursFrom: "00:00", phoneQuietHoursTo: "23:59" },
    { ...stored, phoneQuietHoursFrom: "19:00", phoneQuietHoursTo: "09:59" },
  ])("keeps the stored values in %j", (input) => {
    const settings = decodeServerSettings(input);
    expect(settings).toMatchObject(input);
    expect(encodeServerSettings(settings)).toMatchObject(input);
  });

  const notTimes = [
    "24:00",
    "12:60",
    "7:00",
    "07:0",
    "22:00:00",
    " 22:00",
    "22.00",
    "",
    2200,
    null,
  ];

  it.each(notTimes)("reads a stored start time of %j as 22:00 and keeps the rest", (bad) => {
    expect(decodeServerSettings({ ...stored, phoneQuietHoursFrom: bad })).toMatchObject({
      ...stored,
      phoneQuietHoursFrom: "22:00",
    });
  });

  it.each(notTimes)("reads a stored end time of %j as 07:00 and keeps the rest", (bad) => {
    expect(decodeServerSettings({ ...stored, phoneQuietHoursTo: bad })).toMatchObject({
      ...stored,
      phoneQuietHoursTo: "07:00",
    });
  });

  it.each(["", "   ", 42, { id: "thread-chief" }])(
    "reads a stored Chief of %j as no Chief and keeps the rest",
    (bad) => {
      expect(decodeServerSettings({ ...stored, chiefThreadId: bad })).toMatchObject({
        ...stored,
        chiefThreadId: null,
      });
    },
  );

  it.each([
    { chiefThreadId: "thread-chief" },
    { chiefThreadId: null },
    { phoneQuietHoursEnabled: false },
    { phoneQuietHoursFrom: "00:00" },
    { phoneQuietHoursTo: "23:59" },
  ])("patches only the supplied key in %j", (patch) => {
    expect(decodeServerSettingsPatch(patch)).toStrictEqual(patch);
  });

  it.each([
    { chiefThreadId: "" },
    { phoneQuietHoursEnabled: "yes" },
    { phoneQuietHoursFrom: "24:00" },
    { phoneQuietHoursTo: "7:00" },
  ])("refuses the change %j", (patch) => {
    expect(() => decodeServerSettingsPatch(patch)).toThrow();
  });
});
