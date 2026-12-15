import { part, plural, useGT, useMessages } from "gt-react";
import { InfoIcon } from "lucide-react";

import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  GROUP_KIND_LABELS,
  GROUP_KIND_TOOLTIPS,
  MEMORY_PART_LABELS,
  badgeInitials,
  coreCells,
  formatGb,
  lineTones,
  memoryParts,
  platformName,
  type MachineDetail,
  type MachineNumbers,
  type MemoryPartKind,
} from "./machineLine.logic";
import type { Tone } from "../coordinator/coordinatorView.logic";

export const TONE_TEXT_CLASS: Record<Tone, string> = {
  normal: "text-foreground",
  warning: "text-warning-foreground",
  critical: "text-destructive-foreground",
};

const CORES_PER_ROW = 16;

const MEMORY_PART_FILL: Record<MemoryPartKind, string> = {
  agents: "bg-foreground/70",
  other: "bg-foreground/30",
  used: "bg-foreground/60",
  free: "bg-foreground/8",
};

export function SidebarMachineCard({
  name,
  numbers,
  detail,
}: {
  readonly name: string;
  readonly numbers: MachineNumbers;
  readonly detail: MachineDetail;
}) {
  const gt = useGT();
  const m = useMessages();
  const tones = lineTones(numbers);
  const cells = coreCells(detail.perCore);
  const parts = memoryParts({
    totalBytes: numbers.totalBytes,
    usedBytes: numbers.usedBytes,
    agentsBytes: detail.agentsBytes,
  });
  const gb = (bytes: number) => gt`${{ gb: formatGb(bytes) }} GB`;
  const threads = (count: number) =>
    gt`${plural(
      { count },
      {
        one: part`${{ count }} thread`,
        other: part`${{ count }} threads`,
      },
    )}`;
  const specs = [
    detail.platform === null ? null : platformName(detail.platform),
    threads(numbers.threads),
    gb(numbers.totalBytes),
  ].filter((spec) => spec !== null);
  const groups = detail.groups;

  return (
    <div className="flex w-78 flex-col gap-3 p-3 text-xs" data-machine-card="">
      <div className="flex min-w-0 flex-col gap-0.5">
        <span className="truncate text-sm font-medium text-foreground">{name}</span>
        <span className="text-muted-foreground tabular-nums">{specs.join(" · ")}</span>
      </div>

      {cells.length > 0 ? (
        <section className="flex flex-col gap-1.5" data-machine-card-cores="">
          <div className="flex items-baseline justify-between gap-2">
            <span className="font-medium text-foreground">{gt`Cores`}</span>
            <span className={`tabular-nums ${TONE_TEXT_CLASS[tones.busy]}`}>
              {gt`${{ busy: numbers.busy ?? 0 }} of ${{ total: numbers.threads }} busy`}
            </span>
          </div>
          <div
            className="grid gap-0.5"
            style={{
              gridTemplateColumns: `repeat(${Math.min(CORES_PER_ROW, cells.length)}, minmax(0, 1fr))`,
            }}
          >
            {cells.map((cell, index) => (
              // oxlint-disable-next-line react/no-array-index-key -- cores have no id; their order is the identity
              <Tooltip key={index}>
                <TooltipTrigger
                  render={
                    <div
                      data-core-cell=""
                      data-hot={cell.hot ? "" : undefined}
                      className={`aspect-square rounded-xs ${cell.hot ? "bg-warning-foreground" : "bg-foreground"}`}
                      style={{ opacity: cell.opacity }}
                    />
                  }
                />
                <TooltipPopup>{`${cell.percent}%`}</TooltipPopup>
              </Tooltip>
            ))}
          </div>
        </section>
      ) : null}

      <section className="flex flex-col gap-1.5" data-machine-card-memory="">
        <div className="flex items-baseline justify-between gap-2">
          <span className="font-medium text-foreground">{gt`Memory`}</span>
          <span className={`tabular-nums ${TONE_TEXT_CLASS[tones.memory]}`}>
            {gt`${{ used: formatGb(numbers.usedBytes) }} of ${{ total: gb(numbers.totalBytes) }}`}
          </span>
        </div>
        <div className="flex h-2 w-full gap-px overflow-hidden rounded-full bg-foreground/8">
          {parts
            .filter((memoryPart) => memoryPart.kind !== "free")
            .map((memoryPart) => (
              <div
                key={memoryPart.kind}
                className={MEMORY_PART_FILL[memoryPart.kind]}
                style={{ width: `${memoryPart.fraction * 100}%` }}
              />
            ))}
        </div>
        <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-muted-foreground tabular-nums">
          {parts.map((memoryPart) => (
            <span key={memoryPart.kind} className="inline-flex items-center gap-1">
              <span
                aria-hidden
                className={`size-1.5 rounded-full ${MEMORY_PART_FILL[memoryPart.kind]}`}
              />
              {m(MEMORY_PART_LABELS[memoryPart.kind])}
              <span className="text-foreground">{gb(memoryPart.bytes)}</span>
            </span>
          ))}
        </div>
      </section>

      {groups !== null && groups.rows.length > 0 ? (
        <section className="flex flex-col gap-1.5" data-machine-card-groups="">
          <Tooltip>
            <TooltipTrigger
              render={
                <span
                  tabIndex={0}
                  className="inline-flex w-fit items-center gap-1 font-medium text-foreground"
                />
              }
            >
              {m(GROUP_KIND_LABELS[groups.kind])}
              <InfoIcon aria-hidden className="size-3 text-icon-muted" />
            </TooltipTrigger>
            <TooltipPopup>{m(GROUP_KIND_TOOLTIPS[groups.kind])}</TooltipPopup>
          </Tooltip>
          <ul className="flex flex-col gap-1">
            {groups.rows.map((row) => (
              <li
                key={row.label}
                data-group-row=""
                className="grid grid-cols-[1.5rem_minmax(0,1fr)_auto_3.5rem] items-center gap-2"
              >
                <span
                  aria-hidden
                  className="grid size-6 place-items-center rounded-md bg-muted text-3xs font-medium text-muted-foreground"
                >
                  {badgeInitials(row.label)}
                </span>
                <span className="truncate text-foreground">{row.label}</span>
                <span className="text-muted-foreground tabular-nums">
                  {row.threads === 0 ? gt`idle` : threads(row.threads)}
                </span>
                <span className="text-end text-muted-foreground tabular-nums">
                  {row.memoryBytes === null ? "" : gb(row.memoryBytes)}
                </span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}
