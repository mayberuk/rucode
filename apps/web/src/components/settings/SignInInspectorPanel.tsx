import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import type { AccountFleetSignIn } from "@t3tools/shared/accountRegistry";
import { T, useGT, useMessages, Var } from "gt-react";
import { useState, type ReactNode } from "react";

import { accountEnvironment } from "../../state/accounts";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";

function useCommandFailure() {
  const gt = useGT();
  const m = useMessages();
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
}: {
  readonly account: string;
  readonly machine: string;
  readonly signIn: AccountFleetSignIn;
  readonly canManage: boolean;
  readonly leading?: ReactNode;
}) {
  const failureOf = useCommandFailure();
  const signOut = useAtomCommand(accountEnvironment.signOut, { reportFailure: false });
  const [confirming, setConfirming] = useState(false);
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const cancel = () => {
    setConfirming(false);
    setFailure(null);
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
          onClick={() => setConfirming(true)}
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

/** A registry command on one sign-in, saying why when it fails. */
function SignInCommandButton({
  disabled,
  run,
  children,
}: {
  readonly disabled: boolean;
  readonly run: () => Promise<AtomCommandResult<unknown, unknown>>;
  readonly children: (pending: boolean) => ReactNode;
}) {
  const failureOf = useCommandFailure();
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const click = async () => {
    setPending(true);
    setFailure(null);
    const result = await run();
    setPending(false);
    setFailure(failureOf(result));
  };
  return (
    <>
      <Button
        size="sm-touch"
        variant="outline"
        disabled={disabled || pending}
        onClick={() => void click()}
      >
        {children(pending)}
      </Button>
      {failure ? (
        <p role="alert" className="w-full text-xs text-destructive [overflow-wrap:anywhere]">
          {failure}
        </p>
      ) : null}
    </>
  );
}

interface SignInCommandProps {
  readonly signIn: Pick<AccountFleetSignIn, "environmentId" | "instanceId">;
  readonly canManage: boolean;
}

export function CheckSignInButton({ signIn, canManage }: SignInCommandProps) {
  const recheck = useAtomCommand(accountEnvironment.recheck, { reportFailure: false });
  return (
    <SignInCommandButton
      disabled={!canManage}
      run={() =>
        recheck({
          environmentId: signIn.environmentId,
          input: { instanceId: signIn.instanceId },
        })
      }
    >
      {(pending) => (pending ? <T>Checking…</T> : <T>Check again</T>)}
    </SignInCommandButton>
  );
}

/** Keeps the login a machine is signed in to, as an account of its own. */
export function UseAsNewAccountButton({ signIn, canManage }: SignInCommandProps) {
  const resolveMismatch = useAtomCommand(accountEnvironment.resolveMismatch, {
    reportFailure: false,
  });
  return (
    <SignInCommandButton
      disabled={!canManage}
      run={() =>
        resolveMismatch({
          environmentId: signIn.environmentId,
          input: { instanceId: signIn.instanceId, resolution: "registerAsNew" },
        })
      }
    >
      {() => <T>Use as a new account</T>}
    </SignInCommandButton>
  );
}
