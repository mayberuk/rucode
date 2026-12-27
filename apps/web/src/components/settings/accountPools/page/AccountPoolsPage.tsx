import { hasNoPools } from "@t3tools/client-runtime/state/accountPools";
import type { AccountPoolError } from "@t3tools/contracts";
import { useRouter } from "@tanstack/react-router";
import { msg, useGT, useMessages } from "gt-react";
import { CheckIcon, ChevronDownIcon, PlusIcon, TriangleAlertIcon, XIcon } from "lucide-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { Button } from "~/components/ui/button";
import { Empty, EmptyTitle } from "~/components/ui/empty";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "~/components/ui/menu";
import { Toggle, ToggleGroup } from "~/components/ui/toggle-group";
import { useMediaQuery } from "~/hooks/useMediaQuery";
import { accountPoolCopy as copy } from "~/state/accountPoolCopy";
import { AccountPoolDetails } from "../details/AccountPoolDetails";
import { PoolDialogs } from "../details/PoolDialogs";
import { UseAsNewAccountButton } from "../../SignInInspectorPanel";
import { NoPools, SignOutRows } from "./NoPools";
import { PoolCanvas } from "./PoolCanvas";
import { PoolsList } from "./PoolRows";
import {
  canSignIn,
  hasUnknownSignIns,
  isNotUpdated,
  providerName,
  usePageMachines,
  type Display,
  type DialogTarget,
  type PageProps,
  type Selection,
} from "./presentation";

function PageStatus({ model, editState, onRetry }: PageProps) {
  const m = useMessages();
  const gt = useGT();
  const { state } = model;
  if (editState?._tag === "pending" || editState?._tag === "loading" || state._tag === "loading")
    return (
      <p
        role="status"
        className={
          model.accounts.length
            ? "px-4 py-2 text-sm text-muted-foreground"
            : "m-auto p-4 text-sm text-muted-foreground"
        }
      >
        {editState?._tag === "pending" ? gt`Saving…` : m(copy.page.loading)}
      </p>
    );
  const error =
    editState?._tag === "unknown"
      ? m(copy.errors.editOutcomeUnknown)
      : editState?._tag === "failed"
        ? Object.hasOwn(copy.errors.reasons, editState.reason)
          ? m(copy.errors.reasons[editState.reason as AccountPoolError["reason"]])
          : m(copy.errors.editFailed)
        : state._tag === "failed" || state._tag === "unknown"
          ? // A read-only copy still has its pools, so what failed there is the usage readings.
            model.readOnly &&
            !model.machines.some(
              ({ snapshot }) => typeof snapshot !== "string" && snapshot.state === "readOnly",
            )
            ? m(copy.page.failed)
            : gt`Usage unavailable`
          : null;
  if (!error) return null;
  return (
    <div role="alert" className="flex items-center gap-2 px-4 py-2 text-sm">
      <TriangleAlertIcon aria-hidden className="size-4 shrink-0 text-warning-foreground" />
      <span>{error}</span>
      <Button size="sm-touch" onClick={() => onRetry()}>
        {m(copy.page.retry)}
      </Button>
    </div>
  );
}

function Notice({ display }: { display: Display }) {
  const m = useMessages();
  const notices = display.machines.flatMap(({ snapshot }) =>
    typeof snapshot !== "string" &&
    snapshot.state === "ready" &&
    snapshot.conversion &&
    !snapshot.conversion.dismissed
      ? [snapshot.conversion]
      : [],
  );
  if (!notices.length) return null;
  return (
    <div className="flex items-center gap-2 border-b px-4 py-1 text-xs">
      <CheckIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
      <span>{m(copy.firstOpen.notice)}</span>
      {notices.some((n) => n.canUndo) && (
        <Button
          size="sm-touch"
          variant="ghost"
          disabled={display.disabled}
          onClick={() => display.onConversion("undo")}
        >
          {m(copy.firstOpen.undo)}
        </Button>
      )}
      <Button
        size="icon-sm"
        variant="ghost"
        aria-label={m(copy.firstOpen.dismiss)}
        disabled={display.disabled}
        onClick={() => display.onConversion("dismiss")}
      >
        <XIcon />
      </Button>
    </div>
  );
}

