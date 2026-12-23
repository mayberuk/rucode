import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import type { AccountProvider, EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import { isLoopbackHost } from "@t3tools/shared/preview";
import { T, useGT, useMessages, Var } from "gt-react";
import { CircleCheckIcon, CopyIcon, ExternalLinkIcon, HourglassIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { isWebUrl } from "../../browser/webUrl";
import { writeTextToClipboard } from "../../hooks/useCopyToClipboard";
import { useStableCallback } from "../../hooks/useStableCallback";
import { m } from "../../i18n/messages";
import { ensureLocalApi } from "../../localApi";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { readProviderAuthCallbackMode } from "./providerSignInRouting";

/** A pasted address the CLI's own loopback listener should receive, not a code to type in. */
function isLoopbackCallbackAddress(value: string): boolean {
  if (!URL.canParse(value.trim())) return false;
  const url = new URL(value.trim());
  return (url.protocol === "http:" || url.protocol === "https:") && isLoopbackHost(url.hostname);
}

/** A loopback address that already carries the sign-in's code, so sending it cannot be partial. */
function isCompleteCallbackAddress(value: string): boolean {
  return (
    isLoopbackCallbackAddress(value) &&
    (new URL(value.trim()).searchParams.get("code") ?? "") !== ""
  );
}

/** Only a sign-in whose browser redirects to a loopback http page can end on an address to paste. */
function redirectsToLoopbackHttp(authorizeUrl: string): boolean {
  if (!URL.canParse(authorizeUrl)) return false;
  const redirect = new URL(authorizeUrl).searchParams.get("redirect_uri");
  if (redirect === null || !URL.canParse(redirect)) return false;
  const target = new URL(redirect);
  return target.protocol === "http:" && isLoopbackHost(target.hostname);
}

function linkLabel(url: string, withPath: boolean): string {
  const parsed = new URL(url);
  return withPath ? `${parsed.host}${parsed.pathname.replace(/\/$/, "")}` : parsed.host;
}

/**
 * Drives the CLI's own sign-in on a provider instance. It starts a flow when it mounts on an
 * instance with none running; with `requireFreshFlow` it also replaces a finished one, and only a
 * flow seen running while mounted counts as signed in. With `cancelStartedFlowOnUnmount` an
 * unmount cancels the flow this panel started; any other flow is left running.
 */
export function AccountSignInPanel({
  environmentId,
  environmentLabel,
  instanceId,
  provider,
  homePath,
  requireFreshFlow,
  cancelStartedFlowOnUnmount,
  allowStart = true,
  onSignedIn,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly instanceId: ProviderInstanceId;
  readonly provider: AccountProvider;
  readonly homePath: string | null;
  readonly requireFreshFlow: boolean;
  readonly cancelStartedFlowOnUnmount: boolean;
  readonly allowStart?: boolean;
  readonly onSignedIn: () => void;
}) {
  const gt = useGT();
  const query = useEnvironmentQuery(
    serverEnvironment.providerAuthState({ environmentId, input: { instanceId } }),
    useMessages(),
  );
  const commands = { reportFailure: false, reportDefect: false };
  const start = useAtomCommand(serverEnvironment.startProviderAuth, commands);
  const complete = useAtomCommand(serverEnvironment.completeProviderAuth, commands);
  const cancel = useAtomCommand(serverEnvironment.cancelProviderAuth, commands);
  const [draft, setDraft] = useState("");
  const [sentCallback, setSentCallback] = useState<string | null>(null);
  const [opened, setOpened] = useState(false);
  const [pasteInstead, setPasteInstead] = useState(false);
  const [sawFlow, setSawFlow] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [startError, setStartError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const autoStarted = useRef(false);
  const mounted = useRef(false);
  const ownFlowId = useRef<string | null>(null);
  const startedFlowId = useRef<string | null>(null);
  const reservedTab = useRef<{ readonly tab: Window | null } | null>(null);
  const signedIn = useStableCallback(onSignedIn);
  const canStart = useStableCallback(() => mounted.current && allowStart);

  const auth = query.data;
  const phase = auth?.phase ?? null;
  const active = phase === "starting" || phase === "waiting" || phase === "verifying";
  const interaction = auth?.interaction ?? null;
  const browserUrl = interaction?.type === "browser" ? interaction.url : null;
  const flowId = auth?.flowId ?? null;

  async function run<A>(command: () => Promise<AtomCommandResult<A, unknown>>) {
    setPending(true);
    setError(null);
    const result = await command();
    setPending(false);
    if (result._tag === "Success") return result.value;
    if (!isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      setError(thrownErrorMessage(failure, m) ?? gt`Provider sign-in failed. Try again.`);
    }
    return null;
  }

  function adoptStartedFlow(flow: string | null) {
    ownFlowId.current = flow;
    startedFlowId.current = flow;
    if (!mounted.current && flow !== null && cancelStartedFlowOnUnmount) {
      startedFlowId.current = null;
      void cancel({ environmentId, input: { instanceId, flowId: flow } });
    }
  }

  function begin(callbackMode: "server" | "client", viaPasteSwitch = false) {
    setPasteInstead(viaPasteSwitch);
    setSawFlow(false);
    setDraft("");
    setSentCallback(null);
    setOpened(false);
    setStartError(null);
    return run(() =>
      start({ environmentId, input: { instanceId, callbackMode } }).then((result) => {
        if (result._tag === "Success") adoptStartedFlow(result.value.flowId);
        return result;
      }),
    );
  }

  const autoStart = useStableCallback(() => {
    autoStarted.current = true;
    void start({
      environmentId,
      input: { instanceId, callbackMode: readProviderAuthCallbackMode(environmentId) },
    }).then((result) => {
      if (result._tag === "Success") adoptStartedFlow(result.value.flowId);
      else if (!isAtomCommandInterrupted(result))
        setStartError(
          thrownErrorMessage(squashAtomCommandFailure(result), m) ??
            gt`Provider sign-in failed. Try again.`,
        );
    });
  });

  const cancelStartedFlow = useStableCallback(() => {
    const started = startedFlowId.current;
    if (!cancelStartedFlowOnUnmount || started === null) return;
    // The subscription may not show a flow that was just started yet, so only a visibly ended one is skipped.
    if (flowId === started && !active) return;
    startedFlowId.current = null;
    void cancel({ environmentId, input: { instanceId, flowId: started } });
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancels the sign-in this panel started when it unmounts, such as when Sign in again is closed mid-flow
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      // StrictMode's simulated unmount remounts synchronously; only a real unmount stays unmounted here.
      queueMicrotask(() => {
        if (!mounted.current) cancelStartedFlow();
      });
    };
  }, [cancelStartedFlow]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reports a sign-in flow the machine finished, which arrives on its auth state stream
  useEffect(() => {
    if (phase === null) return;
    if (active && flowId !== null && ownFlowId.current === null) {
      ownFlowId.current = flowId;
      autoStarted.current = true;
    }
    if (phase === "succeeded" && (!requireFreshFlow || flowId === ownFlowId.current)) signedIn();
  }, [phase, flowId, active, requireFreshFlow, signedIn]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- starts the machine's CLI sign-in once its auth state has loaded without a flow to show
  useEffect(() => {
    if (!allowStart || phase === null || autoStarted.current || active) return;
    if (phase === "idle" || requireFreshFlow) autoStart();
  }, [allowStart, phase, active, requireFreshFlow, autoStart]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- sends the tab reserved at the click to the sign-in link once the restarted flow publishes it
  useEffect(() => {
    const reserved = reservedTab.current;
    if (reserved === null || browserUrl === null || !isWebUrl(browserUrl)) return;
    reservedTab.current = null;
    if (reserved.tab) reserved.tab.location.href = browserUrl;
    else
      void ensureLocalApi()
        .shell.openExternal(browserUrl)
        .catch(() => undefined);
  }, [browserUrl]);

  async function openLink(url: string) {
    if (!isWebUrl(url)) {
      setError(gt`This sign-in link is not a web address, so it was not opened.`);
      return;
    }
    const result = await ensureLocalApi()
      .shell.openExternal(url)
      .then(
        () => true,
        () => false,
      );
    if (result) setOpened(true);
    else setError(gt`Could not open the sign-in page. Copy the link and open it in your browser.`);
  }

  function copy(value: string) {
    void writeTextToClipboard(value).catch(() => setError(gt`Could not copy to the clipboard.`));
  }

  async function send(value: string) {
    const trimmed = value.trim();
    if (!flowId || trimmed.length === 0) return;
    const callback = isLoopbackCallbackAddress(trimmed);
    if (callback) setSentCallback(trimmed);
    const done = await run(() =>
      complete({ environmentId, input: { instanceId, flowId, callbackUrl: trimmed } }),
    );
    if (done === null) setSentCallback(null);
    else if (!callback) setDraft("");
  }

  async function pasteAddressInstead() {
    const tab = window.desktopBridge ? null : window.open("", "_blank");
    if (tab) tab.opener = null;
    reservedTab.current = { tab };
    const cancelled =
      flowId && active
        ? await run(() => cancel({ environmentId, input: { instanceId, flowId } }))
        : undefined;
    if (cancelled === null || !canStart()) {
      reservedTab.current = null;
      tab?.close();
      return;
    }
    ownFlowId.current = null;
    startedFlowId.current = null;
    if ((await begin("server", true)) === null) {
      reservedTab.current = null;
      tab?.close();
    }
  }

  if (active && !sawFlow) setSawFlow(true);
  else if (!active && phase !== null && phase !== "idle" && sawFlow) setSawFlow(false);

  const finishing = sentCallback !== null && phase === "waiting" && error === null;
  const flowLost = sawFlow && phase === "idle" && !pending;
  const failed =
    startError !== null || phase === "failed" || (phase === "cancelled" && !pending) || flowLost;
  const pasteField =
    browserUrl !== null && interaction?.type === "browser" && interaction.acceptsCallback === true;
  const acceptsAddress =
    provider !== "claudeAgent" || (browserUrl !== null && redirectsToLoopbackHttp(browserUrl));

  if (query.error && !auth) {
    return (
      <div className="grid gap-2">
        <p role="alert" className="text-sm text-destructive">
          {query.error}
        </p>
        {allowStart ? (
          <Button size="sm" variant="outline" className="w-fit" onClick={query.refresh}>
            <T>Try again</T>
          </Button>
        ) : null}
      </div>
    );
  }

  return (
    <div className="grid gap-4">
      {!failed && (phase === null || phase === "starting" || phase === "idle") ? (
        <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
          <HourglassIcon aria-hidden className="size-3.5 shrink-0" />
          <T>
            Starting sign-in on <Var>{environmentLabel}</Var>…
          </T>
        </p>
      ) : null}

      {phase === "succeeded" ? (
        <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
          <CircleCheckIcon aria-hidden className="size-3.5 shrink-0" />
          <T>
            Signed in on <Var>{environmentLabel}</Var>
          </T>
        </p>
      ) : null}

      {failed ? (
        <div className="grid gap-2">
          <p role="alert" className="text-sm text-destructive [overflow-wrap:anywhere]">
            {startError ?? auth?.message ?? gt`The sign-in did not finish.`}
          </p>
          {allowStart ? (
            <Button
              size="sm"
              variant="outline"
              className="w-fit"
              disabled={pending}
              onClick={() => void begin(readProviderAuthCallbackMode(environmentId))}
            >
              <T>Try again</T>
            </Button>
          ) : null}
        </div>
      ) : null}

      {phase === "verifying" ? (
        <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
          <HourglassIcon aria-hidden className="size-3.5 shrink-0" />
          {sentCallback !== null ? (
            <T>
              Callback link · finishing sign-in on <Var>{environmentLabel}</Var>
            </T>
          ) : (
            <T>
              Finishing sign-in on <Var>{environmentLabel}</Var>…
            </T>
          )}
        </p>
      ) : null}

      {phase === "waiting" && interaction?.type === "deviceCode" ? (
        <div className="grid gap-2">
          <p className="text-sm text-muted-foreground">
            <T>
              Enter code{" "}
              <code className="select-all font-mono text-foreground">
                <Var>{interaction.userCode}</Var>
              </code>{" "}
              in your browser.
            </T>
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" variant="outline" onClick={() => void openLink(interaction.url)}>
              <ExternalLinkIcon aria-hidden />
              <T>
                Open <Var>{linkLabel(interaction.url, true)}</Var>
              </T>
            </Button>
            <Button
              size="icon-sm"
              variant="ghost-muted"
              aria-label={gt`Copy code`}
              onClick={() => copy(interaction.userCode)}
            >
              <CopyIcon />
            </Button>
          </div>
          {opened ? (
            <p className="flex items-center gap-2 text-xs text-muted-foreground">
              <HourglassIcon aria-hidden className="size-3.5 shrink-0" />
              <T>Waiting for you to finish in the browser</T>
            </p>
          ) : null}
          {allowStart ? (
            <Button
              size="xs"
              variant="ghost-muted"
              className="w-fit"
              disabled={pending}
              onClick={() => void pasteAddressInstead()}
            >
              <T>Browser ended on localhost:1455? Paste the address instead</T>
            </Button>
          ) : null}
        </div>
      ) : null}

      {phase === "waiting" && browserUrl !== null ? (
        <div className="grid gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" variant="outline" onClick={() => void openLink(browserUrl)}>
              <ExternalLinkIcon aria-hidden />
              <T>
                Open <Var>{linkLabel(browserUrl, false)}</Var>
              </T>
            </Button>
            <Button
              size="icon-sm"
              variant="ghost-muted"
              aria-label={gt`Copy sign-in link`}
              onClick={() => copy(browserUrl)}
            >
              <CopyIcon />
            </Button>
          </div>
          {allowStart && provider === "claudeAgent" && !acceptsAddress && !pasteInstead ? (
            <Button
              size="xs"
              variant="ghost-muted"
              className="w-fit"
              disabled={pending}
              onClick={() => void pasteAddressInstead()}
            >
              <T>Browser ended on localhost? Paste the address instead</T>
            </Button>
          ) : null}
          {pasteField ? (
            <form
              className="grid gap-2 text-sm leading-normal"
              onSubmit={(event) => {
                event.preventDefault();
                void send(draft);
              }}
            >
              <label className="grid gap-1">
                {provider === "claudeAgent" && !pasteInstead
                  ? acceptsAddress
                    ? gt`Paste the code, or the address the browser ended on`
                    : gt`Paste the code`
                  : gt`Address the browser ended on`}
                <Input
                  size="sm"
                  type="text"
                  autoComplete="off"
                  spellCheck={false}
                  value={draft}
                  disabled={pending || finishing}
                  maxLength={16_384}
                  onChange={(event) => {
                    const value = event.target.value;
                    // Typing adds one character at a time and must never send a partial address.
                    const insertedAtOnce = value.length - draft.length > 1;
                    setDraft(value);
                    if (insertedAtOnce && acceptsAddress && isCompleteCallbackAddress(value))
                      void send(value);
                  }}
                />
              </label>
              {finishing ? (
                <p role="status" className="flex items-center gap-2 text-xs text-muted-foreground">
                  <HourglassIcon aria-hidden className="size-3.5 shrink-0" />
                  <T>
                    Callback link · finishing sign-in on <Var>{environmentLabel}</Var>
                  </T>
                </p>
              ) : (
                <>
                  {acceptsAddress ? (
                    <p className="text-xs text-muted-foreground">
                      <T>
                        If the page didn't load (localhost:…), copy its address from the address
                        bar.
                      </T>
                    </p>
                  ) : null}
                  {draft.trim() ? (
                    <Button
                      type="submit"
                      size="sm"
                      variant="outline"
                      className="w-fit"
                      disabled={pending}
                    >
                      <T>Continue</T>
                    </Button>
                  ) : null}
                </>
              )}
            </form>
          ) : null}
        </div>
      ) : null}

      {error ? (
        <p role="alert" className="text-xs text-destructive [overflow-wrap:anywhere]">
          {error}
        </p>
      ) : null}

      <div className="grid gap-1 border-t border-border/50 pt-4 text-xs text-muted-foreground">
        {homePath ? (
          <p>
            <T>
              New folder on <Var>{environmentLabel}</Var>:{" "}
              <code className="font-mono text-foreground [overflow-wrap:anywhere]">
                <Var>{homePath}</Var>
              </code>
            </T>
          </p>
        ) : null}
        <p>
          <T>
            RuCode runs the unmodified CLI sign-in on <Var>{environmentLabel}</Var>. RuCode never
            sees your password.
          </T>
        </p>
      </div>
    </div>
  );
}
