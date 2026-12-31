import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  classifyPastedSignIn,
  discardOnClose,
  initialAccountSignInStep,
  reduceAccountSignIn,
  type AccountSignInEvent,
  type AccountSignInMode,
  type AccountSignInStep,
} from "@t3tools/client-runtime/state/account-sign-in-flow";
import {
  isAtomCommandInterrupted,
  isAtomCommandOutcomeUnknown,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  AccountKey,
  AccountRegistryError,
  type AccountProvider,
} from "@t3tools/contracts/accounts";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderAuthInteraction } from "@t3tools/contracts/providerSetup";
import { suggestAccountLabelOrdinal } from "@t3tools/shared/accountRegistry";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import * as Schema from "effect/Schema";
import { T, useGT, useMessages, Var } from "gt-react-native";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { FitSheet } from "../../components/ui/FitSheet";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { cn } from "../../lib/cn";
import { tryCopyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { accountEnvironment, useAccountGlance, useEnvironmentLabel } from "../../state/accounts";
import { environmentPresentations } from "../../state/presentation";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { AccountSwatch } from "../usage/AccountGlanceRow";
import { accountLabel, planName } from "../usage/accountGlanceCopy";
import {
  addedPoolName,
  addedText,
  boundaryRefusal,
  boundaryRisk,
  callbackLine,
  chosenLabel,
  connectionDroppedText,
  defaultLabelText,
  finishingLine,
  identityLine,
  mismatchText,
  notAddedText,
  outcomeUnknownText,
  readingBackLine,
  signedInAgainText,
  signInFailedText,
  signInFooter,
  signInTitle,
  startingLine,
} from "./accountSignInCopy";

export type AccountSignInRouteParams =
  | {
      readonly mode: "add";
      readonly provider: AccountProvider;
      readonly environmentId: string;
    }
  | {
      readonly mode: "again";
      readonly environmentId: string;
      readonly instanceId: string;
      readonly accountKey: string;
    };

const isAccountRegistryError = Schema.is(AccountRegistryError);

function signInModeOf(params: AccountSignInRouteParams): AccountSignInMode {
  const environmentId = EnvironmentId.make(params.environmentId);
  return params.mode === "add"
    ? { _tag: "add", provider: params.provider, environmentId }
    : {
        _tag: "again",
        environmentId,
        instanceId: ProviderInstanceId.make(params.instanceId),
        accountKey: AccountKey.make(params.accountKey),
      };
}

function linkLabel(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.host}${parsed.pathname.replace(/\/$/, "")}`;
  } catch {
    return url;
  }
}

/** "settled" until a confirm's reply is lost; then it is read back, never sent again unasked. */
type ConfirmOutcome = "settled" | "unknown" | "checking" | "notAdded";

export function AccountSignInRouteScreen(props: StaticScreenProps<AccountSignInRouteParams>) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const mode = signInModeOf(props.route.params);
  const { environmentId } = mode;
  const machine = useEnvironmentLabel()(environmentId);
  const { pools, fleet } = useAccountGlance();
  const connected =
    useAtomValue(environmentPresentations.connectionPhaseAtom(environmentId)) === "connected";
  const rows = pools.flatMap((pool) => pool.rows);
  const againRow =
    mode._tag === "again" ? (rows.find((row) => row.accountKey === mode.accountKey) ?? null) : null;
  const provider: AccountProvider =
    mode._tag === "add"
      ? mode.provider
      : (fleet.accounts.find((account) => account.key === mode.accountKey)?.provider ??
        (mode.accountKey.startsWith("codex:") ? "codex" : "claudeAgent"));

  const commands = { reportFailure: false, reportDefect: false };
  const prepare = useAtomCommand(accountEnvironment.prepareSignIn, commands);
  const readBack = useAtomCommand(accountEnvironment.readBack, commands);
  const confirm = useAtomCommand(accountEnvironment.confirm, commands);
  const discard = useAtomCommand(accountEnvironment.discardSignIn, commands);
  const recheck = useAtomCommand(accountEnvironment.recheck, commands);
  const resolveMismatch = useAtomCommand(accountEnvironment.resolveMismatch, commands);
  const start = useAtomCommand(serverEnvironment.startProviderAuth, commands);
  const respond = useAtomCommand(serverEnvironment.respondProviderAuth, commands);
  const complete = useAtomCommand(serverEnvironment.completeProviderAuth, commands);
  const cancel = useAtomCommand(serverEnvironment.cancelProviderAuth, commands);

  const [step, setStep] = useState(() => initialAccountSignInStep(mode));
  const current = useRef<AccountSignInStep>(step);
  const [flowId, setFlowId] = useState<string | null>(null);
  const ownFlow = useRef<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [sentCallback, setSentCallback] = useState(false);
  const [pasteInstead, setPasteInstead] = useState(false);
  const [label, setLabel] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [outcome, setOutcome] = useState<ConfirmOutcome>("settled");
  const begun = useRef(false);
  const closed = useRef(false);
  const released = useRef(false);

  const instanceId = "instanceId" in step ? step.instanceId : null;
  const auth = useEnvironmentQuery(
    instanceId === null
      ? null
      : serverEnvironment.providerAuthState({ environmentId, input: { instanceId } }),
  ).data;

  function adoptFlow(flow: string | null) {
    ownFlow.current = flow;
    setFlowId(flow);
  }

  function messageOf(result: AtomCommandResult<unknown, unknown>): string {
    if (isAtomCommandInterrupted(result)) return connectionDroppedText(machine, m);
    if (result._tag === "Success") return signInFailedText(m);
    const error = squashAtomCommandFailure(result);
    return errorDisplayMessage(error, m) ?? signInFailedText(m);
  }

  function registryFailed(result: AtomCommandResult<unknown, unknown>) {
    if (closed.current || result._tag === "Success") return;
    const error = squashAtomCommandFailure(result);
    setFailure(messageOf(result));
    apply({
      _tag: "registryFailed",
      reason: isAccountRegistryError(error) ? error.reason : "probeFailed",
    });
  }

  function apply(event: AccountSignInEvent) {
    const previous = current.current;
    const next = reduceAccountSignIn(mode, previous, event, fleet);
    if (next === previous) return;
    current.current = next;
    setStep(next);
    if (event._tag === "retry") setFailure(null);
    if (next._tag === "preparing") void prepareInstance();
    else if (next._tag === "signingIn") void startFlow(next.instanceId, pasteInstead);
    else if (next._tag === "readingBack") void readCurrent(next.instanceId);
    else if (next._tag === "confirm" && previous._tag !== "confirm") {
      setLabel(null);
      setOutcome("settled");
    }
  }

  async function prepareInstance() {
    const result = await prepare({ environmentId, input: { provider } });
    if (result._tag === "Success") {
      if (closed.current) {
        void discard({ environmentId, input: { instanceId: result.value.instanceId } });
        return;
      }
      apply({ _tag: "prepared", instanceId: result.value.instanceId });
      return;
    }
    registryFailed(result);
  }

  // The phone never shares the machine's localhost, so the CLI's own callback only works pasted.
  async function startFlow(target: ProviderInstanceId, callback: boolean) {
    adoptFlow(null);
    setDraft("");
    setSentCallback(false);
    setNotice(null);
    const result = await start({
      environmentId,
      input: { instanceId: target, callbackMode: callback ? "server" : "client" },
    });
    if (closed.current) {
      if (result._tag === "Success" && result.value.flowId !== null) {
        void cancel({ environmentId, input: { instanceId: target, flowId: result.value.flowId } });
      }
      return;
    }
    if (result._tag === "Success") {
      adoptFlow(result.value.flowId);
      return;
    }
    setFailure(messageOf(result));
    apply({ _tag: "authFailed" });
  }

  async function readCurrent(target: ProviderInstanceId) {
    const result = await readBack({ environmentId, input: { instanceId: target } });
    if (closed.current) return;
    if (result._tag !== "Success") return registryFailed(result);
    if (mode._tag === "again" && result.value.identity.accountKey === mode.accountKey) {
      const checked = await recheck({ environmentId, input: { instanceId: target } });
      if (closed.current) return;
      if (checked._tag !== "Success") return registryFailed(checked);
    }
    apply({ _tag: "readBack", readBack: result.value });
  }

  async function addAccount(boundaryOverride: boolean) {
    if (boundaryOverride) apply({ _tag: "setBoundaryOverride", boundaryOverride: true });
    const confirming = current.current;
    if (confirming._tag !== "confirm" || pending) return;
    if (confirming.readBack.machineVerdict !== "allowed" && !confirming.boundaryOverride) return;
    setPending(true);
    setOutcome("settled");
    const result = await confirm({
      environmentId,
      input: {
        instanceId: confirming.instanceId,
        accountKey: confirming.readBack.identity.accountKey,
        label: chosenLabel(label, confirming.defaults, m),
        icon: confirming.defaults.icon,
        color: confirming.defaults.color,
        poolKey: confirming.defaults.poolKey,
        poolOverride: false,
        boundaryOverride: confirming.boundaryOverride,
      },
    });
    setPending(false);
    if (closed.current) return;
    if (result._tag === "Success") return apply({ _tag: "confirmed", entry: result.value });
    if (isAtomCommandOutcomeUnknown(result)) return setOutcome("unknown");
    registryFailed(result);
  }

  async function recoverConfirm() {
    const confirming = current.current;
    if (confirming._tag !== "confirm") return;
    setOutcome("checking");
    const result = await readBack({
      environmentId,
      input: { instanceId: confirming.instanceId },
    });
    if (closed.current) return;
    if (result._tag !== "Success") {
      if (isAtomCommandOutcomeUnknown(result)) return setOutcome("unknown");
      setOutcome("settled");
      return registryFailed(result);
    }
    const { accountKey } = confirming.readBack.identity;
    const registered = result.value.registered;
    const bound = fleet.accounts.some(
      (account) =>
        account.key === accountKey &&
        account.signIns.some(
          (signIn) =>
            signIn.environmentId === environmentId && signIn.instanceId === confirming.instanceId,
        ),
    );
    if (registered?.key === accountKey && (confirming.readBack.registered === null || bound)) {
      setOutcome("settled");
      apply({ _tag: "confirmed", entry: registered });
      return;
    }
    setOutcome("notAdded");
  }

  async function registerAsNewAccount() {
    const mismatch = current.current;
    if (mismatch._tag !== "mismatch" || pending) return;
    setPending(true);
    const result = await resolveMismatch({
      environmentId,
      input: { instanceId: mismatch.instanceId, resolution: "registerAsNew" },
    });
    setPending(false);
    if (closed.current) return;
    if (result._tag === "Success") apply({ _tag: "confirmed", entry: result.value });
    else registryFailed(result);
  }

  async function send(value: string) {
    const text = value.trim();
    if (instanceId === null || flowId === null || text === "" || pending) return;
    setSentCallback(classifyPastedSignIn(text)._tag === "callback");
    setNotice(null);
    setPending(true);
    const result = await complete({
      environmentId,
      input: { instanceId, flowId, callbackUrl: text },
    });
    setPending(false);
    if (closed.current || result._tag === "Success") return;
    setSentCallback(false);
    setNotice(messageOf(result));
  }

  async function openSignIn(interaction: ProviderAuthInteraction & { readonly url: string }) {
    setNotice(null);
    if (interaction.type === "browser" && interaction.requiresConsent) {
      if (instanceId === null || flowId === null) return;
      const accepted = await respond({
        environmentId,
        input: {
          instanceId,
          flowId,
          interactionId: interaction.id,
          response: { type: "browser", action: "accept" },
        },
      });
      if (accepted._tag !== "Success") return setNotice(messageOf(accepted));
    }
    if (!(await tryOpenExternalUrl(interaction.url, "provider-auth"))) {
      setNotice(gt`Could not open the sign-in page.`);
    }
  }

  async function pasteAddressInstead() {
    const target = current.current;
    if (target._tag !== "signingIn") return;
    const previous = ownFlow.current;
    setPasteInstead(true);
    adoptFlow(null);
    if (previous !== null) {
      await cancel({ environmentId, input: { instanceId: target.instanceId, flowId: previous } });
    }
    if (!closed.current) await startFlow(target.instanceId, true);
  }

  function release() {
    if (released.current) return;
    released.current = true;
    const leaving = current.current;
    const running = ownFlow.current;
    if (leaving._tag === "signingIn" && running !== null) {
      void cancel({ environmentId, input: { instanceId: leaving.instanceId, flowId: running } });
    }
    const pendingInstance = discardOnClose(mode, leaving);
    if (pendingInstance !== null) {
      void discard({ environmentId, input: { instanceId: pendingInstance } });
    }
  }

  function close() {
    closed.current = true;
    release();
    navigation.goBack();
  }

  const begin = useEffectEvent(() => {
    if (begun.current) return;
    begun.current = true;
    const first = current.current;
    if (first._tag === "preparing") void prepareInstance();
    else if (first._tag === "signingIn") void startFlow(first.instanceId, false);
  });
  const leave = useEffectEvent(() => {
    closed.current = true;
    release();
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- starts the sign-in on the machine as the sheet opens, and discards it when the sheet goes away unfinished, such as by a swipe
  useEffect(() => {
    begin();
    return () => leave();
  }, []);

  const followFlow = useEffectEvent((ended: "succeeded" | "failed", message: string | null) => {
    if (current.current._tag !== "signingIn") return;
    if (ended === "succeeded") apply({ _tag: "authSettled" });
    else {
      setFailure(message ?? signInFailedText(m));
      apply({ _tag: "authFailed" });
    }
  });
  const ownPhase = flowId !== null && auth?.flowId === flowId ? auth.phase : null;
  const ownMessage = flowId !== null && auth?.flowId === flowId ? auth.message : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the machine reports the sign-in finishing or failing on its auth state stream
  useEffect(() => {
    if (ownPhase === "succeeded") {
      // oxlint-disable-next-line react/set-state-in-effect -- the machine's sign-in finished or failed, so the sheet moves on to reading the account back or to Try again
      followFlow("succeeded", null);
    } else if (ownPhase === "failed" || ownPhase === "cancelled") {
      followFlow("failed", ownMessage);
    }
  }, [ownPhase, ownMessage]);

  const recover = useEffectEvent(() => {
    void recoverConfirm();
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a confirm whose reply was lost is read back once the machine is connected again, so it is never registered twice
  useEffect(() => {
    if (outcome === "unknown" && connected) recover();
  }, [outcome, connected]);

  const finished = step._tag === "done";
  const title = signInTitle(provider, machine, m);
  const interaction = auth?.flowId === flowId ? (auth?.interaction ?? null) : null;
  const phase = auth?.flowId === flowId ? (auth?.phase ?? null) : null;
  const pasted = classifyPastedSignIn(draft);
  const hasDraft = pasted._tag !== "empty";

  function statusLine(text: string, icon: "clock" | "checkmark.circle" = "clock") {
    return (
      <View accessibilityRole="text" className="flex-row items-center gap-2">
        <SymbolView name={icon} size={16} tintColorClassName="accent-foreground-muted" />
        <Text className="min-w-0 flex-1 text-sm text-foreground/80">{text}</Text>
      </View>
    );
  }

  function alertLine(text: string) {
    return (
      <View className="flex-row items-start gap-2">
        <SymbolView
          name="exclamationmark.triangle"
          size={16}
          tintColorClassName="accent-warning-foreground"
        />
        <Text accessibilityRole="alert" className="min-w-0 flex-1 text-sm text-warning-foreground">
          {text}
        </Text>
      </View>
    );
  }

  function pasteField(openLabel: string | null, browser: ProviderAuthInteraction | null) {
    return (
      <>
        {openLabel !== null && browser !== null && "url" in browser ? (
          <Button
            fullWidth
            icon="globe"
            label={openLabel}
            tone={hasDraft ? "secondary" : "primary"}
            onPress={() => void openSignIn(browser)}
          />
        ) : null}
        <View className="gap-2">
          <Text className="text-sm font-t3-medium text-foreground">
            {gt`Paste the code, or the address the browser ended on`}
          </Text>
          <AppTextInput
            accessibilityLabel={gt`Paste the code, or the address the browser ended on`}
            placeholder={gt`Code or address`}
            autoCapitalize="none"
            autoCorrect={false}
            autoComplete="off"
            spellCheck={false}
            maxLength={16_384}
            editable={!pending}
            value={draft}
            onChangeText={(value) => {
              const pastedAtOnce = value.length - draft.length > 1;
              setDraft(value);
              if (pastedAtOnce && classifyPastedSignIn(value)._tag === "callback") void send(value);
            }}
            onSubmitEditing={() => void send(draft)}
            className="font-mono text-sm"
          />
          {pasted._tag === "callback" ? (
            statusLine(callbackLine(machine, m))
          ) : (
            <Text className="text-sm text-foreground-muted">
              <T>If the page didn't load (localhost:…), copy its address from the address bar.</T>
            </Text>
          )}
        </View>
        <Button
          fullWidth
          label={gt`Continue`}
          tone={hasDraft ? "primary" : "secondary"}
          disabled={!hasDraft}
          loading={pending}
          onPress={() => void send(draft)}
        />
      </>
    );
  }

  function signingInBody() {
    if (phase === "verifying" || phase === "succeeded") {
      return statusLine(sentCallback ? callbackLine(machine, m) : finishingLine(machine, m));
    }
    if (phase === "waiting" && interaction?.type === "deviceCode") {
      return (
        <>
          <Text className="text-base text-foreground">
            <T>
              Enter this code at{" "}
              <Text className="font-t3-medium text-foreground">
                <Var>{linkLabel(interaction.url)}</Var>
              </Text>
              .
            </T>
          </Text>
          <View className="items-center rounded-2xl border border-input-border bg-input px-4 py-4">
            <Text selectable className="font-mono text-3xl font-t3-bold text-foreground">
              {interaction.userCode}
            </Text>
          </View>
          <Button
            fullWidth
            icon="doc.on.doc"
            label={gt`Copy code`}
            onPress={() => {
              void tryCopyTextWithHaptic(interaction.userCode, { target: "sign-in code" }).then(
                (copied) => {
                  if (!copied) setNotice(gt`Could not copy the code.`);
                },
              );
            }}
          />
          <Button
            fullWidth
            tone="primary"
            icon="arrow.up.right"
            label={gt`Open sign-in page`}
            onPress={() => void openSignIn(interaction)}
          />
          {statusLine(gt`Waiting for you to finish in the browser. This closes on its own.`)}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`Paste the address the browser ended on`}
            disabled={pending}
            onPress={() => void pasteAddressInstead()}
            className="min-h-11 flex-row items-center gap-2 active:opacity-70"
          >
            <Text className="min-w-0 flex-1 text-sm text-foreground-muted">
              <T>Browser ended on localhost:1455? Paste the address instead</T>
            </Text>
            <SymbolView name="chevron.right" size={14} tintColorClassName="accent-icon-subtle" />
          </Pressable>
        </>
      );
    }
    if (phase === "waiting" && interaction?.type === "browser") {
      const openLabel = provider === "claudeAgent" ? gt`Open claude.ai` : gt`Open sign-in page`;
      return interaction.acceptsCallback === false ? (
        <Button
          fullWidth
          tone="primary"
          icon="globe"
          label={openLabel}
          onPress={() => void openSignIn(interaction)}
        />
      ) : (
        pasteField(openLabel, interaction)
      );
    }
    return statusLine(startingLine(machine, m));
  }

  function confirmBody() {
    if (step._tag !== "confirm") return null;
    const { readBack: back, defaults } = step;
    const outside = back.machineVerdict === "outsideBoundary";
    const prefilled = defaultLabelText(defaults, m);
    const busy = pending || outcome === "unknown" || outcome === "checking";
    return (
      <>
        <Text className="text-sm text-foreground">
          {identityLine(back.identity, defaults.scope, m)}
        </Text>
        <View className="gap-2">
          <Text className="text-sm font-t3-medium text-foreground">{gt`Label`}</Text>
          <AppTextInput
            accessibilityLabel={gt`Label`}
            maxLength={40}
            editable={!busy}
            value={label ?? prefilled}
            onChangeText={setLabel}
          />
        </View>
        {outcome === "unknown" || outcome === "checking"
          ? statusLine(outcomeUnknownText(machine, m))
          : null}
        {outcome === "notAdded" ? alertLine(notAddedText(machine, m)) : null}
        {outside ? (
          <>
            {alertLine(boundaryRefusal(defaults.scope, machine, m))}
            {step.showOverride ? (
              <>
                <Text className="text-sm text-foreground-muted">
                  {boundaryRisk(defaults.scope, m)}
                </Text>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={gt`Sign in anyway`}
                  accessibilityState={{ disabled: busy, busy: pending }}
                  disabled={busy}
                  onPress={() => void addAccount(true)}
                  className={cn(
                    "min-h-[44px] flex-row items-center justify-center gap-2 rounded-full border border-warning-border bg-warning px-6 active:opacity-70 android:min-h-[48px]",
                    busy && "opacity-45",
                  )}
                >
                  <SymbolView
                    name="exclamationmark.triangle"
                    size={16}
                    tintColorClassName="accent-warning-foreground"
                  />
                  <Text className="font-t3-medium text-warning-foreground">
                    {gt`Sign in anyway`}
                  </Text>
                </Pressable>
              </>
            ) : (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={gt`Sign in anyway…`}
                onPress={() => apply({ _tag: "revealOverride" })}
                className="min-h-11 flex-row items-center gap-2 active:opacity-70"
              >
                <Text className="min-w-0 flex-1 text-sm text-foreground-muted">
                  {gt`Sign in anyway…`}
                </Text>
                <SymbolView
                  name="chevron.right"
                  size={14}
                  tintColorClassName="accent-icon-subtle"
                />
              </Pressable>
            )}
          </>
        ) : null}
        <Button
          fullWidth
          tone="primary"
          label={outcome === "notAdded" ? gt`Try again` : gt`Add account`}
          disabled={outside || busy}
          loading={pending}
          onPress={() => void addAccount(false)}
        />
      </>
    );
  }

  function doneBody() {
    if (step._tag !== "done") return null;
    const { entry } = step;
    let text = signedInAgainText(m);
    if (entry !== null && (mode._tag === "add" || entry.key !== mode.accountKey)) {
      const row = rows.find((candidate) => candidate.accountKey === entry.key);
      const name =
        entry.label ??
        (row
          ? accountLabel(row, m)
          : defaultLabelText(
              {
                label: null,
                scope: entry.scope,
                labelOrdinal: suggestAccountLabelOrdinal(fleet, entry.scope, entry.provider),
              },
              m,
            ));
      text = addedText(
        name,
        planName(entry.provider, entry.plan),
        addedPoolName(entry, pools, m),
        m,
      );
    }
    return (
      <>
        {statusLine(text, "checkmark.circle")}
        <Button fullWidth tone="primary" label={gt`Done`} onPress={close} />
      </>
    );
  }

  return (
    <FitSheet
      avoidsKeyboard
      keyboardShouldPersistTaps="handled"
      header={
        finished ? (
          <SheetHeader title={title} onClose={close} />
        ) : (
          <SheetHeader title={title} onCancel={close} />
        )
      }
      contentContainerClassName="gap-4 px-5 pt-4"
    >
      {againRow !== null ? (
        <View className="flex-row items-center gap-2">
          <AccountSwatch icon={againRow.icon} color={againRow.color} />
          <Text className="shrink text-sm font-t3-medium text-foreground" numberOfLines={1}>
            {accountLabel(againRow, m)}
          </Text>
          {againRow.plan === null ? null : (
            <Text className="shrink text-xs text-foreground-muted" numberOfLines={1}>
              {planName(provider, againRow.plan)}
            </Text>
          )}
        </View>
      ) : null}
      {step._tag === "preparing" ? statusLine(startingLine(machine, m)) : null}
      {step._tag === "signingIn" ? signingInBody() : null}
      {step._tag === "readingBack" ? statusLine(readingBackLine(machine, m)) : null}
      {confirmBody()}
      {step._tag === "mismatch" ? (
        <>
          {alertLine(mismatchText(machine, m))}
          <Button
            fullWidth
            tone="primary"
            label={gt`Use as a new account`}
            loading={pending}
            onPress={() => void registerAsNewAccount()}
          />
          <Button
            fullWidth
            label={gt`Try again`}
            disabled={pending}
            onPress={() => apply({ _tag: "retry" })}
          />
        </>
      ) : null}
      {step._tag === "failed" ? (
        <>
          {alertLine(failure ?? signInFailedText(m))}
          {step.retryable ? (
            <Button
              fullWidth
              tone="primary"
              label={gt`Try again`}
              onPress={() => apply({ _tag: "retry" })}
            />
          ) : null}
        </>
      ) : null}
      {doneBody()}
      {notice !== null ? alertLine(notice) : null}
      {step._tag === "preparing" || step._tag === "signingIn" ? (
        <Text className="text-sm text-foreground-muted">{signInFooter(machine, m)}</Text>
      ) : null}
    </FitSheet>
  );
}
