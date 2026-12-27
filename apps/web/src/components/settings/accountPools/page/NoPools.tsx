import { Link } from "@tanstack/react-router";
import { useMessages } from "gt-react";
import type { ReactNode } from "react";
import { Button } from "~/components/ui/button";
import { accountPoolCopy as copy } from "~/state/accountPoolCopy";
import { SignOutControls } from "../../SignInInspectorPanel";
import { machineStatus, type Display, type Machine } from "./presentation";

/** Why the machine has no pools, its accounts when they can be listed here, then the way out. */
export function NoPools({
  machine,
  display,
  children,
}: {
  machine: Machine;
  display: Display;
  children?: ReactNode;
}) {
  const m = useMessages();
  const { environmentId, snapshot, manageable } = machine;
  const notes = typeof snapshot === "string" ? [] : (snapshot.conversion?.notes ?? []);
  return (
    <div className="grid justify-items-start gap-2 wrap-break-word">
      <div className="min-w-0">
        <p dir="auto">{machineStatus(display, machine)?.long}</p>
        {notes.map((note) => (
          <p key={note} dir="auto" className="text-xs text-foreground/80">
            {note}
          </p>
        ))}
      </div>
      {children}
      {typeof snapshot === "string" && (
        <Button size="sm-multiline" variant="outline" render={<Link to="/settings/connections" />}>
          {m(copy.withoutPools.openEnvironments)}
        </Button>
      )}
      {typeof snapshot !== "string" && snapshot.state === "undone" && (
        <Button
          size="sm-multiline"
          variant="outline"
          disabled={display.busy || !manageable}
          onClick={() => display.onConversion("convertAgain", environmentId)}
        >
          {m(copy.firstOpen.convertAgain)}
        </Button>
      )}
    </div>
  );
}

/** A machine without pools has no account panel to sign out from. */
export function SignOutRows({ machine, display }: { machine: Machine; display: Display }) {
  return display.signInsOn?.(machine.environmentId).map(({ name, signIn }) => (
    <div
      key={signIn.instanceId}
      className="flex w-full flex-wrap items-center justify-between gap-2 wrap-break-word"
    >
      <span dir="auto" className="min-w-0">
        {name}
      </span>
      <SignOutControls
        account={name}
        machine={machine.label}
        signIn={signIn}
        canManage={!display.busy && machine.manageable}
      />
    </div>
  ));
}
