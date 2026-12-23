import { RegistryContext } from "@effect/atom-react";
import type {
  AccountIconName,
  AccountColor,
  AccountKey,
  EnvironmentId,
  UsageAccountReading,
  UsageConsumerKind,
} from "@t3tools/contracts";
import {
  derivedPoolKey,
  poolScopeOf,
  type AccountFleet,
  type AccountFleetAccount,
} from "@t3tools/shared/accountRegistry";
import type { ExpectedPoolMove } from "@t3tools/shared/accountSwitching";
import type { PoolCoverage } from "@t3tools/shared/usageInsights";
import { Link } from "@tanstack/react-router";
import type * as DateTime from "effect/DateTime";
import { part, plural, T, useGT, useLocale, useMessages } from "gt-react";
import {
  ArrowRightIcon,
  BotIcon,
  CircleHelpIcon,
  ClockIcon,
  EllipsisIcon,
  LayersIcon,
  LinkIcon,
  MessageSquareIcon,
  MonitorIcon,
  SquareTerminalIcon,
  Trash2Icon,
  TriangleAlertIcon,
  TypeIcon,
} from "lucide-react";
import { useContext, useState, type ReactNode } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { accountEnvironment, updateAccountOnMachines } from "../../state/accounts";
import { useQuietThreadShells } from "../../state/entities";
import { useUsageActivity } from "../../state/usageInsights";
import { useAtomCommand } from "../../state/use-atom-command";
import { resolveHour12 } from "../../timestampFormat";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { dayClockText } from "../usage/usageAccounts.logic";
import { AccountAppearancePicker } from "./AccountAppearancePicker";
import type { AddAccountMode } from "./AddAccountDialog";
import { accountDisplayLabel } from "./addAccountDialog.logic";
import {
  accountStatusSentence,
  accountWindowMeters,
  linkTargets,
  notConnectedText,
  notSignedOutText,
  pinnedThreadIds,
  removeAccountConfirmText,
  runningRows,
  signInStatusText,
  type InspectorSelection,
  type WindowMeter,
} from "./accountsInspector.logic";
import { SignOutControls } from "./SignInInspectorPanel";

const CONSUMER_ICONS: Record<UsageConsumerKind, typeof BotIcon> = {
  initiative: LayersIcon,
  coordinator: BotIcon,
  thread: MessageSquareIcon,
  terminal: SquareTerminalIcon,
  textGeneration: TypeIcon,
  unknown: CircleHelpIcon,
};

const rowButton =
  "flex h-7 min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md px-2.5 text-left outline-none hover:bg-black/[0.035] focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset dark:hover:bg-white/[0.08]";

function Section({
  title,
  children,
}: {
  readonly title?: ReactNode;
  readonly children: ReactNode;
}) {
  return (
    <div className="border-t border-border/60 px-4 py-3 text-xs">
      {title === undefined ? null : (
        <h4 className="mb-1.5 flex items-center gap-1.5 font-medium text-muted-foreground">
          {title}
        </h4>
      )}
      {children}
    </div>
  );
}

