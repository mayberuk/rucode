// oxlint-disable effecttsgo/node-builtin-import -- Effect's Digest is effectful; accountKeyFor has a synchronous API.
import * as NodeCrypto from "node:crypto";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderAuthController } from "@t3tools/provider-core/server/auth";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";

import { hasClaudeLaunch } from "../provider/ClaudeAuth.ts";
import { hasCodexCliLaunch } from "../provider/CodexCliAuth.ts";
import { codexRoutesSpendNativeQuota } from "../provider/CodexProvider.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";

export type ProviderLoginProbe =
  | {
      _tag: "signedIn";
      provider: "claudeAgent" | "codex";
      accountKey: string;
      organizationId: string | null;
      plan: string | null;
      loginExpiresAt: DateTime.Utc | null;
    }
  | { _tag: "signedOut" }
  | { _tag: "expired" }
  | { _tag: "unsupported"; reason: "apiKey" | "managed" | "otherProvider" | "customRoute" }
  | { _tag: "failed"; message: string };

const PublicAccountField = Schema.String.check(Schema.isPattern(/^[^@]*$/u));
const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const decodeClaudeAuthStatus = Schema.decodeUnknownOption(
  Schema.Struct({ loggedIn: Schema.Boolean, authMethod: Schema.optionalKey(Schema.Unknown) }),
);
const decodeClaudeSubscription = Schema.decodeUnknownOption(
  Schema.Struct({
    email: Schema.optionalKey(Schema.NullOr(Schema.String)),
    orgId: Schema.optionalKey(Schema.NullOr(PublicAccountField)),
    subscriptionType: Schema.optionalKey(Schema.NullOr(PublicAccountField)),
    loginExpiresAt: Schema.optionalKey(
      Schema.NullOr(Schema.Union([Schema.DateTimeUtcFromString, Schema.DateTimeUtcFromMillis])),
    ),
  }),
);
const isPublicAccountField = Schema.is(PublicAccountField);
const rejectedCodexToken =
  /\b(?:(?:(?:access|refresh|auth)[ _-])?token(?: (?:has been|has|was|is))?[ _-](?:expired|revoked)|(?:expired|revoked)[ _-](?:(?:access|refresh|auth)[ _-])?token|refresh_token_(?:invalidated|reused))\b/i;

export class ProviderLoginIdentity extends Context.Service<
  ProviderLoginIdentity,
  { readonly read: (instanceId: ProviderInstanceId) => Effect.Effect<ProviderLoginProbe> }
>()("t3/accounts/ProviderLoginIdentity") {}

export function accountKeyFor(
  provider: "claudeAgent" | "codex",
  email: string,
  organizationId: string | null,
): string {
  const hash = NodeCrypto.createHash("sha256")
    .update(email.trim().toLowerCase())
    .digest("hex")
    .slice(0, 16);
  return `${provider}:${hash}:${organizationId ?? "none"}`;
}

const claudeFailure = {
  _tag: "failed",
  message: "Claude could not report its login identity.",
} as const;
const codexFailure = {
  _tag: "failed",
  message: "Codex could not report its login identity.",
} as const;

const readClaude = Effect.fn("ProviderLoginIdentity.readClaude")(
  function* (
    auth: ProviderAuthController | undefined,
  ): Effect.fn.Return<ProviderLoginProbe, PlatformError.PlatformError> {
    if (!hasClaudeLaunch(auth)) return claudeFailure;
    const { stdout, exitCode } = yield* auth.runClaudeCommand(["auth", "status", "--json"]);
    const payload = decodeJson(stdout);
    if (Option.isNone(payload)) return claudeFailure;
    const status = decodeClaudeAuthStatus(payload.value);
    if (Option.isNone(status)) return claudeFailure;
    if (!status.value.loggedIn) return { _tag: "signedOut" };
    if (exitCode !== 0) return claudeFailure;
    if (status.value.authMethod !== "claude.ai") return { _tag: "unsupported", reason: "apiKey" };
    const subscription = decodeClaudeSubscription(payload.value);
    if (Option.isNone(subscription)) return claudeFailure;
    const { email, orgId, subscriptionType, loginExpiresAt = null } = subscription.value;
    if (
      loginExpiresAt !== null &&
      DateTime.isLessThanOrEqualTo(loginExpiresAt, yield* DateTime.now)
    ) {
      return { _tag: "expired" };
    }
    if (!email?.trim()) return claudeFailure;
    const organizationId = orgId ?? null;
    return {
      _tag: "signedIn",
      provider: "claudeAgent",
      accountKey: accountKeyFor("claudeAgent", email, organizationId),
      organizationId,
      plan: subscriptionType ?? null,
      loginExpiresAt,
    };
  },
  Effect.orElseSucceed(() => claudeFailure),
);

