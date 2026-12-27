import {
  COMPANY_BACKUP_KEEP,
  type AccountKeepAmount,
  type AccountPoolEdit,
  type AccountPoolKey,
} from "@t3tools/contracts";
import { useMessages } from "gt-react";
import { TriangleAlertIcon, Trash2Icon } from "lucide-react";
import { useState, type ReactNode } from "react";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { accountPoolCopy as copy } from "~/state/accountPoolCopy";
import type { Account, DialogTarget, Display, Pool } from "../page/presentation";
import { Choice, KeepAmount, SettingSwitch, useKeyboardInset } from "./Controls";

type Actions = { disabled: boolean; onEdit: (edit: AccountPoolEdit) => void; onClose: () => void };

function Confirmation({
  title,
  children,
  confirm,
  destructive,
  disabled,
  onConfirm,
  onClose,
}: Pick<Actions, "onClose" | "disabled"> & {
  title: string;
  children: ReactNode;
  confirm: string;
  destructive?: boolean;
  onConfirm: () => void;
}) {
  const m = useMessages();
  const inset = useKeyboardInset();
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup showCloseButton={false}>
        <div
          className="flex max-h-[calc(100dvh-3rem)] min-h-0 flex-col pb-safe"
          style={{ marginBottom: inset }}
        >
          <DialogHeader>
            <DialogTitle dir="auto">{title}</DialogTitle>
          </DialogHeader>
          <DialogPanel>
            <div className="grid gap-3 text-sm wrap-anywhere">{children}</div>
          </DialogPanel>
          <DialogFooter>
            <Button variant="ghost" size="sm-touch" onClick={onClose}>
              {m(copy.dialogs.cancel)}
            </Button>
            <Button
              variant={destructive ? "outline" : "default"}
              size="sm-touch"
              disabled={disabled}
              onClick={onConfirm}
            >
              {destructive && <Trash2Icon aria-hidden />}
              {confirm}
            </Button>
          </DialogFooter>
        </div>
      </DialogPopup>
    </Dialog>
  );
}

function Warning({
  from,
  to,
  account,
  pool,
}: {
  from: string | null;
  to: string | null;
  account: string;
  pool: string;
}) {
  const m = useMessages();
  if (!from || !to || from === to) return null;
  return (
    <div role="alert" className="flex items-start gap-2 text-warning-foreground">
      <TriangleAlertIcon aria-hidden className="mt-0.5 size-4 shrink-0" />
      <p dir="auto">
        {m(
          from === "personal"
            ? copy.dialogs.personalToCompany
            : copy.dialogs.companyToPersonal(account, pool),
        )}
      </p>
    </div>
  );
}

/** @public Mounted by the account settings screen. */
export function AddToPoolDialog({
  account,
  pool,
  accountLabel,
  poolLabel,
  onEdit,
  onClose,
  disabled,
  backup: asBackup = false,
}: Actions & {
  account: Account;
  pool: Pool;
  accountLabel: string;
  poolLabel: string;
  backup?: boolean | undefined;
}) {
  const m = useMessages();
  const crossing = pool.settings.owner !== null && pool.settings.owner !== account.owner;
  const companyBackup = crossing && pool.settings.owner === "personal";
  const credit = account.kind === "apiCredit";
  const [backup, setBackup] = useState(companyBackup || credit || asBackup);
  const [keep, setKeep] = useState<AccountKeepAmount | null>(
    companyBackup ? COMPANY_BACKUP_KEEP : null,
  );
  return (
    <Confirmation
      title={m(copy.dialogs.addToPool(accountLabel, poolLabel))}
      confirm={m(copy.page.add)}
      disabled={disabled}
      onClose={onClose}
      onConfirm={() =>
        onEdit({
          _tag: "addMember",
          accountKey: account.key,
          poolId: pool.id,
          backup,
          keep,
          crossingAccepted: crossing,
        })
      }
    >
      <Warning
        from={account.owner}
        to={pool.settings.owner}
        account={accountLabel}
        pool={poolLabel}
      />
      <div>
        <SettingSwitch
          label={m(copy.poolDetails.backup)}
          checked={backup}
          disabled={disabled || credit}
          onChange={setBackup}
        />
        {!credit && (
          <KeepAmount keep={keep ?? pool.settings.keep} disabled={disabled} onChange={setKeep} />
        )}
      </div>
    </Confirmation>
  );
}

