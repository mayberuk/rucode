import { describe, expect, it } from "vite-plus/test";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import {
  AssetCreateUrlInput,
  AssetCreateUrlResult,
  AttachmentCreateUploadUrlResult,
  SOURCE_CONTROL_MEDIA_ASSET,
} from "./assets.ts";
import { ThreadId } from "./baseSchemas.ts";
import { ORCHESTRATION_V2_WS_METHODS } from "./orchestrationV2.ts";
import { WS_METHODS, WsRpcGroup, PeerLinksLinkInput } from "./rpc.ts";
import * as RpcSchema from "effect/rpc/RpcSchema";
import { AccountPoolSnapshot } from "./accountPools.ts";
import { AccountReadBack, AccountRegistryEntry, AccountRegistrySnapshot } from "./accounts.ts";
import { AccountSwitchList, AccountSwitchListInput } from "./accountSwitching.ts";
import { AuthSourceControlWriteScope } from "./auth.ts";
import { clientRpcRequiredScopes } from "./clientRpcPermissions.ts";
import { IssueSnapshotInput, IssueSnapshotResult } from "./issue.ts";
import {
  PluginBoardMoveInput,
  PluginBoardMoveResult,
  PluginDispatchReadiness,
  PluginInitiativeCloseInput,
  PluginInitiativeCloseResult,
  PluginInitiativeDropInput,
  PluginInitiativeDropResult,
  PluginInitiativeReopenInput,
  PluginInitiativeReopenResult,
} from "./pluginCards.ts";
import {
  ReviewAskRecord,
  ReviewAskSearchPeopleInput,
  ReviewAskSendInput,
  ReviewAskSuggestInput,
  ReviewAskThreadInput,
  ReviewerSuggestions,
} from "./reviewAsk.ts";

const decodeSearchPeopleSuccess = Schema.decodeSync(
  WsRpcGroup.requests.get("reviewAsk.searchPeople")!.successSchema,
);
const subscribeAccountsRpc = WsRpcGroup.requests.get("accounts.subscribe")!;
const decodeSubscribeAccountsPayload = Schema.decodeSync(subscribeAccountsRpc.payloadSchema);
const accountStreamSchema = subscribeAccountsRpc.successSchema;
const accountStream = RpcSchema.isStreamSchema(accountStreamSchema)
  ? {
      success: accountStreamSchema.success,
      decodeError: Schema.decodeUnknownSync(accountStreamSchema.error),
    }
  : undefined;
const decodePrepareAccountSignInSuccess = Schema.decodeSync(
  WsRpcGroup.requests.get("accounts.prepareSignIn")!.successSchema,
);
const decodePoolPayload = new Map(
  [...WsRpcGroup.requests]
    .filter(([method]) => method.startsWith("accounts.pools"))
    .map(([method, rpc]) => [method, Schema.decodeSync(rpc.payloadSchema)] as const),
);
const decodeAccountRpcErrors = new Map(
  [...WsRpcGroup.requests]
    .filter(([method]) => method.startsWith("accounts.") && method !== "accounts.subscribe")
    .map(([method, rpc]) => [method, Schema.decodeUnknownSync(rpc.errorSchema)] as const),
);
const threadRecapMethod = "thread.recap.generate";
const threadRecapRpc = WsRpcGroup.requests.get(threadRecapMethod);
if (threadRecapRpc === undefined) throw new Error(`${threadRecapMethod} is not registered`);
const decodeThreadRecapPayload = Schema.decodeUnknownSync(threadRecapRpc.payloadSchema);
const decodeThreadRecapSuccess = Schema.decodeSync(threadRecapRpc.successSchema);
const decodeThreadRecapError = Schema.decodeUnknownSync(threadRecapRpc.errorSchema);
const decodeAssetInput = Schema.decodeUnknownSync(AssetCreateUrlInput);
const decodeAssetResult = Schema.decodeSync(AssetCreateUrlResult);