export function AccountInspectorPanel({
  account,
  fleet,
  reading,
  newThreadKey,
  moves,
  coverage,
  machines,
  holders,
  unreachable,
  manageable,
  readingEnvironmentIds,
  now,
  when,
  labelOf,
  onSelect,
  onOpenDialog,
}: {
  readonly account: AccountFleetAccount;
  readonly fleet: AccountFleet;
  readonly reading: UsageAccountReading | null;
  readonly newThreadKey: AccountKey | null;
  readonly moves: ReadonlyArray<ExpectedPoolMove>;
  readonly coverage: PoolCoverage | null;
  readonly machines: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
  }>;
  /** The connected machines whose registry holds this account, which an edit reaches. */
  readonly holders: ReadonlyArray<EnvironmentId>;
  /** Labels of the machines this session has no registry from. */
  readonly unreachable: ReadonlyArray<string>;
  readonly manageable: ReadonlySet<EnvironmentId>;
  readonly readingEnvironmentIds: ReadonlyArray<EnvironmentId>;
  readonly now: DateTime.Utc;
  readonly when: (at: DateTime.Utc) => string;
  readonly labelOf: (environmentId: EnvironmentId) => string;
  readonly onSelect: (selection: InspectorSelection | null) => void;
  readonly onOpenDialog: (mode: AddAccountMode) => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const label = accountDisplayLabel(account, fleet, resolve);
  const nameOf = (accountKey: AccountKey) => {
    const other = fleet.accounts.find((entry) => entry.key === accountKey);
    return other ? accountDisplayLabel(other, fleet, resolve) : "";
  };
  const meters = accountWindowMeters(reading, now, resolve);
  const sentence = accountStatusSentence(
    { accountKey: account.key, reading, newThreadKey, moves, coverage, now, nameOf, when },
    resolve,
  );

  return (
    <>
      <div className="px-4 pb-3 text-xs">
        {meters.length === 0 ? (
          <p className="text-muted-foreground">
            <T>No usage reading yet</T>
          </p>
        ) : (
          <div className="-mx-2.5 grid grid-cols-[auto_minmax(0,1fr)_auto_auto] gap-x-3">
            {meters.map((meter) => (
              <MeterRow key={meter.kind} meter={meter} now={now} />
            ))}
          </div>
        )}
        {sentence === null ? null : <p className="mt-1.5 text-muted-foreground">{sentence}</p>}
        <div className="mt-1.5 -ms-2">
          <Button
            size="xs"
            variant="ghost"
            aria-label={gt`Open ${{ account: label }} on the Usage page`}
            render={<Link to="/usage" search={{ view: "accounts", account: account.key }} />}
          >
            <T>Open in Usage</T>
            <ArrowRightIcon aria-hidden className="size-3.5" />
          </Button>
        </div>
      </div>
      <SignedIn
        account={account}
        fleet={fleet}
        label={label}
        machines={machines}
        manageable={manageable}
        now={now}
        when={when}
        labelOf={labelOf}
        onSelect={onSelect}
        onOpenDialog={onOpenDialog}
      />
      {readingEnvironmentIds.length === 0 ? null : (
        <Running
          accountKey={account.key}
          agents={reading?.activeSessions ?? 0}
          environmentIds={readingEnvironmentIds}
        />
      )}
      <Appearance
        account={account}
        fleet={fleet}
        holders={holders}
        editable={holders.some((environmentId) => manageable.has(environmentId))}
        labelOf={labelOf}
      />
      {account.signIns.length === 0 ? null : (
        <RemoveAccount
          account={account}
          label={label}
          agents={reading?.activeSessions ?? 0}
          unreachable={unreachable}
          labelOf={labelOf}
          onRemoved={() => onSelect(null)}
        />
      )}
    </>
  );
}

function MeterRow({ meter, now }: { readonly meter: WindowMeter; readonly now: DateTime.Utc }) {
  const gt = useGT();
  const locale = useLocale();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  // The Usage page's compact clock, so a reset reads "Fri 09:00" in the narrow column.
  const clock = {
    timeZone: new Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
    hour12: resolveHour12(timestampFormat),
    locale,
  };
  const reset = meter.resetsAt === null ? null : dayClockText(meter.resetsAt, now, clock);
  const detail =
    reset === null
      ? gt`${{ label: meter.label }}: ${{ percent: meter.leftPercent }}% left`
      : gt`${{ label: meter.label }}: ${{ percent: meter.leftPercent }}% left · resets ${{ time: reset }}`;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <div
            tabIndex={0}
            aria-label={detail}
            className="col-span-4 grid h-6 cursor-default grid-cols-subgrid items-center rounded-lg px-2.5 outline-none hover:bg-black/[0.035] focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset dark:hover:bg-white/[0.08]"
          />
        }
      >
        <span className="max-w-28 truncate text-muted-foreground">{meter.label}</span>
        <span className="relative h-[3px] rounded-full bg-muted-foreground/30 dark:bg-muted-foreground/20">
          {meter.leftPercent > 0 ? (
            <span
              className={cn(
                "absolute inset-y-0 left-0 rounded-full",
                meter.tone === "error"
                  ? "bg-error"
                  : meter.tone === "warning"
                    ? "bg-warning"
                    : "bg-foreground/80",
              )}
              style={{ width: `max(${meter.leftPercent}%, 6px)` }}
            />
          ) : null}
        </span>
        <span
          className={cn(
            "text-end font-medium whitespace-nowrap tabular-nums",
            meter.tone === "error"
              ? "text-error-foreground"
              : meter.tone === "warning"
                ? "text-warning-foreground"
                : "text-foreground/80",
          )}
        >
          {meter.leftPercent}%
        </span>
        <span className="text-end whitespace-nowrap tabular-nums text-muted-foreground">
          {reset ?? ""}
        </span>
      </TooltipTrigger>
      <TooltipPopup side="left">{detail}</TooltipPopup>
    </Tooltip>
  );
}

type LinkStep = { readonly environmentId: EnvironmentId } | null;

