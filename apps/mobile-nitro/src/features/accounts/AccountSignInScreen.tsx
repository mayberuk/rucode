import { RegistryContext, useAtomValue } from "@effect/atom-react";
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
  runAtomCommand,
  squashAtomCommandFailure,
  type AtomCommand,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { AccountRegistryError, type AccountProvider } from "@t3tools/contracts/accounts";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderAuthInteraction, ProviderAuthState } from "@t3tools/contracts/providerSetup";
import type { AccountFleet } from "@t3tools/shared/accountRegistry";
import { T3UIKit } from "app-t3uikit";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { type ReactNode, useEffect, useSyncExternalStore } from "react";
import { renderRoot, Text, TextInput, View, ViewController } from "nitro-ui-renderer";

import { m, useMessages } from "../../i18n/messages.ts";
import { t3Platform } from "../../platform/native.ts";
import { accountEnvironment, useAccountGlance } from "../../state/accounts.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { Button } from "../../ui/Button.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { copyText } from "../../ui/uikit.ts";
import {
  boundaryRefusal,
  boundaryRisk,
  callbackLine,
  chosenLabel,
  connectionDroppedText,
  defaultLabelText,
  doneLine,
  finishingLine,
  identityLine,
  mismatchText,
  notAddedText,
  outcomeUnknownText,
  signInFailedText,
  signInFooter,
  signInTitle,
  signInView,
} from "./accountSignInCopy.ts";

/** "settled" until a confirm's reply is lost; then it is read back, never sent again unasked. */
type ConfirmOutcome = "settled" | "unknown" | "checking" | "notAdded";

interface Snapshot {
  readonly step: AccountSignInStep;
  readonly flowId: string | null;
  readonly failure: string | null;
  readonly notice: string | null;
  readonly draft: string;
  readonly sentCallback: boolean;
  readonly label: string | null;
  readonly pending: boolean;
  readonly outcome: ConfirmOutcome;
}

interface SignInTarget {
  readonly mode: AccountSignInMode;
  readonly provider: AccountProvider;
  readonly machine: string;
  readonly fleet: AccountFleet;
  /** Which account is signing in again, shown above the steps. */
  readonly identity?: ReactNode;
}

const isAccountRegistryError = Schema.is(AccountRegistryError);

const run = <W, A, E>(command: AtomCommand<W, A, E>, value: W) =>
  runAtomCommand(appAtomRegistry, command, value, { reportFailure: false, reportDefect: false });

