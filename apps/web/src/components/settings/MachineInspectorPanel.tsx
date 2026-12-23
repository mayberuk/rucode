import type { MachineAccountScope } from "@t3tools/contracts";
import type { AccountFleet } from "@t3tools/shared/accountRegistry";
import type * as DateTime from "effect/DateTime";
import { T, useGT, useMessages } from "gt-react";
import { ChevronDownIcon, ClockIcon, PlusIcon, TriangleAlertIcon } from "lucide-react";

import { cn } from "../../lib/utils";
import { accountEnvironment } from "../../state/accounts";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuRadioItemIndicator,
  MenuTrigger,
} from "../ui/menu";
import { AccountSwatch } from "./AccountAppearancePicker";
import type { CanvasMachine } from "./AccountsCanvas";
import type { AddAccountMode } from "./AddAccountDialog";
import { accountDisplayLabel } from "./addAccountDialog.logic";
import {
  machineScopeText,
  signInStatusText,
  type InspectorSelection,
} from "./accountsInspector.logic";

const MACHINE_SCOPES: ReadonlyArray<MachineAccountScope> = ["any", "personal", "work"];

export function MachineInspectorPanel({
  machine,
  fleet,
  canManage,
  now,
  when,
  onSelect,
  onOpenDialog,
}: {
  readonly machine: CanvasMachine;
  readonly fleet: AccountFleet;
  readonly canManage: boolean;
  readonly now: DateTime.Utc;
  readonly when: (at: DateTime.Utc) => string;
  readonly onSelect: (selection: InspectorSelection | null) => void;
  readonly onOpenDialog: (mode: AddAccountMode) => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const setMachineScope = useAtomCommand(accountEnvironment.setMachineScope);
  const { environmentId } = machine;
  const scope =
    fleet.machines.find((entry) => entry.environmentId === environmentId)?.machineScope ?? null;
  const signIns = fleet.accounts.flatMap((account) =>
    account.signIns
      .filter((signIn) => signIn.environmentId === environmentId)
      .map((signIn) => ({ account, signIn })),
  );

  if (machine.load.kind !== "ready" || scope === null) {
    return (
      <p
        className={cn(
          "px-4 pb-4 text-xs",
          machine.load.kind === "failed" ? "text-destructive" : "text-muted-foreground",
        )}
      >
        {machine.load.kind === "failed"
          ? gt`Couldn't load accounts: ${{ reason: machine.load.reason }}`
          : machine.load.kind === "disconnected"
            ? gt`Not connected`
            : gt`Loading accounts…`}
      </p>
    );
  }

  return (
    <>
      <div className="flex items-center gap-3 px-4 pb-3 text-xs">
        <span className="text-muted-foreground">
          <T>Accounts allowed here</T>
        </span>
        <Menu>
          <MenuTrigger
            render={
              <Button
                size="xs"
                variant="outline"
                className="ms-auto"
                disabled={!canManage}
                aria-label={gt`Accounts allowed on ${{ machine: machine.label }}: ${{ scope: machineScopeText(scope, resolve) }}`}
              />
            }
          >
            {machineScopeText(scope, resolve)}
            <ChevronDownIcon aria-hidden className="size-3.5" />
          </MenuTrigger>
          <MenuPopup align="end">
            <MenuGroup>
              <MenuGroupLabel>
                <T>Accounts allowed here</T>
              </MenuGroupLabel>
              <MenuRadioGroup
                value={scope}
                onValueChange={(value) => {
                  const next = MACHINE_SCOPES.find((candidate) => candidate === value);
                  if (next === undefined || next === scope) return;
                  void setMachineScope({ environmentId, input: { scope: next } });
                }}
              >
                {MACHINE_SCOPES.map((option) => (
                  <MenuRadioItem key={option} value={option}>
                    <span className="flex items-center justify-between gap-3">
                      {machineScopeText(option, resolve)}
                      <MenuRadioItemIndicator />
                    </span>
                  </MenuRadioItem>
                ))}
              </MenuRadioGroup>
            </MenuGroup>
          </MenuPopup>
        </Menu>
      </div>
      <div className="border-t border-border/60 px-4 py-3 text-xs">
        <h4 className="mb-1.5 font-medium text-muted-foreground">
          <T>Signed in</T>
        </h4>
        {signIns.length === 0 ? (
          <p className="text-muted-foreground">
            <T>No accounts</T>
          </p>
        ) : (
          <div className="-mx-2.5 flex flex-col">
            {signIns.map(({ account, signIn }) => {
              const attention = signIn.status !== "signedIn";
              const label = accountDisplayLabel(account, fleet, resolve);
              const select = () =>
                onSelect({
                  kind: "signIn",
                  accountKey: account.key,
                  environmentId,
                  instanceId: signIn.instanceId,
                });
              return (
                <div key={signIn.instanceId} className="flex items-center gap-1">
                  <button
                    type="button"
                    className="flex h-7 min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md px-2.5 text-left outline-none hover:bg-black/[0.035] focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset dark:hover:bg-white/[0.08]"
                    onClick={select}
                  >
                    <AccountSwatch icon={account.icon} color={account.color} />
                    <span className="min-w-0 truncate text-foreground">{label}</span>
                    <span
                      className={cn(
                        "ms-auto inline-flex min-w-0 shrink-0 items-center gap-1.5",
                        attention ? "font-medium text-warning-foreground" : "text-muted-foreground",
                      )}
                    >
                      {signIn.status === "expiring" ? (
                        <ClockIcon aria-hidden className="size-3.5 shrink-0" />
                      ) : attention ? (
                        <TriangleAlertIcon aria-hidden className="size-3.5 shrink-0" />
                      ) : null}
                      <span className="truncate">
                        {signInStatusText(signIn, now, when, resolve)}
                      </span>
                    </span>
                  </button>
                  {signIn.status === "mismatch" ? (
                    <Button
                      size="xs"
                      variant="outline"
                      aria-label={gt`Review the account on ${{ machine: machine.label }}`}
                      onClick={select}
                    >
                      <T>Review</T>
                    </Button>
                  ) : null}
                </div>
              );
            })}
          </div>
        )}
        <div className="mt-1 -ms-2">
          <Button
            size="xs"
            variant="ghost"
            disabled={!canManage}
            onClick={() => onOpenDialog({ kind: "add", environmentId })}
          >
            <PlusIcon aria-hidden className="size-3.5" />
            <T>Sign in an account…</T>
          </Button>
        </div>
      </div>
    </>
  );
}
