import { useMessages } from "gt-react";
import { MonitorIcon, PencilIcon, XIcon } from "lucide-react";
import { useState, type ReactNode } from "react";
import { ClaudeAI, OpenAI } from "~/components/Icons";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { PortalContainerContext } from "~/components/ui/portal-container";
import { Sheet, SheetPopup, SheetTitle } from "~/components/ui/sheet";
import { useMediaQuery } from "~/hooks/useMediaQuery";
import { accountPoolCopy as copy } from "~/state/accountPoolCopy";
import { AccountAppearancePicker, AccountSwatch } from "../../AccountAppearancePicker";
import type { Account, Display, Pool } from "../page/presentation";
import { AccountSettings, MachineSettings } from "./AccountSettings";
import { useKeyboardInset } from "./Controls";
import { PoolSettings } from "./PoolSettings";

function EditName({
  display,
  pool,
  account,
  onClose,
}: {
  display: Display;
  pool: Pool;
  account?: Account | undefined;
  onClose: () => void;
}) {
  const m = useMessages();
  const settings = account?.settings ?? pool.settings;
  const [name, setName] = useState(settings.name ?? "");
  const [icon, setIcon] = useState(account?.settings.icon ?? "house");
  const [color, setColor] = useState(account?.settings.color ?? "");
  return (
    <form
      className="grid gap-3 px-4 pb-3"
      onSubmit={(e) => {
        e.preventDefault();
        const trimmed = name.trim() || null;
        if (account)
          display.onEdit({
            _tag: "updateAccount",
            accountKey: account.key,
            name: trimmed,
            icon,
            color,
          });
        else display.onEdit({ _tag: "renamePool", poolId: pool.id, name: trimmed });
        onClose();
      }}
    >
      <Input
        aria-label={m(copy.dialogs.name)}
        dir="auto"
        autoComplete="off"
        maxLength={40}
        value={name}
        onChange={(e) => setName(e.target.value)}
      />
      <div className="flex justify-end gap-2">
        <Button type="button" size="sm-touch" variant="ghost" onClick={onClose}>
          {m(copy.dialogs.cancel)}
        </Button>
        <Button type="submit" size="sm-touch" disabled={display.disabled}>
          {m(copy.dialogs.save)}
        </Button>
      </div>
      {account && (
        <fieldset disabled={display.disabled} className="grid gap-2 max-sm:[&_button]:size-11">
          <AccountAppearancePicker
            icon={icon}
            color={color}
            colorUsers={
              new Map(
                display.model.accounts
                  .filter((a) => a.key !== account.key)
                  .map((a) => [a.settings.color, display.accountLabel(a)]),
              )
            }
            onColorChange={setColor}
            onIconChange={setIcon}
          />
        </fieldset>
      )}
    </form>
  );
}

function DetailsSheet({ children, onClose }: { children: ReactNode; onClose: () => void }) {
  const [portal, setPortal] = useState<HTMLDivElement | null>(null);
  const inset = useKeyboardInset();
  const reduced = useMediaQuery("(prefers-reduced-motion: reduce)");
  return (
    <div ref={setPortal}>
      {portal && (
        <PortalContainerContext value={portal}>
          <Sheet
            open
            onOpenChange={(open) => {
              if (!open) onClose();
            }}
          >
            <SheetPopup
              side="bottom"
              showCloseButton={false}
              transitionDurationMs={reduced ? 0 : 200}
            >
              <div
                className="flex max-h-[min(85dvh,calc(100dvh-3rem))] min-h-0 flex-col bg-background pb-safe text-sm wrap-break-word"
                style={{ marginBottom: inset }}
              >
                {children}
              </div>
            </SheetPopup>
          </Sheet>
        </PortalContainerContext>
      )}
    </div>
  );
}

export function AccountPoolDetails({
  display,
  sheet,
  children,
  status,
}: {
  display: Display;
  sheet: boolean;
  children?: ReactNode;
  status?: ReactNode;
}) {
  const m = useMessages();
  const [editing, setEditing] = useState(false);
  const { selection, model, accountLabel, poolLabel } = display;
  if (!selection) return null;
  const machine =
    selection._tag === "machine"
      ? display.machines.find((entry) => entry.environmentId === selection.environmentId)
      : null;
  const pool =
    selection._tag !== "machine"
      ? model.pools.find((entry) => entry.id === selection.poolId)
      : null;
  const row =
    selection._tag === "account"
      ? pool?.rows.find((entry) => entry.accountKey === selection.accountKey)
      : null;
  if ((!machine && !pool) || (selection._tag === "account" && !row)) return children;
  const close = () => display.onSelect(null);
  const title = machine ? machine.label : row ? accountLabel(row.account) : poolLabel(pool!);
  const Provider = pool?.provider === "codex" ? OpenAI : ClaudeAI;
  const content = (
    <>
      <div className="flex min-h-14 shrink-0 items-center gap-2 px-4 py-2">
        {machine ? (
          <MonitorIcon aria-hidden className="size-4 shrink-0" />
        ) : row ? (
          <AccountSwatch {...row.account.settings} />
        ) : (
          <Provider aria-hidden className="size-4 shrink-0" />
        )}
        <div className="min-w-0 flex-1">
          {sheet ? (
            <SheetTitle dir="auto">{title}</SheetTitle>
          ) : (
            <h3 dir="auto" className="font-medium">
              {title}
            </h3>
          )}
        </div>
        {pool && !editing && (
          <Button
            size={sheet ? "icon-xl" : "icon-sm"}
            variant="ghost"
            aria-label={m(copy.poolDetails.editName)}
            disabled={display.disabled}
            onClick={() => setEditing(true)}
          >
            <PencilIcon />
          </Button>
        )}
        <Button
          size={sheet ? "icon-xl" : "icon-sm"}
          variant="ghost"
          aria-label={m(copy.dialogs.close)}
          onClick={close}
        >
          <XIcon />
        </Button>
      </div>
      {sheet && status}
      <div className="min-h-0 overflow-y-auto overscroll-contain">
        {editing && pool && (
          <EditName
            display={display}
            pool={pool}
            account={row?.account}
            onClose={() => setEditing(false)}
          />
        )}
        <div className="divide-y divide-border/70 [&>section]:px-4 [&>section]:py-3">
          {machine ? (
            <MachineSettings display={display} machine={machine} />
          ) : pool && row ? (
            <AccountSettings display={display} pool={pool} row={row} />
          ) : pool ? (
            <PoolSettings display={display} pool={pool} />
          ) : null}
        </div>
      </div>
      {children}
    </>
  );
  if (sheet) return <DetailsSheet onClose={close}>{content}</DetailsSheet>;
  return (
    <aside
      aria-label={m(copy.page.details)}
      className="flex w-80 shrink-0 flex-col border-s bg-background text-sm wrap-break-word"
    >
      {content}
    </aside>
  );
}