/** One sheet's sign-in. It lives outside React so closing the native sheet can end it. */
function createSession({ mode, provider, machine, fleet: openedFleet }: SignInTarget) {
  const { environmentId } = mode;
  const listeners = new Set<() => void>();
  let fleet = openedFleet;
  let closed = false;
  let pasteInstead = false;
  let snapshot: Snapshot = {
    step: initialAccountSignInStep(mode),
    flowId: null,
    failure: null,
    notice: null,
    draft: "",
    sentCallback: false,
    label: null,
    pending: false,
    outcome: "settled",
  };

  function set(patch: Partial<Snapshot>) {
    snapshot = { ...snapshot, ...patch };
    for (const listener of listeners) listener();
  }

  const instanceOf = (step: AccountSignInStep) => ("instanceId" in step ? step.instanceId : null);

  function messageOf(result: AtomCommandResult<unknown, unknown>): string {
    if (isAtomCommandInterrupted(result)) return connectionDroppedText(machine);
    if (result._tag === "Success") return signInFailedText();
    return errorDisplayMessage(squashAtomCommandFailure(result), m) ?? signInFailedText();
  }

  function apply(event: AccountSignInEvent): Promise<void> {
    const previous = snapshot.step;
    const next = reduceAccountSignIn(mode, previous, event, fleet);
    if (next === previous) return Promise.resolve();
    set({
      step: next,
      ...(event._tag === "retry" ? { failure: null } : {}),
      ...(next._tag === "confirm" && previous._tag !== "confirm"
        ? { label: null, outcome: "settled" as const }
        : {}),
    });
    if (next._tag === "preparing") return prepareInstance();
    if (next._tag === "signingIn") return startFlow(next.instanceId, pasteInstead);
    if (next._tag === "readingBack") return readCurrent(next.instanceId);
    return Promise.resolve();
  }

  function registryFailed(result: AtomCommandResult<unknown, unknown>): Promise<void> {
    if (closed || result._tag === "Success") return Promise.resolve();
    const error = squashAtomCommandFailure(result);
    set({ failure: messageOf(result) });
    return apply({
      _tag: "registryFailed",
      reason: isAccountRegistryError(error) ? error.reason : "probeFailed",
    });
  }

  function discard(instanceId: ProviderInstanceId) {
    void run(accountEnvironment.discardSignIn, { environmentId, input: { instanceId } });
  }

  function cancelFlow(instanceId: ProviderInstanceId, flowId: string) {
    return run(serverEnvironment.cancelProviderAuth, {
      environmentId,
      input: { instanceId, flowId },
    });
  }

  async function prepareInstance(): Promise<void> {
    const result = await run(accountEnvironment.prepareSignIn, {
      environmentId,
      input: { provider },
    });
    if (result._tag !== "Success") return registryFailed(result);
    if (closed) return discard(result.value.instanceId);
    return apply({ _tag: "prepared", instanceId: result.value.instanceId });
  }

  // The phone never shares the machine's localhost, so the CLI's own callback only works pasted.
  async function startFlow(instanceId: ProviderInstanceId, callback: boolean): Promise<void> {
    set({ flowId: null, draft: "", sentCallback: false, notice: null });
    const result = await run(serverEnvironment.startProviderAuth, {
      environmentId,
      input: { instanceId, callbackMode: callback ? "server" : "client" },
    });
    if (closed) {
      if (result._tag === "Success" && result.value.flowId !== null) {
        void cancelFlow(instanceId, result.value.flowId);
      }
      return;
    }
    if (result._tag === "Success") return set({ flowId: result.value.flowId });
    set({ failure: messageOf(result) });
    return apply({ _tag: "authFailed" });
  }

  async function readCurrent(instanceId: ProviderInstanceId): Promise<void> {
    const target = { environmentId, input: { instanceId } };
    const result = await run(accountEnvironment.readBack, target);
    if (closed) return;
    if (result._tag !== "Success") return registryFailed(result);
    if (mode._tag === "again" && result.value.identity.accountKey === mode.accountKey) {
      const checked = await run(accountEnvironment.recheck, target);
      if (closed) return;
      if (checked._tag !== "Success") return registryFailed(checked);
    }
    return apply({ _tag: "readBack", readBack: result.value });
  }

  async function send(): Promise<void> {
    const text = snapshot.draft.trim();
    const instanceId = instanceOf(snapshot.step);
    const { flowId, pending } = snapshot;
    if (closed || instanceId === null || flowId === null || text === "" || pending) return;
    set({
      sentCallback: classifyPastedSignIn(text)._tag === "callback",
      notice: null,
      pending: true,
    });
    const result = await run(serverEnvironment.completeProviderAuth, {
      environmentId,
      input: { instanceId, flowId, callbackUrl: text },
    });
    set({ pending: false });
    if (closed || result._tag === "Success") return;
    set({ sentCallback: false, notice: messageOf(result) });
  }

  const started =
    snapshot.step._tag === "signingIn"
      ? startFlow(snapshot.step.instanceId, false)
      : prepareInstance();

  return {
    /** Settles once the opening commands have. */
    started,
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    setFleet: (next: AccountFleet) => {
      fleet = next;
    },
    /** Moves on when this sheet's own flow ends on the machine. */
    followAuth(auth: ProviderAuthState | null): Promise<void> {
      if (closed || snapshot.step._tag !== "signingIn") return Promise.resolve();
      if (snapshot.flowId === null || auth?.flowId !== snapshot.flowId) return Promise.resolve();
      if (auth.phase === "succeeded") return apply({ _tag: "authSettled" });
      if (auth.phase !== "failed" && auth.phase !== "cancelled") return Promise.resolve();
      set({ failure: auth.message ?? signInFailedText() });
      return apply({ _tag: "authFailed" });
    },
    /** A pasted callback address goes at once; anything typed or a code waits for Continue. */
    edit(value: string): Promise<void> {
      const pastedAtOnce = value.length - snapshot.draft.length > 1;
      set({ draft: value });
      return pastedAtOnce && classifyPastedSignIn(value)._tag === "callback"
        ? send()
        : Promise.resolve();
    },
    send,
    setLabel: (label: string) => set({ label }),
    setNotice: (notice: string) => set({ notice }),
    revealOverride: () => void apply({ _tag: "revealOverride" }),
    retry: () => (snapshot.pending ? Promise.resolve() : apply({ _tag: "retry" })),
    async openSignIn(
      interaction: ProviderAuthInteraction & { readonly url: string },
    ): Promise<void> {
      set({ notice: null });
      if (interaction.type === "browser" && interaction.requiresConsent) {
        const instanceId = instanceOf(snapshot.step);
        const { flowId } = snapshot;
        if (instanceId === null || flowId === null) return;
        const accepted = await run(serverEnvironment.respondProviderAuth, {
          environmentId,
          input: {
            instanceId,
            flowId,
            interactionId: interaction.id,
            response: { type: "browser", action: "accept" },
          },
        });
        if (accepted._tag !== "Success") return set({ notice: messageOf(accepted) });
      }
      const opened = await t3Platform()
        .openURL(interaction.url)
        .catch(() => false);
      if (!opened) set({ notice: m(msg("Could not open the sign-in page.")) });
    },
    async pasteAddressInstead(): Promise<void> {
      const { step, flowId } = snapshot;
      if (closed || step._tag !== "signingIn") return;
      pasteInstead = true;
      set({ flowId: null });
      if (flowId !== null) await cancelFlow(step.instanceId, flowId);
      if (!closed) await startFlow(step.instanceId, true);
    },
    async addAccount(boundaryOverride: boolean): Promise<void> {
      if (boundaryOverride) {
        void apply({ _tag: "setBoundaryOverride", boundaryOverride: true });
      }
      const { step, label, pending, outcome } = snapshot;
      if (closed || step._tag !== "confirm" || pending) return;
      if (outcome === "unknown" || outcome === "checking") return;
      if (step.readBack.machineVerdict !== "allowed" && !step.boundaryOverride) return;
      set({ pending: true, outcome: "settled" });
      const result = await run(accountEnvironment.confirm, {
        environmentId,
        input: {
          instanceId: step.instanceId,
          accountKey: step.readBack.identity.accountKey,
          label: chosenLabel(label, step.defaults),
          icon: step.defaults.icon,
          color: step.defaults.color,
          poolKey: step.defaults.poolKey,
          poolOverride: false,
          boundaryOverride: step.boundaryOverride,
        },
      });
      set({ pending: false });
      if (closed) return;
      if (result._tag === "Success") return apply({ _tag: "confirmed", entry: result.value });
      if (isAtomCommandOutcomeUnknown(result)) return set({ outcome: "unknown" });
      return registryFailed(result);
    },
    async recoverConfirm(): Promise<void> {
      const { step } = snapshot;
      if (closed || step._tag !== "confirm") return;
      set({ outcome: "checking" });
      const result = await run(accountEnvironment.readBack, {
        environmentId,
        input: { instanceId: step.instanceId },
      });
      if (closed) return;
      if (result._tag !== "Success") {
        if (isAtomCommandOutcomeUnknown(result)) return set({ outcome: "unknown" });
        set({ outcome: "settled" });
        return registryFailed(result);
      }
      const { accountKey } = step.readBack.identity;
      const registered = result.value.registered;
      const bound = fleet.accounts.some(
        (account) =>
          account.key === accountKey &&
          account.signIns.some(
            (signIn) =>
              signIn.environmentId === environmentId && signIn.instanceId === step.instanceId,
          ),
      );
      if (registered?.key === accountKey && (step.readBack.registered === null || bound)) {
        set({ outcome: "settled" });
        return apply({ _tag: "confirmed", entry: registered });
      }
      set({ outcome: "notAdded" });
    },
    async registerAsNewAccount(): Promise<void> {
      const { step, pending } = snapshot;
      if (closed || step._tag !== "mismatch" || pending) return;
      set({ pending: true });
      const result = await run(accountEnvironment.resolveMismatch, {
        environmentId,
        input: { instanceId: step.instanceId, resolution: "registerAsNew" },
      });
      set({ pending: false });
      if (closed) return;
      if (result._tag !== "Success") return registryFailed(result);
      return apply({ _tag: "confirmed", entry: result.value });
    },
    /** Cancels a running flow and discards an unconfirmed new sign-in, once. */
    release() {
      if (closed) return;
      closed = true;
      const { step, flowId } = snapshot;
      if (step._tag === "signingIn" && flowId !== null) void cancelFlow(step.instanceId, flowId);
      const pendingInstance = discardOnClose(mode, step);
      if (pendingInstance !== null) discard(pendingInstance);
    },
  };
}

