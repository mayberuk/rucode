import type { PluginInitiativeOutcome } from "@t3tools/contracts/pluginCards";
import { mSource, msg, part, plural } from "gt-react";

import type { MessageResolver } from "~/i18n/messages";

import { agentModelFamily, groupByModel, type AgentModelCatalog } from "../agentModels.logic";
import type { BoardLaneCard } from "./boardList.logic";

export type BoardCardStatus =
  | { kind: "offline" }
  | { kind: "closed"; outcome: PluginInitiativeOutcome; atMs: number }
  | { kind: "decision" }
  | { kind: "idle"; sinceMs: number }
  | { kind: "age"; sinceMs: number | null };

const DAY_MS = 24 * 60 * 60 * 1000;

function finiteTime(ms: number | null): number | null {
  return ms !== null && Number.isFinite(ms) ? ms : null;
}

export function boardCardStatus(
  card: BoardLaneCard,
  nowMs: number,
  idleAfterDays: number,
): BoardCardStatus {
  if (!card.online) return { kind: "offline" };
  const activityAt = finiteTime(card.activityAt);
  if (card.lane === "done") {
    const closedAt = finiteTime(card.closedAt);
    return closedAt !== null && card.outcome !== null
      ? { kind: "closed", outcome: card.outcome, atMs: closedAt }
      : { kind: "age", sinceMs: activityAt };
  }
  if (card.waitingDecisions > 0) return { kind: "decision" };

  if (
    (card.lane === "now" || card.lane === "next") &&
    activityAt !== null &&
    Number.isFinite(nowMs) &&
    Number.isFinite(idleAfterDays) &&
    idleAfterDays >= 0 &&
    nowMs - activityAt > idleAfterDays * DAY_MS
  ) {
    return { kind: "idle", sinceMs: activityAt };
  }
  return { kind: "age", sinceMs: activityAt };
}

export function boardCardWaitsOnYou(status: BoardCardStatus): boolean {
  return status.kind === "decision";
}

export type BoardCardSpend = { kind: "none" } | { kind: "total"; usd: number; estimated: boolean };

export function boardCardSpend(card: BoardLaneCard): BoardCardSpend {
  return card.initiativeSpendUsd === null
    ? { kind: "none" }
    : {
        kind: "total",
        usd: card.initiativeSpendUsd,
        estimated: card.initiativeSpendState !== "exact",
      };
}

export function boardCardAgentsLine(
  card: Pick<BoardLaneCard, "agentsRunning">,
  catalog: AgentModelCatalog,
  resolve: MessageResolver = mSource,
): string | null {
  const { agentsRunning } = card;
  if (agentsRunning.length === 0) return null;
  const count = resolve(
    msg`${plural({ count: agentsRunning.length }, { one: part`${{ count: agentsRunning.length }} agent`, other: part`${{ count: agentsRunning.length }} agents` })}`,
  );
  const families = groupByModel(agentsRunning)
    .map(({ ref, items }) => {
      const family = agentModelFamily(ref, catalog, resolve);
      return items.length > 1 ? `${family} ×${items.length}` : family;
    })
    .join(", ");
  return `${count} · ${families}`;
}