function DeletePoolDialog({
  display,
  pool,
  onEdit,
  onClose,
  disabled,
}: Actions & { display: Display; pool: Pool }) {
  const m = useMessages();
  const [id, setId] = useState<AccountPoolKey | null>(null);
  const { model, poolLabel } = display;
  const options = model.pools.filter(
    (other) => other.provider === pool.provider && other.id !== pool.id,
  );
  const replacement = options.find((other) => other.id === id);
  const { threads, projects, machines } = display.poolImpact(pool.id);
  const owner = pool.settings.owner;
  const to = replacement?.settings.owner ?? null;
  const owned = replacement?.rows.filter(({ account }) => account.owner === to);
  return (
    <Confirmation
      destructive
      title={m(copy.dialogs.deletePool(poolLabel(pool)))}
      confirm={m(copy.poolDetails.deletePool)}
      disabled={disabled || !replacement}
      onClose={onClose}
      onConfirm={() => {
        if (replacement)
          onEdit({
            _tag: "deletePool",
            poolId: pool.id,
            replacementPoolId: replacement.id,
            crossingAccepted: !!owner && !!to && owner !== to,
          });
      }}
    >
      <p>{m(copy.dialogs.deletePoolImpact(threads, projects, machines))}</p>
      <Choice
        label={m(copy.dialogs.replacementPool)}
        value={replacement?.id ?? null}
        items={options.map((p) => ({ value: p.id, label: poolLabel(p) }))}
        disabled={disabled}
        onChange={setId}
      />
      {replacement && (
        <Warning
          from={to}
          to={owner}
          account={
            owned?.length === 1 ? display.accountLabel(owned[0]!.account) : poolLabel(replacement)
          }
          pool={poolLabel(pool)}
        />
      )}
    </Confirmation>
  );
}

export function PoolDialogs({
  display,
  target,
  onClose,
}: {
  display: Display;
  target: DialogTarget;
  onClose: () => void;
}) {
  const m = useMessages();
  const { model, disabled, accountLabel, poolLabel } = display;
  const actions = {
    disabled,
    onClose,
    onEdit: (edit: AccountPoolEdit) => {
      if (!disabled) {
        display.onEdit(edit);
        onClose();
      }
    },
  };
  const account =
    "accountKey" in target ? model.accounts.find((a) => a.key === target.accountKey) : null;
  const pool = "poolId" in target ? model.pools.find((p) => p.id === target.poolId) : null;
  if (target.kind === "delete" && pool)
    return <DeletePoolDialog display={display} pool={pool} {...actions} />;
  if (!account) return null;
  if (target.kind === "add" && pool) {
    if (pool.rows.some((row) => row.accountKey === account.key)) return null;
    return (
      <AddToPoolDialog
        key={JSON.stringify([account.key, pool.id, account.owner, pool.settings.owner])}
        account={account}
        pool={pool}
        accountLabel={accountLabel(account)}
        poolLabel={poolLabel(pool)}
        backup={target.backup}
        {...actions}
      />
    );
  }
  if (target.kind !== "remove") return null;
  return (
    <Confirmation
      destructive
      title={m(copy.dialogs.removeAccount(accountLabel(account)))}
      confirm={m(copy.accountDetails.removeAccount)}
      disabled={disabled}
      onClose={onClose}
      onConfirm={() => actions.onEdit({ _tag: "removeAccount", accountKey: account.key })}
    >
      <p>{m(copy.dialogs.removeAccountImpact(display.accountThreads(account.key)))}</p>
      <p>{m(copy.dialogs.removeAccountOffline)}</p>
    </Confirmation>
  );
}
