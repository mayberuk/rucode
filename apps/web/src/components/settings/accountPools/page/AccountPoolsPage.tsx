import { accountStateText } from "@t3tools/client-runtime/state/accountPoolText";
import { hasNoPools } from "@t3tools/client-runtime/state/accountPools";
import type { AccountPoolError } from "@t3tools/contracts";
import { useRouter } from "@tanstack/react-router";
import { msg, useGT, useMessages } from "gt-react";
import { CheckIcon, PlusIcon, TriangleAlertIcon, UsersRoundIcon, XIcon } from "lucide-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { Button } from "~/components/ui/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "~/components/ui/empty";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "~/components/ui/menu";
import { Toggle, ToggleGroup } from "~/components/ui/toggle-group";
import { useMediaQuery } from "~/hooks/useMediaQuery";
import { accountPoolCopy as copy } from "~/state/accountPoolCopy";
import { AccountPoolDetails } from "../details/AccountPoolDetails";
import { PoolDialogs } from "../details/PoolDialogs";
import { UseAsNewAccountButton } from "../../SignInInspectorPanel";
import { SettingsGroup } from "../../SettingsGroup";
import { SettingsSection } from "../../settingsLayout";
import { WorkspacePageContainer } from "../../../WorkspacePageContainer";
import { NoPools, SignOutRows } from "./NoPools";
import { PoolCanvas } from "./PoolCanvas";
import { PoolsList } from "./PoolRows";
import {
  canSignIn,
  hasUnknownSignIns,
  machinesUsing,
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
  if (editState?._tag === "pending")
    return (
      <p role="status" className="px-3 text-sm text-muted-foreground sm:px-4">
        {gt`Saving…`}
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
            !model.accounts.length ||
            (model.readOnly &&
              !model.machines.some(
                ({ snapshot }) => typeof snapshot !== "string" && snapshot.state === "readOnly",
              ))
            ? m(copy.page.failed)
            : gt`Usage unavailable`
          : null;
  if (!error) return null;
  return (
    <div role="alert" className="flex flex-wrap items-center gap-2 px-3 text-sm sm:px-4">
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
    <div className="flex items-center gap-2 px-3 text-xs sm:px-4">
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
    <SettingsGroup>
      <h3 className="flex items-center gap-2 px-3 py-2 text-xs font-medium text-warning-foreground sm:px-4">
        <TriangleAlertIcon aria-hidden className="size-4" />
        {m(msg("Needs attention"))}
      </h3>
      {issues.map(({ machine, account, signIn }) => {
        const name = display.accountLabel(account);
        const mismatch = signIn.status === "mismatch";
        return (
          <div
            key={JSON.stringify([machine.environmentId, signIn.instanceId])}
            className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-sm wrap-break-word sm:px-4"
          >
            <span className="min-w-0 flex-1">
              <span dir="auto" className="block">
                {name}
              </span>
              <span dir="auto" className="block text-xs text-foreground/80">
                {
                  accountStateText(
                    mismatch
                      ? "otherLogin"
                      : signIn.status === "expiring"
                        ? "expiring"
                        : "signedOut",
                    { account: name, machine: machine.label },
                    display.words,
                  ).long
                }
              </span>
            </span>
            <Button
              size="sm-touch"
              variant="outline"
              aria-label={m(copy.accountDetails.signInAgain(machine.label))}
              disabled={!canSignIn(display, machine)}
              onClick={() =>
                display.onAddAccount({
                  accountKey: account.key,
                  environmentId: machine.environmentId,
                  instanceId: signIn.instanceId,
                })
              }
            >
              {m(copy.accountDetails.signIn)}
            </Button>
            {mismatch && (
              <UseAsNewAccountButton signIn={signIn} canManage={canSignIn(display, machine)} />
            )}
          </div>
        );
      })}
    </SettingsGroup>
  );
}

export function AccountPoolsPage(props: PageProps) {
  const m = useMessages();
  const { model, selection, onSelect, onAddAccount, onNewPool, editState } = props;
  const [view, setView] = useState<"list" | "map">("map");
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
  const shown = model.pools.map((pool) => {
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
  const [used, unused] = [true, false].map((wanted) =>
    shown.filter((pool) => machinesUsing(machines, pool.id).length > 0 === wanted),
  );
  const pools = [...used!, ...unused!];
  const unsettled =
    editState?._tag === "pending" || editState?._tag === "loading" || editState?._tag === "unknown";
  const busy = unsettled || model.state._tag === "loading";
  const disabled = model.readOnly || busy;
  const display: Display = {
    ...props,
    model: { ...model, pools },
    machines,
    onSelect: select,
    openDialog: setDialog,
    busy,
    disabled,
    accountLabel: (a) =>
      a.settings.name ??
      props.accountName?.(a.key) ??
      `${providerName(a.provider)} ${model.accounts.indexOf(a) + 1}`,
    poolLabel: (p) =>
      p.settings.name ??
      props.poolName?.(p.id) ??
      `${providerName(p.provider)} ${model.pools.findIndex((pool) => pool.id === p.id) + 1}`,
  };
  const loading = editState?._tag === "loading" || model.state._tag === "loading";
  const status = <PageStatus {...props} />;
  const empty = model.state._tag === "empty";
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
  const map = !narrow && view === "map";
  const draggable =
    map &&
    !disabled &&
    pools.some((pool) => pools.some((p) => p.id !== pool.id && p.provider === pool.provider));
  return (
    <div
      className="flex min-h-0 min-w-0 flex-1 bg-background text-foreground"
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
      <div
        className="scrollbar-gutter-both min-w-0 flex-1 overflow-y-auto overscroll-contain pb-safe"
        data-settings-page-scroll
      >
        <WorkspacePageContainer className="max-sm:px-3">
          {hasData && <Attention display={display} />}
          {hasData && <Notice display={display} />}
          {(hasData || empty) && !nothingPooled && status}
          {!nothingPooled && (
            <SettingsSection
              title={m(copy.page.title)}
              variant={hasData && map ? "grouped" : "plain"}
              headerAction={
                hasData && (
                  <div className="flex items-center gap-2">
                    {!narrow && (
                      <ToggleGroup
                        aria-label={m(copy.page.view)}
                        value={[view]}
                        onValueChange={(values) => {
                          const v = values[0];
                          if (v === "list" || v === "map") setView(v);
                        }}
                      >
                        <Toggle value="map">{m(copy.page.map)}</Toggle>
                        <Toggle value="list">{m(copy.page.list)}</Toggle>
                      </ToggleGroup>
                    )}
                    <Menu>
                      <MenuTrigger
                        render={<Button size="xs" variant="outline" disabled={disabled} />}
                      >
                        <PlusIcon />
                        {m(copy.page.add)}
                      </MenuTrigger>
                      <MenuPopup align="end">
                        <MenuItem onClick={() => onAddAccount({})}>
                          {m(copy.page.newAccount)}
                        </MenuItem>
                        <MenuItem onClick={() => onNewPool()}>{m(copy.page.newPool)}</MenuItem>
                      </MenuPopup>
                    </Menu>
                  </div>
                )
              }
              description={
                hasData && map
                  ? `${m(copy.page.lines)}${draggable ? ` ${m(copy.page.dragCircle)}` : ""}`
                  : null
              }
            >
              {hasData ? (
                map ? (
                  <PoolCanvas display={display} />
                ) : (
                  <PoolsList display={display} />
                )
              ) : converting || loading ? (
                <p role="status" className="py-12 text-center text-sm text-muted-foreground">
                  {m(converting ? copy.firstOpen.converting : copy.page.loading)}
                </p>
              ) : empty ? (
                <Empty>
                  <EmptyMedia variant="icon">
                    <UsersRoundIcon />
                  </EmptyMedia>
                  <EmptyHeader>
                    <EmptyTitle>{m(copy.page.empty)}</EmptyTitle>
                    <EmptyDescription>{m(copy.page.emptyMeans)}</EmptyDescription>
                  </EmptyHeader>
                  {model.state._tag === "empty" && model.state.action === "addAccount" && (
                    <EmptyContent>
                      <Button disabled={disabled} onClick={() => onAddAccount({})}>
                        <PlusIcon />
                        {m(copy.poolDetails.addAccount)}
                      </Button>
                    </EmptyContent>
                  )}
                </Empty>
              ) : (
                status
              )}
            </SettingsSection>
          )}
          {noPools.length > 0 && (
            <SettingsSection title={m(copy.withoutPools.notInPools)}>
              {noPools.map((machine) => (
                <div
                  key={machine.environmentId}
                  role="group"
                  aria-label={machine.label}
                  className="grid gap-2 px-3 py-3 text-sm sm:px-4"
                >
                  <NoPools machine={machine} display={display}>
                    <SignOutRows machine={machine} display={display} />
                  </NoPools>
                </div>
              ))}
            </SettingsSection>
          )}
        </WorkspacePageContainer>
      </div>
      {hasData && selection ? (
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
  );
}