function Attention({ display }: { display: Display }) {
  const m = useMessages();
  const { model, machines } = display;
  const issues =
    model.facts?.signIns.flatMap((signIn) => {
      if (signIn.status === "signedIn" || signIn.status === "unknown") return [];
      const machine = machines.find((entry) => entry.environmentId === signIn.environmentId);
      const account = model.accounts.find((a) => a.key === signIn.accountKey);
      if (!machine || !account || typeof machine.snapshot === "string") return [];
      return [{ machine, account, signIn }];
    }) ?? [];
  if (!issues.length) return null;
  return (
    <section className="max-h-[24dvh] overflow-y-auto border-b px-4 py-2">
      <h3 className="mb-1 flex items-center gap-2 text-xs font-medium text-warning-foreground">
        <TriangleAlertIcon aria-hidden className="size-4" />
        {m(msg("Needs attention"))}
      </h3>
      {issues.map(({ machine, account, signIn }) => {
        const name = display.accountLabel(account);
        const mismatch = signIn.status === "mismatch";
        return (
          <div
            key={JSON.stringify([machine.environmentId, signIn.instanceId])}
            className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm wrap-anywhere"
          >
            <span dir="auto">{name}</span>
            {mismatch && (
              <p dir="auto" className="w-full text-xs text-foreground/80">
                {m(
                  (signIn.mismatchKind === "otherOrganization"
                    ? copy.accountDetails.otherOrganizationOn
                    : copy.accountDetails.otherAccountOn)(machine.label, name),
                )}
              </p>
            )}
            <Button
              size="sm-multiline"
              variant="outline"
              disabled={!canSignIn(display, machine)}
              onClick={() =>
                display.onAddAccount({
                  accountKey: account.key,
                  environmentId: machine.environmentId,
                  instanceId: signIn.instanceId,
                })
              }
            >
              <span dir="auto">{m(copy.accountDetails.signInAgain(machine.label))}</span>
            </Button>
            {mismatch && (
              <UseAsNewAccountButton signIn={signIn} canManage={canSignIn(display, machine)} />
            )}
          </div>
        );
      })}
    </section>
  );
}

