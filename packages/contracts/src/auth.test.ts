import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import {
  AuthAdministrativeClientScopes,
  AuthEnvironmentScopes,
  AuthEnvironmentScope,
  authScopeRequiredResponse,
  AuthMcpClientRegistration,
  AuthGrantScope,
  AuthGrantScopes,
  AuthStandardClientScopes,
  authScopeResponse,
  AuthSessionState,
  mcpClientScopes,
  sessionGrantsScope,
} from "./auth.ts";
import { EnvironmentAuthInvalidError } from "./environmentHttp.ts";

const decodeAuthEnvironmentScopes = Schema.decodeSync(AuthEnvironmentScopes);
const decodeAuthGrantScopes = Schema.decodeSync(AuthGrantScopes);
const decodeUnknownAuthEnvironmentScope = Schema.decodeUnknownSync(AuthEnvironmentScope);
const decodeUnknownAuthGrantScope = Schema.decodeUnknownSync(AuthGrantScope);

const decodeRegistration = Schema.decodeUnknownSync(AuthMcpClientRegistration);
it("preserves the linking environment through OAuth registration, including older peers without an id", () => {
  const legacy = {
    software_id: "t3code-peer-link",
    redirect_uris: ["https://peer.example/callback"],
  };
  const peer = { ...legacy, environment_id: "env-laptop" };
  expect(decodeRegistration(peer)).toStrictEqual(peer);
  expect(decodeRegistration(legacy)).toStrictEqual(legacy);
  expect(() => decodeRegistration({ ...legacy, environment_id: "" })).toThrow();
});

