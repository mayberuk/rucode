import { accountLimitText, poolMachineText } from "@t3tools/client-runtime/state/accountPoolText";
import { hasNoPools } from "@t3tools/client-runtime/state/accountPools";
import { msg, useMessages } from "gt-react";
import { MonitorIcon, PlusIcon, Trash2Icon } from "lucide-react";
import { Button } from "~/components/ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "~/components/ui/menu";
import { accountPoolCopy as copy } from "~/state/accountPoolCopy";
import { AccountSwatch } from "../../AccountAppearancePicker";
import { CheckSignInButton, SignOutControls } from "../../SignInInspectorPanel";
import { machineScopeText } from "../../accountsInspector.logic";
import { fiveHourMeter } from "../../accountsCanvas.logic";
import { NoPools } from "../page/NoPools";
import { Meter } from "../page/PoolRows";
import {
  canSignIn,
  hasUnknownSignIns,
  type Account,
  type Display,
  type Machine,
  type Member,
  type Pool,
} from "../page/presentation";
import { Choice, KeepAmount, SettingSwitch } from "./Controls";

function SignInRow({
  machine,
  account,
  display,
  byMachine = false,
}: {
  machine: Machine;
  account: Account;
  display: Display;
  byMachine?: boolean;
}) {
  const m = useMessages();
  const { environmentId, label, manageable } = machine;
  const { model, busy, accountLabel, onAddAccount } = display;
  const signIns =
    model.facts?.signIns.filter(
      (s) => s.accountKey === account.key && s.environmentId === environmentId,
    ) ?? [];
  const name = accountLabel(account);
  const canManage = !busy && manageable;
  const heading = (state: string | null) => (
    <span className="flex min-w-32 flex-1 items-center gap-2">
      {byMachine ? (
        <AccountSwatch {...account.settings} />
      ) : (
        <MonitorIcon aria-hidden className="size-4 shrink-0 text-foreground/80" />
      )}
      <span className="min-w-0">
        <span dir="auto" className="block">
          {byMachine ? name : label}
        </span>
        <span className="block text-xs text-foreground/80">{state}</span>
      </span>
    </span>
  );
  const rowClass =
    "flex flex-wrap items-center justify-between gap-2 border-t py-2 first-of-type:border-t-0";
  if (hasUnknownSignIns(machine))
    return (
      <div className={rowClass}>
        {heading(poolMachineText(machine, m) ?? m(copy.page.signInUnknown))}
      </div>
    );
  const action = (instanceId?: (typeof signIns)[number]["instanceId"]) => (
    <Button
      size="sm-touch"
      variant="outline"
      disabled={!canSignIn(display, machine) || account.kind === "apiCredit"}
      aria-label={m(
        byMachine ? copy.addAccount.signInTo(name) : copy.accountDetails.signInAgain(label),
      )}
      onClick={() =>
        onAddAccount({
          accountKey: account.key,
          environmentId,
          ...(instanceId ? { instanceId } : {}),
        })
      }
    >
      {m(copy.accountDetails.signIn)}
    </Button>
  );
  if (!signIns.length)
    return (
      <div className={rowClass}>
        {heading(m(copy.accountDetails.notSignedIn))}
        {action()}
      </div>
    );
  return signIns.map((s) => {
    const signedIn = s.status === "signedIn" || s.status === "expiring";
    // Unknown is a login not checked yet, not a lost one.
    const fix = signedIn ? null : s.status === "unknown" ? (
      <CheckSignInButton signIn={s} canManage={canManage} />
    ) : (
      action(s.instanceId)
    );
    const state = signedIn
      ? copy.accountDetails.signedIn
      : s.status === "unknown"
        ? copy.page.signInUnknown
        : s.status === "mismatch"
          ? msg("Different account")
          : copy.accountDetails.notSignedIn;
    return (
      <div key={s.instanceId} className={rowClass}>
        {heading(m(state))}
        {byMachine ? (
          fix
        ) : (
          <SignOutControls
            account={name}
            machine={label}
            canManage={canManage}
            signIn={s}
            leading={fix}
          />
        )}
      </div>
    );
  });
}