const readCodex = Effect.fn("ProviderLoginIdentity.readCodex")(
  function* (auth: ProviderAuthController | undefined) {
    if (auth?.credentialBinding?.owner === "t3")
      return { _tag: "unsupported", reason: "managed" } as const;
    if (!hasCodexCliLaunch(auth)) return codexFailure;
    const client = yield* auth.openAppServerClient();
    const accountResponse = yield* client.request("account/read", {
      refreshToken: false,
    });
    const { account, requiresOpenaiAuth } = accountResponse;
    if (!account && requiresOpenaiAuth) return { _tag: "signedOut" } as const;
    if (account?.type !== "chatgpt") return { _tag: "unsupported", reason: "apiKey" } as const;
    const { config } = yield* client.request("config/read", { includeLayers: false });
    if (!codexRoutesSpendNativeQuota(accountResponse, config))
      return { _tag: "unsupported", reason: "customRoute" } as const;
    const organizationId =
      (yield* client.request("account/rateLimits/read", null)).accountId ?? null;
    if (
      !account.email?.trim() ||
      !isPublicAccountField(account.planType) ||
      (organizationId !== null && !isPublicAccountField(organizationId))
    ) {
      return codexFailure;
    }
    return {
      _tag: "signedIn",
      provider: "codex",
      accountKey: accountKeyFor("codex", account.email, organizationId),
      organizationId,
      plan: account.planType,
      loginExpiresAt: null,
    } as const;
  },
  Effect.scoped,
  Effect.catch((error) =>
    Effect.succeed(
      (error._tag === "CodexAppServerRequestError" ||
        error._tag === "CodexAppServerProcessExitedError") &&
        rejectedCodexToken.test(error.message)
        ? ({ _tag: "expired" } as const)
        : codexFailure,
    ),
  ),
);

const make = Effect.gen(function* () {
  const registry = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const scope = yield* Effect.scope;
  const read = Effect.fn("ProviderLoginIdentity.read")(
    function* (instanceId: ProviderInstanceId): Effect.fn.Return<ProviderLoginProbe> {
      const instance = yield* registry.getInstance(instanceId);
      if (!instance) return { _tag: "failed", message: "Provider instance is unavailable." };
      switch (instance.driverKind) {
        case "claudeAgent":
          return yield* readClaude(instance.auth);
        case "codex":
          return yield* readCodex(instance.auth);
        default:
          return { _tag: "unsupported", reason: "otherProvider" };
      }
    },
    // Nested CLI spans can record raw errors containing the login email.
    Effect.withTracerEnabled(false),
    Effect.catchDefect(() =>
      Effect.succeed({
        _tag: "failed",
        message: "Could not read provider login identity.",
      } as const),
    ),
    // Process cleanup can outlast the deadline, so the service scope owns the interrupted probe.
    (probe) =>
      Effect.acquireUseRelease(
        Effect.forkIn(probe, scope),
        (fiber) =>
          Fiber.join(fiber).pipe(
            Effect.timeoutOrElse({
              duration: "20 seconds",
              orElse: () =>
                Effect.succeed({
                  _tag: "failed",
                  message: "Provider login probe timed out.",
                } as const),
            }),
          ),
        (fiber) => Effect.sync(() => fiber.interruptUnsafe()),
      ),
  );
  return ProviderLoginIdentity.of({ read });
});

export const layer = Layer.effect(ProviderLoginIdentity, make);
