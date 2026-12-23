import type {
  AccountSwitchingSettings,
  AccountRegistrySnapshot,
  EnvironmentId,
  UsageAccountReading,
} from "@t3tools/contracts";
import type { AccountAttentionItem, AccountFleet } from "@t3tools/shared/accountRegistry";
import type * as DateTime from "effect/DateTime";
import { part, plural, T, useGT, useMessages } from "gt-react";
import { ChevronRightIcon, ClockIcon, MonitorIcon, TriangleAlertIcon, XIcon } from "lucide-react";
import type { ReactNode } from "react";

import { ClaudeAI, OpenAI } from "../Icons";
import { Button } from "../ui/button";
import { fleetPool, poolSwitching } from "../usage/usageAccounts.logic";
import { AccountInspectorPanel } from "./AccountInspectorPanel";
import { AccountSwatch } from "./AccountAppearancePicker";
import type { CanvasMachine } from "./AccountsCanvas";
import type { AddAccountMode } from "./AddAccountDialog";
import { accountDisplayLabel, planDisplayName } from "./addAccountDialog.logic";
import {
  attentionTarget,
  unreachableMachines,
  type InspectorSelection,
} from "./accountsInspector.logic";
import { attentionCopy, environmentsHolding, type PoolGroup } from "./accountsSettings.logic";
import { MachineInspectorPanel } from "./MachineInspectorPanel";
import { PoolInspectorPanel, SwitchingRulesRow } from "./PoolInspectorPanel";
import { SignInInspectorPanel } from "./SignInInspectorPanel";

const ASIDE =
  "flex w-80 shrink-0 flex-col overflow-y-auto overscroll-contain border-s bg-background text-xs";