describe("authorization grants", () => {
  it("accepts the explicit answer-only scope in credentials and CLI grant choices", () => {
    expect(decodeAuthEnvironmentScopes(["requests:answer"])).toEqual(["requests:answer"]);
    expect(decodeAuthGrantScopes(["requests:answer"])).toEqual(["requests:answer"]);
    expect(AuthGrantScope.literals).toContain("requests:answer");
  });

  it.each(["requests:*", "", null, undefined])(
    "rejects invalid environment and grant scopes %j",
    (scope) => {
      expect(() => decodeUnknownAuthEnvironmentScope(scope)).toThrow();
      expect(() => decodeUnknownAuthGrantScope(scope)).toThrow();
    },
  );

  it.each([
    ["standard", AuthStandardClientScopes],
    ["administrative", AuthAdministrativeClientScopes],
    ["MCP read-only", mcpClientScopes("read-only")],
    ["MCP approval-required", mcpClientScopes("approval-required")],
    ["MCP auto-accept-edits", mcpClientScopes("auto-accept-edits")],
    ["MCP auto", mcpClientScopes("auto")],
    ["MCP full-access", mcpClientScopes("full-access")],
  ])("excludes the answer-only scope from %s grants", (_client, scopes) => {
    expect(scopes).not.toContain("requests:answer");
  });

  it("reports the panel grant only in exact permissions", () => {
    expect(authScopeResponse(["requests:answer"])).toEqual({
      scopes: [],
      permissions: ["requests:answer"],
    });
  });

  it("reports the answer-only scope in both fields of a scope denial", () => {
    expect(authScopeRequiredResponse("requests:answer")).toEqual({
      requiredScope: "requests:answer",
      requiredPermission: "requests:answer",
    });
  });

  it.each(["orchestration:read", "orchestration:operate"] as const)(
    "does not infer the answer-only scope from legacy %s",
    (scope) => {
      expect(sessionGrantsScope({ authenticated: true, scopes: [scope] }, "requests:answer")).toBe(
        false,
      );
    },
  );

  it("decodes legacy review credentials without offering them in new grants", () => {
    expect(decodeAuthEnvironmentScopes(["review:write"])).toEqual(["review:write"]);
    const decodeUnknownAuthGrantScopes = Schema.decodeUnknownSync(AuthGrantScopes);

    expect(() => decodeUnknownAuthGrantScopes(["review:write"])).toThrow();
    expect(AuthStandardClientScopes).not.toContain("review:write");
  });

  // Keep the pre-granular vocabulary frozen to expose compatibility regressions.
  const oldScopes = Schema.Array(
    Schema.Literals([
      "orchestration:read",
      "orchestration:operate",
      "terminal:operate",
      "review:write",
      "access:read",
      "access:write",
      "relay:read",
      "relay:write",
    ]),
  );

  const decodeOldScopes = Schema.decodeUnknownSync(oldScopes);

  it.each(AuthEnvironmentScope.literals.filter((scope) => scope !== "requests:answer"))(
    "keeps %s permission errors decodable by old clients",
    (scope) => {
      const response = authScopeRequiredResponse(scope);
      expect(decodeOldScopes([response.requiredScope])).toEqual([response.requiredScope]);
      expect(response.requiredPermission).toBe(scope);
    },
  );

  it("keeps old clients able to decode grants with new permissions", () => {
    const response = authScopeResponse(AuthStandardClientScopes);
    expect(decodeOldScopes(response.scopes)).toEqual(response.scopes);
    expect(response.permissions).toEqual(AuthStandardClientScopes);
    expect(response.scopes).not.toContain("filesystem:read");
  });

  it("ignores unknown response permissions without falling back to broader scopes", () => {
    const decodeAuthSessionState = Schema.decodeUnknownSync(AuthSessionState);

    const session = decodeAuthSessionState({
      authenticated: true,
      auth: {
        policy: "loopback-browser",
        bootstrapMethods: [],
        sessionMethods: [],
        sessionCookieName: "session",
      },
      scopes: ["orchestration:operate"],
      permissions: ["future:permission"],
    });
    expect(session.permissions).toEqual([]);
    expect(sessionGrantsScope(session, "orchestration:operate")).toBe(false);
    expect(sessionGrantsScope(session, "settings:write")).toBe(false);
  });

  it.each([
    {
      label: "exact permissions over the legacy presentation",
      session: {
        authenticated: true,
        scopes: ["orchestration:operate"],
        permissions: ["filesystem:read"],
      },
      scope: "settings:write",
      expected: false,
    },
    {
      label: "a permission absent from the legacy presentation",
      session: { authenticated: true, scopes: [], permissions: ["filesystem:read"] },
      scope: "filesystem:read",
      expected: true,
    },

    {
      label: "the parent on a server that predates the split",
      session: { authenticated: true, scopes: ["orchestration:operate"], auth: {} },
      scope: "settings:write",
      expected: true,
    },
    {
      label: "only the exact scope on a server that knows the split",
      session: {
        authenticated: true,
        scopes: ["orchestration:operate"],
        auth: { serverUpdateScope: "environment:maintain" },
      },
      scope: "settings:write",
      expected: false,
    },
    {
      label: "the exact scope regardless of server version",
      session: { authenticated: true, scopes: ["settings:write"], auth: {} },
      scope: "settings:write",
      expected: true,
    },
    {
      label: "nothing for an unauthenticated session",
      session: { authenticated: false, scopes: ["orchestration:operate"], auth: {} },
      scope: "settings:write",
      expected: false,
    },
    {
      label: "no parent for scopes that were never split",
      session: { authenticated: true, scopes: ["orchestration:operate"], auth: {} },
      scope: "access:write",
      expected: false,
    },
  ] as const)("sessionGrantsScope accepts $label", ({ session, scope, expected }) => {
    expect(sessionGrantsScope(session, scope)).toBe(expected);
  });

  it("keeps auth invalid credential failure reasons forward- and backward-compatible", () => {
    const codec = Schema.toCodecJson(EnvironmentAuthInvalidError);
    const expired = new EnvironmentAuthInvalidError({
      code: "auth_invalid",
      reason: "invalid_credential",
      credentialFailureReason: "session_expired",
      traceId: "trace-1",
    });
    const encoded = Schema.encodeSync(codec)(expired);
    expect(encoded).toMatchObject({
      code: "auth_invalid",
      reason: "invalid_credential",
      credentialFailureReason: "session_expired",
    });
    expect(Schema.decodeSync(codec)(encoded).credentialFailureReason).toBe("session_expired");
    expect(
      Schema.decodeSync(codec)({
        _tag: "EnvironmentAuthInvalidError",
        code: "auth_invalid",
        reason: "invalid_credential",
        traceId: "trace-old",
      }).credentialFailureReason,
    ).toBeUndefined();
    expect(
      Schema.decodeSync(codec)({
        _tag: "EnvironmentAuthInvalidError",
        code: "auth_invalid",
        reason: "invalid_credential",
        credentialFailureReason: "future_reason",
        traceId: "trace-future",
      }).credentialFailureReason,
    ).toBeUndefined();
  });
});