export function MachineSettings({ display, machine }: { display: Display; machine: Machine }) {
  const m = useMessages();
  const { environmentId, scope, snapshot } = machine;
  const disabled = display.disabled || !machine.manageable;
  return (
    <>
      <section className="grid gap-2">
        {hasNoPools(machine) ? (
          <NoPools machine={machine} display={display} />
        ) : (
          poolMachineText(machine) && <p className="font-medium">{poolMachineText(machine, m)}</p>
        )}
        {(["claudeAgent", "codex"] as const).map((provider) => {
          const pools = hasNoPools(machine)
            ? []
            : display.model.pools.filter((p) => p.provider === provider);
          if (!pools.length) return null;
          const label = m(
            provider === "codex" ? copy.projectSettings.codexPool : copy.projectSettings.claudePool,
          );
          return (
            <div key={provider} className="grid gap-1">
              <span className="text-xs font-medium text-foreground/80">{label}</span>
              <Choice
                label={label}
                placeholder={m(copy.machineDetails.noPool)}
                disabled={disabled}
                items={pools.map((p) => ({ value: p.id, label: display.poolLabel(p) }))}
                value={machine.defaults.find((d) => d.provider === provider)?.poolId ?? null}
                onChange={(poolId) =>
                  display.onEdit({ _tag: "setMachineDefault", environmentId, provider, poolId })
                }
              />
            </div>
          );
        })}
      </section>
      {typeof snapshot !== "string" && (
        <section>
          <h4 className="text-xs font-medium text-foreground/80">
            {m(copy.machineDetails.accountsHere)}
          </h4>
          <div>
            {display.model.accounts.map((account) => (
              <SignInRow
                key={account.key}
                machine={machine}
                account={account}
                display={display}
                byMachine
              />
            ))}
          </div>
        </section>
      )}
      {scope && (
        <section className="grid gap-1">
          <span className="text-xs font-medium text-foreground/80">
            {m(copy.machineDetails.allowedHere)}
          </span>
          <Choice
            label={m(copy.machineDetails.allowedHere)}
            disabled={display.busy || !machine.manageable || typeof snapshot === "string"}
            value={scope}
            items={(["any", "personal", "work"] as const).map((value) => ({
              value,
              label: machineScopeText(value, m),
            }))}
            onChange={(next) => display.onSetScope(environmentId, next)}
          />
        </section>
      )}
    </>
  );
}

function InPool({ display, pool, row }: { display: Display; pool: Pool; row: Member }) {
  const m = useMessages();
  const { disabled, model, poolLabel, onEdit } = display;
  const { account, accountKey, backup, keep } = row;
  const poolId = pool.id;
  const poolKeep = pool.settings.keep;
  const ownKeep = model.facts?.book.memberships.some(
    (entry) =>
      entry.poolId === poolId && entry.accountKey === accountKey && entry.settings.keep !== null,
  );
  return (
    <section>
      <div className="mb-1 flex items-center justify-between gap-2">
        <h4 dir="auto" className="text-xs font-medium text-foreground/80">
          {m(copy.accountDetails.inPool(poolLabel(pool)))}
        </h4>
        <Button
          size="sm-touch"
          variant="ghost-muted"
          disabled={disabled}
          aria-label={m(copy.accountDetails.removeFromPool(poolLabel(pool)))}
          onClick={() => onEdit({ _tag: "removeMember", poolId, accountKey })}
        >
          {m(copy.accountDetails.remove)}
        </Button>
      </div>
      <SettingSwitch
        label={m(copy.poolDetails.backup)}
        description={m(copy.poolDetails.backupMeans)}
        checked={backup}
        disabled={disabled || account.kind === "apiCredit"}
        onChange={(next) => onEdit({ _tag: "setMemberBackup", poolId, accountKey, backup: next })}
      />
      {account.kind === "plan" && (
        <KeepAmount
          keep={keep}
          disabled={disabled}
          onChange={(next) => onEdit({ _tag: "setMemberKeep", poolId, accountKey, keep: next })}
        />
      )}
      {account.kind === "plan" && ownKeep && poolKeep._tag === "percent" && (
        <div className="flex justify-end">
          <Button
            size="sm-touch"
            variant="outline"
            disabled={disabled}
            onClick={() => onEdit({ _tag: "setMemberKeep", poolId, accountKey, keep: null })}
          >
            {m(copy.poolDetails.followPoolKeep(poolKeep.left))}
          </Button>
        </div>
      )}
    </section>
  );
}

