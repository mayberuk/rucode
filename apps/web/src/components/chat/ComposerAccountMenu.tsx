import { accountMenuModel } from "@t3tools/client-runtime/state/accountMenu";
import { accountLimitText } from "@t3tools/client-runtime/state/accountPoolText";
import type {
  AccountKey,
  AccountPoolKey,
  AccountRunWait,
  ThreadAccountChoice,
} from "@t3tools/contracts";
import { planPoolTurn } from "@t3tools/shared/accountPools";
import * as DateTime from "effect/DateTime";
import { useGT, useMessages } from "gt-react";
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ChevronsUpDownIcon,
  PinIcon,
  ShuffleIcon,
} from "lucide-react";
import { useId, useState, type RefObject, type KeyboardEvent } from "react";
import type { DraftAccount } from "../../composerDraftStore";
import { useMediaQuery } from "../../hooks/useMediaQuery";
import { usePrimarySettings } from "../../hooks/useSettings";
import type { MessageResolver } from "../../i18n/messages";
import { accountPoolCopy as copy } from "../../state/accountPoolCopy";
import { formatUpcomingTimestamp } from "../../timestampFormat";
import { AccountSwatch } from "../settings/AccountAppearancePicker";
import { accountPoolLabel } from "../settings/ProjectDefaultsSettings.logic";
import { Button } from "../ui/button";
import { Popover, PopoverTrigger, PopoverPopup } from "../ui/popover";
import { Dialog } from "@base-ui/react/dialog";
import { Sheet, SheetPopup, SheetTitle, SheetHeader } from "../ui/sheet";
import { Switch } from "../ui/switch";
import { ComposerControl, type ComposerControlSize } from "./ComposerControl";
import { useComposerMenuProps } from "./composerEventScope";
import { useComposerMenuState } from "./useComposerMenuState";

const confirmLabel = copy.dialogs.useAccount;

type Menu = ReturnType<typeof accountMenuModel>;
type Ready = Extract<Menu, { _tag: "ready" }>;
type Crossing = NonNullable<Ready["pools"][number]["crossing"]>;
export interface ComposerAccount {
  input: Parameters<typeof accountMenuModel>[0] & {
    thread: { accountWait?: AccountRunWait | undefined };
  };
  menu: Menu;
  offline: boolean;
  disabled: boolean;
  machine: string;
  currentName?: string | undefined;
  onSettings: () => void;
  error: string | null;
  onChange: (update: DraftAccount) => void;
  onManage: (key: AccountKey | null) => void;
  onChooseModel: () => void;
  onRetry: () => void;
}

function bottomText(
  menu: Ready,
  name: (key: AccountKey | null) => string,
  time: (at: DateTime.Utc) => string,
  m: MessageResolver,
) {
  const line = menu.bottomLine;
  if (!line) return null;
  if (line._tag === "wait") return m(copy.waitingBox.reasons[line.wait.reason]);
  const account = name(line.accountKey);
  switch (line._tag) {
    case "unavailable":
      return m(
        line.reason === "accountNotFound"
          ? copy.errors.reasons.accountNotFound
          : copy.accountDetails.blocks[line.reason],
      );
    case "runsNow":
      return m(copy.menu.runsNow(account));
    case "next": {
      const current = menu.sections
        .flatMap((section) => section.rows)
        .find((row) => row.accountKey === menu.nextAccountKey);
      if (!current) return m(copy.menu.next(account));
      const now = name(current.accountKey);
      return current.keep._tag === "percent" && current.reason !== "keepReached"
        ? m(copy.menu.runsUntil(now, current.keep.left, account))
        : m(copy.menu.runsThen(now, account));
    }
    case "picked":
      return line.percent === null
        ? m(copy.menu.runsNow(account))
        : m(copy.menu.pickedUntil(account, line.percent));
    case "spendKept":
      return line.percent === null
        ? m(copy.menu.runsNow(account))
        : m(copy.menu.spendKept(account, Math.round(line.percent)));
    case "pinned":
      return m(copy.menu.pinned(account));
    case "backTo":
      return line.at ? m(copy.menu.backTo(account, time(line.at))) : m(copy.menu.next(account));
    case "onlySignedIn":
      return m(copy.menu.onlySignedIn(account));
    case "waitsAfterThis":
      return m(copy.menu.waitsAfterThis(account));
  }
}

