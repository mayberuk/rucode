import { formatDayShort, formatHourShort } from "@t3tools/shared/usageFormat";
import * as DateTime from "effect/DateTime";
import { T, useGT, useLocale } from "gt-react";

import { formatMetric } from "./usageBreakdown";
import type { LedgerWindow, SpendMetric, StackedSeries } from "./usageSpend.logic";

const VIEW_WIDTH = 960;
const VIEW_HEIGHT = 260;
const PLOT_TOP = 8;
const TICK_COUNT = 4;
// Band names are 10px type in a 224px plot, two lines at most; this keeps them from touching.
const MIN_NAME_GAP_PERCENT = 11;

interface Point {
  readonly x: number;
  readonly y: number;
}

function niceScale(peak: number, minStep: number): { max: number; ticks: readonly number[] } {
  if (peak <= 0) return { max: 0, ticks: [0] };
  const rawStep = peak / TICK_COUNT;
  const magnitude = 10 ** Math.floor(Math.log10(rawStep));
  const normalized = rawStep / magnitude;
  const step = Math.max(
    (normalized > 5 ? 10 : normalized > 2 ? 5 : normalized > 1 ? 2 : 1) * magnitude,
    minStep,
  );
  const max = Math.ceil(peak / step) * step;
  const ticks: number[] = [];
  for (let value = 0; value <= max + step * 1e-6; value += step) ticks.push(value);
  return { max, ticks };
}

// Fritsch–Carlson monotone tangents, so a smoothed stack never overshoots the band below it.
function monotonePath(points: readonly Point[]): string {
  if (points.length === 0) return "";
  const first = points[0]!;
  if (points.length === 1) return `M0,${first.y.toFixed(2)} L${VIEW_WIDTH},${first.y.toFixed(2)}`;
  const slopes = points.slice(1).map((point, index) => {
    const previous = points[index]!;
    return (point.y - previous.y) / (point.x - previous.x);
  });
  const tangents = points.map((_, index) => {
    if (index === 0) return slopes[0]!;
    if (index === points.length - 1) return slopes[index - 1]!;
    const before = slopes[index - 1]!;
    const after = slopes[index]!;
    return before * after <= 0 ? 0 : (2 * before * after) / (before + after);
  });
  let path = `M${first.x.toFixed(2)},${first.y.toFixed(2)}`;
  for (let index = 1; index < points.length; index += 1) {
    const from = points[index - 1]!;
    const to = points[index]!;
    const dx = (to.x - from.x) / 3;
    path += ` C${(from.x + dx).toFixed(2)},${(from.y + tangents[index - 1]! * dx).toFixed(2)} ${(to.x - dx).toFixed(2)},${(to.y - tangents[index]! * dx).toFixed(2)} ${to.x.toFixed(2)},${to.y.toFixed(2)}`;
  }
  return path;
}

const reversedPath = (points: readonly Point[]) =>
  monotonePath(points.toReversed()).replace(/^M/, "L");