export function AccountSettings({
  display,
  pool,
  row,
}: {
  display: Display;
  pool: Pool;
  row: Member;
}) {
  const m = useMessages();
  const { disabled, model, poolLabel, when } = display;
  const { account, accountKey } = row;
  const readable = model.state._tag === "ready" ? model.facts : null;
  const session = readable ? fiveHourMeter(row.reading, readable.now) : null;
  const windows = [
    { label: copy.accountDetails.fiveHours, left: session?.leftPercent, at: session?.resetsAt },
    { label: copy.accountDetails.week, left: row.leftPercent, at: row.resetsAt },
  ];
  const limited = row.block === "limited" || row.block === "keepReached";
  const targets = model.pools.filter(
    (p) => p.provider === pool.provider && !p.rows.some((r) => r.accountKey === accountKey),
  );
  const others = model.pools.flatMap((p) => {
    const member = p.id === pool.id ? null : p.rows.find((r) => r.accountKey === accountKey);
    return member ? [{ pool: p, row: member }] : [];
  });
  return (
    <>
      <section className="grid gap-2">
        {row.block && (
          <p className="font-medium">
            {limited && readable
              ? accountLimitText(row, when, m)
              : m(copy.accountDetails.blocks[row.block])}
          </p>
        )}
        {readable && row.limit ? (
          windows.map(
            ({ label, left, at }) =>
              typeof left === "number" && (
                <div key={label} className="grid gap-0.5 text-xs tabular-nums">
                  <div className="flex items-center gap-2">
                    <span className="w-14 text-foreground/80">{m(label)}</span>
                    <Meter percent={left} />
                    <span>{m(copy.accountDetails.left(Math.round(left)))}</span>
                  </div>
                  {at && (
                    <span className="ms-16 text-foreground/80">
                      {m(copy.accountDetails.resets(when(at)))}
                    </span>
                  )}
                </div>
              ),
          )
        ) : (
          <p className="text-xs">{accountLimitText({ limit: null, backAt: null }, when, m)}</p>
        )}
      </section>
      {[{ pool, row }, ...others].map((entry) => (
        <InPool key={entry.pool.id} display={display} {...entry} />
      ))}
      <section>
        <h4 className="text-xs font-medium text-foreground/80">{m(copy.poolDetails.machines)}</h4>
        <div>
          {display.machines.map((machine) => (
            <SignInRow
              key={machine.environmentId}
              machine={machine}
              account={account}
              display={display}
            />
          ))}
        </div>
      </section>
      <section className="flex flex-wrap items-center justify-between gap-2">
        {targets.length > 0 && (
          <Menu>
            <MenuTrigger render={<Button size="sm-touch" variant="outline" disabled={disabled} />}>
              <PlusIcon />
              {m(copy.accountDetails.addToAnother)}
            </MenuTrigger>
            <MenuPopup align="start">
              {targets.map((p) => (
                <MenuItem
                  key={p.id}
                  onClick={() => display.openDialog({ kind: "add", poolId: p.id, accountKey })}
                >
                  <span dir="auto">{poolLabel(p)}</span>
                </MenuItem>
              ))}
            </MenuPopup>
          </Menu>
        )}
        <Button
          size="sm-touch"
          variant="outline"
          disabled={disabled}
          onClick={() => display.openDialog({ kind: "remove", accountKey })}
        >
          <Trash2Icon />
          {m(copy.accountDetails.removeAccount)}
        </Button>
      </section>
    </>
  );
}