function SignedIn({
  account,
  fleet,
  label,
  machines,
  manageable,
  now,
  when,
  labelOf,
  onSelect,
  onOpenDialog,
}: {
  readonly account: AccountFleetAccount;
  readonly fleet: AccountFleet;
  readonly label: string;
  readonly machines: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
  }>;
  readonly manageable: ReadonlySet<EnvironmentId>;
  readonly now: DateTime.Utc;
  readonly when: (at: DateTime.Utc) => string;
  readonly labelOf: (environmentId: EnvironmentId) => string;
  readonly onSelect: (selection: InspectorSelection | null) => void;
  readonly onOpenDialog: (mode: AddAccountMode) => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const [signingOut, setSigningOut] = useState<string | null>(null);
  const [override, setOverride] = useState<LinkStep>(null);
  const targets = linkTargets({ fleet, account, machines, manageable }, resolve);
  const personal = poolScopeOf(derivedPoolKey(account)) === "personal";
  const overrideMachine = override === null ? "" : labelOf(override.environmentId);

  return (
    <Section title={<T>Signed in</T>}>
      {account.signIns.length === 0 ? (
        <p className="text-muted-foreground">
          <T>Not signed in on any machine</T>
        </p>
      ) : (
        <div className="-mx-2.5 flex flex-col">
          {account.signIns.map((signIn) => {
            const id = `${signIn.environmentId}:${signIn.instanceId}`;
            const machine = labelOf(signIn.environmentId);
            const attention = signIn.status !== "signedIn";
            const allowed = manageable.has(signIn.environmentId);
            return (
              <div key={id} className="flex flex-col">
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    className={rowButton}
                    onClick={() =>
                      onSelect({
                        kind: "signIn",
                        accountKey: account.key,
                        environmentId: signIn.environmentId,
                        instanceId: signIn.instanceId,
                      })
                    }
                  >
                    <MonitorIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                    <span className="min-w-0 truncate text-foreground">{machine}</span>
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
                  <Menu>
                    <MenuTrigger
                      render={
                        <Button
                          size="icon-xs"
                          variant="ghost-muted"
                          aria-label={gt`Actions for ${{ account: label }} on ${{ machine }}`}
                        />
                      }
                    >
                      <EllipsisIcon className="size-3.5" />
                    </MenuTrigger>
                    <MenuPopup align="end">
                      <MenuItem
                        disabled={!allowed}
                        onClick={() =>
                          onOpenDialog({
                            kind: "signInAgain",
                            environmentId: signIn.environmentId,
                            instanceId: signIn.instanceId,
                            accountKey: account.key,
                          })
                        }
                      >
                        <T>Sign in again</T>
                      </MenuItem>
                      <MenuItem
                        variant="destructive"
                        disabled={!allowed}
                        onClick={() => setSigningOut(id)}
                      >
                        <T>Sign out</T>
                      </MenuItem>
                    </MenuPopup>
                  </Menu>
                </div>
                {signingOut === id ? (
                  <div className="px-2.5 pt-1 pb-2">
                    <SignOutControls
                      account={label}
                      machine={machine}
                      signIn={signIn}
                      canManage={allowed}
                      confirming
                      onCancel={() => setSigningOut(null)}
                    />
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      )}
      <div className="mt-1 -ms-2">
        <Menu>
          <MenuTrigger render={<Button size="xs" variant="ghost" />}>
            <LinkIcon aria-hidden className="size-3.5" />
            <T>Link to machine…</T>
          </MenuTrigger>
          <MenuPopup align="start">
            <MenuGroup>
              <MenuGroupLabel>{gt`Sign in to ${{ account: label }} on`}</MenuGroupLabel>
              {targets.map((target) => (
                <MenuItem
                  key={target.environmentId}
                  disabled={target.verdict.kind === "unavailable"}
                  onClick={() => {
                    const { verdict, environmentId } = target;
                    if (verdict.kind === "signIn") {
                      onOpenDialog({
                        kind: "signInElsewhere",
                        accountKey: account.key,
                        environmentId,
                      });
                    } else if (verdict.kind === "signInAgain") {
                      onOpenDialog({
                        kind: "signInAgain",
                        environmentId,
                        instanceId: verdict.signIn.instanceId,
                        accountKey: account.key,
                      });
                    } else if (verdict.kind === "outsideBoundary") {
                      setOverride({ environmentId });
                    }
                  }}
                >
                  <MonitorIcon />
                  <span className="flex min-w-0 flex-col py-0.5">
                    <span className="truncate">{target.label}</span>
                    <span
                      className={cn(
                        "text-xs",
                        target.verdict.kind === "outsideBoundary"
                          ? "text-warning-foreground"
                          : "text-muted-foreground",
                      )}
                    >
                      {target.text}
                    </span>
                  </span>
                </MenuItem>
              ))}
            </MenuGroup>
            {targets.length === 0 ? (
              <>
                <MenuSeparator />
                <MenuItem disabled>
                  <T>No machine connected</T>
                </MenuItem>
              </>
            ) : null}
          </MenuPopup>
        </Menu>
      </div>
      {override === null ? null : (
        <div
          role="group"
          aria-label={gt`Sign in to ${{ account: label }} on ${{ machine: overrideMachine }} anyway?`}
          className="mt-2 grid gap-1"
        >
          <p className="text-sm font-medium text-foreground">
            {gt`Sign in to ${{ account: label }} on ${{ machine: overrideMachine }} anyway?`}
          </p>
          <p className="text-pretty text-muted-foreground">
            {personal
              ? gt`Its login would sit on a work machine, where work tools can read it. Work threads still never use ${{ account: label }}.`
              : gt`Its login would sit on a personal machine. Personal threads still never use ${{ account: label }}.`}
          </p>
          <div className="mt-1 flex flex-wrap gap-2">
            <Button size="xs" variant="ghost" onClick={() => setOverride(null)}>
              <T>Cancel</T>
            </Button>
            <Button
              size="xs"
              variant="warning-outline"
              onClick={() => {
                setOverride(null);
                onOpenDialog({
                  kind: "signInElsewhere",
                  accountKey: account.key,
                  environmentId: override.environmentId,
                  boundaryOverride: true,
                });
              }}
            >
              <T>Sign in anyway</T>
            </Button>
          </div>
        </div>
      )}
    </Section>
  );
}

function Running({
  accountKey,
  agents,
  environmentIds,
}: {
  readonly accountKey: AccountKey;
  readonly agents: number;
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const activity = useUsageActivity(environmentIds);
  const shells = useQuietThreadShells();
  const rows =
    activity.value === null
      ? []
      : runningRows(activity.value, accountKey, pinnedThreadIds(shells, accountKey), resolve);
  if (rows.length === 0) return null;
  return (
    <Section
      title={
        <>
          <T>Running</T>{" "}
          {agents > 0 ? (
            <span className="font-normal tabular-nums">
              ·{" "}
              {gt`${plural(
                { count: agents },
                { one: part`${{ count: agents }} agent`, other: part`${{ count: agents }} agents` },
              )}`}
            </span>
          ) : null}
        </>
      }
    >
      <ul className="flex flex-col">
        {rows.map((row) => {
          const Icon = CONSUMER_ICONS[row.kind];
          return (
            <li key={row.key} className="flex h-6 min-w-0 items-center gap-2">
              <Icon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="truncate text-foreground/80">{row.name}</span>
              {row.pinned ? (
                <span className="ms-auto shrink-0 text-muted-foreground">
                  <T>Pinned</T>
                </span>
              ) : row.activeSessions > 1 ? (
                <span className="ms-auto shrink-0 text-muted-foreground tabular-nums">
                  {gt`${plural(
                    { count: row.activeSessions },
                    {
                      one: part`${{ count: row.activeSessions }} agent`,
                      other: part`${{ count: row.activeSessions }} agents`,
                    },
                  )}`}
                </span>
              ) : null}
            </li>
          );
        })}
      </ul>
    </Section>
  );
}

function useFailedMachines(labelOf: (environmentId: EnvironmentId) => string) {
  const gt = useGT();
  const locale = useLocale();
  return (failed: ReadonlyArray<EnvironmentId>) =>
    failed.length === 0
      ? null
      : gt`${{ machines: new Intl.ListFormat(locale, { type: "conjunction" }).format(failed.map(labelOf)) }} did not take the change.`;
}

function Appearance({
  account,
  fleet,
  holders,
  editable,
  labelOf,
}: {
  readonly account: AccountFleetAccount;
  readonly fleet: AccountFleet;
  readonly holders: ReadonlyArray<EnvironmentId>;
  readonly editable: boolean;
  readonly labelOf: (environmentId: EnvironmentId) => string;
}) {
  const resolve = useMessages();
  const registry = useContext(RegistryContext);
  const failedText = useFailedMachines(labelOf);
  const [draft, setDraft] = useState<string | null>(null);
  const [chosen, setChosen] = useState<{
    readonly icon: AccountIconName;
    readonly color: AccountColor;
  } | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const inputId = `inspector-account-label-${account.key}`;
  const colorUsers = new Map(
    fleet.accounts
      .filter((other) => other.key !== account.key)
      .map((other) => [other.color, accountDisplayLabel(other, fleet, resolve)] as const),
  );
  const save = async (patch: Parameters<typeof updateAccountOnMachines>[1]["patch"]) => {
    setFailure(null);
    const { failed } = await updateAccountOnMachines(registry, {
      accountKey: account.key,
      patch,
      environmentIds: holders,
    });
    setFailure(failedText(failed));
  };
  const commitLabel = async () => {
    if (draft === null) return;
    const trimmed = draft.trim();
    const next = trimmed === "" ? null : trimmed;
    if (next !== account.label) await save({ label: next });
    setDraft((current) => (current === draft ? null : current));
  };
  const pick = async (next: { icon: AccountIconName; color: AccountColor }) => {
    setChosen(next);
    await save(next);
    setChosen(null);
  };
  const icon = chosen?.icon ?? account.icon;
  const color = chosen?.color ?? account.color;

  return (
    <Section>
      <fieldset
        disabled={!editable}
        className="grid grid-cols-[3.5rem_minmax(0,1fr)] items-center gap-x-3 gap-y-2"
      >
        <label htmlFor={inputId} className="text-xs text-muted-foreground">
          <T>Label</T>
        </label>
        <Input
          id={inputId}
          size="sm"
          autoComplete="off"
          maxLength={40}
          value={draft ?? account.label ?? ""}
          placeholder={
            account.label === null ? accountDisplayLabel(account, fleet, resolve) : undefined
          }
          onChange={(event) => setDraft(event.target.value)}
          onBlur={() => void commitLabel()}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.nativeEvent.isComposing) void commitLabel();
          }}
        />
        <AccountAppearancePicker
          icon={icon}
          color={color}
          colorUsers={colorUsers}
          onIconChange={(next) => void pick({ icon: next, color })}
          onColorChange={(next) => void pick({ icon, color: next })}
        />
      </fieldset>
      {failure === null ? null : (
        <p role="alert" className="mt-2 text-warning-foreground">
          {failure}
        </p>
      )}
    </Section>
  );
}

function RemoveAccount({
  account,
  label,
  agents,
  unreachable,
  labelOf,
  onRemoved,
}: {
  readonly account: AccountFleetAccount;
  readonly label: string;
  readonly agents: number;
  readonly unreachable: ReadonlyArray<string>;
  readonly labelOf: (environmentId: EnvironmentId) => string;
  readonly onRemoved: () => void;
}) {
  const resolve = useMessages();
  const locale = useLocale();
  const signOut = useAtomCommand(accountEnvironment.signOut, { reportFailure: false });
  const [asking, setAsking] = useState(false);
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState<ReadonlyArray<EnvironmentId>>([]);
  const remove = async () => {
    setPending(true);
    setFailed([]);
    const results = await Promise.all(
      account.signIns.map(async (signIn) => ({
        environmentId: signIn.environmentId,
        result: await signOut({
          environmentId: signIn.environmentId,
          input: { instanceId: signIn.instanceId },
        }),
      })),
    );
    setPending(false);
    const missed = [
      ...new Set(
        results
          .filter(({ result }) => result._tag !== "Success")
          .map(({ environmentId }) => environmentId),
      ),
    ];
    if (missed.length === 0) onRemoved();
    else setFailed(missed);
  };
  const cancel = () => {
    setAsking(false);
    setFailed([]);
  };

  return (
    <Section>
      {asking ? (
        <div role="group" className="grid gap-2">
          <p className="text-pretty text-foreground">
            {removeAccountConfirmText(label, agents, resolve)}
          </p>
          {unreachable.length === 0 ? null : (
            <p className="text-pretty text-foreground">
              {notConnectedText(unreachable, locale, resolve)}
            </p>
          )}
          {failed.length === 0 ? null : (
            <p role="alert" className="text-destructive">
              {notSignedOutText(failed.map(labelOf), locale, resolve)}
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            <Button size="xs" variant="ghost" onClick={cancel}>
              <T>Cancel</T>
            </Button>
            <Button
              size="xs"
              variant="destructive"
              disabled={pending}
              onClick={() => void remove()}
            >
              <T>Remove account</T>
            </Button>
          </div>
        </div>
      ) : (
        <div className="-ms-2">
          <Button size="xs" variant="ghost-destructive" onClick={() => setAsking(true)}>
            <Trash2Icon aria-hidden className="size-3.5" />
            <T>Remove account</T>
          </Button>
        </div>
      )}
    </Section>
  );
}
