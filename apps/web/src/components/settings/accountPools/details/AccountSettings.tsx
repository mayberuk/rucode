import { hasNoPools } from "@t3tools/client-runtime/state/accountPools";
import { msg, useMessages } from "gt-react";
import { CheckIcon, MonitorIcon, PlusIcon, Trash2Icon } from "lucide-react";
import { Button } from "~/components/ui/button";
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
  const heading = (
    <span className="flex min-w-0 flex-1 items-center gap-2">
      {byMachine ? (
        <AccountSwatch {...account.settings} />
      ) : (
        <MonitorIcon aria-hidden className="size-4 shrink-0 text-foreground/80" />
      )}
      <span dir="auto">{byMachine ? name : label}</span>
    </span>
  );
  if (hasUnknownSignIns(machine))
    return (
      <div className="flex min-h-11 items-center gap-2">
        {heading}
        <span className="text-xs text-foreground/80">{m(copy.page.notUpdatedYet)}</span>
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
      <div className="flex min-h-12 items-center gap-2 sm:min-h-10">
        {heading}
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
    return (
      <div
        key={s.instanceId}
        className="flex min-h-12 flex-wrap items-center justify-between gap-2 sm:min-h-10"
      >
        {heading}
        {!byMachine ? (
          <SignOutControls
            account={name}
            machine={label}
            canManage={canManage}
            signIn={s}
            leading={fix}
          />
        ) : signedIn ? (
          <CheckIcon aria-hidden className="size-4 text-foreground/80" />
        ) : s.status === "unknown" ? (
          <span className="flex flex-wrap items-center gap-2">
            <span className="text-xs text-foreground/80">{m(msg("Unknown"))}</span>
            {fix}
          </span>
        ) : (
          fix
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
          typeof snapshot === "string" && (
            <p className="text-foreground/80">{m(copy.page.notUpdatedYet)}</p>
          )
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
          <h4 className="mb-1 text-xs font-medium text-foreground/80">
            {m(copy.machineDetails.accountsHere)}
          </h4>
          {display.model.accounts.map((account) => (
            <SignInRow
              key={account.key}
              machine={machine}
              account={account}
              display={display}
              byMachine
            />
          ))}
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
  const { disabled, model, poolLabel, accountLabel, when, onEdit } = display;
  const { account, accountKey, backup, keep } = row;
  const poolId = pool.id;
  const readable = model.state._tag === "ready" && model.facts;
  const session = readable ? fiveHourMeter(row.reading, readable.now) : null;
  const targets = model.pools.filter(
    (p) => p.provider === pool.provider && !p.rows.some((r) => r.accountKey === accountKey),
  );
  const name = accountLabel(account);
  const ownKeep = model.facts?.book.memberships.some(
    (entry) =>
      entry.poolId === poolId && entry.accountKey === accountKey && entry.settings.keep !== null,
  );
  return (
    <>
      <section className="grid gap-2">
        {(
          [
            [copy.accountDetails.fiveHours, session?.leftPercent],
            [copy.accountDetails.week, readable ? row.leftPercent : null],
          ] as const
        ).map(([label, left]) => (
          <div key={label} className="flex items-center gap-2 text-xs tabular-nums">
            <span className="w-14 text-foreground/80">{m(label)}</span>
            {typeof left === "number" ? (
              <>
                <Meter percent={left} />
                <span>{m(copy.accountDetails.left(Math.round(left)))}</span>
              </>
            ) : (
              <span>{m(msg("Unknown"))}</span>
            )}
          </div>
        ))}
        {readable && row.resetsAt && (
          <p className="text-xs text-foreground/80">
            {m(copy.accountDetails.weekResets(when(row.resetsAt)))}
          </p>
        )}
        {row.block && (
          <p className="text-xs text-foreground/80">{m(copy.accountDetails.blocks[row.block])}</p>
        )}
      </section>
      <section>
        <h4 dir="auto" className="mb-1 text-xs font-medium text-foreground/80">
          {m(copy.accountDetails.inPool(poolLabel(pool)))}
        </h4>
        <SettingSwitch
          label={m(copy.poolDetails.backup)}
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
        {account.kind === "plan" && ownKeep && (
          <Button
            size="sm-touch"
            variant="ghost"
            disabled={disabled}
            onClick={() => onEdit({ _tag: "setMemberKeep", poolId, accountKey, keep: null })}
          >
            {m(copy.poolDetails.followPoolKeep)}
          </Button>
        )}
      </section>
      <section>
        <h4 className="mb-1 text-xs font-medium text-foreground/80">
          {m(copy.poolDetails.machines)}
        </h4>
        {display.machines.map((machine) => (
          <SignInRow
            key={machine.environmentId}
            machine={machine}
            account={account}
            display={display}
          />
        ))}
      </section>
      <section className="grid justify-items-start gap-1">
        {targets.map((p) => (
          <Button
            key={p.id}
            size="sm-multiline"
            variant="ghost"
            disabled={disabled}
            onClick={() => display.openDialog({ kind: "add", poolId: p.id, accountKey })}
          >
            <PlusIcon />
            <span dir="auto">{m(copy.dialogs.addToPool(name, poolLabel(p)))}</span>
          </Button>
        ))}
        <Button
          size="sm-multiline"
          variant="ghost"
          disabled={disabled}
          onClick={() => onEdit({ _tag: "removeMember", poolId, accountKey })}
        >
          <span dir="auto">{m(copy.accountDetails.removeFromPool(poolLabel(pool)))}</span>
        </Button>
        <Button
          size="sm-touch"
          variant="ghost"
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
