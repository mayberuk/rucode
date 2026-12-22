import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import type {
  AccountFleet,
  AccountFleetAccount,
  AccountFleetSignIn,
} from "@t3tools/shared/accountRegistry";
import type * as DateTime from "effect/DateTime";
import { T, useGT, useMessages, Var } from "gt-react";
import { ClockIcon, TriangleAlertIcon } from "lucide-react";
import { useState, type ReactNode } from "react";

import { m } from "../../i18n/messages";
import { accountEnvironment } from "../../state/accounts";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { AccountSwatch } from "./AccountAppearancePicker";
import type { AddAccountMode } from "./AddAccountDialog";
import { accountDisplayLabel, planDisplayName } from "./addAccountDialog.logic";
import { signInAction, signInStatusText } from "./accountsInspector.logic";

export function useCommandFailure() {
  const gt = useGT();
  return (result: AtomCommandResult<unknown, unknown>) => {
    if (result._tag === "Success" || isAtomCommandInterrupted(result)) return null;
    return (
      thrownErrorMessage(squashAtomCommandFailure(result), m) ??
      gt`Something went wrong. Try again.`
    );
  };
}

/** Sign out, which asks inline first because agents running on that sign-in stop. */
export function SignOutControls({
  account,
  machine,
  signIn,
  canManage,
  leading,
  confirming: confirmingFromParent,
  onCancel,
}: {
  readonly account: string;
  readonly machine: string;
  readonly signIn: AccountFleetSignIn;
  readonly canManage: boolean;
  readonly leading?: ReactNode;
  readonly confirming?: boolean;
  readonly onCancel?: () => void;
}) {
  const failureOf = useCommandFailure();
  const signOut = useAtomCommand(accountEnvironment.signOut, { reportFailure: false });
  const [asking, setAsking] = useState(false);
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const confirming = confirmingFromParent ?? asking;
  const cancel = () => {
    setAsking(false);
    setFailure(null);
    onCancel?.();
  };
  const confirm = async () => {
    setPending(true);
    setFailure(null);
    const result = await signOut({
      environmentId: signIn.environmentId,
      input: { instanceId: signIn.instanceId },
    });
    setPending(false);
    const failed = failureOf(result);
    if (failed) setFailure(failed);
    else cancel();
  };

  if (!confirming) {
    return (
      <div className="flex flex-wrap gap-2">
        {leading}
        <Button
          size="xs"
          variant="ghost-destructive"
          disabled={!canManage}
          onClick={() => setAsking(true)}
        >
          <T>Sign out</T>
        </Button>
      </div>
    );
  }
  return (
    <div role="group" className="grid gap-2">
      <p className="text-sm">
        <T>
          Sign out of <Var>{account}</Var> on <Var>{machine}</Var>? Agents running on it there stop.
        </T>
      </p>
      {failure ? (
        <p role="alert" className="text-xs text-destructive [overflow-wrap:anywhere]">
          {failure}
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button size="xs" variant="ghost" onClick={cancel}>
          <T>Cancel</T>
        </Button>
        <Button
          size="xs"
          variant="destructive"
          disabled={!canManage || pending}
          onClick={() => void confirm()}
        >
          <T>Sign out</T>
        </Button>
      </div>
    </div>
  );
}

/** One sign-in line: its status with the time that goes with it, and the action that fixes it. */
export function SignInInspectorPanel({
  account,
  signIn,
  fleet,
  machine,
  canManage,
  now,
  when,
  onOpenDialog,
}: {
  readonly account: AccountFleetAccount;
  readonly signIn: AccountFleetSignIn;
  readonly fleet: AccountFleet;
  readonly machine: string;
  readonly canManage: boolean;
  readonly now: DateTime.Utc;
  readonly when: (at: DateTime.Utc) => string;
  readonly onOpenDialog: (mode: AddAccountMode) => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const failureOf = useCommandFailure();
  const recheck = useAtomCommand(accountEnvironment.recheck, { reportFailure: false });
  const resolveMismatch = useAtomCommand(accountEnvironment.resolveMismatch, {
    reportFailure: false,
  });
  const [reviewOpen, setReviewOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const label = accountDisplayLabel(account, fleet, resolve);
  const status = signInStatusText(signIn, now, when, resolve);
  const action = signInAction(signIn.status);
  const attention = signIn.status !== "signedIn";
  const plan = planDisplayName(account.provider, account.plan);
  const run = async (command: () => Promise<AtomCommandResult<unknown, unknown>>) => {
    setPending(true);
    setFailure(null);
    const result = await command();
    setPending(false);
    setFailure(failureOf(result));
  };
  const signInAgain = (
    <Button
      size="xs"
      variant="outline"
      disabled={!canManage}
      onClick={() =>
        onOpenDialog({
          kind: "signInAgain",
          environmentId: signIn.environmentId,
          instanceId: signIn.instanceId,
          accountKey: account.key,
        })
      }
    >
      <T>Sign in again</T>
    </Button>
  );
  const checkAgain = (
    <Button
      size="xs"
      variant="outline"
      disabled={!canManage || pending}
      onClick={() =>
        void run(() =>
          recheck({
            environmentId: signIn.environmentId,
            input: { instanceId: signIn.instanceId },
          }),
        )
      }
    >
      {pending ? <T>Checking…</T> : <T>Check again</T>}
    </Button>
  );
  const review = (
    <Button
      size="xs"
      variant="outline"
      aria-expanded={reviewOpen}
      aria-label={gt`Review the account on ${{ machine }}`}
      onClick={() => setReviewOpen((open) => !open)}
    >
      <T>Review</T>
    </Button>
  );

  return (
    <div className="grid gap-3 px-4 pb-4 text-xs">
      <div className="grid gap-1">
        <p
          className={
            attention
              ? "inline-flex items-center gap-1.5 font-medium text-warning-foreground"
              : "inline-flex items-center gap-1.5 font-medium text-foreground/80"
          }
        >
          {signIn.status === "expiring" ? (
            <ClockIcon aria-hidden className="size-3.5 shrink-0" />
          ) : attention ? (
            <TriangleAlertIcon aria-hidden className="size-3.5 shrink-0" />
          ) : null}
          <span>{status}</span>
        </p>
        {signIn.status === "mismatch" ? (
          <p className="text-pretty text-muted-foreground">
            {gt`Threads there can't use ${{ account: label }}.`}
          </p>
        ) : null}
      </div>
      {reviewOpen ? (
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-4 gap-y-1.5">
          <dt className="text-muted-foreground">
            <T>Registered</T>
          </dt>
          <dd className="flex min-w-0 items-center gap-2 text-foreground">
            <AccountSwatch icon={account.icon} color={account.color} />
            <span className="truncate">{plan ? `${label} · ${plan}` : label}</span>
          </dd>
          <dt className="text-muted-foreground">
            <T>Signed in now</T>
          </dt>
          <dd className="text-warning-foreground">
            {signIn.mismatchKind === "otherOrganization" ? (
              <T>A different organization</T>
            ) : (
              <T>A different account</T>
            )}
          </dd>
        </dl>
      ) : null}
      {failure ? (
        <p role="alert" className="text-destructive [overflow-wrap:anywhere]">
          {failure}
        </p>
      ) : null}
      <SignOutControls
        key={`${signIn.environmentId}:${signIn.instanceId}`}
        account={label}
        machine={machine}
        signIn={signIn}
        canManage={canManage}
        leading={
          action === "signInAgain" ? (
            signInAgain
          ) : action === "checkAgain" ? (
            checkAgain
          ) : action === "review" ? (
            reviewOpen ? (
              <>
                {review}
                {signInAgain}
                <Button
                  size="xs"
                  variant="outline"
                  disabled={!canManage || pending}
                  onClick={() =>
                    void run(() =>
                      resolveMismatch({
                        environmentId: signIn.environmentId,
                        input: { instanceId: signIn.instanceId, resolution: "registerAsNew" },
                      }),
                    )
                  }
                >
                  <T>Use as a new account</T>
                </Button>
              </>
            ) : (
              review
            )
          ) : null
        }
      />
    </div>
  );
}