export function AccountPoolsPage(props: PageProps) {
  const m = useMessages();
  const { model, selection, onSelect, onAddAccount, onNewPool, editState } = props;
  const [view, setView] = useState<"list" | "canvas">("canvas");
  const [dialog, setDialog] = useState<DialogTarget | null>(null);
  const narrow = useMediaQuery("max-md");
  const sheet = useMediaQuery("max-lg");
  const machines = usePageMachines(model, props.machineInfo);
  const { history } = useRouter();
  const sheetEntry = useRef<number | null>(null);
  const select = (next: Selection) => {
    if (sheet && next && !selection) {
      history.push(history.location.href, history.location.state);
      sheetEntry.current = history.location.state.__TSR_index;
    } else if (!next && sheetEntry.current !== null) {
      const current = sheetEntry.current;
      sheetEntry.current = null;
      if (history.location.state.__TSR_index === current) history.back();
    }
    onSelect(next);
  };
  const back = useEffectEvent(() => {
    if (sheetEntry.current === null) return;
    sheetEntry.current = null;
    setDialog(null);
    onSelect(null);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Browser Back consumes the entry created when the sheet opens.
  useEffect(
    () =>
      history.subscribe(({ action }) => {
        if (action.type === "BACK") back();
      }),
    [history],
  );
  const gone =
    selection !== null &&
    (model.state._tag === "ready" || model.state._tag === "empty") &&
    !(selection._tag === "machine"
      ? model.machines.some((entry) => entry.environmentId === selection.environmentId)
      : model.pools.some(
          (entry) =>
            entry.id === selection.poolId &&
            (selection._tag === "pool" ||
              entry.rows.some((row) => row.accountKey === selection.accountKey)),
        ));
  const closeSheet = useEffectEvent(() => {
    if (sheetEntry.current !== null) select(null);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- The sheet's history entry must go when a model update removes what it shows.
  useEffect(() => {
    if (gone) closeSheet();
  }, [gone]);
  const someSignInsUnknown = machines.some(hasUnknownSignIns);
  const pools = model.pools.map((pool) => {
    // A machine with unknown sign-ins may hold this one, so its absence proves nothing.
    const rows = pool.rows.map((row) =>
      someSignInsUnknown && row.block === "signedOut"
        ? { ...row, block: null, signInUnknown: true }
        : row,
    );
    if (!rows.some((row) => !row.backup && row.block !== null)) return { ...pool, rows };
    return {
      ...pool,
      rows: [
        ...rows.filter((row) => !row.backup && row.block === null),
        ...rows.filter((row) => row.backup || row.block !== null),
      ],
    };
  });
  const unsettled =
    editState?._tag === "pending" || editState?._tag === "loading" || editState?._tag === "unknown";
  const busy = unsettled || model.state._tag === "loading";
  const display: Display = {
    ...props,
    model: { ...model, pools },
    machines,
    onSelect: select,
    openDialog: setDialog,
    busy,
    disabled: model.readOnly || busy,
    accountLabel: (a) =>
      a.settings.name ??
      props.accountName?.(a.key) ??
      `${providerName(a.provider)} ${model.accounts.indexOf(a) + 1}`,
    poolLabel: (p) =>
      p.settings.name ??
      props.poolName?.(p.id) ??
      `${providerName(p.provider)} ${pools.indexOf(p) + 1}`,
  };
  const status = <PageStatus {...props} />;
  const empty = model.state._tag === "empty";
  const retrying =
    model.state._tag !== "ready" || editState?._tag === "failed" || editState?._tag === "unknown";
  const hasData = model.accounts.length > 0;
  const dialogs = dialog && (
    <PoolDialogs display={display} target={dialog} onClose={() => setDialog(null)} />
  );
  const converting = machines.some(
    ({ snapshot }) => typeof snapshot !== "string" && snapshot.state === "converting",
  );
  const noPools = machines.filter(hasNoPools);
  // With no pools anywhere there is nothing to read again, so only a failed action is worth saying.
  const nothingPooled =
    noPools.length > 0 &&
    noPools.length === machines.length &&
    (!editState || editState._tag === "saved");
  return (
    <div
      className="flex min-h-0 min-w-0 flex-1 flex-col bg-background text-foreground"
      onKeyDown={(event) => {
        if (
          event.key === "Escape" &&
          selection &&
          !sheet &&
          !dialog &&
          !event.defaultPrevented &&
          event.currentTarget.contains(event.target as Node)
        ) {
          event.preventDefault();
          event.stopPropagation();
          select(null);
        }
      }}
    >
      <div className="flex min-h-13 items-center gap-3 border-b px-4">
        <h2 className="me-auto text-sm font-medium">{m(copy.page.title)}</h2>
        {hasData && !narrow && (
          <ToggleGroup
            variant="outline"
            size="sm"
            aria-label={m(copy.page.view)}
            value={[view]}
            onValueChange={(values) => {
              const v = values[0];
              if (v === "list" || v === "canvas") setView(v);
            }}
          >
            <Toggle value="canvas">{m(copy.page.canvas)}</Toggle>
            <Toggle value="list">{m(copy.page.list)}</Toggle>
          </ToggleGroup>
        )}
        {hasData && (
          <Menu>
            <MenuTrigger
              render={
                <Button
                  size="sm-touch"
                  variant={retrying ? "outline" : "default"}
                  disabled={display.disabled}
                />
              }
            >
              <PlusIcon />
              {m(copy.page.add)}
              <ChevronDownIcon aria-hidden />
            </MenuTrigger>
            <MenuPopup align="end">
              <MenuItem onClick={() => onAddAccount({})}>{m(copy.page.account)}</MenuItem>
              <MenuItem onClick={() => onNewPool()}>{m(copy.page.newPool)}</MenuItem>
            </MenuPopup>
          </Menu>
        )}
      </div>
      {hasData && <Notice display={display} />}
      {!hasData && converting ? (
        <p role="status" className="p-4 text-sm">
          {m(copy.firstOpen.converting)}
        </p>
      ) : (
        !nothingPooled && status
      )}
      {noPools.length > 0 && (
        <ul
          className={`grid content-start gap-3 overflow-y-auto border-b px-4 py-2 text-sm ${hasData ? "max-h-[24dvh]" : "min-h-0"}`}
        >
          {noPools.map((machine) => (
            <li key={machine.environmentId} className="grid gap-2">
              <NoPools machine={machine} display={display} />
              {!hasData && <SignOutRows machine={machine} display={display} />}
            </li>
          ))}
        </ul>
      )}
      {!hasData && (model.state._tag === "failed" || model.state._tag === "unknown") && (
        <ul className="grid gap-1 px-4 py-2 text-sm">
          {machines
            .filter((machine) => isNotUpdated(machine) && !hasNoPools(machine))
            .map(({ environmentId, label }) => (
              <li key={environmentId} className="flex flex-wrap items-center gap-x-2">
                <span dir="auto">{label}</span>
                <span className="text-xs text-foreground/80">{m(copy.page.notUpdatedYet)}</span>
              </li>
            ))}
        </ul>
      )}
      {empty && (
        <Empty>
          <EmptyTitle>{m(copy.page.empty)}</EmptyTitle>
          {model.state._tag === "empty" && model.state.action === "addAccount" && (
            <Button disabled={display.disabled} onClick={() => onAddAccount({})}>
              <PlusIcon />
              {m(copy.poolDetails.addAccount)}
            </Button>
          )}
        </Empty>
      )}
      {hasData && (
        <>
          <Attention display={display} />
          <div className="flex min-h-0 min-w-0 flex-1">
            {narrow || view === "list" ? (
              <PoolsList display={display} />
            ) : (
              <PoolCanvas display={display} />
            )}
            {selection ? (
              <AccountPoolDetails
                key={JSON.stringify(selection)}
                display={display}
                sheet={sheet}
                status={status}
              >
                {dialogs}
              </AccountPoolDetails>
            ) : (
              dialogs
            )}
          </div>
        </>
      )}
    </div>
  );
}
