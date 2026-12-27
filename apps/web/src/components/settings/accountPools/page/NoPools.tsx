import { Link } from "@tanstack/react-router";
import { useMessages } from "gt-react";
import { Button } from "~/components/ui/button";
import { accountPoolCopy as copy } from "~/state/accountPoolCopy";
import { SignOutControls } from "../../SignInInspectorPanel";
import type { Display, Machine } from "./presentation";

export function NoPools({ machine, display }: { machine: Machine; display: Display }) {
  const m = useMessages();
  const { environmentId, label, snapshot, manageable } = machine;
  const undone = typeof snapshot !== "string" && snapshot.state === "undone";
  const notes = typeof snapshot === "string" ? [] : (snapshot.conversion?.notes ?? []);
  const sentence =
    typeof snapshot === "string"
      ? copy.withoutPools.update
      : undone
        ? copy.withoutPools.undone
        : notes.length
          ? copy.withoutPools.failed
          : copy.withoutPools.waiting;
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 wrap-break-word">
      <div className="min-w-0">
        <p dir="auto">{m(sentence(label))}</p>
        {notes.map((note) => (
          <p key={note} dir="auto" className="text-xs text-foreground/80">
            {note}
          </p>
        ))}
      </div>
      {typeof snapshot === "string" && (
        <Button size="sm-multiline" variant="outline" render={<Link to="/settings/connections" />}>
          {m(copy.withoutPools.openEnvironments)}
        </Button>
      )}
      {undone && (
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
      className="ms-3 flex flex-wrap items-center justify-between gap-2 border-s ps-3 wrap-break-word"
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
