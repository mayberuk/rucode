import { type ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

/** The cause of a chat whose asker this server can't name. No chat has this id. */
export const UNKNOWN_CAUSE = ThreadId.make("owner-unknown");

// Apart from the implementation, which imports the account planner and would close an import cycle.
export class ProviderAccountOwnerRefusedError extends Schema.TaggedError<ProviderAccountOwnerRefusedError>()(
  "ProviderAccountOwnerRefusedError",
  { threadId: ThreadId, detail: Schema.String },
) {
  override get message(): string {
    return this.detail;
  }
}

export class AccountOwnerCheck extends Context.Service<
  AccountOwnerCheck,
  {
    /** Fails only when this login is set to refuse. */
    readonly check: (input: {
      readonly threadId: ThreadId;
      readonly driver: string;
      /** The instance the session opens on first. */
      readonly instanceIds: ReadonlyArray<ProviderInstanceId>;
      /** A live session is reused, so it still runs on the account it opened with. */
      readonly session: { readonly id: string; readonly live: boolean };
    }) => Effect.Effect<void, ProviderAccountOwnerRefusedError>;
  }
>()("t3/accounts/AccountOwnerCheckService/AccountOwnerCheck") {}
