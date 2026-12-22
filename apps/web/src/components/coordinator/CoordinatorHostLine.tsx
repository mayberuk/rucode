import type { HostJob, ModelMix, SourceHealth } from "@t3tools/contracts";
import { useGT, useLocale } from "gt-react";
import { ChevronRightIcon, CompassIcon, ServerIcon } from "lucide-react";

import { formatBytes } from "~/lib/formatBytes";
import { cn } from "~/lib/utils";

import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { loadTone, showFact, type SettledFeed, type Tone } from "./coordinatorView.logic";
import { UnknownSince } from "./UnknownSince";

const GiB = 1024 ** 3;
/** The coordinator's own spend uses the same line as a thread's spend ceiling. */
const COORDINATOR_SPEND_WARNING = 0.85;

const TONE_TEXT: Record<Tone, string> = {
  normal: "text-foreground/80",
  warning: "text-warning-foreground",
  critical: "text-error-foreground",
};

const TONE_FILL: Record<Tone, string> = {
  normal: "bg-muted-foreground",
  warning: "bg-warning",
  critical: "bg-error",
};

const percent = (fraction: number) => Math.round(fraction * 100);

function MiniBar({
  fraction,
  tone,
  className,
}: {
  readonly fraction: number;
  readonly tone: Tone;
  readonly className: string;
}) {
  return (
    <span
      aria-hidden
      className={cn(
        "relative h-1 shrink-0 overflow-hidden rounded-full bg-muted-foreground/25",
        className,
      )}
    >
      <span
        className={cn("absolute inset-y-0 start-0 rounded-full", TONE_FILL[tone])}
        style={{ width: `${Math.min(100, Math.max(0, percent(fraction)))}%` }}
      />
    </span>
  );
}

function HostMeter({
  meter,
  label,
  fraction,
  value,
  tone,
  tooltip,
}: {
  readonly meter: string;
  readonly label: string;
  readonly fraction: number;
  readonly value: string;
  readonly tone: Tone;
  readonly tooltip: string;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        delay={200}
        render={
          <span
            data-host-meter={meter}
            data-tone={tone}
            className="inline-flex items-center gap-1.5 whitespace-nowrap"
          />
        }
      >
        <span className="text-muted-foreground">{label}</span>{" "}
        <MiniBar fraction={fraction} tone={tone} className="w-4.5" />
        <span className={TONE_TEXT[tone]}>{value}</span>
      </TooltipTrigger>
      <TooltipPopup>{tooltip}</TooltipPopup>
    </Tooltip>
  );
}

function CoordinatorSpendValue({ feed, now }: { readonly feed: SettledFeed; readonly now: Date }) {
  const gt = useGT();
  const locale = useLocale();
  const spend = showFact(feed.snapshot.spend, feed, now);
  if (spend.kind === "unknown") return <UnknownSince since={spend.since} source={spend.source} />;
  const dollars = new Intl.NumberFormat(locale, {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: 0,
  });
  const { usd, dailyBudgetUsd } = spend.value;
  const tone: Tone =
    dailyBudgetUsd > 0 && usd / dailyBudgetUsd >= COORDINATOR_SPEND_WARNING ? "warning" : "normal";
  const used = dollars.format(usd);
  const budget = dollars.format(dailyBudgetUsd);
  return (
    <Tooltip>
      <TooltipTrigger
        delay={200}
        render={
          <span
            data-coordinator-spend=""
            data-tone={tone}
            className={cn("whitespace-nowrap", TONE_TEXT[tone])}
          />
        }
      >
        {`${used} / ${budget}`}
      </TooltipTrigger>
      <TooltipPopup>
        {gt`The coordinator spent ${{ used }} of its ${{ budget }} daily budget`}
      </TooltipPopup>
    </Tooltip>
  );
}

function JobShare({ job }: { readonly job: HostJob }) {
  const gt = useGT();
  const parts = [
    job.share.workers === null ? null : gt`${{ count: job.share.workers }} workers`,
    job.share.cpus === null ? null : gt`${{ count: job.share.cpus }} cores`,
    job.share.memoryBytes === null ? null : formatBytes(job.share.memoryBytes),
  ].filter((part) => part !== null);
  return parts.length === 0 ? "–" : parts.join(" · ");
}