function focusWarning(element: HTMLParagraphElement | null) {
  element?.focus();
}

function moveFocus(event: KeyboardEvent<HTMLDivElement>) {
  if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
  const targets = Array.from(
    event.currentTarget.querySelectorAll<HTMLElement>(
      "button:enabled,[role=switch]:not([data-disabled])",
    ),
  );
  const index = targets.indexOf(event.target as HTMLElement);
  event.preventDefault();
  targets[
    (index + targets.length + (event.key === "ArrowDown" ? 1 : -1)) % targets.length
  ]?.focus();
}

function AccountRows({ account, close }: { account: ComposerAccount; close: () => void }) {
  const { menu, input, onChange, offline, error } = account;
  const disabled = account.disabled || offline;
  const gt = useGT();
  const m = useMessages();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const time = (at: DateTime.Utc) =>
    formatUpcomingTimestamp(
      DateTime.formatIso(at),
      timestampFormat,
      DateTime.toEpochMillis(input.now),
      undefined,
      m,
    );
  const [expanded, setExpanded] = useState(false);
  const noteId = useId();
  const [preview, setPreview] = useState<ThreadAccountChoice>();
  const [ask, setAsk] = useState<{ crossing: Crossing; update: DraftAccount; name: string } | null>(
    null,
  );
  const manage = (key: AccountKey | null) => {
    close();
    account.onManage(key);
  };
  const name = (key: AccountKey | null) =>
    input.book.accounts.find((row) => row.key === key)?.settings.name ?? m(copy.page.account);
  const retry = (
    <Button variant="outline" size="sm" onClick={() => account.onRetry()}>
      {m(copy.page.retry)}
    </Button>
  );
  const issue = offline ? (
    <div role="status" className="px-2 py-1.5 text-xs text-foreground/85">
      {m(copy.menu.offline)}
    </div>
  ) : error ? (
    <div role="alert" className="flex items-center justify-between gap-2 px-2 py-1.5 text-xs">
      <span dir="auto">{error}</span>
      {retry}
    </div>
  ) : null;
  if (menu._tag !== "ready")
    return (
      <div className="flex flex-col gap-2 p-2 text-sm">
        {issue}
        {menu._tag === "empty" ? (
          <Button disabled={disabled} onClick={() => manage(null)}>
            {m(copy.poolDetails.addAccount)}
          </Button>
        ) : offline ? null : menu._tag === "loading" ? (
          <span role="status">{m(copy.page.loading)}</span>
        ) : (
          <div role="alert" className="flex items-center justify-between gap-2">
            <span>
              {m(menu._tag === "failed" ? copy.page.failed : copy.errors.editOutcomeUnknown)}
            </span>
            {retry}
          </div>
        )}
      </div>
    );
  const poolLabel = (id: AccountPoolKey) => accountPoolLabel(input.book, id, input.provider);
  const poolId = menu.details.pool?.poolId;
  const pool = poolId ? poolLabel(poolId) : m(copy.menu.pool);
  const switches =
    input.book.pools.find((row) => row.id === poolId)?.settings.switchAutomatically ?? true;
  const destination = ({ poolId, crossing }: Ready["pools"][number]) => {
    const { thread } = input;
    const plan = planPoolTurn({
      ...input,
      thread: {
        ...thread,
        ...(!input.draft && !menu.pin?.checked && { accountChoice: { _tag: "automatic" } }),
        accountPool: { poolId, from: "thread" },
        acceptedCrossings: [
          ...(thread.acceptedCrossings ?? []),
          ...(crossing ? [{ ...crossing.answer, at: input.now }] : []),
        ],
      },
    });
    return plan._tag === "wait"
      ? m(copy.waitingBox.reasons[plan.wait.reason])
      : m(
          copy.menu.nextTurnOn(
            name(plan._tag === "move" ? plan.to.accountKey : (input.currentAccountKey ?? null)),
          ),
        );
  };
  const select = (update: DraftAccount, crossing: Crossing | null, label: string) => {
    if (disabled) return;
    setPreview(undefined);
    setExpanded(false);
    if (crossing) setAsk({ crossing, update, name: label });
    else {
      setAsk(null);
      onChange(update);
    }
  };
  if (ask)
    return (
      <div className="p-3 text-sm wrap-break-word">
        {issue}
        <p role="alert" dir="auto" ref={focusWarning} tabIndex={-1}>
          {m(
            ask.crossing.warning === "personalToCompany"
              ? copy.dialogs.personalToCompany
              : copy.dialogs.companyInThread(ask.name, poolLabel(ask.crossing.poolId)),
          )}
        </p>
        <div className="mt-3 flex flex-wrap justify-end gap-2">
          <Button variant="ghost" onClick={() => setAsk(null)}>
            {m(copy.dialogs.cancel)}
          </Button>
          <div className="flex max-w-full flex-col">
            <Button
              size="multiline"
              disabled={disabled}
              onClick={() => {
                setAsk(null);
                onChange({ ...ask.update, crossings: [ask.crossing.answer] });
              }}
            >
              <span dir="auto" className="min-w-0 wrap-break-word">
                {m(confirmLabel(ask.name))}
              </span>
            </Button>
          </div>
        </div>
      </div>
    );
  const details =
    preview && !(menu.automaticChecked && preview._tag === "automatic")
      ? accountMenuModel({ ...input, preview })
      : menu;
  const pin = menu.pin;
  const pinRow =
    pin &&
    menu.sections
      .flatMap((section) => section.rows)
      .find((row) => row.accountKey === pin.accountKey);
  const automatic = { _tag: "automatic" } as const;
  const rowClass = "flex min-h-9 w-full min-w-0 items-center gap-2 text-start sm:min-h-5";
  return (
    <div
      className="flex flex-col gap-0.5 wrap-break-word"
      onKeyDown={moveFocus}
      onPointerLeave={() => setPreview(undefined)}
    >
      {issue}
      <Button
        variant="ghost"
        size="sm-multiline"
        disabled={disabled}
        aria-pressed={menu.automaticChecked}
        aria-label={m(copy.menu.automatic)}
        aria-describedby={noteId}
        onClick={() => select({ choice: automatic }, null, "")}
        onPointerMove={(event) => {
          if (event.pointerType === "mouse") setPreview(automatic);
        }}
        onFocus={(event) => {
          if (
            event.relatedTarget &&
            event.currentTarget.parentElement?.contains(event.relatedTarget)
          )
            setPreview(automatic);
        }}
        onBlur={() => setPreview(undefined)}
      >
        <span className={rowClass}>
          <ShuffleIcon />
          <span className="flex min-w-0 flex-1 flex-col">
            <span>{m(copy.menu.automatic)}</span>
            <span id={noteId} className="text-xs font-normal text-foreground/85">
              {m(
                !switches
                  ? copy.menu.switchingOff
                  : menu.sections.some((section) => section._tag === "backup")
                    ? copy.menu.orderWithBackup
                    : copy.menu.order,
              )}
            </span>
          </span>
          {menu.automaticChecked ? <CheckIcon /> : null}
        </span>
      </Button>
      {menu.sections.map((section) => (
        <div key={section._tag} className="border-t border-border pt-0.5">
          {section._tag === "pool" ? null : (
            <div dir="auto" className="px-2.5 py-1 text-xs text-foreground/85">
              {section._tag === "backup"
                ? m(copy.poolDetails.backup)
                : m(copy.menu.outsidePool(pool))}
            </div>
          )}
          {section.rows.map((row) => {
            const label = name(row.accountKey);
            const { choice } = row;
            const selected = row.mark === "picked" || row.mark === "pinned";
            const fix =
              row.fix === "signIn"
                ? { label: m(copy.accountDetails.signIn), run: () => manage(row.accountKey) }
                : row.fix === "retry"
                  ? { label: m(copy.page.retry), run: () => account.onRetry() }
                  : row.fix === "settings"
                    ? {
                        label: m(copy.page.title),
                        run: () => {
                          close();
                          account.onSettings();
                        },
                      }
                    : row.fix === "chooseModel"
                      ? {
                          label: gt`Choose model`,
                          run: () => {
                            close();
                            account.onChooseModel();
                          },
                        }
                      : null;
            const note =
              row.reason === null || row.reason === "limited" || row.reason === "keepReached"
                ? accountLimitText(row, time, m)
                : m(copy.accountDetails.blocks[row.reason]);
            const spends =
              !selected && row.reason === "keepReached" && Math.round(row.percent ?? 0);
            return (
              <div key={row.accountKey} className="flex items-center gap-1">
                <div className="flex min-w-0 flex-1 flex-col">
                  <Button
                    variant="ghost"
                    size="sm-multiline"
                    disabled={disabled || !row.selectable}
                    aria-pressed={selected}
                    onPointerMove={(event) => {
                      if (event.pointerType === "mouse") setPreview(selected ? undefined : choice);
                    }}
                    onFocus={(event) => {
                      if (event.currentTarget.matches(":focus-visible"))
                        setPreview(selected ? undefined : choice);
                    }}
                    onBlur={() => setPreview(undefined)}
                    onClick={() => {
                      if (!selected || row.crossing) select({ choice }, row.crossing, label);
                    }}
                  >
                    <span className={rowClass}>
                      <AccountSwatch icon={row.icon} color={row.color} />
                      <span className="flex min-w-0 flex-1 flex-col">
                        <span dir="auto">{label}</span>
                        {row.mark === "nextTurn" ? (
                          <span className="text-xs font-normal text-foreground/85">
                            {m(copy.menu.nextTurn)}
                          </span>
                        ) : null}
                        {row.selectable ? (
                          <span className="text-xs font-normal text-foreground/85 tabular-nums">
                            {note}
                            {spends ? ` · ${m(copy.menu.spendKept(label, spends))}` : null}
                          </span>
                        ) : null}
                      </span>
                      <span className="grid size-4 shrink-0 place-items-center">
                        {row.mark === "picked" ? (
                          <CheckIcon />
                        ) : row.mark === "pinned" ? (
                          <PinIcon />
                        ) : null}
                      </span>
                    </span>
                  </Button>
                  {row.selectable ? null : (
                    // Outside the button, so a disabled row does not dim why it is disabled.
                    <span className="ps-9.5 pe-2 pb-1.5 text-xs text-foreground/85 tabular-nums">
                      {note}
                    </span>
                  )}
                </div>
                {fix ? (
                  <Button size="xs" variant="outline" disabled={disabled} onClick={fix.run}>
                    {fix.label}
                  </Button>
                ) : null}
              </div>
            );
          })}
        </div>
      ))}
      <div
        className="flex flex-col border-t border-border pt-0.5 empty:hidden"
        onPointerEnter={() => setPreview(undefined)}
      >
        {menu.pools.length ? (
          <Button
            size="sm-multiline"
            variant="ghost"
            aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}
          >
            <span className={rowClass}>
              <span className="shrink-0">{m(copy.menu.pool)}</span>
              <span dir="auto" className="min-w-0 flex-1 text-end text-xs text-foreground/85">
                {pool}
              </span>
              {expanded ? <ChevronDownIcon /> : <ChevronRightIcon />}
            </span>
          </Button>
        ) : null}
        {expanded ? (
          <p className="px-2.5 py-1 text-xs text-foreground/85">{m(copy.menu.choosePool)}</p>
        ) : null}
        {expanded
          ? menu.pools.map((entry) => (
              <Button
                key={entry.poolId}
                size="sm-multiline"
                variant="ghost"
                disabled={disabled || (entry.selected && !entry.crossing)}
                aria-pressed={entry.selected}
                aria-label={poolLabel(entry.poolId)}
                aria-describedby={entry.selected ? undefined : `${noteId}-${entry.poolId}`}
                onClick={() =>
                  select({ poolId: entry.poolId }, entry.crossing, poolLabel(entry.poolId))
                }
              >
                <span className={rowClass}>
                  <span className="flex min-w-0 flex-1 flex-col ps-4">
                    <span dir="auto">{poolLabel(entry.poolId)}</span>
                    {entry.selected ? null : (
                      <span
                        id={`${noteId}-${entry.poolId}`}
                        dir="auto"
                        className="text-xs font-normal text-foreground/85"
                      >
                        {destination(entry)}
                      </span>
                    )}
                  </span>
                  {entry.selected ? <CheckIcon /> : null}
                </span>
              </Button>
            ))
          : null}
      </div>

      <div
        dir="auto"
        aria-live="polite"
        className="border-t border-border px-2.5 py-2 text-xs text-foreground/85 empty:hidden"
      >
        {details._tag === "ready" ? bottomText(details, name, time, m) : null}
      </div>
      {pin ? (
        <label className="flex min-h-11 cursor-pointer items-center justify-between gap-2 px-2.5 text-sm sm:min-h-8">
          <span className="flex min-w-0 flex-col py-1">
            <span dir="auto">{m(copy.menu.pinTo(name(pin.accountKey)))}</span>
            {!pin.checked ? (
              <span dir="auto" className="text-xs text-foreground/85">
                {m(copy.menu.pinned(name(pin.accountKey)))}
              </span>
            ) : null}
          </span>
          <Switch
            aria-label={m(copy.menu.pinTo(name(pin.accountKey)))}
            checked={pin.checked}
            disabled={disabled}
            onCheckedChange={() =>
              select({ choice: pin.choice }, pinRow?.crossing ?? null, name(pin.accountKey))
            }
          />
        </label>
      ) : null}
    </div>
  );
}

