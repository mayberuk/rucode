import type { CrossingAnswer } from "@t3tools/contracts/accountSwitching";
import type { AccountKey } from "@t3tools/contracts/accounts";
import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

/**
 * A person's "Allow" for one stored request. Only the replay of that request sets it, never a
 * command, so no client or tool can send it.
 */
export interface AccountGrant {
  readonly accountKey: AccountKey;
  /** The turn that asked, which a helper may join after it ended. */
  readonly askedRunId: RunId | null;
  /** The owner change the replayed request needs, filled where it is worked out. */
  readonly crossings: Array<CrossingAnswer>;
}

export const PersonAccountGrant = Context.Reference<AccountGrant | null>(
  "t3/accounts/ask/PersonAccountGrant",
  { defaultValue: () => null },
);

/** Filled by the check that refuses an account an agent named, so the request can be asked. */
export interface RefusalNote {
  accountKey: AccountKey | null;
}

export const AccountRefusalNote = Context.Reference<RefusalNote | null>(
  "t3/accounts/ask/AccountRefusalNote",
  { defaultValue: () => null },
);

export const noteRefusedAccount = (accountKey: AccountKey) =>
  Effect.map(AccountRefusalNote, (note) => {
    if (note) note.accountKey = accountKey;
  });

export const ACCOUNT_ASK_PREFIX = "account-ask:";

/** A slot, because session start sits below the service that stores and answers asks. */
export class AccountAskSlot extends Context.Reference<{
  current: {
    /** For a session the owner check refused; the reply for the agent, or null when not asked. */
    readonly fileTurn: (input: {
      readonly threadId: ThreadId;
      readonly runId: RunId;
      readonly accountKey: AccountKey;
    }) => Effect.Effect<string | null>;
    /** False when this chat has no such open question. */
    readonly withdraw: (id: string, threadId: ThreadId) => Effect.Effect<boolean>;
  } | null;
}>("t3/accounts/ask/AccountAskSlot", { defaultValue: () => ({ current: null }) }) {}