interface OpenSheet extends SignInTarget {
  readonly openId: number;
  readonly session: ReturnType<typeof createSession>;
}

const openSheetAtom = Atom.make<OpenSheet | null>(null).pipe(Atom.keepAlive);
const NO_AUTH = Atom.make(AsyncResult.initial<ProviderAuthState, never>());

let sheet: ViewController | undefined;
let native: T3UIKit | undefined;
const uikit = () => (native ??= new T3UIKit());
let openedCount = 0;

export function openAccountSignInSheet(target: SignInTarget) {
  appAtomRegistry.get(openSheetAtom)?.session.release();
  const session = createSession(target);
  const openId = ++openedCount;
  appAtomRegistry.set(openSheetAtom, { ...target, openId, session });
  if (sheet === undefined) {
    sheet = new ViewController();
    renderRoot(
      <RegistryContext.Provider value={appAtomRegistry}>
        <SheetContent />
      </RegistryContext.Provider>,
      sheet,
    );
  }
  uikit().presentSheet(
    sheet,
    signInTitle(target.provider, target.machine),
    "",
    true,
    () => {},
    // Runs for the close button and the swipe alike.
    () => {
      session.release();
      if (appAtomRegistry.get(openSheetAtom)?.openId === openId) {
        appAtomRegistry.set(openSheetAtom, null);
      }
    },
  );
  return session;
}