export function UsageStackedChart({
  series,
  colorOf,
  labelOf,
  metric,
  window,
  timeZone,
  hour12,
  caption,
  showBandNames,
}: {
  readonly series: StackedSeries;
  readonly colorOf: (key: string, index: number) => string;
  readonly labelOf: (key: string) => string;
  readonly metric: SpendMetric;
  readonly window: LedgerWindow;
  readonly timeZone: string;
  readonly hour12: boolean;
  readonly caption: string;
  readonly showBandNames: boolean;
}) {
  const gt = useGT();
  const locale = useLocale();
  const { buckets, bands } = series;
  const tops: number[][] = [];
  for (const [index, band] of bands.entries()) {
    const below = tops[index - 1];
    tops.push(band.values.map((value, bucket) => value + (below?.[bucket] ?? 0)));
  }
  const peak = Math.max(0, ...(tops.at(-1) ?? []));
  // Labels show whole tokens or whole cents, so finer steps would repeat a label.
  const scale = niceScale(peak, metric === "tokens" ? 1 : 0.01);
  const toY = (value: number) =>
    scale.max === 0 ? VIEW_HEIGHT : VIEW_HEIGHT - (value / scale.max) * (VIEW_HEIGHT - PLOT_TOP);
  const stepX = buckets.length < 2 ? 0 : VIEW_WIDTH / (buckets.length - 1);
  const pointsOf = (values: readonly number[]) =>
    values.map((value, index) => ({ x: index * stepX, y: toY(value) }));
  const drawn = bands.map((band, index) => {
    const top = pointsOf(tops[index]!);
    const bottom = index === 0 ? null : pointsOf(tops[index - 1]!);
    const line = monotonePath(top);
    return {
      key: band.key,
      color: colorOf(band.key, index),
      line,
      area:
        bottom === null
          ? `${line} L${VIEW_WIDTH},${VIEW_HEIGHT} L0,${VIEW_HEIGHT} Z`
          : `${line} ${reversedPath(bottom)} Z`,
      total: band.values.reduce((sum, value) => sum + value, 0),
    };
  });

  const last = buckets.length - 1;
  const names = drawn
    .map((band, index) => {
      const top = tops[index]?.[last] ?? 0;
      const bottom = tops[index - 1]?.[last] ?? 0;
      return { ...band, y: (toY((top + bottom) / 2) / VIEW_HEIGHT) * 100 };
    })
    .toSorted((left, right) => right.y - left.y);
  const placedNames = names.reduce<Array<(typeof names)[number]>>((placed, band) => {
    const above = placed.at(-1);
    const y = above === undefined ? band.y : Math.min(band.y, above.y - MIN_NAME_GAP_PERCENT);
    placed.push({ ...band, y });
    return placed;
  }, []);

  const tickLabel = (tick: number) =>
    metric === "cost" && Number.isInteger(tick)
      ? new Intl.NumberFormat(locale, {
          style: "currency",
          currency: "USD",
          maximumFractionDigits: 0,
        }).format(tick)
      : tick === 0
        ? "0"
        : formatMetric(metric, tick, locale);

  const bucketLabel = (bucket: DateTime.Utc) => {
    const iso = DateTime.formatIso(bucket);
    return window.bucket === "hour"
      ? formatHourShort(iso, timeZone, hour12, locale)
      : formatDayShort(iso.slice(0, 10), locale);
  };
  const axis = [
    { position: "start", bucket: buckets[0] },
    { position: "middle", bucket: buckets[Math.floor(buckets.length / 2)] },
    { position: "end", bucket: buckets[last] },
  ];

  return (
    <div className="flex flex-col gap-1">
      <div className="flex gap-2">
        <div aria-hidden className="relative h-56 w-14 shrink-0">
          {scale.ticks.map((tick) => (
            <span
              key={tick}
              className="absolute right-0 -translate-y-1/2 text-3xs text-muted-foreground tabular-nums"
              style={{ top: `${(toY(tick) / VIEW_HEIGHT) * 100}%` }}
            >
              {tickLabel(tick)}
            </span>
          ))}
        </div>
        <div className="relative h-56 min-w-0 flex-1">
          <svg
            className="h-full w-full"
            viewBox={`0 0 ${VIEW_WIDTH} ${VIEW_HEIGHT}`}
            preserveAspectRatio="none"
            aria-hidden
          >
            {scale.ticks.map((tick) => (
              <line
                key={tick}
                x1={0}
                x2={VIEW_WIDTH}
                y1={toY(tick)}
                y2={toY(tick)}
                stroke="currentColor"
                strokeWidth={1}
                className="text-border"
                vectorEffect="non-scaling-stroke"
              />
            ))}
            {drawn.map((band) => (
              <path
                key={band.key}
                data-band={band.key}
                d={band.area}
                fill={band.color}
                fillOpacity={0.14}
              />
            ))}
            {drawn.map((band) => (
              <path
                key={band.key}
                d={band.line}
                fill="none"
                stroke={band.color}
                strokeWidth={2}
                vectorEffect="non-scaling-stroke"
              />
            ))}
          </svg>
        </div>
        {showBandNames ? (
          <div aria-hidden data-band-names className="relative h-56 w-40 shrink-0">
            {placedNames.map((band) => (
              <span
                key={band.key}
                className="absolute left-0 flex w-full -translate-y-1/2 items-baseline gap-1.5 text-3xs leading-tight text-muted-foreground"
                style={{ top: `${Math.max(4, band.y)}%` }}
              >
                <span
                  className="inline-block h-0.5 w-2 shrink-0 self-center"
                  style={{ backgroundColor: band.color }}
                />
                <span className="min-w-0 flex-1 truncate">{labelOf(band.key)}</span>
                <span className="shrink-0 tabular-nums">
                  {formatMetric(metric, band.total, locale)}
                </span>
              </span>
            ))}
          </div>
        ) : null}
      </div>
      <div
        aria-hidden
        className={
          showBandNames
            ? "flex justify-between ps-16 pe-42 text-3xs text-muted-foreground uppercase"
            : "flex justify-between ps-16 text-3xs text-muted-foreground uppercase"
        }
      >
        {axis.map(({ position, bucket }) => (
          <span key={position}>{bucket === undefined ? "" : bucketLabel(bucket)}</span>
        ))}
      </div>
      {/* The plot is drawn for the eye; this carries the same figures for screen readers.
          sr-only sits on a wrapper: Firefox does not clip a table's caption by the table's own box. */}
      <div className="sr-only">
        <table>
          <caption>{caption}</caption>
          <thead>
            <tr>
              <th scope="col">{window.bucket === "hour" ? gt`Hour` : gt`Day`}</th>
              {bands.map((band) => (
                <th key={band.key} scope="col">
                  {labelOf(band.key)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {buckets.map((bucket, index) => (
              <tr key={DateTime.toEpochMillis(bucket)}>
                <th scope="row">{bucketLabel(bucket)}</th>
                {bands.map((band) => (
                  <td key={band.key}>{formatMetric(metric, band.values[index] ?? 0, locale)}</td>
                ))}
              </tr>
            ))}
          </tbody>
          {bands.length > 1 ? (
            <tfoot>
              <tr>
                <th scope="row">
                  <T>Total</T>
                </th>
                {drawn.map((band) => (
                  <td key={band.key}>{formatMetric(metric, band.total, locale)}</td>
                ))}
              </tr>
            </tfoot>
          ) : null}
        </table>
      </div>
    </div>
  );
}
