import { RegistryContext } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PluginBranchPlan, PluginInitiativePart } from "@t3tools/contracts/pluginCards";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { getMessages, msg } from "gt-react";
import { useContext, useEffect, useRef, useState } from "react";

import { readPluginBranchPlan } from "~/rpc/pluginCards";

type BranchPlanResult =
  | { readonly status: "ready"; readonly plan: PluginBranchPlan }
  | { readonly status: "failed"; readonly message: string };

const LOADING = { status: "loading" } as const;
const PLAN_READ_TIMEOUT_MS = 15_000;
const inFlight = new WeakMap<
  AtomRegistry.AtomRegistry,
  Map<string, { readonly freshness: string; readonly read: Promise<BranchPlanResult> }>
>();

function readPlan(
  registry: AtomRegistry.AtomRegistry,
  key: string,
  freshness: string,
  request: Parameters<typeof readPluginBranchPlan.run>[1],
) {
  let reads = inFlight.get(registry);
  if (reads === undefined) {
    reads = new Map();
    inFlight.set(registry, reads);
  }
  const pending = reads.get(key);
  if (pending?.freshness === freshness) return pending.read;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), PLAN_READ_TIMEOUT_MS);
  async function failed(error: unknown): Promise<BranchPlanResult> {
    const timedOut = controller.signal.aborted;
    const m = await getMessages();
    return {
      status: "failed",
      message: timedOut
        ? m(msg("The plan request timed out."))
        : thrownErrorMessage(error, m)?.trim() || m(msg("The plan request failed.")),
    };
  }
  const read = runAtomCommand(registry, readPluginBranchPlan, request, {
    reportFailure: false,
    reportDefect: false,
    signal: controller.signal,
  })
    .then((result): BranchPlanResult | Promise<BranchPlanResult> =>
      result._tag === "Success"
        ? { status: "ready", plan: result.value }
        : failed(squashAtomCommandFailure(result)),
    )
    .catch(failed)
    .finally(() => {
      clearTimeout(timeout);
      if (reads.get(key)?.read === read) reads.delete(key);
    });
  reads.set(key, { freshness, read });
  return read;
}

export function useBranchPlan(
  environmentId: EnvironmentId,
  slug: string,
  part: PluginInitiativePart,
  enabled: boolean,
) {
  const registry = useContext(RegistryContext);
  const { id, status } = part;
  const drafting = status === "planned" || status === "briefed";
  // An opened wave reports planned and specced branches alike as queued, so the plan's own
  // presence is the only signal that a drafting response has gone stale.
  const written = part.plan !== undefined;
  const freshness = `${drafting}:${written}`;
  const [attempt, setAttempt] = useState(0);
  const key = `${environmentId}:${slug}:${id}`;
  const requestKey = JSON.stringify([key, freshness, attempt]);
  const requested = useRef<{
    readonly key: string;
    readonly registry: AtomRegistry.AtomRegistry;
    readonly read: Promise<BranchPlanResult>;
  } | null>(null);
  const [loaded, setLoaded] = useState<{
    readonly key: string;
    readonly result: BranchPlanResult;
  } | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the remote plan when its tab is selected
  useEffect(() => {
    if (!enabled) return;
    if (requested.current?.key !== requestKey || requested.current.registry !== registry) {
      requested.current = {
        key: requestKey,
        registry,
        read: readPlan(registry, key, freshness, { environmentId, input: { slug, part: id } }),
      };
    }
    let active = true;
    void requested.current.read.then((result) => {
      if (active) setLoaded({ key: requestKey, result });
    });
    return () => {
      active = false;
    };
  }, [enabled, environmentId, freshness, id, key, registry, requestKey, slug]);

  const state = loaded?.key === requestKey ? loaded.result : LOADING;
  return { ...state, retry: () => setAttempt((value) => value + 1) };
}
