import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { isAtomCommandOutcomeUnknown } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { CoordinatorSnapshot } from "@t3tools/contracts/coordinator";
import { useNavigate } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import { useRef, useState } from "react";

import { cn } from "~/lib/utils";
import { overseeThread, releaseThread } from "../../rpc/coordinator";
import { formatEnvironmentQueryError } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { LeftBar } from "../chief/LeftBar";
import { Button } from "../ui/button";
import { ReconnectingGate } from "./CoordinatorCallCard";
import { driverStop, type Driver } from "./coordinatorDesk.logic";
import { useCoordinatorReadOnly } from "./coordinatorReadOnly";
import type { SettledFeed } from "./coordinatorView.logic";
import { DriverPlan, useDriverAmounts } from "./DriverPlan";

export const RELEASE_UNCONFIRMED_AFTER_MS = 10_000;

type ReleaseState =
  | { readonly kind: "idle" }
  | { readonly kind: "pending" }
  | { readonly kind: "failed"; readonly detail: string }
  | { readonly kind: "unconfirmed"; readonly seenSnapshotAt: string | null };

/** Releases or takes back a thread, and settles a lost or late reply from the next snapshot. */
export function useThreadMove(
  command: typeof releaseThread | typeof overseeThread,
  environmentId: EnvironmentId,
  threadId: ThreadId,
  snapshotAt: string,
  onDone: () => void,
) {
  const m = useMessages();
  const move = useAtomCommand(command, { reportFailure: false });
  const [state, setState] = useState<ReleaseState>({ kind: "idle" });
  const attempt = useRef(0);

  // A reply that never came is settled by the first snapshot after the wait ran out.
  if (state.kind === "unconfirmed" && state.seenSnapshotAt === null) {
    setState({ kind: "unconfirmed", seenSnapshotAt: snapshotAt });
  } else if (state.kind === "unconfirmed" && state.seenSnapshotAt !== snapshotAt) {
    setState({ kind: "idle" });
  }

  const run = () => {
    attempt.current += 1;
    const current = attempt.current;
    setState({ kind: "pending" });
    const timer = setTimeout(() => {
      if (attempt.current === current) setState({ kind: "unconfirmed", seenSnapshotAt: null });
    }, RELEASE_UNCONFIRMED_AFTER_MS);
    void move({ environmentId, input: { threadId } }).then((result) => {
      clearTimeout(timer);
      if (attempt.current !== current) return;
      if (result._tag === "Success") {
        setState({ kind: "idle" });
        onDone();
      } else if (isAtomCommandOutcomeUnknown(result)) {
        setState({ kind: "unconfirmed", seenSnapshotAt: null });
      } else {
        setState({ kind: "failed", detail: formatEnvironmentQueryError(result.cause, m) });
      }
    });
  };

  return { state, run } as const;
}

export function CoordinatorThreadRow({
  driver,
  environmentId,
  feed,
  now,
  runState,
  onReleased,
}: {
  driver: Driver;
  environmentId: EnvironmentId;
  feed: SettledFeed;
  now: Date;
  runState: CoordinatorSnapshot["runState"];
  onReleased: () => void;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const say = useDriverAmounts();
  const [open, setOpen] = useState(false);
  const readOnly = useCoordinatorReadOnly();
  const lost = feed.kind === "lost";
  const release = useThreadMove(
    releaseThread,
    environmentId,
    driver.threadId,
    feed.snapshot.generatedAt,
    onReleased,
  );
  const { budget } = driver;

  // Time leads, unless only the money is over or only the money is planned.
  const overUsd = (budget?.cost?.over ?? 0) > 0 && (budget?.time?.over ?? 0) === 0;
  const lead = overUsd ? budget!.cost : (budget?.time ?? budget?.cost ?? null);
  const sayLead = lead !== null && lead === budget?.cost ? say.dollars : say.time;
  const of = lead === null ? "" : gt`of ${{ amount: sayLead(lead.planned) }}`;
  const over =
    lead !== null && lead.over > 0 ? gt`${{ amount: sayLead(lead.over) }} over` : undefined;
  const ran = driver.ranMinutes === null ? "" : say.time(driver.ranMinutes);

  const stop = driverStop(driver, runState, now.toISOString());
  const part = stop?.step ? gt`part ${stop.step.part} of ${stop.step.parts}` : null;
  let state: string | null = null;
  if (stop?.finishing) {
    state = part === null ? gt`Stopping after this step` : gt`Stopping after ${{ part }}`;
  } else if (stop) {
    state = part === null ? gt`Stopped` : gt`Stopped on ${{ part }}`;
  } else if (driver.remote) {
    state = driver.remote.environmentLabel;
  }

  return (
    <div
      data-thread-row={driver.threadId}
      data-finishing={stop?.finishing ? "" : undefined}
      className={cn("min-w-0 rounded-lg", open && "bg-black/[0.02] pb-2 dark:bg-white/[0.035]")}
    >
      <LeftBar
        label={driver.name}
        left={lead === null ? null : lead.left * 100}
        mark={lead === null ? null : budget!.workLeft * 100}
        value={lead === null ? ran : of}
        {...(over === undefined ? {} : { over, note: of })}
        {...(driver.troubled ? { trouble: true } : {})}
        onPress={() => setOpen(!open)}
        expanded={open}
      />
      {state === null ? null : (
        <p data-driver-state="" className="truncate px-2.5 pb-1 text-xs text-muted-foreground">
          {state}
        </p>
      )}
      {release.state.kind === "failed" ? (
        <p role="alert" className="px-2.5 pb-1.5 text-xs text-error-foreground">
          {gt`Couldn't move it to your chats: ${{ detail: release.state.detail }}`}
        </p>
      ) : release.state.kind === "unconfirmed" ? (
        <div className="flex items-center gap-2 px-2.5 pb-1.5 text-xs text-warning-foreground">
          <span>{gt({ context: "a request whose result never arrived" })`Not confirmed`}</span>
          <Button size="micro" variant="outline" disabled={lost || readOnly} onClick={release.run}>
            {gt`Retry`}
          </Button>
        </div>
      ) : null}
      {open ? (
        <div className="flex flex-col gap-1 px-0.5 pt-1">
          <DriverPlan driver={driver} feed={feed} now={now} />
          <div className="flex flex-wrap gap-0.5 px-0.5">
            <Button
              size="xs"
              variant="ghost"
              onClick={() =>
                void navigate({
                  to: "/$environmentId/$threadId",
                  params: buildThreadRouteParams(
                    scopeThreadRef(driver.environmentId, driver.threadId),
                  ),
                })
              }
            >
              {gt`Open chat`}
            </Button>
            {driver.record === null ? null : (
              <ReconnectingGate lost={lost}>
                <Button
                  size="xs"
                  variant="ghost-muted"
                  disabled={lost || readOnly || release.state.kind === "pending"}
                  onClick={release.run}
                >
                  {gt`Move to my chats`}
                </Button>
              </ReconnectingGate>
            )}
          </div>
        </div>
      ) : null}
    </div>
  );
}