function JobsTable({
  jobs,
  source,
}: {
  readonly jobs: ReadonlyArray<HostJob>;
  readonly source: SourceHealth | undefined;
}) {
  const gt = useGT();
  // With no live job source nothing was read, so an empty list says nothing about the machine.
  if (source?.state !== "live") {
    const reason = source?.detail;
    return (
      <p className="px-2.5 py-1 text-xs text-muted-foreground">
        {reason === undefined ? gt`Job list unavailable` : gt`Job list unavailable: ${{ reason }}`}
      </p>
    );
  }
  if (jobs.length === 0) {
    return <p className="px-2.5 py-1 text-xs text-muted-foreground">{gt`No jobs running`}</p>;
  }
  return (
    <table className="w-full border-collapse text-xs tabular-nums">
      <thead>
        <tr className="text-muted-foreground">
          <th className="py-1 text-start font-medium">{gt({ context: "host jobs table" })`Job`}</th>
          <th className="py-1 ps-3 text-end font-medium">
            {gt({ context: "host jobs table, the resources a job was given" })`Share`}
          </th>
          <th className="py-1 ps-3 text-end font-medium">
            {gt({ context: "host jobs table, how much of its share a job uses" })`Using`}
          </th>
        </tr>
      </thead>
      <tbody>
        {jobs.map((job) => (
          <tr key={job.id} data-host-job={job.id} className="border-t border-border">
            <td className="py-1 text-foreground/80">
              <span className="inline-flex items-center gap-1.5">
                {job.requestedByCoordinator ? (
                  <CompassIcon
                    role="img"
                    aria-label={gt`Requested by the coordinator`}
                    className="size-3 shrink-0 text-icon-muted"
                  />
                ) : null}
                <span className="min-w-0">{job.label}</span>
              </span>
            </td>
            <td className="py-1 ps-3 text-end whitespace-nowrap text-foreground/80">
              <JobShare job={job} />
            </td>
            <td className="py-1 ps-3 text-end whitespace-nowrap">
              {job.shareUsed === null ? (
                <span className="text-muted-foreground">–</span>
              ) : (
                <span className="inline-flex items-center justify-end gap-1.5">
                  <MiniBar
                    fraction={job.shareUsed}
                    tone={loadTone(job.shareUsed, 1)}
                    className="w-6"
                  />
                  <span className="text-foreground/80">{`${percent(job.shareUsed)}%`}</span>
                </span>
              )}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function ModelMixLine({ mix }: { readonly mix: ModelMix }) {
  const gt = useGT();
  const routed = mix.claude + mix.codex;
  const codexShare = mix.codexShare ?? (routed > 0 ? mix.codex / routed : null);
  if (codexShare === null) {
    return <span className="text-muted-foreground">{gt`No model use in the last day`}</span>;
  }
  const codex = percent(codexShare);
  const target = mix.target === null ? null : percent(mix.target.codexShare);
  return (
    <span className="flex min-w-0 flex-1 items-center gap-2">
      <span
        aria-hidden
        className="relative flex h-1 min-w-8 flex-1 overflow-visible rounded-full"
        data-model-mix=""
      >
        <span className="h-full rounded-s-full bg-foreground/70" style={{ width: `${codex}%` }} />
        <span className="h-full flex-1 rounded-e-full bg-muted-foreground/35" />
        {target === null ? null : (
          <span
            data-model-mix-target=""
            className="absolute -top-[3px] h-[10px] w-px -translate-x-1/2 bg-foreground/75"
            style={{ left: `${target}%` }}
          />
        )}
      </span>
      <span className="shrink-0 whitespace-nowrap text-foreground/80 tabular-nums">
        {target === null
          ? gt`Codex ${{ codex }}%`
          : gt`Codex ${{ codex }}% · target ${{ target }}%`}
      </span>
    </span>
  );
}

/** One line for the machine the coordinator runs on: load, memory, disk and its own spend. */
export function CoordinatorHostLine({
  feed,
  now,
}: {
  readonly feed: SettledFeed;
  readonly now: Date;
}) {
  const gt = useGT();
  const host = showFact(feed.snapshot.host, feed, now);
  const mix = showFact(feed.snapshot.modelMix, feed, now);

  if (host.kind === "unknown") {
    return (
      <div
        data-coordinator-host-line=""
        className="flex h-8 items-center gap-2.5 px-2.5 text-xs text-muted-foreground"
      >
        <ServerIcon aria-hidden className="size-3.5 shrink-0 text-icon-muted" />
        <UnknownSince since={host.since} source={host.source} />
        <span className="ms-auto tabular-nums">
          <CoordinatorSpendValue feed={feed} now={now} />
        </span>
      </div>
    );
  }

  const { cores, memory, disk } = host.value;
  const usedGiB = Math.round(memory.usedBytes / GiB);
  const totalGiB = Math.round(memory.totalBytes / GiB);
  const busy = Math.round(cores.busy);
  const diskPercent = disk.usedFraction === null ? null : percent(disk.usedFraction);

  return (
    <Collapsible data-coordinator-host-line="">
      <CollapsibleTrigger className="group/host flex min-h-8 w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-xs text-muted-foreground outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
        <Tooltip>
          <TooltipTrigger delay={200} render={<span className="inline-flex shrink-0" />}>
            <ServerIcon aria-hidden className="size-3.5 text-icon-muted" />
          </TooltipTrigger>
          <TooltipPopup>{host.value.host}</TooltipPopup>
        </Tooltip>
        <span className="sr-only">{host.value.host}</span>
        <span className="flex min-w-0 flex-1 flex-wrap items-center justify-end gap-x-3 gap-y-1 tabular-nums">
          <HostMeter
            meter="load"
            label={gt({ context: "host line, busy CPU cores" })`load`}
            fraction={cores.total > 0 ? cores.busy / cores.total : 0}
            value={`${busy}/${cores.total}`}
            tone={loadTone(cores.busy, cores.total)}
            tooltip={gt`Load: ${{ busy }} of ${{ total: cores.total }} cores busy`}
          />
          <HostMeter
            meter="memory"
            label={gt({ context: "host line, memory in use" })`mem`}
            fraction={memory.totalBytes > 0 ? memory.usedBytes / memory.totalBytes : 0}
            value={gt({ context: "host line memory, G is gigabytes" })`${{
              used: usedGiB,
            }}/${{ total: totalGiB }}G`}
            tone={loadTone(memory.usedBytes, memory.totalBytes)}
            tooltip={gt`Memory: ${{ used: formatBytes(memory.usedBytes) }} of ${{
              total: formatBytes(memory.totalBytes),
            }} used`}
          />
          {disk.usedFraction === null || diskPercent === null ? null : (
            <HostMeter
              meter="disk"
              label={gt({ context: "host line, disk in use" })`disk`}
              fraction={disk.usedFraction}
              value={`${diskPercent}%`}
              tone={loadTone(disk.usedFraction, 1)}
              tooltip={gt`Disk ${{ percent: diskPercent }}% full`}
            />
          )}
          <CoordinatorSpendValue feed={feed} now={now} />
        </span>
        <ChevronRightIcon
          aria-hidden
          className="size-3 shrink-0 text-icon-muted transition-transform duration-150 ease-out group-data-panel-open/host:rotate-90"
        />
      </CollapsibleTrigger>
      <CollapsiblePanel>
        <div className="flex flex-col gap-2 px-2.5 pt-0.5 pb-2">
          <JobsTable
            jobs={host.value.jobs}
            source={feed.snapshot.sources.find((source) => source.source === "referee")}
          />
          <div className="flex items-center gap-2 text-xs">
            <span className="shrink-0 text-muted-foreground">
              {gt({ context: "host line, which models did the work" })`Models`}
            </span>
            {mix.kind === "unknown" ? (
              <UnknownSince since={mix.since} source={mix.source} />
            ) : (
              <ModelMixLine mix={mix.value} />
            )}
          </div>
        </div>
      </CollapsiblePanel>
    </Collapsible>
  );
}
