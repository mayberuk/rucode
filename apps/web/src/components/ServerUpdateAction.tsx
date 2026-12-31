import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { useAtomValue } from "@effect/atom-react";
import {
  AuthEnvironmentMaintainScope,
  sessionGrantsScope,
  type AuthSessionState,
} from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  ServerInstallation,
  ServerSelfUpdateCapability,
} from "@t3tools/contracts/environment";
import type { DesktopUpdateChannel } from "@t3tools/contracts/ipc";
import { managedUpdatesDenial } from "@t3tools/client-runtime/contract-labels";
import type * as AsyncResult from "effect/reactivity/AsyncResult";
import { environmentSession } from "~/state/session";
import { refusedUpdateReason, serverUpdateFailureText, splitMoreInfoLink, type ServerUpdateStage, type ServerUpdateState, runningWorkRefusal, serverUpdateStateAtom } from "@t3tools/client-runtime/state/server";
import { isAtomCommandInterrupted, settlePromise, squashAtomCommandFailure, type AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import { CircleArrowUpIcon, XIcon } from "lucide-react";
import { type ComponentProps, useRef, useState } from "react";
import { type M, mSource, msg, T, useGT, useMessages, plural, part } from "gt-react";
import type { MessageResolver } from "../i18n/messages";
import { requestConfirmDialog, requestChoiceDialog } from "~/confirmDialog";
import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { serverEnvironment, updateOutdatedServer } from "~/state/server";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { useAtomCommand } from "~/state/use-atom-command";
import { useServerConfigs } from "~/state/entities";
import { useManagedPolicy } from "~/state/managedPolicy";
import { environmentPresentations } from "~/state/presentation";
import { ManagedControl } from "./ManagedPolicy";
import { manualServerUpdateCommand } from "~/versionSkew";
import { crossesReleaseTrack } from "@t3tools/shared/cliRelease";
import { Button } from "./ui/button";
import { toastManager } from "./ui/toast";
import { SharedTooltipTrigger } from "./ui/shared-tooltip";
import { Link } from "@tanstack/react-router";
import { offersIdleUpdate } from "./sidebar/updateEverything.logic";


const UPDATE_STAGE_LABELS: Record<ServerUpdateStage, string> = {
  downloading: msg("Downloading…"),
  installing: msg("Downloading…"),
  resuming: msg("Restarting…"),
};
const pendingUpdateEnvironmentIds = new Set<EnvironmentId>();

export function serverUpdateStageLabel(
  stage: ServerUpdateStage,
  resolve: MessageResolver = mSource,
): string {
  return resolve(UPDATE_STAGE_LABELS[stage]);
}

/** Why the environment's policy refuses server updates, read outside render. */
function readUpdatesDenial(environmentId: EnvironmentId, m: M): string | undefined {
  return managedUpdatesDenial(
    appAtomRegistry.get(environmentPresentations.serverConfigsAtom).get(environmentId)
      ?.managedPolicy,
    m,
  );
}

/** Hosts refuse a Stable/Nightly crossing outside a track switch, which checks the database first. */
function refusedCrossing(
  target: {
    readonly selfUpdate: ServerSelfUpdateCapability | null;
    readonly targetVersion: string;
    readonly channel?: DesktopUpdateChannel | undefined;
  },
  serverVersion: string | undefined,
): boolean {
  return (
    target.channel === undefined &&
    target.selfUpdate !== null &&
    serverVersion !== undefined &&
    crossesReleaseTrack(serverVersion, target.targetVersion)
  );
}

function CrossTrackNote() {
  return (
    <span className="text-muted-foreground text-xs">
      <T>Switch tracks in About → Update track</T>
    </span>
  );
}

function updateFailureMessage(error: unknown, m: M): string {
  return thrownErrorMessage(error, m) ?? m(msg("Server update failed."));
}

<<<<<<< ours
interface IdleUpdateOffer {
  readonly serverLabel: string;
  /** Absent while the server already waits to install this version. */
  readonly send?: () => Promise<AtomCommandResult<unknown, unknown>>;
}

/**
 * Asks when the host refuses over running work: wait for it to end where the host can, or re-send
 * with `force`.
 */
async function sendConfirmingRunningWork<A>(
  send: (override: { readonly force?: true }) => Promise<AtomCommandResult<A, unknown>>,
  m: M,
  idleUpdate?: IdleUpdateOffer,
): Promise<{
  readonly result: AtomCommandResult<A, unknown>;
  readonly declined: boolean;
  readonly waits?: true;
}> {
  const result = await send({});
  if (result._tag !== "Failure") return { result, declined: false };
  const work = runningWorkRefusal(squashAtomCommandFailure(result));
  if (work === undefined) return { result, declined: false };
  const { workingThreads, runningParts } = work;
  if (idleUpdate !== undefined) {
    const question = [
      m(msg`Update ${{ serverLabel: idleUpdate.serverLabel }}?`),
      m(
        msg`${plural({ workingThreads }, { one: part`${{ workingThreads }} thread is working. Updating now stops it.`, other: part`${{ workingThreads }} threads are working. Updating now stops them.` })}`,
      ),
    ].join("\n");
    const updateNowLabel = m(msg("Update now anyway"));
    if (idleUpdate.send === undefined) {
      const confirmed = await requestConfirmDialog(question, {
        variant: "destructive",
        confirmLabel: updateNowLabel,
      });
      return confirmed === true
        ? { result: await send({ force: true }), declined: false }
        : { result, declined: true };
    }
    const answer = await requestChoiceDialog(question, {
      confirmLabel: m(msg("Update when idle")),
      otherLabel: updateNowLabel,
    });
    if (answer === "other") return { result: await send({ force: true }), declined: false };
    if (answer !== true) return { result, declined: true };
    const waiting = await idleUpdate.send();
    return waiting._tag === "Failure"
      ? { result: AsyncResult.failure(waiting.cause), declined: false }
      : { result, declined: true, waits: true };
  }
  const question = [
    m(msg("Restart while work is running?")),
    ...(workingThreads === 0
      ? []
      : [
          m(
            msg`${plural({ workingThreads }, { one: part`${{ workingThreads }} thread is`, other: part`${{ workingThreads }} threads are` })} working`,
          ),
        ]),
    ...(runningParts === 0
      ? []
      : [
          m(
            msg`${plural({ runningParts }, { one: part`${{ runningParts }} branch is`, other: part`${{ runningParts }} branches are` })} running in dispatch`,
          ),
        ]),
    m(
      msg(
        "Restarting stops them. Threads continue after the restart where they can, and dispatch checks its runs before starting more work.",
      ),
    ),
  ].join("\n");
  // Without a dialog host nobody has agreed, so the refusal stands.
  const confirmed = await requestConfirmDialog(question, {
    variant: "destructive",
    confirmLabel: m(msg("Restart anyway")),
  });
  if (confirmed !== true) {
    return { result, declined: true };
  }
  return { result: await send({ force: true }), declined: false };
||||||| base
=======
/** Renders a server update error, turning a trailing `More info: https://...` into a link. */
export function ServerUpdateErrorText({ message }: { readonly message: string }) {
  const { text, moreInfoUrl } = splitMoreInfoLink(message);
  return (
    <>
      {text}
      {moreInfoUrl ? (
        <>
          {" "}
          <a
            href={moreInfoUrl}
            target="_blank"
            rel="noreferrer"
            className="underline underline-offset-2 hover:text-foreground"
          >
            <T>More info</T>
          </a>
        </>
      ) : null}
    </>
  );
}

function serverUpdateErrorToast(title: string, message: string) {
  const { moreInfoUrl } = splitMoreInfoLink(message);
  return {
    type: "error" as const,
    title,
    description: moreInfoUrl ? <ServerUpdateErrorText message={message} /> : message,
    ...(moreInfoUrl ? { data: { copyText: message } } : {}),
  };
>>>>>>> theirs
}

export interface ServerUpdateTarget {
  readonly environmentId: EnvironmentId;
  readonly serverLabel: string;
  readonly selfUpdate: ServerSelfUpdateCapability | null;
  readonly installation?: ServerInstallation | undefined;
  readonly desktopAppUpdate?: boolean;
  readonly targetVersion: string;
  /** Set only by a track switch; the host's desktop app moves to this track. */
  readonly channel?: DesktopUpdateChannel;
  /** A track switch's checked release migration; the host re-checks its own database. */
  readonly targetDatabaseMigration?: number;
  /** The host already runs its track's newest build and only saves the track. */
  readonly trackOnly?: boolean;
}

type UpdateButtonProps = Pick<ComponentProps<typeof Button>, "variant" | "size" | "className"> & {
  readonly label?: string;
  readonly appearance?: "button" | "icon";
};

export type ServerUpdateOutcome =
  | { readonly status: "updated" | "skipped" | "waiting" | "declined" }
  | { readonly status: "failed"; readonly message: string };

/** A wait is offered once. */
function idleUpdateSupport(target: ServerUpdateTarget): "none" | "offer" | "waiting" {
  const config = appAtomRegistry
    .get(environmentPresentations.serverConfigsAtom)
    .get(target.environmentId);
  if (!offersIdleUpdate(target, config)) return "none";
  const state = appAtomRegistry.get(serverEnvironment.updateStateAtom(target.environmentId));
  return state.status === "waiting" && state.targetVersion === target.targetVersion
    ? "waiting"
    : "offer";
}

/** Toasts its success or failure unless `quiet`; never rejects. */
export function useServerUpdate() {
  const m = useMessages();
  const updateServer = useAtomCommand(serverEnvironment.updateServer, { reportFailure: false });
  const updateWhenIdle = useAtomCommand(serverEnvironment.updateServerWhenIdle, {
    reportFailure: false,
  });
  return async (
    target: ServerUpdateTarget,
    { quiet = false }: { readonly quiet?: boolean } = {},
  ): Promise<ServerUpdateOutcome> => {
    const { environmentId, serverLabel, selfUpdate, targetVersion } = target;
    const denial = readUpdatesDenial(environmentId, m);
    if (denial !== undefined) {
      if (!quiet) {
        toastManager.add({
          type: "error",
          title: m(msg`${{ serverLabel }} not updated`),
          description: denial,
        });
      }
      return { status: "failed", message: denial };
    }
    if (
      !canUpdateServer(appAtomRegistry.get(environmentSession.sessionStateAtom(environmentId))) ||
      pendingUpdateEnvironmentIds.has(environmentId)
    )
      return { status: "skipped" };
    pendingUpdateEnvironmentIds.add(environmentId);
    const idleUpdate = idleUpdateSupport(target);
    const { result, declined, waits } = await sendConfirmingRunningWork(
      (override) =>
        updateServer({
          environmentId,
          input: {
            targetVersion,
            ...(target.channel === undefined ? {} : { channel: target.channel }),
            ...(target.targetDatabaseMigration === undefined
              ? {}
              : { targetDatabaseMigration: target.targetDatabaseMigration }),
            ...override,
          },
          confirmsRunningWork: override.force !== true,
        }),
      m,
      idleUpdate === "none"
        ? undefined
        : {
            serverLabel,
            ...(idleUpdate === "waiting"
              ? {}
              : { send: () => updateWhenIdle({ environmentId, input: { targetVersion } }) }),
          },
    );
    pendingUpdateEnvironmentIds.delete(environmentId);
    if (waits) return { status: "waiting" };
    if (declined) return { status: "declined" };
    if (result._tag === "Failure") {
      if (isAtomCommandInterrupted(result)) return { status: "skipped" };
      const message = updateFailureMessage(squashAtomCommandFailure(result), m);
      if (!quiet) {
        toastManager.add(serverUpdateErrorToast(m(msg`${{ serverLabel }} update failed`), message));
      }
      return { status: "failed", message };
    }
    if (!quiet) {
      toastManager.add({
        type: "success",
        title: m(msg`${{ serverLabel }} updated`),
        description:
          selfUpdate === "desktop-managed"
            ? m(msg`Desktop app relaunched on ${{ version: result.value.targetVersion }}.`)
            : m(msg`Reconnected on t3@${{ version: result.value.targetVersion }}.`),
      });
    }
    return { status: "updated" };
  };
}

export function ServerUpdatesAction({
  targets,
  label,
  variant = "outline",
  size = "xs",
  className,
}: UpdateButtonProps & {
  readonly targets: ReadonlyArray<ServerUpdateTarget>;
}) {
  const gt = useGT();
  const messages = useMessages();
  const update = useServerUpdate();
  const serverConfigs = useServerConfigs();
  const pending = useRef(false);
  const [isPending, setIsPending] = useState(false);
  const eligible = targets.filter(
    (target) =>
      target.selfUpdate !== null &&
      (target.selfUpdate !== "desktop-managed" || target.desktopAppUpdate) &&
      managedUpdatesDenial(serverConfigs.get(target.environmentId)?.managedPolicy, messages) ===
        undefined &&
      refusedUpdateReason(serverConfigs.get(target.environmentId), target.targetVersion) === null &&
      !refusedCrossing(target, serverConfigs.get(target.environmentId)?.environment.serverVersion),
  );
  const handleUpdate = async () => {
    if (pending.current) return;
    pending.current = true;
    setIsPending(true);
    await settlePromise(async () => {
      const available = eligible.filter(
        (target) => !pendingUpdateEnvironmentIds.has(target.environmentId),
      );
      const desktopTargets = available.filter((target) => target.selfUpdate === "desktop-managed");
      if (desktopTargets.length > 0) {
        const confirmed =
          (await requestConfirmDialog(
            gt`Update the RuCode desktop apps on ${{ servers: desktopTargets.map((target) => target.serverLabel).join(", ") }}? They will close and relaunch on those machines.`,
            { initialFocus: "confirm" },
          )) ?? true;
        if (!confirmed) return;
      }
      await Promise.all(available.map((target) => update(target)));
    });
    pending.current = false;
    setIsPending(false);
  };
  return (
    <Button
      size={size}
      variant={variant}
      className={className}
      disabled={isPending || eligible.length === 0}
      onClick={() => void handleUpdate()}
    >
      {label ?? gt`Update all`}
    </Button>
  );
}

export function canUpdateServer(
  result: AsyncResult.AsyncResult<AuthSessionState, unknown>,
): boolean {
  if (result._tag !== "Success" || !result.value.authenticated) return false;
  return sessionGrantsScope(result.value, AuthEnvironmentMaintainScope);
}

export function ServerUpdateProgress({
  environmentId,
  state,
}: {
  readonly environmentId: EnvironmentId;
  readonly state: Extract<ServerUpdateState, { status: "running" | "failed" }>;
}) {
  const gt = useGT();
  const messages = useMessages();
  const canUpdate = useAtomValue(
    environmentSession.sessionStateAtom(environmentId),
    canUpdateServer,
  );
  const cancel = useAtomCommand(serverEnvironment.cancelUpdateWhenIdle);
  if (state.status === "failed") {
    const { text, moreInfoUrl } = splitMoreInfoLink(serverUpdateFailureText(state, messages));
    return (
      <div
        className="mt-1 flex min-w-0 items-center gap-2 text-xs text-destructive-foreground"
        role="alert"
      >
        <span className="size-1.5 shrink-0 rounded-full bg-destructive" aria-hidden="true" />
<<<<<<< ours
        <span className="min-w-0 wrap-break-word">{serverUpdateFailureText(state, messages)}</span>
        {state.heldByServer && canUpdate ? (
          <Button
            size="icon-xs"
            variant="ghost-muted"
            className="shrink-0"
            aria-label={gt`Dismiss update notice`}
            onClick={() => void cancel({ environmentId, input: {} })}
          >
            <XIcon className="size-3.5" />
          </Button>
||||||| base
        <SharedTooltipTrigger
          render={
            <span className="min-w-0 truncate">{serverUpdateFailureText(state, messages)}</span>
          }
          label={serverUpdateFailureText(state, messages)}
        />
=======
        <SharedTooltipTrigger
          render={<span className="min-w-0 truncate">{text}</span>}
          label={text}
        />
        {moreInfoUrl ? (
          <a
            href={moreInfoUrl}
            target="_blank"
            rel="noreferrer"
            className="shrink-0 underline underline-offset-2"
          >
            <T>More info</T>
          </a>
>>>>>>> theirs
        ) : null}
      </div>
    );
  }
  return (
    <div className="mt-1 flex items-center gap-2 text-xs font-medium text-foreground">
      <span className="size-1.5 shrink-0 rounded-full bg-foreground" aria-hidden="true" />
      <span>{serverUpdateStageLabel(state.stage, messages)}</span>
    </div>
  );
}

export type WaitingServerUpdate = Extract<ServerUpdateState, { status: "waiting" }>;

export function waitingUpdateLabel(state: WaitingServerUpdate, m: M): string {
  const count = state.waitingFor.length;
  if (count > 0) {
    return m(
      msg`${plural({ count }, { one: part`Update waiting for ${{ count }} thread`, other: part`Update waiting for ${{ count }} threads` })}`,
    );
  }
  return state.unreadable
    ? m(msg("Update waiting: running work can't be read"))
    : serverUpdateStageLabel("downloading", m);
}

const WAITING_NAMES_SHOWN = 3;

/** What a waiting update waits for, with the ways out of the wait. */
export function ServerUpdateWaiting({
  environmentId,
  serverLabel,
  selfUpdate,
  state,
  onOpenThread,
  onUpdateNow,
}: Pick<ServerUpdateTarget, "environmentId" | "serverLabel" | "selfUpdate"> & {
  readonly state: WaitingServerUpdate;
  readonly onOpenThread?: () => void;
  /** A popover closes itself here: it would cover the question that follows. */
  readonly onUpdateNow?: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const canUpdate = useAtomValue(
    environmentSession.sessionStateAtom(environmentId),
    canUpdateServer,
  );
  const update = useServerUpdate();
  const cancel = useAtomCommand(serverEnvironment.cancelUpdateWhenIdle);
  const hidden = state.waitingFor.length - WAITING_NAMES_SHOWN;
  // Only a person can end these waits, so they are never among the hidden ones.
  const answersFirst = state.waitingFor.toSorted(
    (a, b) => Number(b.needsAnswer === true) - Number(a.needsAnswer === true),
  );
  return (
    <div className="mt-1 min-w-0 space-y-1.5 text-xs">
      <div className="flex items-center gap-2 font-medium text-foreground">
        <span className="size-1.5 shrink-0 rounded-full bg-foreground" aria-hidden="true" />
        <span>{waitingUpdateLabel(state, messages)}</span>
      </div>
      {state.waitingFor.length > 0 ? (
        <ul className="ps-3.5 text-muted-foreground">
          {answersFirst.slice(0, WAITING_NAMES_SHOWN).map((work, index) => (
            <li key={work.threadId ?? `task-${index}`} className="pointer-coarse:leading-9">
              {work.threadId === null ? (
                <div dir="auto" className="truncate">
                  {work.title ?? gt`Scheduled task`}
                </div>
              ) : (
                <Link
                  to="/$environmentId/$threadId"
                  params={{ environmentId, threadId: work.threadId }}
                  onClick={onOpenThread}
                  className="group flex w-fit max-w-full gap-2 rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                >
                  <span dir="auto" className="truncate group-hover:underline">
                    {work.title ?? gt`Untitled thread`}
                  </span>
                  {work.needsAnswer ? (
                    <span className="shrink-0 text-warning-foreground">
                      <T>needs your answer</T>
                    </span>
                  ) : null}
                </Link>
              )}
            </li>
          ))}
          {hidden > 0 ? <li>{gt`+${{ hidden }} more`}</li> : null}
        </ul>
      ) : null}
      <div className="flex gap-1.5 ps-3.5">
        <Button
          size="xs"
          variant="outline"
          disabled={!canUpdate}
          aria-label={gt`Cancel the update of ${{ serverLabel }}`}
          onClick={() => void cancel({ environmentId, input: {} })}
        >
          <T>Cancel</T>
        </Button>
        <Button
          size="xs"
          variant="ghost"
          disabled={!canUpdate}
          aria-label={gt`Update ${{ serverLabel }} now`}
          onClick={() => {
            onUpdateNow?.();
            void update({
              environmentId,
              serverLabel,
              selfUpdate,
              targetVersion: state.targetVersion,
            });
          }}
        >
          <T>Update now</T>
        </Button>
      </div>
    </div>
  );
}

/** client-runtime owns self-updates so unmounting during reconnect preserves operation state. */
export function ServerUpdateAction({
  environmentId,
  serverLabel,
  selfUpdate,
  installation,
  desktopAppUpdate = false,
  targetVersion,
  channel,
  label,
  variant = "outline",
  size = "xs",
  className,
  appearance = "button",
}: ServerUpdateTarget & UpdateButtonProps) {
  const gt = useGT();
  const messages = useMessages();
  const isDesktopAppUpdate = selfUpdate === "desktop-managed";
  const serverConfig = useServerConfigs().get(environmentId);
  const serverVersion = serverConfig?.environment.serverVersion;
  const refusal = refusedUpdateReason(serverConfig, targetVersion);
  const sessionStateAtom = environmentSession.sessionStateAtom(environmentId);
  const canUpdate = useAtomValue(sessionStateAtom, canUpdateServer);
  const updatesDenial = managedUpdatesDenial(useManagedPolicy(environmentId), messages);
  const update = useServerUpdate();
  const updatesInstall =
    installation?.kind === "npm-global" || installation?.kind === "t3-launcher";
  const { copyToClipboard } = useCopyToClipboard<{ command: string }>({
    target: updatesInstall
      ? {
          target: "update command",
          unavailableMessage: msg("Clipboard API is unavailable while copying update command."),
          failureMessage: msg("Failed to copy update command to the clipboard."),
        }
      : {
          target: "relaunch command",
          unavailableMessage: msg("Clipboard API is unavailable while copying relaunch command."),
          failureMessage: msg("Failed to copy relaunch command to the clipboard."),
        },
    onCopy: ({ command }) => {
      toastManager.add({
        type: "success",
        title: updatesInstall ? gt`Update command copied` : gt`Relaunch command copied`,
        description: updatesInstall
          ? gt`Run \`${{ command }}\` on ${{ serverLabel }}, then restart t3 with your usual options.`
          : gt`Stop t3 on ${{ serverLabel }}, then relaunch with \`${{ command }}\` using the same subcommand and options. This does not update an installed t3 command.`,
      });
    },
    onError: (error) => {
      toastManager.add({
        type: "error",
        title: gt`Could not copy update command`,
        description: thrownErrorMessage(error, messages) ?? error.message,
      });
    },
  });

  const handleUpdate = async () => {
    if (
      !canUpdateServer(appAtomRegistry.get(sessionStateAtom)) ||
      pendingUpdateEnvironmentIds.has(environmentId)
    ) {
      return;
    }
    if (isDesktopAppUpdate) {
      const confirmed =
        (await requestConfirmDialog(
          gt`Update the RuCode desktop app that runs the ${{ serverLabel }}? It will close and relaunch on that machine.`,
          { initialFocus: "confirm" },
        )) ?? true;
      if (!confirmed) {
        return;
      }
    }
    if (!canUpdateServer(appAtomRegistry.get(sessionStateAtom))) return;
    await update({
      environmentId,
      serverLabel,
      selfUpdate,
      desktopAppUpdate,
      targetVersion,
    });
  };

  if (updatesDenial !== undefined) {
    return appearance === "icon" ? (
      <ManagedControl reason={updatesDenial}>
        <Button size="icon-xs" variant="ghost-muted" aria-label={updatesDenial} disabled>
          <CircleArrowUpIcon className="size-3.5" />
        </Button>
      </ManagedControl>
    ) : (
      <span className="text-muted-foreground text-xs">{updatesDenial}</span>
    );
  }

  if (refusal !== null) {
    const { text } = splitMoreInfoLink(refusal);
    return appearance === "icon" ? (
      <ManagedControl reason={text}>
        <Button size="icon-xs" variant="ghost-muted" aria-label={text} disabled>
          <CircleArrowUpIcon className="size-3.5" />
        </Button>
      </ManagedControl>
    ) : (
      <span className="text-muted-foreground text-xs">
        <ServerUpdateErrorText message={refusal} />
      </span>
    );
  }

  if (selfUpdate === "desktop-managed" && !desktopAppUpdate) {
    return (
      <span className="text-muted-foreground text-xs">
        <T>Update the desktop app on that machine to update this server.</T>
      </span>
    );
  }

  if (refusedCrossing({ selfUpdate, targetVersion, channel }, serverVersion)) {
    return <CrossTrackNote />;
  }

  const manualCommand =
    selfUpdate === null ? manualServerUpdateCommand(targetVersion, installation) : null;
  const actionLabel =
    manualCommand !== null
      ? updatesInstall
        ? gt`Copy update command`
        : gt`Copy relaunch command`
      : (label ?? gt({ context: "verb, updates the server" })`Update`);
  const onClick =
    manualCommand !== null
      ? () => copyToClipboard(manualCommand, { command: manualCommand })
      : () => void handleUpdate();

  if (appearance === "icon") {
    return (
      <SharedTooltipTrigger
        render={
          <Button
            size="icon-xs"
            variant="ghost-muted"
            className={className}
            aria-label={gt`${{ action: actionLabel }} for ${{ serverLabel }}`}
            disabled={manualCommand === null && !canUpdate}
            onClick={onClick}
          />
        }
        label={actionLabel}
      >
        <CircleArrowUpIcon className="size-3.5" />
      </SharedTooltipTrigger>
    );
  }

  return (
    <Button
      size={size}
      variant={variant}
      className={className}
      disabled={manualCommand === null && !canUpdate}
      onClick={onClick}
    >
      {actionLabel}
    </Button>
  );
}

/** Read the host descriptor's version because the host never delivers server config. */
export function OutdatedServerUpdateAction({
  environmentId,
  serverLabel,
  fromVersion,
  targetVersion,
  switchedOn,
  label,
}: {
  readonly environmentId: EnvironmentId;
  readonly serverLabel: string;
  readonly fromVersion: string | undefined;
  readonly targetVersion: string;
  readonly switchedOn: boolean;
  readonly label?: string;
}) {
  const m = useMessages();
  const gt = useGT();
  const update = useAtomCommand(updateOutdatedServer, { reportFailure: false });
  const handleUpdate = async () => {
    if (pendingUpdateEnvironmentIds.has(environmentId)) return;
    pendingUpdateEnvironmentIds.add(environmentId);
    const { result, declined } = await sendConfirmingRunningWork(async (override) => {
      const sent = await update({
        environmentId,
        input: { targetVersion, ...override },
        ...(fromVersion === undefined ? {} : { fromVersion }),
      });
      // This command records every refusal as failed, but this one is about to be a question.
      if (
        override.force !== true &&
        sent._tag === "Failure" &&
        runningWorkRefusal(squashAtomCommandFailure(sent)) !== undefined
      ) {
        appAtomRegistry.set(serverUpdateStateAtom(environmentId), { status: "idle" });
      }
      return sent;
    }, m);
    pendingUpdateEnvironmentIds.delete(environmentId);
    if (result._tag === "Failure") {
<<<<<<< ours
      if (declined || isAtomCommandInterrupted(result)) return;
      toastManager.add({
        type: "error",
        title: m(msg`${{ serverLabel }} update failed`),
        description: updateFailureMessage(squashAtomCommandFailure(result), m),
      });
||||||| base
      if (isAtomCommandInterrupted(result)) return;
      toastManager.add({
        type: "error",
        title: m(msg`${{ serverLabel }} update failed`),
        description: updateFailureMessage(squashAtomCommandFailure(result), m),
      });
=======
      if (isAtomCommandInterrupted(result)) return;
      toastManager.add(
        serverUpdateErrorToast(
          m(msg`${{ serverLabel }} update failed`),
          updateFailureMessage(squashAtomCommandFailure(result), m),
        ),
      );
>>>>>>> theirs
      return;
    }
    toastManager.add({
      type: "success",
      title: m(msg`${{ serverLabel }} updated`),
      ...(switchedOn
        ? { description: m(msg`Reconnected on t3@${{ version: result.value.targetVersion }}.`) }
        : {}),
    });
  };
  if (fromVersion !== undefined && crossesReleaseTrack(fromVersion, targetVersion)) {
    return <CrossTrackNote />;
  }
  return (
    <Button size="xs" variant="outline" onClick={() => void handleUpdate()}>
      {label ?? gt({ context: "verb, updates the server" })`Update`}
    </Button>
  );
}