describe("WebSocket RPC contracts", () => {
  describe("accounts", () => {
    const target = { instanceId: "claudeAgent_account_1" };
    const accountKey = "claudeAgent:0123456789abcdef:none";
    const poolKey = "claudeAgent:personal";
    const patch = {
      accountKey,
      label: null,
      icon: "house",
      color: "#9a5bd8",
      poolKey,
      poolOverride: false,
    };
    const failure = {
      _tag: "AccountRegistryError",
      reason: "identityChanged",
      message: "Changed.",
    };

    it("streams snapshots and typed failures", () => {
      expect(WS_METHODS.accountsSubscribe).toBe("accounts.subscribe");
      expect(decodeSubscribeAccountsPayload({})).toStrictEqual({});
      if (accountStream === undefined) throw new Error("Expected an account stream");
      expect(accountStream.success).toBe(AccountRegistrySnapshot);
      expect(accountStream.decodeError(failure)).toMatchObject(failure);
    });

    it("streams the pool book and conversion state", () => {
      expect(WS_METHODS.accountsPoolsSubscribe).toBe("accounts.poolsSubscribe");
      const rpc = WsRpcGroup.requests.get("accounts.poolsSubscribe")!;
      expect(decodePoolPayload.get("accounts.poolsSubscribe")!({})).toStrictEqual({});
      if (!RpcSchema.isStreamSchema(rpc.successSchema)) throw new Error("Expected a pool stream");
      expect(rpc.successSchema.success).toBe(AccountPoolSnapshot);
    });

    const book = {
      version: 1,
      accounts: [],
      pools: [],
      memberships: [],
      machineDefaults: [],
      instances: [],
    };
    it.each([
      ["accountsPoolsMerge", "accounts.poolsMerge", { book }],
      [
        "accountsPoolsEdit",
        "accounts.poolsEdit",
        { edit: { _tag: "renamePool", poolId: poolKey, name: "Home" } },
      ],
      ["accountsPoolsUndoConversion", "accounts.poolsUndoConversion", {}],
      ["accountsPoolsConvertAgain", "accounts.poolsConvertAgain", {}],
      ["accountsPoolsDismissNotice", "accounts.poolsDismissNotice", {}],
    ] as const)(
      "binds %s to %s with typed pool errors and provider management",
      (key, method, input) => {
        expect(WS_METHODS[key]).toBe(method);
        const rpc = WsRpcGroup.requests.get(method)!;
        expect(decodePoolPayload.get(method)!(input)).toStrictEqual(input);
        expect(rpc.successSchema).toBe(Schema.Void);
        const error = { _tag: "AccountPoolError", reason: "bookReadOnly", message: "Read only" };
        expect(decodeAccountRpcErrors.get(method)!(error)).toMatchObject(error);
        expect(clientRpcRequiredScopes(method, input)).toStrictEqual(["providers:manage"]);
      },
    );

    it.each([
      ["accountsPrepareSignIn", "accounts.prepareSignIn", { provider: "claudeAgent" }, null],
      ["accountsReadBack", "accounts.readBack", target, AccountReadBack],
      [
        "accountsConfirm",
        "accounts.confirm",
        { ...target, ...patch, boundaryOverride: true },
        AccountRegistryEntry,
      ],
      ["accountsDiscardSignIn", "accounts.discardSignIn", target, Schema.Void],
      ["accountsUpdate", "accounts.update", patch, AccountRegistryEntry],
      ["accountsRenamePool", "accounts.renamePool", { poolKey, name: null }, Schema.Void],
      ["accountsSetMachineScope", "accounts.setMachineScope", { scope: "work" }, Schema.Void],
      [
        "accountsResolveMismatch",
        "accounts.resolveMismatch",
        { ...target, resolution: "registerAsNew" },
        AccountRegistryEntry,
      ],
      ["accountsSignOut", "accounts.signOut", target, Schema.Void],
      ["accountsRecheck", "accounts.recheck", target, Schema.Void],
    ] as const)("binds %s to %s with provider management access", (key, method, input, success) => {
      expect(WS_METHODS[key]).toBe(method);
      const rpc = WsRpcGroup.requests.get(method)!;
      const decode = Schema.decodeUnknownSync(rpc.payloadSchema);
      expect(decode(input)).toStrictEqual(input);
      if (method === "accounts.update")
        expect(decode({ accountKey })).toStrictEqual({ accountKey });
      if (method === "accounts.recheck") expect(decode({})).toStrictEqual({});
      if (method === "accounts.confirm") {
        expect(() => decode({ ...target, ...patch })).toThrow(/boundaryOverride/);
        expect(() => decode({ ...input, poolOverride: undefined })).toThrow(/poolOverride/);
      }
      if (success === null) {
        const prepared = { ...target, homePath: "/accounts/homes/claudeAgent_account_1" };
        expect(decodePrepareAccountSignInSuccess(prepared)).toStrictEqual(prepared);
      } else expect(rpc.successSchema).toBe(success);
      expect(decodeAccountRpcErrors.get(method)!(failure)).toMatchObject(failure);
      expect(clientRpcRequiredScopes(method, input)).toStrictEqual(["providers:manage"]);
    });
  });

  describe("same-machine servers", () => {
    const server = {
      environmentId: "environment-work",
      label: "devbox",
      origin: "http://127.0.0.1:3774",
      login: "work",
      linked: false,
    };

    it("lists other servers on this machine with the scope that lists links", () => {
      expect(WS_METHODS.peerLinksSameMachine).toBe("peerLinks.sameMachine");
      const rpc = WsRpcGroup.requests.get("peerLinks.sameMachine");
      if (rpc === undefined) throw new Error("peerLinks.sameMachine is not registered");
      const decodePayload = Schema.decodeUnknownSync(rpc.payloadSchema);
      expect(decodePayload({})).toStrictEqual({});
      const decodeSuccess = Schema.decodeUnknownSync(rpc.successSchema);
      expect(decodeSuccess([])).toStrictEqual([]);
      expect(decodeSuccess([server, { ...server, login: null, linked: true }])).toStrictEqual([
        server,
        { ...server, login: null, linked: true },
      ]);
      expect(() => decodeSuccess([{ ...server, login: undefined }])).toThrow();

      const decodeError = Schema.decodeUnknownSync(rpc.errorSchema);
      const disabled = { _tag: "PeerLinkError", reason: "disabled", message: "Off." };
      const authError = {
        _tag: "EnvironmentAuthorizationError",
        message: "Scope required.",
        requiredScope: "access:read",
      };
      expect(decodeError(disabled)).toMatchObject(disabled);
      expect(decodeError(authError)).toMatchObject(authError);
      expect(clientRpcRequiredScopes("peerLinks.sameMachine", undefined)).toStrictEqual([
        "access:read",
      ]);
      expect(clientRpcRequiredScopes("peerLinks.link", undefined)).toStrictEqual(["access:write"]);
    });

    it("links with the login the person expects, or without one", () => {
      const rpc = WsRpcGroup.requests.get("peerLinks.link");
      if (rpc === undefined) throw new Error("peerLinks.link is not registered");
      expect(rpc.payloadSchema).toBe(PeerLinksLinkInput);
      const decodePayload = Schema.decodeUnknownSync(rpc.payloadSchema);
      const link = {
        url: "http://127.0.0.1:3774",
        pairingCode: "CODE-1234",
        access: "auto",
        expectedEnvironmentId: "environment-work",
      };
      expect(decodePayload(link)).toStrictEqual(link);
      expect(decodePayload({ ...link, expectedLogin: "work" })).toStrictEqual({
        ...link,
        expectedLogin: "work",
      });
      expect(() => decodePayload({ ...link, expectedLogin: "" })).toThrow();
      expect(() => decodePayload({ ...link, expectedLogin: null })).toThrow();
    });
  });

  it.each([
    ["projectActions.suggest", ["settings:write"]],
    ["threads.moveWorkspace", ["orchestration:operate"]],
    ["threads.futureAction", []],
  ])("requires the declared client scopes for %s", (method, scopes) => {
    expect(clientRpcRequiredScopes(method, undefined)).toStrictEqual(scopes);
  });

  it.each([
    ["pluginCards.dropInitiative", PluginInitiativeDropInput, PluginInitiativeDropResult],
    ["pluginCards.closeInitiative", PluginInitiativeCloseInput, PluginInitiativeCloseResult],
    ["pluginCards.reopenInitiative", PluginInitiativeReopenInput, PluginInitiativeReopenResult],
    ["pluginCards.moveBoardInitiative", PluginBoardMoveInput, PluginBoardMoveResult],
    ["pluginCards.refreshDispatchReadiness", null, PluginDispatchReadiness],
  ] as const)("binds the unary wire schemas for %s", (method, payload, success) => {
    const rpc = WsRpcGroup.requests.get(method);
    if (rpc === undefined) throw new Error(`${method} is not registered`);
    if (payload === null) {
      const decodePayload = Schema.decodeUnknownSync(rpc.payloadSchema);
      expect(decodePayload({})).toStrictEqual({});
    } else {
      expect(rpc.payloadSchema).toBe(payload);
    }
    expect(rpc.successSchema).toBe(success);

    const decodeError = Schema.decodeUnknownSync(rpc.errorSchema);
    const pluginError = { _tag: "PluginCardError", reason: "unavailable" };
    const authError = {
      _tag: "EnvironmentAuthorizationError",
      message: "Scope required.",
      requiredScope: "orchestration:read",
    };
    expect(decodeError(pluginError)).toMatchObject(pluginError);
    expect(decodeError(authError)).toMatchObject(authError);
  });

  describe("review ask", () => {
    const reviewAskError = { _tag: "ReviewAskError", reason: "disabled", message: "Disabled." };
    const authError = {
      _tag: "EnvironmentAuthorizationError",
      message: "Scope required.",
      requiredScope: "orchestration:operate",
    };

    it.each([
      ["reviewAskSuggest", "reviewAsk.suggest", ReviewAskSuggestInput, ReviewerSuggestions],
      ["reviewAskSearchPeople", "reviewAsk.searchPeople", ReviewAskSearchPeopleInput, null],
      ["reviewAskSend", "reviewAsk.send", ReviewAskSendInput, ReviewAskRecord],
      ["reviewAskDismiss", "reviewAsk.dismiss", ReviewAskThreadInput, Schema.Void],
      ["reviewAskUndismiss", "reviewAsk.undismiss", ReviewAskThreadInput, Schema.Void],
      ["reviewAskStop", "reviewAsk.stop", ReviewAskThreadInput, Schema.Void],
    ] as const)("binds %s to its unary wire schemas", (key, method, payload, success) => {
      expect(WS_METHODS[key]).toBe(method);
      const rpc = WsRpcGroup.requests.get(method);
      if (rpc === undefined) throw new Error(`${method} is not registered`);
      expect(rpc.payloadSchema).toBe(payload);
      if (success === null) {
        const people = [{ slackUserId: "U01", name: "Ada", title: "Engineer" }];
        expect(decodeSearchPeopleSuccess(people)).toStrictEqual(people);
      } else {
        expect(rpc.successSchema).toBe(success);
      }

      const decodeError = Schema.decodeUnknownSync(rpc.errorSchema);
      expect(decodeError(reviewAskError)).toMatchObject(reviewAskError);
      expect(decodeError(authError)).toMatchObject(authError);
    });

    it("streams review ask records for a required thread ID", () => {
      expect(WS_METHODS.reviewAskSubscribe).toBe("reviewAsk.subscribe");
      const rpc = WsRpcGroup.requests.get("reviewAsk.subscribe");
      if (rpc === undefined) throw new Error("reviewAsk.subscribe is not registered");
      const decodePayload = Schema.decodeUnknownSync(rpc.payloadSchema);
      expect(decodePayload({ threadId: "thread-1" })).toStrictEqual({ threadId: "thread-1" });
      expect(() => decodePayload({})).toThrow(/threadId/);
      if (!RpcSchema.isStreamSchema(rpc.successSchema))
        throw new Error("reviewAsk.subscribe is not a stream");
      expect(rpc.successSchema.success).toBe(ReviewAskRecord);
      const decodeError = Schema.decodeUnknownSync(rpc.successSchema.error);
      expect(decodeError(authError)).toMatchObject(authError);
      expect(() => decodeError(reviewAskError)).toThrow(/EnvironmentAuthorizationError/);
    });

    it.each(["reviewAsk.send", "reviewAsk.dismiss", "reviewAsk.undismiss", "reviewAsk.stop"])(
      "requires the operate scope for %s",
      (method) => {
        expect(clientRpcRequiredScopes(method, undefined)).toStrictEqual(["orchestration:operate"]);
      },
    );
  });

  describe("thread recap", () => {
    const request = { threadId: "thread-1" };

    it("registers the recap method and decodes its recap payload and complete result", () => {
      expect(WS_METHODS.threadRecapGenerate).toBe(threadRecapMethod);
      expect(decodeThreadRecapPayload(request)).toStrictEqual(request);
      const recap = {
        about: "Add keyboard shortcuts",
        decided: ["Keep the existing shortcuts"],
        open: ["Choose a shortcut for search"],
        lastAsk: "Can we reuse the palette?",
        lastReply: "Yes, the palette already lists thread actions.",
        newestMessageId: "message-3",
        includedMessageCount: 2,
        totalMessageCount: 3,
        modelSelection: { instanceId: "claudeAgent", model: "claude-haiku-5-5" },
        generatedAt: "2026-07-27T00:00:00.000Z",
      };
      expect(decodeThreadRecapSuccess(recap)).toStrictEqual(recap);
    });

    it("rejects a request without a thread ID", () => {
      expect(() => decodeThreadRecapPayload({})).toThrow(/threadId/);
    });

    it.each(["no-messages", "no-model", "failed"])("decodes the %s failure", (reason) => {
      const error = { _tag: "ThreadRecapError", reason, detail: "Recap unavailable." };
      const decoded = decodeThreadRecapError(error);
      expect({ ...decoded }).toStrictEqual(error);
    });

    it("rejects an unsupported recap failure reason", () => {
      const error = { _tag: "ThreadRecapError", reason: "disabled", detail: "Recap unavailable." };
      expect(() => decodeThreadRecapError(error)).toThrow(/reason/);
    });

    it("requires the operate scope and decodes an authorization refusal", () => {
      expect(clientRpcRequiredScopes(threadRecapMethod, request)).toStrictEqual([
        "orchestration:operate",
      ]);
      const error = {
        _tag: "EnvironmentAuthorizationError",
        requiredScope: "orchestration:operate",
        message: "Scope required.",
      };
      expect(decodeThreadRecapError(error)).toMatchObject(error);
    });
  });

  it("only accepts asset and upload URLs on their own server routes", () => {
    const decodeAsset = Schema.decodeUnknownExit(AssetCreateUrlResult);
    const decodeUpload = Schema.decodeUnknownExit(AttachmentCreateUploadUrlResult);
    const expiresAt = 10_000;

    expect(
      Exit.isSuccess(
        decodeAsset({ relativeUrl: "/api/assets/token.sig/my%20file.png", expiresAt }),
      ),
    ).toBe(true);
    expect(
      Exit.isSuccess(
        decodeUpload({
          relativeUrl: "/api/attachments/upload/token.sig",
          expiresAt,
          attachmentId: "attachment",
        }),
      ),
    ).toBe(true);

    for (const relativeUrl of [
      "data:text/plain,hello",
      "file:///tmp/document",
      "https://other.example/document",
      "//other.example/document",
      "/api/assets/token/../../../other",
    ]) {
      expect(Exit.isFailure(decodeAsset({ relativeUrl, expiresAt }))).toBe(true);
      expect(
        Exit.isFailure(decodeUpload({ relativeUrl, expiresAt, attachmentId: "attachment" })),
      ).toBe(true);
    }
  });

  it("keeps edge spaces in asset paths and workspaces", () => {
    const threadId = ThreadId.make("thread-1");

    for (const resource of [
      { _tag: "workspace-file", threadId, path: " report.png" },
      { _tag: "media-file", threadId, path: "/tmp/project/report.png " },
      { _tag: "draft-workspace-file", cwd: "/tmp/project ", path: " dir /report.png" },
      { _tag: "project-favicon", cwd: "/tmp/project ", path: " icon.png" },
      { _tag: "native-app-icon", app: { _tag: "app-path", path: "/Applications/My.app " } },
      {
        _tag: SOURCE_CONTROL_MEDIA_ASSET,
        cwd: "/tmp/project ",
        url: "https://raw.githubusercontent.com/owner/repo/main/shot.png",
      },
    ]) {
      expect(decodeAssetInput({ resource }).resource).toEqual(resource);
    }

    expect(
      decodeAssetResult({
        relativeUrl: "/api/assets/token.sig/%20icon.png",
        expiresAt: 10_000,
        sourcePath: " icon.png",
      }).sourcePath,
    ).toBe(" icon.png");
  });

  it("rejects server-internal commands sent to dispatchCommand", () => {
    const dispatchCommand = WsRpcGroup.requests.get(ORCHESTRATION_V2_WS_METHODS.dispatchCommand);
    if (dispatchCommand === undefined) throw new Error("dispatchCommand is not registered");
    const decode = Schema.decodeUnknownExit(dispatchCommand.payloadSchema);

    expect(
      Exit.isFailure(
        decode({
          type: "checkpoint.rollback.fail",
          commandId: "forged-rollback-failure",
          threadId: "thread-1",
          requestId: "rollback-1",
          message: "Forged failure.",
        }),
      ),
    ).toBe(true);
    expect(
      Exit.isSuccess(
        decode({
          type: "checkpoint.rollback",
          commandId: "rollback-1",
          threadId: "thread-1",
          scopeId: "scope-1",
          checkpointId: "checkpoint-1",
        }),
      ),
    ).toBe(true);
  });

  describe("launchThread account mode", () => {
    const launchThread = WsRpcGroup.requests.get(ORCHESTRATION_V2_WS_METHODS.launchThread);
    if (launchThread === undefined) throw new Error("launchThread is not registered");
    const codec = Schema.toCodecJson(launchThread.payloadSchema);
    const decode = Schema.decodeUnknownExit(codec);
    const encode = Schema.encodeSync(codec);
    const launch = {
      commandId: "launch-1",
      projectId: "project-1",
      title: "New thread",
      modelSelection: { instanceId: "claude-main", model: "claude-sonnet-5-6" },
      runtimeMode: "full-access",
      interactionMode: "default",
      workspaceStrategy: { type: "root" },
    };

    it.each([
      { name: "no mode", fields: {} },
      { name: "automatic", fields: { accountMode: { _tag: "automatic" } } },
      { name: "a pin", fields: { accountMode: { _tag: "pinned", accountKey: "account:spare" } } },
      {
        name: "a return at reset",
        fields: {
          accountMode: {
            _tag: "returnAtReset",
            accountKey: "account:main",
            at: "2026-12-22T18:00:00.000Z",
          },
        },
      },
    ])("keeps $name in the launch payload", ({ fields }) => {
      const payload = { ...launch, ...fields };
      const decoded = decode(payload);
      expect(Exit.isSuccess(decoded)).toBe(true);
      if (Exit.isSuccess(decoded)) expect(encode(decoded.value)).toStrictEqual(payload);
    });

    it.each([
      { name: "a pin without an account", accountMode: { _tag: "pinned" } },
      { name: "an unknown mode", accountMode: { _tag: "roundRobin" } },
    ])("rejects a launch with $name", ({ accountMode }) => {
      expect(Exit.isFailure(decode({ ...launch, accountMode }))).toBe(true);
    });
  });

  it("lets the server pick a new worktree's folder", () => {
    const createWorktree = WsRpcGroup.requests.get(WS_METHODS.vcsCreateWorktree);
    if (createWorktree === undefined) throw new Error("vcs.createWorktree is not registered");
    const decode = Schema.decodeUnknownExit(createWorktree.payloadSchema);
    const request = { cwd: "/repo", refName: "main", newRefName: "feature/x" };

    expect(Exit.isSuccess(decode({ ...request, path: null }))).toBe(true);
    expect(Exit.isFailure(decode({ ...request, path: "/repo/.git/hooks" }))).toBe(true);
  });
  describe("usage", () => {
    const usageReadRpc = WsRpcGroup.requests.get("usage.read");
    if (usageReadRpc === undefined) throw new Error("usage.read is not registered");
    const decodePayload = Schema.decodeUnknownSync(Schema.toCodecJson(usageReadRpc.payloadSchema));
    const encodePayload = Schema.encodeSync(Schema.toCodecJson(usageReadRpc.payloadSchema));
    const decodeSuccess = Schema.decodeUnknownSync(Schema.toCodecJson(usageReadRpc.successSchema));
    const encodeSuccess = Schema.encodeSync(Schema.toCodecJson(usageReadRpc.successSchema));
    const decodeError = Schema.decodeUnknownSync(Schema.toCodecJson(usageReadRpc.errorSchema));
    const status = {
      state: "ready",
      reason: null,
      lastIngestAt: "2026-12-22T09:59:30.000Z",
      otelReceiver: "listening",
    };
    const fleetRead = {
      asOf: "2026-12-22T10:00:00.000Z",
      partial: true,
      machines: [
        {
          environmentId: "devbox-biruk",
          label: "devbox · biruk",
          state: "answered",
          lastSeenAt: "2026-12-22T10:00:00.000Z",
        },
        {
          environmentId: "macbook",
          label: "MacBook",
          state: "offline",
          lastSeenAt: "2026-12-21T18:00:00.000Z",
        },
        {
          environmentId: "devbox-work",
          label: "devbox · work",
          state: "unsupported",
          lastSeenAt: null,
        },
      ],
      answers: [
        {
          environmentId: "devbox-biruk",
          asOf: "2026-12-22T10:00:00.000Z",
          status,
          body: { _tag: "accounts", result: [] },
        },
      ],
    };

    it("is registered as usage.read", () => {
      expect(WS_METHODS.usageRead).toBe("usage.read");
    });

    it.each([
      { request: { _tag: "accounts" }, reach: "fleet" },
      { request: { _tag: "activity" }, reach: "machine" },
      {
        request: {
          _tag: "window",
          query: { accountKey: "claudeAgent:main:none", windowId: "five_hour" },
        },
        reach: "fleet",
      },
      {
        request: {
          _tag: "ledger",
          query: {
            start: "2026-12-15T00:00:00.000Z",
            end: "2026-12-22T00:00:00.000Z",
            bucket: "day",
            groupBy: "account",
            filter: { initiatives: ["usage-insights"] },
            compareWithPrevious: true,
          },
        },
        reach: "fleet",
      },
    ])("decodes a $request._tag read with $reach reach", (payload) => {
      expect(encodePayload(decodePayload(payload))).toStrictEqual(payload);
    });

    it.each([
      { request: { _tag: "accounts" }, reach: "everywhere" },
      { request: { _tag: "accounts" } },
      { request: { _tag: "spend" }, reach: "fleet" },
      { request: { _tag: "window", query: { windowId: "five_hour" } }, reach: "fleet" },
    ])("rejects the payload %j", (payload) => {
      expect(() => decodePayload(payload)).toThrow();
    });

    it("round-trips a partial fleet read with each machine state", () => {
      expect(encodeSuccess(decodeSuccess(fleetRead))).toStrictEqual(fleetRead);
    });

    it("rejects a machine state outside the contract", () => {
      expect(() =>
        decodeSuccess({
          ...fleetRead,
          machines: [{ ...fleetRead.machines[0], state: "timedOut" }],
        }),
      ).toThrow();
    });

    it("fails with a usage read error or an authorization refusal", () => {
      const readError = { _tag: "UsageReadError", reason: "scanFailed", detail: "Ledger failed." };
      expect({ ...decodeError(readError) }).toStrictEqual(readError);
      const refusal = {
        _tag: "EnvironmentAuthorizationError",
        requiredScope: "diagnostics:read",
        message: "Scope required.",
      };
      expect(decodeError(refusal)).toMatchObject(refusal);
    });
  });

  describe("switching.listSwitches", () => {
    const rpc = WsRpcGroup.requests.get("switching.listSwitches");
    if (rpc === undefined) throw new Error("switching.listSwitches is not registered");

    it("is registered with the switch list schemas", () => {
      expect(WS_METHODS.switchingListSwitches).toBe("switching.listSwitches");
      expect(rpc.payloadSchema).toBe(AccountSwitchListInput);
      expect(rpc.successSchema).toBe(AccountSwitchList);
    });

    it("fails with a switching error or an authorization refusal", () => {
      const decodeError = Schema.decodeUnknownSync(Schema.toCodecJson(rpc.errorSchema));
      const failure = {
        _tag: "AccountSwitchingError",
        reason: "invalidRange",
        message: "Out of range.",
      };
      expect(decodeError(failure)).toMatchObject(failure);
      const refusal = {
        _tag: "EnvironmentAuthorizationError",
        requiredScope: "orchestration:read",
        message: "Scope required.",
      };
      expect(decodeError(refusal)).toMatchObject(refusal);
    });

    it("is not guarded on the client, being a read", () => {
      expect(clientRpcRequiredScopes(WS_METHODS.switchingListSwitches, undefined)).toStrictEqual(
        [],
      );
    });
  });

  describe("issues.snapshot", () => {
    it("is registered as issues.snapshot with the snapshot wire schemas", () => {
      expect(WS_METHODS.issuesSnapshot).toBe("issues.snapshot");
      const rpc = WsRpcGroup.requests.get("issues.snapshot");
      if (rpc === undefined) throw new Error("issues.snapshot is not registered");
      expect(rpc.payloadSchema).toBe(IssueSnapshotInput);
      expect(rpc.successSchema).toBe(IssueSnapshotResult);
    });

    it("fails with the same error schema as issues.create", () => {
      const snapshot = WsRpcGroup.requests.get(WS_METHODS.issuesSnapshot);
      const create = WsRpcGroup.requests.get(WS_METHODS.issuesCreate);
      if (snapshot === undefined || create === undefined) throw new Error("not registered");
      expect(snapshot.errorSchema).toBe(create.errorSchema);
    });

    it("requires the source control write scope, as issues.create does", () => {
      expect(clientRpcRequiredScopes(WS_METHODS.issuesSnapshot, undefined)).toStrictEqual([
        AuthSourceControlWriteScope,
      ]);
      expect(clientRpcRequiredScopes(WS_METHODS.issuesSnapshot, undefined)).toStrictEqual(
        clientRpcRequiredScopes(WS_METHODS.issuesCreate, undefined),
      );
    });

    it("leaves a read-only issue method unguarded, so the guard above is not a default", () => {
      expect(clientRpcRequiredScopes(WS_METHODS.issuesDetail, undefined)).toStrictEqual([]);
    });
  });
});