export function ComposerAccountMenu({
  account,
  hidden,
  size = "sm",
  banner = false,
  overflow,
}: {
  account: ComposerAccount;
  hidden?: boolean;
  size?: ComposerControlSize;
  banner?: boolean;
  overflow?: {
    anchor: RefObject<HTMLButtonElement | null>;
    open: boolean;
    setOpen: (open: boolean) => void;
  };
}) {
  const phone = useMediaQuery("max-sm");
  const props = useComposerMenuProps();
  const [localOpen, setLocalOpen] = useComposerMenuState(hidden);
  const open = overflow?.open ?? localOpen;
  const setOpen = overflow?.setOpen ?? setLocalOpen;
  const m = useMessages();
  const { menu, input } = account;
  if (!banner && menu._tag === "ready" && !menu.showChip && !account.offline && !account.error)
    return null;
  const key = menu._tag === "ready" ? menu.details.account : input.currentAccountKey;
  const details = input.book.accounts.find((row) => row.key === key)?.settings;
  const name =
    details?.name ??
    (menu._tag === "ready" && key == null
      ? m(copy.menu.noAccount)
      : (account.currentName ?? m(copy.page.account)));
  const title = m(copy.banners.chooseAccount);
  const trigger = banner ? (
    <Button size="xs" variant="outline">
      {title}
    </Button>
  ) : (
    <ComposerControl size={size} data-composer-account-chip="" aria-label={title + " · " + name}>
      {details ? <AccountSwatch icon={details.icon} color={details.color} /> : <ShuffleIcon />}
      <span dir="auto" data-composer-control-label className="max-w-28 truncate">
        {name}
      </span>
      {menu._tag === "ready" && menu.pin?.checked ? <PinIcon /> : null}
      <ChevronsUpDownIcon data-composer-control-chevron className="size-3.5" />
    </ComposerControl>
  );
  const body = <AccountRows account={account} close={() => setOpen(false)} />;
  return phone ? (
    <Sheet open={open} onOpenChange={setOpen}>
      {overflow ? null : <Dialog.Trigger render={trigger} />}
      <SheetPopup side="bottom" {...props}>
        <SheetHeader>
          <SheetTitle>{title}</SheetTitle>
        </SheetHeader>
        <div className="max-h-[75dvh] overflow-y-auto overscroll-contain px-3 pb-safe">
          <div className="pb-2">{body}</div>
        </div>
      </SheetPopup>
    </Sheet>
  ) : (
    <Popover open={open} onOpenChange={setOpen}>
      {overflow ? null : <PopoverTrigger render={trigger} />}
      <PopoverPopup
        width="md"
        padding="none"
        side="top"
        align="start"
        aria-label={title}
        {...(overflow ? { anchor: overflow.anchor } : {})}
        {...props}
      >
        <div className="max-h-[min(75dvh,var(--available-height))] overflow-y-auto overscroll-contain p-1">
          {body}
        </div>
      </PopoverPopup>
    </Popover>
  );
}
