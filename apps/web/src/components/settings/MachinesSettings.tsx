import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  ANOTHER_ADDRESS,
  linkRequestFailureMessage,
  offersLinkedEnvironments,
} from "@t3tools/client-runtime/link-request";
import { ENVIRONMENT_MACHINE_KIND_LABELS } from "@t3tools/client-runtime/environment-identity";
import { executeAtomQuery } from "@t3tools/client-runtime/state/runtime";
import {
  AuthAccessReadScope,
  AuthAccessWriteScope,
  type AuthMcpClientAccess,
} from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  ExecutionEnvironmentPlatformOs,
  SameMachineServer,
} from "@t3tools/contracts/environment";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import { Link } from "@tanstack/react-router";
import * as Result from "effect/Result";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { CheckIcon, ChevronDownIcon, EyeOffIcon, LinkIcon, ServerIcon } from "lucide-react";
import { msg, part, plural, T, useGT, useMessages } from "gt-react";
import { useContext, useRef, useState } from "react";

import { environmentIdsKey } from "~/state/environmentAtomList";
import { useEnvironment, useEnvironments } from "~/state/environments";
import { peerLinkEnvironment } from "~/state/peerLinks";
import { authEnvironment } from "~/state/auth";
import { mintPeerPairingCredentialOn } from "~/state/peerPairingCode";
import { localEnvironmentIdAtom } from "~/state/primaryEnvironment";
import { linkSameMachine, sameMachineAtom, sameMachineListAtom } from "~/state/sameMachine";
import { useEnvironmentsWithScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import { useCoordinatorFeed } from "../coordinator/useCoordinator";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { LinkEnvironmentDialog } from "./LinkedEnvironmentsSettings";
import {
  discoveredServer,
  environmentPort,
  linkStatus,
  machinesSettingsModel,
  type DiscoveredLink,
  type MachineEnvironment,
} from "./machinesSettings.logic";
import { SettingsSection } from "./settingsLayout";

const OS_LABELS = {
  darwin: msg("macOS"),
  linux: msg("Linux"),
  windows: msg("Windows"),
  unknown: null,
} satisfies Record<ExecutionEnvironmentPlatformOs, string | null>;

const LINK_ACCESS: AuthMcpClientAccess = "approval-required";

function LinkDiscoveredLogin({
  link,
  canMintOnTarget,
}: {
  readonly link: DiscoveredLink;
  readonly canMintOnTarget: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const registry = useContext(RegistryContext);
  const { sourceId, target, reverse } = link;
  const targetId = target.environmentId;
  const canLink = useAtomValue(peerLinkEnvironment.link.permissionAtom(sourceId));
  const canLinkBack = useAtomValue(peerLinkEnvironment.link.permissionAtom(targetId));
  const canLinkBoth = canMintOnTarget && canLinkBack;
  const sourceLogin = useEnvironment(sourceId)?.serverConfig?.host?.login ?? null;
  const revokePairingLink = useAtomCommand(authEnvironment.revokePairingLink, {
    reportFailure: false,
  });
  const [open, setOpen] = useState(false);
  const [manualTarget, setManualTarget] = useState<SameMachineServer | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inFlight = useRef(false);
  const status = linkStatus(link);
  const dialogTarget =
    manualTarget?.environmentId === sourceId ? (reverse ?? manualTarget) : target;
  const dialogEnvironmentId = dialogTarget.environmentId === sourceId ? targetId : sourceId;
  const useDialog = !canLinkBoth || (manualTarget !== null && !dialogTarget.linked);
  const canStart = useDialog
    ? dialogEnvironmentId === sourceId
      ? canLink
      : canLinkBack
    : target.linked || canLink;

  const linkBoth = async (back: SameMachineServer) => {
    const missing = [
      { from: sourceId, to: target },
      { from: targetId, to: back },
    ].filter(({ to }) => !to.linked);
    const minted: Array<{
      from: EnvironmentId;
      to: SameMachineServer;
      id: string;
      credential: string;
    }> = [];
    const revoke = async (grants: typeof minted) => {
      for (const grant of grants) {
        await revokePairingLink({ environmentId: grant.to.environmentId, input: { id: grant.id } });
      }
    };
    for (const { from, to } of missing) {
      const result = await mintPeerPairingCredentialOn(to.environmentId, LINK_ACCESS);
      if (Result.isFailure(result)) {
        await revoke(minted);
        setManualTarget(to);
        return linkRequestFailureMessage(result.failure, m);
      }
      const { id, credential } = result.success;
      minted.push({ from, to, id, credential });
    }
    const failures = await Promise.all(
      minted.map(({ from, to, credential }) =>
        linkSameMachine(registry, {
          environmentId: from,
          input: {
            url: to.origin,
            expectedEnvironmentId: to.environmentId,
            expectedLabel: to.label,
            ...(to.login === null ? {} : { expectedLogin: to.login }),
            pairingCode: credential,
            access: LINK_ACCESS,
          },
        }),
      ),
    );
    await revoke(minted.filter((_, index) => failures[index] !== null));
    return failures.filter((failure) => failure !== null).join(" · ") || null;
  };

  const start = async () => {
    if (inFlight.current || !canStart) return;
    setError(null);
    if (useDialog) {
      setOpen(true);
      return;
    }
    inFlight.current = true;
    setBusy(true);
    let back = reverse;
    if (back === undefined) {
      const answer = await executeAtomQuery(registry, sameMachineAtom(targetId), {
        refresh: true,
        reportFailure: false,
        reportDefect: false,
      });
      if (AsyncResult.isSuccess(answer)) {
        back = discoveredServer(answer.value, sourceId, sourceLogin);
      }
    }
    if (back === undefined) {
      setError(gt`Couldn't find the return address on this machine.`);
    } else {
      setError(await linkBoth(back));
    }
    inFlight.current = false;
    setBusy(false);
  };

  const complete = status === "both" || (status === "forward" && !canLinkBoth);

  return (
    <div className="ms-auto flex min-w-0 flex-wrap items-center justify-end gap-x-2 gap-y-1">
      {error === null ? (
        <span
          className="inline-flex items-center gap-1 text-xs text-muted-foreground"
          role="status"
        >
          {status !== "found" && <CheckIcon className="size-3.5" aria-hidden />}
          {status === "both" ? (
            <T>Linked both ways</T>
          ) : status === "forward" ? (
            <T>Linked</T>
          ) : (
            <T>Found on this machine</T>
          )}
        </span>
      ) : (
        <span role="alert" className="min-w-0 break-words text-xs text-destructive">
          {error}
        </span>
      )}
      {(!complete || error !== null) && (
        <Button size="compact" disabled={!canStart || busy} onClick={() => void start()}>
          <LinkIcon aria-hidden />
          {busy
            ? gt`Linking…`
            : error !== null
              ? gt`Retry`
              : gt({ context: "verb, links an environment" })`Link`}
        </Button>
      )}
      {open && (
        <LinkEnvironmentDialog
          environmentId={dialogEnvironmentId}
          open
          onOpenChange={setOpen}
          prefill={{
            choice: ANOTHER_ADDRESS,
            address: dialogTarget.origin,
            expected: { environmentId: dialogTarget.environmentId, label: dialogTarget.label },
            sameMachine: { login: dialogTarget.login, onFailure: setError },
          }}
        />
      )}
    </div>
  );
}

function MachineLoginRow({
  login,
  currentId,
  connected,
  canMintOnTarget,
}: {
  readonly login: MachineEnvironment & { readonly link: DiscoveredLink | undefined };
  readonly currentId: EnvironmentId | null;
  readonly connected: boolean;
  readonly canMintOnTarget: boolean;
}) {
  const feed = useCoordinatorFeed(connected ? login.environmentId : null);
  const coordinator =
    feed.kind === "live" || feed.kind === "lost" ? feed.snapshot.profile?.name : undefined;
  const port = environmentPort(login.link?.target.origin ?? login.origin);
  return (
    <li className="flex min-h-10 flex-wrap items-center gap-x-3 gap-y-1 border-t border-border/50 py-1.5 ps-8 pe-4 sm:ps-11">
      <ServerIcon className="size-3.5 shrink-0 text-icon-muted" aria-hidden />
      <span className="min-w-0 break-words text-sm">
        {login.link
          ? (login.link.target.login ?? login.link.target.label)
          : (login.login ?? login.label)}
      </span>
      {(coordinator !== undefined || port !== null) && (
        <span className="text-xs text-muted-foreground tabular-nums">
          {[coordinator, port === null ? null : `:${port}`].filter(Boolean).join(" · ")}
        </span>
      )}
      {login.environmentId === currentId && (
        <span className="ms-auto inline-flex items-center gap-1.5 text-xs text-muted-foreground">
          <span className="size-1.5 rounded-full bg-success" aria-hidden />
          <T>You're here</T>
        </span>
      )}
      {login.link && (
        <LinkDiscoveredLogin
          key={login.link.sourceId}
          link={login.link}
          canMintOnTarget={canMintOnTarget}
        />
      )}
    </li>
  );
}

export function MachinesSettings() {
  const gt = useGT();
  const m = useMessages();
  const registry = useContext(RegistryContext);
  const currentId = useAtomValue(localEnvironmentIdAtom);
  const { environments } = useEnvironments();
  const connected = environments.filter((entry) => entry.connection.phase === "connected");
  const connectedIds = new Set(connected.map(({ environmentId }) => environmentId));
  const readable = useEnvironmentsWithScope(connected, AuthAccessReadScope);
  const writable = useEnvironmentsWithScope(connected, AuthAccessWriteScope);
  const hosts = connected.filter(
    ({ environmentId, serverConfig }) =>
      serverConfig?.environment.devServer !== true &&
      // Servers that predate discovery do not report their machine.
      serverConfig?.environment.host !== undefined &&
      offersLinkedEnvironments(serverConfig) &&
      readable.has(environmentId),
  );
  const results = useAtomValue(
    sameMachineListAtom(environmentIdsKey(hosts.map(({ environmentId }) => environmentId))),
  );
  const discovery = new Map(
    hosts.flatMap(({ environmentId }, index) => {
      const result = results[index];
      return result?._tag === "Success" ? [[environmentId, result.value] as const] : [];
    }),
  );
  const failedIds = hosts.flatMap(({ environmentId }, index) =>
    results[index]?._tag === "Failure" && !results[index].waiting ? [environmentId] : [],
  );
  const loading = results.some(
    (result) => result._tag === "Initial" || (result._tag === "Failure" && result.waiting),
  );
  const linksOff = connected.some(
    ({ serverConfig }) =>
      serverConfig?.environment.devServer !== true &&
      serverConfig?.environment.capabilities.peerLinks === true &&
      !offersLinkedEnvironments(serverConfig),
  );
  const { machines, devServers } = machinesSettingsModel(
    environments.map(({ environmentId, label, displayUrl, serverConfig }) => ({
      environmentId,
      label,
      machineKey: serverConfig?.environment.host?.machineKey ?? null,
      machineLabel: serverConfig?.environment.host?.machineLabel ?? null,
      login: serverConfig?.host?.login ?? null,
      origin: displayUrl ?? serverConfig?.directEndpoints?.[0]?.httpBaseUrl ?? null,
      platform: serverConfig?.environment.platform ?? null,
      devServer: serverConfig?.environment.devServer === true,
    })),
    discovery,
    currentId,
  );
  const devCount = devServers.length;

  return (
    <SettingsSection title={gt`Machines`}>
      {machines.map(({ machineKey, machineLabel, platform, thisMachine, logins }) => {
        const kind = resolveEnvironmentMachineKind(
          platform === null ? null : { environment: { platform } },
        );
        const os = platform === null ? null : OS_LABELS[platform.os];
        return (
          <section key={machineKey ?? logins[0]?.environmentId} aria-label={machineLabel}>
            <div className="flex min-h-11 flex-wrap items-center gap-x-3 gap-y-1 px-4 py-1.5">
              <EnvironmentMachineIcon
                kind={kind}
                className="size-4 shrink-0 text-icon-muted"
                aria-hidden
              />
              <h3 className="min-w-0 break-words text-sm font-medium">{machineLabel}</h3>
              <span className="text-xs text-muted-foreground">
                {[os === null ? null : m(os), m(ENVIRONMENT_MACHINE_KIND_LABELS[kind])]
                  .filter(Boolean)
                  .join(" · ")}
              </span>
              {thisMachine && (
                <span className="ms-auto text-xs text-muted-foreground">
                  <T>This machine</T>
                </span>
              )}
            </div>
            <ul>
              {logins.map((login) => (
                <MachineLoginRow
                  key={login.environmentId}
                  login={login}
                  currentId={currentId}
                  connected={connectedIds.has(login.environmentId)}
                  canMintOnTarget={writable.has(login.environmentId)}
                />
              ))}
            </ul>
          </section>
        );
      })}
      {loading && (
        <div
          role="status"
          aria-label={gt`Looking for other logins`}
          className="flex min-h-10 items-center gap-3 px-4"
        >
          <span className="size-3.5 rounded-sm bg-muted-foreground/15" aria-hidden />
          <span className="h-3 w-24 rounded-sm bg-muted-foreground/15" aria-hidden />
          <span className="h-3 w-16 rounded-sm bg-muted-foreground/15" aria-hidden />
        </div>
      )}
      {failedIds.length > 0 && (
        <div className="flex min-h-10 flex-wrap items-center gap-2 px-4 py-1.5">
          <span role="alert" className="text-xs text-muted-foreground">
            <T>Couldn't look for other logins</T>
          </span>
          <Button
            size="compact"
            variant="ghost"
            onClick={() => {
              for (const id of failedIds) registry.refresh(sameMachineAtom(id));
            }}
          >
            <T>Retry</T>
          </Button>
        </div>
      )}
      {linksOff && (
        <div className="flex min-h-10 flex-wrap items-center gap-2 px-4 py-1.5 text-xs text-muted-foreground">
          <span>
            <T>Linked environments off</T>
          </span>
          <Link to="/settings/connections" className="underline underline-offset-2">
            <T>Connections</T>
          </Link>
        </div>
      )}
      {devCount > 0 && (
        <Collapsible>
          <div className="flex items-center px-4 py-1">
            <CollapsibleTrigger render={<Button variant="ghost-muted" size="compact" />}>
              <EyeOffIcon aria-hidden />
              {gt`${plural(
                { count: devCount },
                {
                  one: part`${{ count: devCount }} temporary dev server`,
                  other: part`${{ count: devCount }} temporary dev servers`,
                },
              )}`}
              <ChevronDownIcon aria-hidden />
            </CollapsibleTrigger>
          </div>
          <CollapsiblePanel animate={false}>
            <ul className="space-y-1 px-4 pb-2 ps-11 text-xs text-muted-foreground">
              {devServers.map((entry) => {
                const port = environmentPort(entry.origin);
                return (
                  <li key={entry.environmentId}>{port === null ? entry.label : `:${port}`}</li>
                );
              })}
            </ul>
          </CollapsiblePanel>
        </Collapsible>
      )}
    </SettingsSection>
  );
}
