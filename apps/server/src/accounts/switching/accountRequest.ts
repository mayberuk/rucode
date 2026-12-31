import { threadAccountChoice } from "@t3tools/contracts/accountSwitching";
import {
  type OrchestrationV2AppThread,
  personChoseThreadAccount,
} from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type * as Brand from "effect/Brand";
import * as Effect from "effect/Effect";

import { noteRefusedAccount, PersonAccountGrant } from "../ask/accountGrant.ts";
import type { AccountSwitchingSnapshot } from "./AccountSwitchingState.ts";
import { AccountTurnPlannerSlot, pinRefusesDelegatedChoice } from "./AccountTurnPlanner.ts";

export type CheckedAccountName = string & Brand.Brand<"CheckedAccountName">;

/** Only `checkAccountRequest` makes one, so forwarding an unchecked account does not compile. */
export type CheckedAccountRequest = Brand.Brand<"CheckedAccountRequest"> & {
  readonly account?: CheckedAccountName | undefined;
  readonly pool?: CheckedAccountName | undefined;
  readonly instanceId?: (ProviderInstanceId & CheckedAccountName) | undefined;
};

export const personMustChooseAccount = () =>
  new OrchestratorMcpFailure({
    code: "invalid_request",
    message: "personRequired: A person must choose the account or pool.",
  });

export function instanceAccountKey(
  { book, registry }: AccountSwitchingSnapshot,
  instanceId: ProviderInstanceId,
) {
  const local = (id: ProviderInstanceId) =>
    book.instances.find(
      (row) => row.environmentId === registry.environmentId && row.instanceId === id,
    );
  const instance = local(instanceId);
  const login = instance?.sharesLoginOf ? local(instance.sharesLoginOf) : instance;
  return (
    login?.accountKey ??
    registry.signIns.find((row) => row.instanceId === (instance?.sharesLoginOf ?? instanceId))
      ?.accountKey
  );
}

/**
 * The pin rule. A pinned thread's own turns run only on its pinned account and pool, or wait. Its
 * agent's tools here refuse another account, pool or sign-in of the pinned provider; a delegated
 * task or fresh hand-off with nothing named keeps the pin and pool, any other new thread is
 * Automatic. The pin does not reach another machine, or `t3 thread start` run in a shell.
 */
export const checkAccountRequest = Effect.fn("checkAccountRequest")(function* (input: {
  /** `change` moves the thread itself, so another provider leaves the pinned account too. */
  readonly work: "create" | "delegate" | "change";
  /** The calling thread, the source of a hand-off, or the thread being changed. */
  readonly thread:
    | Pick<
        OrchestrationV2AppThread,
        "providerInstanceId" | "accountChoice" | "accountMode" | "accountPool" | "agentAccountPick"
      >
    | undefined;
  readonly person?: boolean;
  readonly request: {
    readonly account?: string | undefined;
    readonly pool?: string | undefined;
    /** Only a sign-in the caller named, not one it inherited. */
    readonly instanceId?: ProviderInstanceId | undefined;
  };
  readonly runsOn: ProviderInstanceId;
  /** The provider of `runsOn`, for one on another machine. */
  readonly driver?: string | undefined;
}) {
  const { work, thread, request, runsOn } = input;
  const { account, pool, instanceId } = request;
  const checked = request as CheckedAccountRequest;
  const allowed = (yield* PersonAccountGrant) !== null;
  if (input.person || allowed || !thread || !personChoseThreadAccount(thread)) return checked;
  const pinned = threadAccountChoice(thread)._tag === "pinned";
  if (!pinned && work !== "change") return checked;

  const { current } = yield* AccountTurnPlannerSlot;
  const snapshot = current?.waitSnapshot && (yield* current.waitSnapshot);
  const keyOf = (id: ProviderInstanceId) => snapshot && instanceAccountKey(snapshot, id);
  const driverOf = (id: ProviderInstanceId) =>
    snapshot?.providers.find((row) => row.instanceId === id)?.driver;
  const ownKey = keyOf(thread.providerInstanceId);
  const ownSignIn =
    instanceId === undefined ||
    instanceId === thread.providerInstanceId ||
    (ownKey !== undefined && keyOf(instanceId) === ownKey);
  const names = account !== undefined || pool !== undefined;
  const from = driverOf(thread.providerInstanceId);
  const to = input.driver ?? driverOf(runsOn);
  // A provider this machine cannot name may be the pinned one.
  const sameProvider = work === "change" || !from || !to || from === to;
  const refused = pinned
    ? (names || !ownSignIn) && pinRefusesDelegatedChoice(thread, sameProvider)
    : names || (!ownSignIn && keyOf(instanceId) !== undefined);
  if (refused) {
    const wanted = account?.toLowerCase();
    const asked =
      account === undefined
        ? instanceId && keyOf(instanceId)
        : (snapshot?.book.accounts.find(
            (row) => row.key === account || row.settings.name?.toLowerCase() === wanted,
          )?.key ?? keyOf(account as string as ProviderInstanceId));
    // A pool names no account, so there is nothing for a person to allow.
    if (asked && pool === undefined) yield* noteRefusedAccount(asked);
    return yield* personMustChooseAccount();
  }
  // The task inherits the pin, or runs where the same id can be another account.
  return work === "delegate" && ownSignIn ? ({ account, pool } as CheckedAccountRequest) : checked;
});
