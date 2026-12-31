import type { Fact, SourceHealth } from "@t3tools/contracts/coordinator";

export function isRemoteReportStale(reportedAt: string, now: Date): boolean {
  return now.getTime() - Date.parse(reportedAt) >= 30 * 60_000;
}

type FactReading<A> =
  | { readonly kind: "known"; readonly value: A; readonly observedAt: string }
  | { readonly kind: "unknown"; readonly since: string };

const pastBudget = (observedAt: string, budgetSeconds: number, now: Date): boolean => {
  const observed = Date.parse(observedAt);
  return !Number.isFinite(observed) || now.getTime() > observed + budgetSeconds * 1000;
};

/**
 * A value is only shown while its own budget and its source's health both hold. A source with no
 * health entry (the person, the coordinator itself) puts no constraint on its facts.
 */
export function readFact<A>(
  fact: Fact<A>,
  sources: ReadonlyArray<SourceHealth>,
  now: Date,
): FactReading<A> {
  const unknown = { kind: "unknown", since: fact.observedAt } as const;
  if (fact.value === null) return unknown;
  if (fact.budgetSeconds !== null && pastBudget(fact.observedAt, fact.budgetSeconds, now)) {
    return unknown;
  }
  const health = sources.find((source) => source.source === fact.source);
  if (health) {
    if (health.state !== "live") return unknown;
    if (health.lastHeardAt === null || pastBudget(health.lastHeardAt, health.budgetSeconds, now)) {
      return unknown;
    }
  }
  return { kind: "known", value: fact.value, observedAt: fact.observedAt };
}
