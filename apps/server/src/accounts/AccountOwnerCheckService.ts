import { AccountKey } from "@t3tools/contracts/accounts";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

/** The cause of a chat whose asker this server can't name. No chat has this id. */
export const UNKNOWN_CAUSE = ThreadId.make("owner-unknown");

// Apart from the implementation, which imports the account planner and would close an import cycle.
export class ProviderAccountOwnerRefusedError extends Schema.TaggedError<ProviderAccountOwnerRefusedError>()(
  "ProviderAccountOwnerRefusedError",
  {
    threadId: ThreadId,
    detail: Schema.String,
    /** Unset when the sign-in could not be confirmed. */
    accountKey: Schema.optionalKey(AccountKey),
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export class AccountOwnerCheck extends Context.Service<
  AccountOwnerCheck,
  {
    /**
     * Runs the login check for sign-ins not yet observed. Waits for it only when this login is set
     * to refuse. Call before `check`, holding nothing other sessions need.
     */
    readonly confirm: (input: {
      readonly threadId: ThreadId;
      readonly instanceIds: ReadonlyArray<ProviderInstanceId>;
    }) => Effect.Effect<void>;
    /**
     * Fails only when this login is set to refuse. Set to count, it returns before judging. Call
     * before the session starts.
     */
    readonly check: (input: {
      readonly threadId: ThreadId;
      readonly driver: string;
      /** The instance the session opens on first. */
      readonly instanceIds: ReadonlyArray<ProviderInstanceId>;
      /** A live session is reused, so it still runs on the account it opened with. */
      readonly session: { readonly id: string; readonly live: boolean };
    }) => Effect.Effect<void, ProviderAccountOwnerRefusedError>;
    /** Resolves once no judgment is still running. */
    readonly drain: Effect.Effect<void>;
  }
>()("t3/accounts/AccountOwnerCheckService/AccountOwnerCheck") {}