/** The right-hand column of the canvas: the selection's panel, or the overview with nothing selected. */
export function AccountsInspector({
  selection,
  onSelect,
  fleet,
  groups,
  snapshots,
  machines,
  manageable,
  labelOf,
  readings,
  readingEnvironmentIds,
  rules,
  attention,
  now,
  when,
  onOpenRules,
  onOpenDialog,
}: {
  readonly selection: InspectorSelection | null;
  readonly onSelect: (selection: InspectorSelection | null) => void;
  readonly fleet: AccountFleet;
  readonly groups: ReadonlyArray<PoolGroup>;
  readonly snapshots: ReadonlyArray<AccountRegistrySnapshot>;
  readonly machines: ReadonlyArray<CanvasMachine>;
  readonly manageable: ReadonlySet<EnvironmentId>;
  readonly labelOf: (environmentId: EnvironmentId) => string;
  readonly readings: ReadonlyArray<UsageAccountReading>;
  /** The machines this session may read usage from. */
  readonly readingEnvironmentIds: ReadonlyArray<EnvironmentId>;
  /** Null until a machine has sent its settings. */
  readonly rules: AccountSwitchingSettings | null;
  readonly attention: ReadonlyArray<AccountAttentionItem>;
  readonly now: DateTime.Utc;
  readonly when: (at: DateTime.Utc) => string;
  readonly onOpenRules: () => void;
  readonly onOpenDialog: (mode: AddAccountMode) => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const accountOf = (accountKey: string) =>
    fleet.accounts.find((entry) => entry.key === accountKey);
  const groupOf = (accountKey: string) =>
    groups.find((group) => group.accounts.some((entry) => entry.key === accountKey));
  const close = (
    <Button
      size="icon-xs"
      variant="ghost-muted"
      aria-label={gt`Clear selection`}
      onClick={() => onSelect(null)}
    >
      <XIcon className="size-3.5" />
    </Button>
  );
  const frame = (props: {
    readonly name: string;
    readonly icon: ReactNode;
    readonly title: ReactNode;
    readonly subtitle: string;
    readonly children: ReactNode;
  }) => (
    <aside aria-label={props.name} className={ASIDE}>
      <div className="flex items-start gap-2.5 px-4 pt-3.5 pb-3">
        <span className="mt-0.5 flex shrink-0 items-center">{props.icon}</span>
        <div className="min-w-0 flex-1">
          <h3 className="truncate text-sm font-medium text-foreground">{props.title}</h3>
          <p className="truncate text-muted-foreground">{props.subtitle}</p>
        </div>
        {close}
      </div>
      {props.children}
    </aside>
  );

  if (selection?.kind === "account") {
    const account = accountOf(selection.accountKey);
    const group = groupOf(selection.accountKey);
    if (account !== undefined && group !== undefined) {
      const label = accountDisplayLabel(account, fleet, resolve);
      const plan = planDisplayName(account.provider, account.plan);
      const switching = poolSwitching(fleetPool(group, fleet), fleet, readings, rules, now);
      return frame({
        name: label,
        icon: <AccountSwatch icon={account.icon} color={account.color} />,
        title: (
          <>
            {label}
            {plan ? <span className="font-normal text-muted-foreground"> {plan}</span> : null}
          </>
        ),
        subtitle: group.name,
        children: (
          <AccountInspectorPanel
            key={account.key}
            account={account}
            fleet={fleet}
            reading={readings.find((reading) => reading.accountKey === account.key) ?? null}
            newThreadKey={switching.next}
            moves={switching.moves}
            coverage={switching.coverage}
            machines={machines.map(({ environmentId, label: machine }) => ({
              environmentId,
              label: machine,
            }))}
            holders={environmentsHolding(snapshots, { accountKey: account.key })}
            unreachable={unreachableMachines(machines)}
            manageable={manageable}
            readingEnvironmentIds={readingEnvironmentIds}
            now={now}
            when={when}
            labelOf={labelOf}
            onSelect={onSelect}
            onOpenDialog={onOpenDialog}
          />
        ),
      });
    }
  }

  if (selection?.kind === "pool") {
    const group = groups.find((candidate) => candidate.key === selection.poolKey);
    if (group !== undefined) {
      const holders = environmentsHolding(snapshots, { poolKey: group.key });
      const ProviderIcon = group.provider === "codex" ? OpenAI : ClaudeAI;
      const count = group.accounts.length;
      return frame({
        name: group.name,
        icon: <ProviderIcon aria-hidden className="size-4" />,
        title: group.name,
        subtitle: gt`${plural(
          { count },
          { one: part`${{ count }} account`, other: part`${{ count }} accounts` },
        )}`,
        children: (
          <PoolInspectorPanel
            key={group.key}
            group={group}
            fleet={fleet}
            state={poolSwitching(fleetPool(group, fleet), fleet, readings, rules, now).state}
            rules={rules}
            holders={holders}
            editable={holders.some((environmentId) => manageable.has(environmentId))}
            labelOf={labelOf}
            onOpenRules={onOpenRules}
          />
        ),
      });
    }
  }

  if (selection?.kind === "machine") {
    const machine = machines.find((entry) => entry.environmentId === selection.environmentId);
    if (machine !== undefined) {
      const count = machine.runningThreads;
      return frame({
        name: machine.label,
        icon: (
          <span className="flex size-6 items-center justify-center rounded-md bg-muted text-foreground/80 forced-colors:border">
            <MonitorIcon aria-hidden className="size-3.5" />
          </span>
        ),
        title: machine.label,
        subtitle: gt`${plural(
          { count },
          { "=0": "No agents", one: part`${{ count }} agent`, other: part`${{ count }} agents` },
        )}`,
        children: (
          <MachineInspectorPanel
            key={machine.environmentId}
            machine={machine}
            fleet={fleet}
            canManage={manageable.has(machine.environmentId)}
            now={now}
            when={when}
            onSelect={onSelect}
            onOpenDialog={onOpenDialog}
          />
        ),
      });
    }
  }

  if (selection?.kind === "signIn") {
    const account = accountOf(selection.accountKey);
    const signIn = account?.signIns.find(
      (candidate) =>
        candidate.environmentId === selection.environmentId &&
        candidate.instanceId === selection.instanceId,
    );
    if (account !== undefined && signIn !== undefined) {
      const label = accountDisplayLabel(account, fleet, resolve);
      const machine = labelOf(signIn.environmentId);
      const plan = planDisplayName(account.provider, account.plan);
      return frame({
        name: gt`${{ account: label }} on ${{ machine }}`,
        icon: <AccountSwatch icon={account.icon} color={account.color} />,
        title: (
          <>
            {label}{" "}
            <span className="font-normal text-muted-foreground">{gt`on ${{ machine }}`}</span>
          </>
        ),
        subtitle: plan ? gt`Sign-in · ${{ plan }}` : gt`Sign-in`,
        children: (
          <SignInInspectorPanel
            key={`${signIn.environmentId}:${signIn.instanceId}`}
            account={account}
            signIn={signIn}
            fleet={fleet}
            machine={machine}
            canManage={manageable.has(signIn.environmentId)}
            now={now}
            when={when}
            onOpenDialog={onOpenDialog}
          />
        ),
      });
    }
  }

  return (
    <Overview
      attention={attention}
      fleet={fleet}
      now={now}
      when={when}
      labelOf={labelOf}
      rules={rules}
      onSelect={onSelect}
      onOpenRules={onOpenRules}
    />
  );
}

function Overview({
  attention,
  fleet,
  now,
  when,
  labelOf,
  rules,
  onSelect,
  onOpenRules,
}: {
  readonly attention: ReadonlyArray<AccountAttentionItem>;
  readonly fleet: AccountFleet;
  readonly now: DateTime.Utc;
  readonly when: (at: DateTime.Utc) => string;
  readonly labelOf: (environmentId: EnvironmentId) => string;
  readonly rules: AccountSwitchingSettings | null;
  readonly onSelect: (selection: InspectorSelection) => void;
  readonly onOpenRules: () => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const items = attention.flatMap((item) => {
    const account = fleet.accounts.find((candidate) => candidate.key === item.accountKey);
    if (account === undefined) return [];
    const label = accountDisplayLabel(account, fleet, resolve);
    const machine = labelOf(item.environmentId);
    const mismatchKind =
      account.signIns.find(
        (signIn) =>
          signIn.environmentId === item.environmentId && signIn.instanceId === item.instanceId,
      )?.mismatchKind ?? null;
    const copy = attentionCopy(item, { account: label, machine, mismatchKind, now, when }, resolve);
    return [
      {
        item,
        title: copy.title,
        detail:
          item.kind === "mismatch" ? gt`Threads there can't use ${{ account: label }}.` : machine,
      },
    ];
  });
  return (
    <aside aria-label={gt`Overview`} className={ASIDE}>
      {items.length > 0 ? (
        <section className="px-4 pt-3.5 pb-3">
          <h4 className="mb-1.5 flex items-center gap-1.5 font-medium text-muted-foreground">
            <T>Needs attention</T>{" "}
            <span className="font-normal tabular-nums">· {items.length}</span>
          </h4>
          <div className="-mx-2.5 flex flex-col">
            {items.map(({ item, title, detail }) => (
              <button
                key={`${item.environmentId}:${item.instanceId}`}
                type="button"
                className="flex min-h-11 w-full cursor-pointer items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left outline-none hover:bg-black/[0.035] focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset dark:hover:bg-white/[0.08]"
                onClick={() => onSelect(attentionTarget(item))}
              >
                {item.kind === "expiring" ? (
                  <ClockIcon aria-hidden className="size-3.5 shrink-0 text-warning" />
                ) : (
                  <TriangleAlertIcon aria-hidden className="size-3.5 shrink-0 text-warning" />
                )}
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-medium text-foreground/90">
                    {title}
                  </span>
                  <span className="block truncate text-muted-foreground">{detail}</span>
                </span>
                <ChevronRightIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
              </button>
            ))}
          </div>
        </section>
      ) : null}
      <div className={items.length > 0 ? "border-t border-border/60 px-4 py-1.5" : "px-4 py-1.5"}>
        <SwitchingRulesRow rules={rules} onOpenRules={onOpenRules} />
      </div>
    </aside>
  );
}
