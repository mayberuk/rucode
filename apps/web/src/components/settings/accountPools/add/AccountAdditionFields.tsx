import {
  ProviderDriverKind,
  type AccountPoolKey,
  type AccountProvider,
  type EnvironmentId,
  type PoolBookPool,
} from "@t3tools/contracts";
import { T, useMessages } from "gt-react";
import { ChevronDownIcon, TriangleAlertIcon } from "lucide-react";
import { useId } from "react";

import { accountPoolCopy as copy } from "../../../../state/accountPoolCopy";
import { Alert, AlertTitle } from "../../../ui/alert";
import { Button } from "../../../ui/button";
import { Checkbox } from "../../../ui/checkbox";
import { Input } from "../../../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../../../ui/select";
import { providerClients } from "../../providerDriverMeta";
import { ProviderOptionGrid } from "../../ProviderOptionGrid";
import { poolDisplayName } from "./addToAccountsDialog.logic";

export type Machine = { readonly environmentId: EnvironmentId; readonly label: string };
export type PoolStatus = "saving" | "failed" | "unknown" | null;

const providers = providerClients.definitions.filter(
  ({ driverKind }) => driverKind === "claudeAgent" || driverKind === "codex",
);

export function Warning({ children }: { readonly children: string }) {
  return (
    <Alert variant="warning">
      <TriangleAlertIcon aria-hidden />
      <AlertTitle className="wrap-anywhere">{children}</AlertTitle>
    </Alert>
  );
}

export function AccountAdditionFields({
  provider,
  setProvider,
  creatingPool,
  poolStatus,
  name,
  setName,
  poolId,
  pools,
  pool,
  setPoolId,
  draftWarning,
  machines,
  available,
  selected,
  toggleMachine,
  retryMachines,
}: {
  readonly provider: AccountProvider;
  readonly setProvider: (provider: AccountProvider) => void;
  readonly creatingPool: boolean;
  readonly poolStatus: PoolStatus;
  readonly name: string;
  readonly setName: (name: string) => void;
  readonly poolId: AccountPoolKey | null;
  readonly pools: ReadonlyArray<PoolBookPool>;
  readonly pool: PoolBookPool | null;
  readonly setPoolId: (poolId: AccountPoolKey | null) => void;
  readonly draftWarning: string | null;
  readonly machines: ReadonlyArray<Machine>;
  readonly available: ReadonlySet<EnvironmentId>;
  readonly selected: ReadonlyArray<EnvironmentId>;
  readonly toggleMachine: (id: EnvironmentId, checked: boolean) => void;
  readonly retryMachines: () => void;
}) {
  const m = useMessages();
  const scopeId = useId();
  const emptyMachines = !machines.some((machine) => available.has(machine.environmentId));
  const poolName = (pool: PoolBookPool) => poolDisplayName(pool, m);
  return (
    <div className="grid gap-4">
      <div className="grid gap-2">
        <span className="text-sm font-medium" id={`${scopeId}-provider`}>
          {m(copy.dialogs.provider)}
        </span>
        <ProviderOptionGrid
          aria-labelledby={`${scopeId}-provider`}
          options={providers}
          value={ProviderDriverKind.make(provider)}
          disabled={poolStatus === "saving" || poolStatus === "unknown"}
          onValueChange={(value) => {
            if (value !== "claudeAgent" && value !== "codex") return;
            setProvider(value);
            setPoolId(null);
          }}
        />
      </div>
      <label className="grid gap-1 text-sm font-medium">
        {m(copy.dialogs.name)}
        <Input
          dir="auto"
          variant="contrast"
          value={name}
          disabled={poolStatus === "saving" || poolStatus === "unknown"}
          maxLength={40}
          onChange={(event) => setName(event.target.value)}
        />
      </label>
      {!creatingPool ? (
        <>
          <div className="grid gap-1">
            <span id={`${scopeId}-pool`} className="text-sm font-medium">
              {m(copy.poolDetails.pool)}
            </span>
            <Select
              value={poolId ?? ""}
              onValueChange={(value) => setPoolId(pools.find(({ id }) => id === value)?.id ?? null)}
            >
              <SelectTrigger
                variant="ghost"
                className="w-full"
                aria-labelledby={`${scopeId}-pool`}
                icon={<ChevronDownIcon aria-hidden className="text-foreground" />}
              >
                <SelectValue>
                  <span dir="auto" className="text-foreground">
                    {pool ? poolName(pool) : m(copy.threadDetails.accountPool)}
                  </span>
                </SelectValue>
              </SelectTrigger>
              <SelectPopup>
                <SelectItem value="">{m(copy.threadDetails.accountPool)}</SelectItem>
                {pools.map((candidate) => (
                  <SelectItem key={candidate.id} value={candidate.id}>
                    <span dir="auto">{poolName(candidate)}</span>
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          </div>
          {provider === "claudeAgent" ? (
            <p className="text-sm text-muted-foreground">{m(copy.addAccount.claudeSetup)}</p>
          ) : null}
          {draftWarning ? <Warning>{draftWarning}</Warning> : null}
          <fieldset className="grid min-w-0">
            <legend className="text-sm font-medium">{m(copy.addAccount.signInOn)}</legend>
            {machines.map(({ environmentId, label }, index) => {
              const id = `${scopeId}-machine-${index}`;
              const labelId = `${id}-label`;
              return (
                <label
                  key={environmentId}
                  htmlFor={id}
                  className="flex min-h-11 cursor-pointer items-center gap-3 border-b border-border text-sm last:border-b-0 sm:min-h-9"
                >
                  <Checkbox
                    id={id}
                    variant="contrast"
                    aria-labelledby={labelId}
                    aria-describedby={available.has(environmentId) ? undefined : `${id}-offline`}
                    checked={selected.includes(environmentId)}
                    onCheckedChange={(checked) => toggleMachine(environmentId, checked)}
                  />
                  <span id={labelId} dir="auto" className="min-w-0 flex-1">
                    {label}
                  </span>
                  {!available.has(environmentId) ? (
                    <span id={`${id}-offline`} className="text-xs text-muted-foreground">
                      {m(copy.addAccount.offline)}
                    </span>
                  ) : null}
                </label>
              );
            })}
            {emptyMachines ? (
              <div className="mt-2 grid justify-items-start gap-2 text-sm">
                <p role="status">
                  {available.size === 0 ? (
                    m(copy.addAccount.noMachine)
                  ) : (
                    <T>No machine here can add accounts.</T>
                  )}
                </p>
                <Button variant="outline" onClick={retryMachines}>
                  {m(copy.page.retry)}
                </Button>
              </div>
            ) : null}
          </fieldset>
        </>
      ) : poolStatus === "saving" ? (
        <p role="status" className="text-sm text-muted-foreground">
          <T>Saving…</T>
        </p>
      ) : poolStatus ? (
        <p role="alert" className="text-sm text-error-foreground">
          {m(poolStatus === "unknown" ? copy.errors.editOutcomeUnknown : copy.errors.editFailed)}
        </p>
      ) : null}
    </div>
  );
}