function SheetContent() {
  const open = useAtomValue(openSheetAtom);
  return open === null ? null : <SignInBody key={open.openId} {...open} />;
}

function SignInBody({ session, mode, provider, machine, identity }: OpenSheet) {
  const theme = useTheme();
  const m = useMessages();
  const snapshot = useSyncExternalStore(session.subscribe, session.getSnapshot);
  const { step, flowId, notice, pending, outcome } = snapshot;
  const { pools, fleet } = useAccountGlance();
  const { environmentId } = mode;
  const connected =
    useAtomValue(environmentPresentations.connectionPhaseAtom(environmentId)) === "connected";
  const instanceId = "instanceId" in step ? step.instanceId : null;
  const authResult = useAtomValue(
    instanceId === null
      ? NO_AUTH
      : serverEnvironment.providerAuthState({ environmentId, input: { instanceId } }),
  );
  const auth = AsyncResult.getOrElse(authResult, () => null);

  // Null until the machine reports this sheet's own flow, so a flow that ends early is still seen.
  const flow = flowId !== null && auth?.flowId === flowId ? auth : null;

  useEffect(() => session.setFleet(fleet), [session, fleet]);
  useEffect(() => void session.followAuth(flow), [session, flow]);
  useEffect(() => {
    if (outcome === "unknown" && connected) void session.recoverConfirm();
  }, [session, outcome, connected]);

  const view = signInView(
    {
      step,
      flow,
      provider,
      machine,
      sentCallback: snapshot.sentCallback,
    },
    m,
  );
  const hasDraft = classifyPastedSignIn(snapshot.draft)._tag !== "empty";

  const paragraph = (key: string, text: string, color = theme.foreground) => (
    <Text key={key} fontSize={15} color={color}>
      {text}
    </Text>
  );
  const iconLine = (key: string, icon: string, text: string, color = theme.foreground) => (
    <View key={key} layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
      <Icon name={icon} size={16} color={color === theme.foreground ? theme.muted : color} />
      <Text fontSize={15} color={color} layout={{ flex: 1 }}>
        {text}
      </Text>
    </View>
  );
  const statusLine = (key: string, text: string, icon = "clock") => iconLine(key, icon, text);
  const alertLine = (key: string, text: string) =>
    iconLine(key, "exclamationmark.triangle", text, theme.warningForeground);
  const linkRow = (key: string, text: string, onPress: () => void) => (
    <Pressable
      key={key}
      onPress={onPress}
      layout={{ flexDirection: "row", alignItems: "center", gap: 8, minHeight: 44 }}
    >
      <Text fontSize={15} color={theme.secondary} layout={{ flex: 1 }}>
        {text}
      </Text>
      <Icon name="chevron.right" size={14} color={theme.tertiary} />
    </Pressable>
  );
  const field = (props: {
    readonly id: string;
    readonly title: string;
    readonly value: string;
    readonly placeholder?: string;
    readonly maxLength?: number;
    readonly editable: boolean;
    readonly onChange: (value: string) => void;
  }) => (
    <View key={props.id} layout={{ gap: 8 }}>
      <Text fontSize={15} fontWeight="medium" color={theme.foreground}>
        {props.title}
      </Text>
      <TextInput
        key={props.id}
        {...(props.placeholder === undefined ? {} : { placeholder: props.placeholder })}
        defaultValue={props.value}
        onTextChanged={(change) => props.onChange(change.text)}
        onBeforeTextChange={(edit) =>
          props.editable && edit.proposedText.length <= (props.maxLength ?? 16_384)
            ? edit.proposedText
            : edit.text
        }
        layout={{ height: 48, paddingLeft: 14, paddingRight: 14, borderWidth: 1 }}
        style={{
          background: theme.inputBackground,
          cornerRadius: 16,
          borderColor: theme.inputBorder,
        }}
      />
    </View>
  );

  function stepBody(): ReactNode[] {
    switch (view._tag) {
      case "status":
        return [statusLine("status", view.line)];
      case "deviceCode": {
        const { interaction } = view;
        return [
          paragraph("enter", m(msg`Enter this code at ${{ url: view.linkLabel }}.`)),
          <View
            key="code"
            layout={{ alignItems: "center", padding: 16, borderWidth: 1 }}
            style={{
              background: theme.inputBackground,
              cornerRadius: 16,
              borderColor: theme.inputBorder,
            }}
          >
            <Text fontSize={30} fontWeight="bold" color={theme.foreground}>
              {interaction.userCode}
            </Text>
          </View>,
          <Button
            key="copy"
            fullWidth
            icon="doc.on.doc"
            label={m(msg("Copy code"))}
            onPress={() => {
              try {
                copyText(interaction.userCode);
              } catch {
                session.setNotice(m(msg("Could not copy the code.")));
              }
            }}
          />,
          <Button
            key="open"
            fullWidth
            tone="primary"
            icon="arrow.up.right"
            label={m(msg("Open sign-in page"))}
            onPress={() => void session.openSignIn(interaction)}
          />,
          statusLine(
            "waiting",
            m(msg("Waiting for you to finish in the browser. This closes on its own.")),
          ),
          linkRow(
            "paste-instead",
            m(msg("Browser ended on localhost:1455? Paste the address instead")),
            () => void session.pasteAddressInstead(),
          ),
        ];
      }
      case "browser": {
        const { interaction } = view;
        const open = (tone: "primary" | "secondary") => (
          <Button
            key="open"
            fullWidth
            tone={tone}
            icon="globe"
            label={view.openLabel}
            onPress={() => void session.openSignIn(interaction)}
          />
        );
        if (!view.paste) return [open("primary")];
        return [
          open(hasDraft ? "secondary" : "primary"),
          field({
            id: `code-${flowId}`,
            title: m(msg("Paste the code, or the address the browser ended on")),
            placeholder: m(msg("Code or address")),
            value: snapshot.draft,
            editable: !pending,
            onChange: (value) => void session.edit(value),
          }),
          classifyPastedSignIn(snapshot.draft)._tag === "callback"
            ? statusLine("callback", callbackLine(machine, m))
            : pending
              ? statusLine("sending", finishingLine(machine, m))
              : paragraph(
                  "hint",
                  m(
                    msg(
                      "If the page didn't load (localhost:…), copy its address from the address bar.",
                    ),
                  ),
                  theme.secondary,
                ),
          <Button
            key="continue"
            fullWidth
            tone={hasDraft ? "primary" : "secondary"}
            label={m(msg("Continue"))}
            disabled={!hasDraft || pending}
            onPress={() => void session.send()}
          />,
        ];
      }
      case "confirm": {
        if (step._tag !== "confirm") return [];
        const { readBack, defaults } = step;
        const outside = readBack.machineVerdict === "outsideBoundary";
        const busy = pending || outcome === "unknown" || outcome === "checking";
        return [
          paragraph("identity", identityLine(readBack.identity, defaults.scope, m)),
          field({
            id: `label-${readBack.identity.accountKey}`,
            title: m(msg("Label")),
            value: snapshot.label ?? defaultLabelText(defaults, m),
            maxLength: 40,
            editable: !busy,
            onChange: session.setLabel,
          }),
          ...(outcome === "unknown" || outcome === "checking"
            ? [statusLine("unknown", outcomeUnknownText(machine, m))]
            : []),
          ...(outcome === "notAdded" ? [alertLine("not-added", notAddedText(machine, m))] : []),
          ...(outside ? [alertLine("boundary", boundaryRefusal(defaults.scope, machine, m))] : []),
          ...(outside && step.showOverride
            ? [
                paragraph("risk", boundaryRisk(defaults.scope, m), theme.secondary),
                <Pressable
                  key="anyway"
                  onPress={() => void session.addAccount(true)}
                  layout={{
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "center",
                    gap: 8,
                    minHeight: 44,
                    borderWidth: 1,
                  }}
                  style={{
                    background: theme.warningBackground,
                    borderColor: theme.warningBorder,
                    cornerRadius: 22,
                    opacity: busy ? 0.45 : 1,
                  }}
                >
                  <Icon name="exclamationmark.triangle" size={16} color={theme.warningForeground} />
                  <Text fontSize={16} fontWeight="medium" color={theme.warningForeground}>
                    {m(msg("Sign in anyway"))}
                  </Text>
                </Pressable>,
              ]
            : []),
          ...(outside && !step.showOverride
            ? [linkRow("reveal", m(msg("Sign in anyway…")), session.revealOverride)]
            : []),
          <Button
            key="add"
            fullWidth
            tone="primary"
            label={outcome === "notAdded" ? m(msg("Try again")) : m(msg("Add account"))}
            disabled={outside || busy}
            onPress={() => void session.addAccount(false)}
          />,
        ];
      }
      case "mismatch":
        return [
          alertLine("mismatch", mismatchText(machine, m)),
          <Button
            key="register"
            fullWidth
            tone="primary"
            label={m(msg("Use as a new account"))}
            disabled={pending}
            onPress={() => void session.registerAsNewAccount()}
          />,
          <Button
            key="retry"
            fullWidth
            label={m(msg("Try again"))}
            disabled={pending}
            onPress={() => void session.retry()}
          />,
        ];
      case "failed":
        return [
          alertLine("failed", snapshot.failure ?? signInFailedText(m)),
          ...(step._tag === "failed" && step.retryable
            ? [
                <Button
                  key="retry"
                  fullWidth
                  tone="primary"
                  label={m(msg("Try again"))}
                  onPress={() => void session.retry()}
                />,
              ]
            : []),
        ];
      case "done":
        if (step._tag !== "done") return [];
        return [
          statusLine(
            "added",
            doneLine({ entry: step.entry, mode, fleet, pools }, m),
            "checkmark.circle",
          ),
          <Button
            key="done"
            fullWidth
            tone="primary"
            label={m(msg("Done"))}
            onPress={() => uikit().dismissSheet()}
          />,
        ];
    }
  }

  return (
    <ScrollPage
      gap={16}
      paddingTop={16}
      paddingBottom={20}
      paddingHorizontal={20}
      background={theme.sheet}
    >
      {identity === undefined ? null : <View key="identity-row">{identity}</View>}
      {stepBody()}
      {notice === null ? null : alertLine("notice", notice)}
      {step._tag === "preparing" || step._tag === "signingIn"
        ? paragraph("footer", signInFooter(machine, m), theme.secondary)
        : null}
    </ScrollPage>
  );
}
