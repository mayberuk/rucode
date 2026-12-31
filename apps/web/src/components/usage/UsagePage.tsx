import { ChatGptUsageButton } from "../settings/ChatGptUsageButton";
import { usesChatGptSharing } from "@t3tools/shared/usageLimits";
import { RefreshIcon } from "~/components/ui/refresh-icon";
import { useAtomValue } from "@effect/atom-react";
import type { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { UsageProviderKind } from "@t3tools/contracts/usage";
import { CircleAlertIcon, ChevronDownIcon, SlidersHorizontalIcon } from "lucide-react";
import { T, useGT, useLocale, useMessages, plural, part } from "gt-react";
import { Fragment, useEffect, useEffectEvent, useRef, useState } from "react";
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Cause from "effect/Cause";
import { environmentIdsKey, refreshUsageLimits } from "@t3tools/client-runtime/state/usage";
import { cn } from "../../lib/utils";
import {
  handleHighlightedPinKeyDown,
  isPinnedSectionBoundary,
  useSetEnvironmentPinned,
} from "../../hooks/useEnvironmentPin";
import { useOrderWhileOpen } from "../../hooks/useOrderWhileOpen";
import { usePrimarySettings } from "../../hooks/useSettings";
import { resolveHour12 } from "../../timestampFormat";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentPresentations } from "../../state/presentation";
import { primaryServerKeybindingsAtom, serverEnvironment } from "../../state/server";
import { isCommandPaletteOpen } from "../../commandPaletteBus";
import { isModelPickerOpen } from "../../modelPickerVisibility";
import { shortcutLabelForCommand } from "../../keybindings";
import type { EnvironmentUsageStatus } from "@t3tools/client-runtime/state/usage-selection";
import { useUsage } from "../../state/usage";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatDateTimeShort, formatDayShort, makeWindow } from "@t3tools/shared/usageFormat";
import { Button, InlineButton } from "../ui/button";
import { ProjectPinButton } from "../ProjectPinButton";
import { isLayerOpenAboveAppModal } from "../chat/composerFocusRedirect";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import {
  Menu,
  MenuCheckboxItem,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import { ScrollArea } from "../ui/scroll-area";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { AppRouteModal, AppRouteModalClose } from "../AppRouteModal";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import {
  WorkspaceBreadcrumb,
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbSeparator,
  WorkspaceBreadcrumbText,
} from "../WorkspaceBreadcrumb";
import { WorkspacePageContainer } from "../WorkspacePageContainer";
import type { UsageAccessPrompt } from "@t3tools/client-runtime/state/usage-access";
import { UsageAccessQuestion } from "./UsageAccessDialog";
import { UsagePriceOverrides } from "./UsagePriceOverrides";
import { METRIC_OPTIONS, WINDOW_OPTIONS, resolveUsageShortcut } from "./usageShortcuts";
import { PROVIDER_ORDER, PROVIDER_PRESENTATION } from "./usageProviders";
import {
  readUsagePagePreferences,
  saveUsagePagePreferences,
  type UsagePagePreferences,
} from "./usagePagePreferences";
import { useNavigate } from "@tanstack/react-router";
import { AccountKey } from "@t3tools/contracts/accounts";
import * as DateTime from "effect/DateTime";
import { environmentCatalog } from "../../connection/catalog";
import { environmentSession } from "../../state/session";
import { refreshAccountReads, refreshUsageRead, useUsageLedger } from "../../state/usageInsights";
import { UsageDetailBreadcrumb, UsageDetailView } from "./UsageDetailView";
import { UsageAccountsView, type AccountsFrame } from "./UsageAccountsView";
import { UsageAccountSwitches } from "./UsageRecentSwitches";
import { parseUsageItemRef, type UsageView } from "./usageSearch";
import {
  fixedWindowQueries,
  ledgerQuery,
  ledgerWindow,
  type LedgerWindow,
  type SelectedEnvironment,
} from "./usageSpend.logic";
import {
  UnreadableEnvironments,
  UsageSpendView,
  useUsageSearch,
  type SpendFrame,
} from "./UsageSpendView";

function isUsageView(value: string | null | undefined): value is UsageView {
  return METRIC_OPTIONS.some((option) => option.value === value);
}

function isUsageWindowDays(value: number): value is UsagePagePreferences["windowDays"] {
  return WINDOW_OPTIONS.some((option) => option.days === value);
}

/**
 * The Cost and Tokens figures come from the usage ledger; the summary read stays only for the
 * environment list and its usage access questions, so it asks for the smallest window.
 */
const ENVIRONMENT_STATUS_WINDOW = makeWindow(1, undefined, "hour");

/**
 * A machine answers account reads from the limits it holds at that moment, so its reads follow its
 * refresh. Each machine goes on its own: a slow one must not hold back the rest.
 */
async function refreshMachineLimits(
  environmentId: EnvironmentId,
  refresh: () => Promise<unknown>,
  automatic: boolean,
) {
  let asked = !automatic;
  const refreshOnce = () => {
    asked = true;
    return refresh();
  };
  try {
    await refreshUsageLimits(environmentId, refreshOnce, automatic);
  } finally {
    if (asked) refreshAccountReads([environmentId]);
  }
}

function windowRangeLabel(
  window: LedgerWindow,
  timeZone: string,
  hour12: boolean,
  locale: string,
  gt: ReturnType<typeof useGT>,
) {
  const start = DateTime.formatIso(window.start);
  const end = DateTime.formatIso(window.end);
  return window.bucket === "hour"
    ? gt`${{ start: formatDateTimeShort(start, timeZone, hour12, locale) }} to ${{ end: formatDateTimeShort(end, timeZone, hour12, locale) }}`
    : gt`${{ start: formatDayShort(start.slice(0, 10), locale) }} to ${{ end: formatDayShort(end.slice(0, 10), locale) }}`;
}

export function UsagePage() {
  const [preferences, setPreferences] = useState(readUsagePagePreferences);
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const hour12 = usePrimarySettings((settings) => resolveHour12(settings.timestampFormat));
  const gt = useGT();
  const locale = useLocale();
  const m = useMessages();
  const navigate = useNavigate();
  const search = useUsageSearch();
  const shortcutTitle = (
    option: (typeof METRIC_OPTIONS)[number] | (typeof WINDOW_OPTIONS)[number],
  ) => {
    const shortcut = shortcutLabelForCommand(keybindings, option.command, {
      context: { usagePageOpen: true },
    });
    return shortcut ? gt`${{ label: m(option.label) }} (${{ shortcut }})` : m(option.label);
  };
  const windowDays = preferences.windowDays;
  const [window, setWindow] = useState(() => ledgerWindow(windowDays, Date.now()));
  // A link to an account's row or a pool's forecast means the Accounts view.
  const view =
    search.view ??
    (search.account !== undefined || search.lanes !== undefined ? "accounts" : preferences.metric);
  const showingLimits = view === "accounts";
  const detailRef = showingLimits ? null : parseUsageItemRef(search.detail);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [limitsNow, setLimitsNow] = useState(() => Date.now());
  const refreshingRef = useRef(false);
  const modalActionsRef = useRef<DialogPrimitive.Root.Actions | null>(null);
  const [priceDialog, setPriceDialog] = useState<{ readonly model?: string } | null>(null);
  const [selectedEnvironmentIds, setSelectedEnvironmentIds] =
    useState<ReadonlySet<EnvironmentId> | null>(null);
  const hiddenProviders = new Set(preferences.hiddenProviders);
  const { environments, selectedEnvironments } = useUsage(
    ENVIRONMENT_STATUS_WINDOW,
    selectedEnvironmentIds,
    hiddenProviders,
  );
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const presentationsWithProviders = useAtomValue(
    environmentPresentations.presentationsWithProvidersAtom,
  );
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });

  const reconnect = useAtomCommand(environmentCatalog.retryNow, { reportFailure: false });

  const accessPrompts: UsageAccessPrompt[] = selectedEnvironments.flatMap((environment) =>
    environment.accessRequests.map((request) => ({
      environmentId: environment.environmentId,
      environmentLabel: environment.label,
      instanceId: request.instanceId,
      driver: request.driver,
    })),
  );

  const selectedStates = selectedEnvironments.map(
    ({
      environmentId,
      label,
      isConnected,
      canReadDiagnostics,
      isPending,
      error,
    }): SelectedEnvironment => {
      const base = { environmentId, label };
      if (isConnected && canReadDiagnostics) return { ...base, state: "readable", problem: null };
      const presentation = presentations.get(environmentId);
      if (presentation?.entry.enabled === false) {
        return { ...base, state: "off", problem: gt`Switched off` };
      }
      const connection = presentation?.connection;
      // A failed attempt keeps its error while the next one runs, so retries do not read as loading.
      const connecting =
        connection?.error === null &&
        (connection.phase === "available" ||
          connection.phase === "connecting" ||
          connection.phase === "reconnecting");
      if (isConnected ? isPending : connecting) {
        return { ...base, state: "settling", problem: gt`Connecting…` };
      }
      return {
        ...base,
        state: "unreadable",
        problem: (isConnected ? error : null) ?? gt`This environment is not connected.`,
      };
    },
  );
  const readableEnvironmentIds = selectedStates
    .filter((environment) => environment.state === "readable")
    .map((environment) => environment.environmentId);
  const retryEnvironments = () => {
    for (const { environmentId, state } of selectedStates) {
      if (state === "readable" || state === "off") continue;
      if (presentations.get(environmentId)?.connection.phase === "connected") {
        appAtomRegistry.refresh(environmentSession.sessionStateAtom(environmentId));
      } else {
        void reconnect(environmentId);
      }
    }
  };
  const timeZone = new Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  const frame: SpendFrame | null = showingLimits
    ? null
    : {
        view,
        window,
        environmentIds: readableEnvironmentIds,
        selected: selectedStates,
        retryEnvironments,
        timeZone,
        hour12,
      };
  const accountsFrame: AccountsFrame = {
    environmentIds: readableEnvironmentIds,
    selected: selectedStates,
    selectedEnvironmentIds,
    hiddenProviders,
    retryEnvironments,
    refreshing: isRefreshing,
    timeZone,
    hour12,
    now: limitsNow,
  };

  const updatePreferences = (patch: Partial<UsagePagePreferences>) => {
    const nextPreferences = { ...preferences, ...patch };
    setPreferences(nextPreferences);
    saveUsagePagePreferences(nextPreferences);
  };
  const endWindowNow = (days: number) => setWindow(ledgerWindow(days, Date.now()));
  const selectWindow = (days: number) => {
    if (!isUsageWindowDays(days)) return;
    updatePreferences({ windowDays: days });
    endWindowNow(days);
  };
  const selectView = (nextView: UsageView) => {
    if (nextView === "accounts") setLimitsNow(Date.now());
    updatePreferences({ metric: nextView });
    void navigate({ to: "/usage", search: { ...search, view: nextView }, replace: true });
  };
  const refreshLimits = (automatic = false) =>
    // Settled so the timestamp still advances when a refresh throws.
    settlePromise(() =>
      Promise.all(
        Array.from(presentations, ([environmentId, presentation]) => {
          if (selectedEnvironmentIds !== null && !selectedEnvironmentIds.has(environmentId)) return;
          if (presentation.connection.phase === "connected" && presentation.serverConfig !== null) {
            return refreshMachineLimits(
              environmentId,
              () =>
                refreshProviders({
                  environmentId,
                  input: { limitsOnly: true, fresh: !automatic },
                }),
              automatic,
            );
          }
          if (!automatic) refreshAccountReads([environmentId]);
        }),
      ),
    ).then((result) => {
      setLimitsNow(Date.now());
      if (!AsyncResult.isSuccess(result)) throw Cause.squash(result.cause);
    });
  const onUsageKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (
      event.defaultPrevented ||
      event.repeat ||
      event.isComposing ||
      isCommandPaletteOpen() ||
      isModelPickerOpen()
    )
      return;

    const command = resolveUsageShortcut(event, keybindings);
    if (command === null || isLayerOpenAboveAppModal()) return;
    if (command === "usage.open") {
      event.preventDefault();
      event.stopPropagation();
      modalActionsRef.current?.close();
      return;
    }
    const viewOption = METRIC_OPTIONS.find((option) => option.command === command);
    const periodOption = WINDOW_OPTIONS.find((option) => option.command === command);
    if (!viewOption && (!periodOption || showingLimits)) return;

    event.preventDefault();
    event.stopPropagation();
    if (viewOption) selectView(viewOption.value);
    if (periodOption && !showingLimits) selectWindow(periodOption.days);
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- window capture keydown listener for usage view, period, and close shortcuts
  useEffect(() => {
    globalThis.window.addEventListener("keydown", onUsageKeyDown, true);
    return () => globalThis.window.removeEventListener("keydown", onUsageKeyDown, true);
  }, []);

  // Shares the page's own account read, so this asks nothing extra; it shows a refresh of the
  // figures answering, which the button otherwise could not.
  const windowRead = useUsageLedger(
    showingLimits ? [] : readableEnvironmentIds,
    ledgerQuery(window, "account", {}),
  );
  const isBusy = isRefreshing || windowRead.pending;
  const refreshWindow = () => {
    if (!showingLimits) {
      // A window that ends now is a new read; the last figures stay up until it answers.
      endWindowNow(windowDays);
      const fixed = fixedWindowQueries({
        detail: detailRef,
        filter: parseUsageItemRef(search.filter),
        group: search.group ?? "account",
      });
      for (const query of fixed) {
        refreshUsageRead(readableEnvironmentIds, { _tag: "ledger", query });
      }
      retryEnvironments();
      return;
    }
    if (refreshingRef.current) return;
    refreshingRef.current = true;
    setIsRefreshing(true);
    void refreshLimits().finally(() => {
      refreshingRef.current = false;
      setIsRefreshing(false);
    });
  };
  const connectedLimitsEnvironments = environmentIdsKey(
    [...presentations]
      .filter(
        ([environmentId, presentation]) =>
          presentation.connection.phase === "connected" &&
          presentation.serverConfig !== null &&
          (selectedEnvironmentIds === null || selectedEnvironmentIds.has(environmentId)),
      )
      .map(([environmentId]) => environmentId),
  );
  const autoRefreshLimits = useEffectEvent(() => {
    void refreshLimits(true);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refreshes provider limits from the server when the connected environment set changes
  useEffect(() => {
    if (showingLimits && connectedLimitsEnvironments) autoRefreshLimits();
  }, [showingLimits, connectedLimitsEnvironments]);

  const showChatGptSharing =
    !hiddenProviders.has("codex") &&
    [...presentationsWithProviders].some(
      ([id, presentation]) =>
        (selectedEnvironmentIds === null || selectedEnvironmentIds.has(id)) &&
        (presentation.serverConfig?.providers ?? []).some(usesChatGptSharing),
    );

  // Copilot has no entry until someone signs in to it.
  const copilotSignedIn = [...presentationsWithProviders].some(([, presentation]) =>
    (presentation.serverConfig?.providers ?? []).some(
      (provider) => provider.driver === "githubCopilot" && provider.auth.status === "authenticated",
    ),
  );
  const offeredProviders = PROVIDER_ORDER.filter(
    (provider) => provider !== "githubCopilot" || copilotSignedIn,
  );

  const windowOptionLabel = WINDOW_OPTIONS.find((option) => option.days === windowDays)?.label;
  const viewOptionLabel = METRIC_OPTIONS.find((option) => option.value === view)?.label;
  const refreshButton = (
    <Button
      onClick={refreshWindow}
      aria-label={showingLimits ? gt`Refresh limits` : gt`Refresh usage`}
      aria-busy={isBusy}
      disabled={!showingLimits && selectedEnvironments.length === 0}
      size="icon-sm"
      variant="ghost"
    >
      <RefreshIcon size="sm" refreshing={isBusy} />
    </Button>
  );
  const environmentFilter = (
    <UsageEnvironmentFilter
      environments={environments}
      selectedEnvironments={selectedEnvironments}
      selectedEnvironmentIds={selectedEnvironmentIds}
      onSelectionChange={setSelectedEnvironmentIds}
      states={showingLimits ? null : selectedStates}
      onOpenModelPrices={() => setPriceDialog({})}
    />
  );
  const providerFilter = (
    <UsageProviderFilter
      offeredProviders={offeredProviders}
      hiddenProviders={hiddenProviders}
      onChange={(next) => updatePreferences({ hiddenProviders: next })}
    />
  );
  const showingDetail = frame !== null && detailRef !== null;
  const topbarContent = (
    <div className="grid w-full min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 py-2 @4xl/usage-header:flex">
      {showingDetail ? (
        <UsageDetailBreadcrumb frame={frame} itemRef={detailRef} />
      ) : (
        <WorkspaceBreadcrumb ariaLabel={gt`Usage breadcrumb`} className="min-w-0">
          <WorkspaceBreadcrumbItem>
            <h1>
              <T>Usage</T>
            </h1>
          </WorkspaceBreadcrumbItem>
          <WorkspaceBreadcrumbSeparator className="hidden @xl/usage-header:flex" />
          <WorkspaceBreadcrumbItem
            current={!showingLimits}
            className="hidden min-w-10 shrink @xl/usage-header:flex"
          >
            {environmentFilter}
          </WorkspaceBreadcrumbItem>
          {/* Ledger reads have no provider filter, so only the Accounts view offers one. */}
          {showingLimits ? (
            <>
              <WorkspaceBreadcrumbSeparator className="hidden @xl/usage-header:flex" />
              <WorkspaceBreadcrumbItem current className="hidden min-w-10 @xl/usage-header:flex">
                {providerFilter}
              </WorkspaceBreadcrumbItem>
            </>
          ) : null}
        </WorkspaceBreadcrumb>
      )}
      {frame !== null ? (
        <span className="hidden min-w-0 truncate text-xs text-muted-foreground @7xl/usage-header:block">
          {windowRangeLabel(window, timeZone, hour12, locale, gt)}
        </span>
      ) : null}
      <div className="ms-auto hidden shrink-0 items-center justify-end gap-2 @4xl/usage-header:flex">
        {/* Limits are always current, so they have no period. The period sits before the view
            tabs so dropping it never moves them. */}
        {showingLimits ? null : (
          <ToggleGroup
            aria-label={gt`Usage period`}
            variant="segmented"
            value={[String(windowDays)]}
            onValueChange={(next) => {
              const value = next[0];
              if (value) selectWindow(Number(value));
            }}
          >
            {WINDOW_OPTIONS.map((option) => (
              <Toggle key={option.days} value={String(option.days)} title={shortcutTitle(option)}>
                {m(option.label)}
              </Toggle>
            ))}
          </ToggleGroup>
        )}
        <ToggleGroup
          aria-label={gt`Usage view`}
          variant="segmented"
          value={[view]}
          onValueChange={(next) => {
            const value = next[0];
            if (isUsageView(value)) selectView(value);
          }}
        >
          {METRIC_OPTIONS.map((option) => (
            <Toggle key={option.value} value={option.value} title={shortcutTitle(option)}>
              {m(option.label)}
            </Toggle>
          ))}
        </ToggleGroup>
        {refreshButton}
      </div>
      <div className="ms-auto flex shrink-0 items-center justify-end gap-1 @4xl/usage-header:hidden">
        {showingLimits ? null : (
          <Select value={String(windowDays)} onValueChange={(value) => selectWindow(Number(value))}>
            <SelectTrigger
              aria-label={gt`Usage period`}
              size="compact"
              variant="ghost"
              className="w-auto min-w-0"
            >
              <SelectValue>{windowOptionLabel && m(windowOptionLabel)}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              {WINDOW_OPTIONS.map((option) => (
                <SelectItem
                  key={option.days}
                  value={String(option.days)}
                  title={shortcutTitle(option)}
                >
                  {m(option.label)}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        )}
        <Select
          value={view}
          onValueChange={(value) => {
            if (isUsageView(value)) selectView(value);
          }}
        >
          <SelectTrigger
            aria-label={gt`Usage view`}
            size="compact"
            variant="ghost"
            className="w-auto min-w-0"
          >
            <SelectValue>{viewOptionLabel && m(viewOptionLabel)}</SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            {METRIC_OPTIONS.map((option) => (
              <SelectItem key={option.value} value={option.value} title={shortcutTitle(option)}>
                {m(option.label)}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
        {refreshButton}
      </div>
    </div>
  );

  return (
    <AppRouteModal label={gt`Usage`} actionsRef={modalActionsRef}>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <header className="@container/usage-header shrink-0 border-b ps-5 pe-2">
          <div className="flex min-h-12 items-center gap-1">
            {topbarContent}
            <AppRouteModalClose />
          </div>
          {showingDetail ? null : (
            <div className="flex min-w-0 items-center gap-4 pb-3 text-sm font-medium text-foreground @xl/usage-header:hidden">
              {environmentFilter}
              {showingLimits ? providerFilter : null}
            </div>
          )}
        </header>

        <ScrollArea className="min-h-0 flex-1" observeContent>
          <WorkspacePageContainer width="wide">
            {accessPrompts.length > 0 ? (
              <UsageAccessQuestion prompts={accessPrompts} />
            ) : selectedEnvironments.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                {environments.length === 0
                  ? showingLimits
                    ? gt`Connect an environment to see limits.`
                    : gt`Connect an environment to see usage.`
                  : showingLimits
                    ? gt`Select an environment to see limits.`
                    : gt`Select an environment to see usage.`}
              </p>
            ) : frame === null ? (
              <div data-usage-view="accounts" className="flex flex-col gap-6">
                {showChatGptSharing ? (
                  <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                    <span>
                      <T>ChatGPT shared usage</T>
                    </span>
                    <ChatGptUsageButton size="xs" />
                  </div>
                ) : null}
                <UsageAccountsView frame={accountsFrame} />
              </div>
            ) : frame.environmentIds.length === 0 ? (
              <UnreadableEnvironments frame={frame} />
            ) : detailRef !== null ? (
              <UsageDetailView
                frame={frame}
                itemRef={detailRef}
                afterSections={
                  detailRef.groupBy === "account" ? (
                    <UsageAccountSwitches
                      environmentIds={frame.environmentIds}
                      accountKey={AccountKey.make(detailRef.key)}
                      now={frame.window.end}
                      timeZone={frame.timeZone}
                      hour12={frame.hour12}
                    />
                  ) : null
                }
              />
            ) : (
              <UsageSpendView frame={frame} />
            )}
          </WorkspacePageContainer>
        </ScrollArea>
      </div>
      {priceDialog ? (
        <UsagePriceOverrides
          usage={environments}
          initialSelectedEnvironmentIds={selectedEnvironmentIds}
          initialModel={priceDialog.model}
          onOpenChange={(open) => {
            if (!open) setPriceDialog(null);
          }}
        />
      ) : null}
    </AppRouteModal>
  );
}

function ProviderMark({
  provider,
  className,
}: {
  readonly provider: UsageProviderKind;
  readonly className: string;
}) {
  const presentation = PROVIDER_PRESENTATION[provider];
  return (
    <ProviderInstanceIcon
      driverKind={presentation.driverKind}
      displayName={presentation.label}
      iconClassName={className}
    />
  );
}

function UsageEnvironmentFilter({
  environments,
  selectedEnvironments,
  selectedEnvironmentIds,
  onSelectionChange,
  states,
  onOpenModelPrices,
}: {
  readonly environments: readonly EnvironmentUsageStatus[];
  readonly selectedEnvironments: readonly EnvironmentUsageStatus[];
  readonly selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null;
  readonly onSelectionChange: (ids: ReadonlySet<EnvironmentId> | null) => void;
  /** Whether each selected environment can be read; null where the view reports that itself. */
  readonly states: ReadonlyArray<SelectedEnvironment> | null;
  readonly onOpenModelPrices: () => void;
}) {
  const gt = useGT();
  const [menuOpen, setMenuOpen] = useState(false);
  const setEnvironmentPinned = useSetEnvironmentPinned();
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const pinShortcutLabel = shortcutLabelForCommand(keybindings, "thread.pin");
  const orderedEnvironments = useOrderWhileOpen(
    environments,
    (environment) => environment.environmentId,
    menuOpen,
  );
  const unread = (states ?? []).filter((environment) => environment.state !== "readable");
  const hasIssue = unread.some((environment) => environment.state === "unreadable");
  const allSelected = selectedEnvironmentIds === null;
  const label = allSelected
    ? gt`All environments`
    : selectedEnvironments.length === 1
      ? selectedEnvironments[0]!.label
      : gt`${plural(
          { count: selectedEnvironments.length },
          {
            one: part`${{ count: selectedEnvironments.length }} environments`,
            other: part`${{ count: selectedEnvironments.length }} environments`,
          },
        )}`;

  return (
    <Menu open={menuOpen} onOpenChange={setMenuOpen}>
      <MenuTrigger render={<InlineButton />} className="group/usage-environment min-w-0 max-w-full">
        <WorkspaceBreadcrumbText>{label}</WorkspaceBreadcrumbText>
        <span className="flex size-3.5 shrink-0 items-center justify-center text-muted-foreground">
          {hasIssue ? (
            <CircleAlertIcon
              className="size-3.5 text-warning-foreground"
              aria-label={gt`Some environments could not report usage`}
            />
          ) : (
            <ChevronDownIcon
              className="size-3.5 opacity-60 transition-opacity group-hover/usage-environment:opacity-100 group-focus-visible/usage-environment:opacity-100 group-data-popup-open/usage-environment:opacity-100"
              aria-hidden
            />
          )}
        </span>
      </MenuTrigger>
      <MenuPopup
        align="start"
        onKeyDown={(event) =>
          handleHighlightedPinKeyDown(
            event,
            keybindings,
            orderedEnvironments,
            (environment) => environment.environmentId,
            (environment) => setEnvironmentPinned(environment.environmentId, !environment.pinned),
          )
        }
      >
        <MenuCheckboxItem
          checked={allSelected}
          closeOnClick={false}
          onCheckedChange={(checked) => onSelectionChange(checked ? null : new Set())}
        >
          <T>All environments</T>
        </MenuCheckboxItem>
        <MenuSeparator />
        {orderedEnvironments.map((environment, index) => {
          const checked =
            selectedEnvironmentIds === null ||
            selectedEnvironmentIds.has(environment.environmentId);
          const showPinnedBreak = isPinnedSectionBoundary(
            orderedEnvironments,
            index,
            (candidate) => candidate.pinned,
          );
          const problem = unread.find(
            (candidate) => candidate.environmentId === environment.environmentId,
          );
          return (
            <Fragment key={environment.environmentId}>
              {showPinnedBreak ? <MenuSeparator /> : null}
              <MenuCheckboxItem
                data-pin-item-id={environment.environmentId}
                checked={checked}
                closeOnClick={false}
                onCheckedChange={(nextChecked) => {
                  const next = new Set(selectedEnvironments.map((entry) => entry.environmentId));
                  if (nextChecked) next.add(environment.environmentId);
                  else next.delete(environment.environmentId);
                  onSelectionChange(next.size === environments.length ? null : next);
                }}
              >
                <span className="flex min-w-0 items-center gap-2">
                  <span dir="auto" className="min-w-0 flex-1 truncate">
                    {environment.label}
                  </span>
                  {problem === undefined ? null : (
                    <span
                      className={cn(
                        "shrink-0 text-xs text-muted-foreground",
                        problem.state === "unreadable" && "text-destructive",
                      )}
                    >
                      {problem.state === "unreadable" ? gt`Unavailable` : problem.problem}
                    </span>
                  )}
                  <ProjectPinButton
                    name={environment.label}
                    pinned={environment.pinned}
                    shortcutLabel={pinShortcutLabel}
                    onToggle={() =>
                      setEnvironmentPinned(environment.environmentId, !environment.pinned)
                    }
                  />
                </span>
              </MenuCheckboxItem>
            </Fragment>
          );
        })}
        {environments.length === 0 ? (
          <p className="px-2 py-2 text-xs text-muted-foreground">
            <T>No environments connected.</T>
          </p>
        ) : null}
        {hasIssue ? (
          <div className="flex flex-col gap-1 border-t border-border px-2 py-2 text-xs text-muted-foreground">
            {unread
              .filter((environment) => environment.state === "unreadable")
              .map((environment) => (
                <span key={environment.environmentId}>
                  {gt`${{ environment: environment.label }}: ${{ error: environment.problem }}`}
                </span>
              ))}
          </div>
        ) : null}
        <MenuSeparator />
        <MenuItem onClick={onOpenModelPrices}>
          <SlidersHorizontalIcon aria-hidden />
          <T>Model prices</T>
        </MenuItem>
      </MenuPopup>
    </Menu>
  );
}

function UsageProviderFilter({
  offeredProviders,
  hiddenProviders,
  onChange,
}: {
  readonly offeredProviders: readonly UsageProviderKind[];
  readonly hiddenProviders: ReadonlySet<UsageProviderKind>;
  readonly onChange: (hiddenProviders: readonly UsageProviderKind[]) => void;
}) {
  const gt = useGT();
  const visible = offeredProviders.filter((provider) => !hiddenProviders.has(provider));
  const label =
    visible.length === offeredProviders.length
      ? gt`All providers`
      : visible.length === 0
        ? gt`No providers`
        : visible.length === 1
          ? PROVIDER_PRESENTATION[visible[0]!].label
          : gt`${plural(
              { count: visible.length },
              {
                one: part`${{ count: visible.length }} providers`,
                other: part`${{ count: visible.length }} providers`,
              },
            )}`;

  return (
    <Menu>
      <MenuTrigger render={<InlineButton />} className="group/usage-provider min-w-0 max-w-full">
        <span className="min-w-0 truncate">{label}</span>
        <ChevronDownIcon
          className="size-3.5 shrink-0 text-muted-foreground opacity-60 transition-opacity group-hover/usage-provider:opacity-100 group-focus-visible/usage-provider:opacity-100 group-data-popup-open/usage-provider:opacity-100"
          aria-hidden
        />
      </MenuTrigger>
      <MenuPopup align="start">
        <MenuCheckboxItem
          checked={hiddenProviders.size === 0}
          closeOnClick={false}
          onCheckedChange={(checked) => onChange(checked ? [] : PROVIDER_ORDER)}
        >
          <T>All providers</T>
        </MenuCheckboxItem>
        <MenuSeparator />
        {offeredProviders.map((provider) => (
          <MenuCheckboxItem
            key={provider}
            checked={!hiddenProviders.has(provider)}
            closeOnClick={false}
            onCheckedChange={(checked) =>
              onChange(
                PROVIDER_ORDER.filter((entry) =>
                  entry === provider ? !checked : hiddenProviders.has(entry),
                ),
              )
            }
          >
            <span className="flex min-w-0 items-center gap-2">
              <ProviderMark provider={provider} className="size-3.5" />
              <span className="truncate">{PROVIDER_PRESENTATION[provider].label}</span>
            </span>
          </MenuCheckboxItem>
        ))}
      </MenuPopup>
    </Menu>
  );
}
