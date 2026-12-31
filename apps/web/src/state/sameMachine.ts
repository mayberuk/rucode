import {
  awaitAtomResult,
  createEnvironmentQueryAtomFamily,
  createEnvironmentRpcCommand,
  isAtomCommandOutcomeUnknown,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { linkRequestFailureMessage } from "@t3tools/client-runtime/link-request";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { PeerLinkError } from "@t3tools/contracts/peerLink";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { isLocalLoopbackHost } from "@t3tools/shared/hostClassification";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { getMessages, msg } from "gt-react";

import { connectionAtomRuntime } from "../connection/runtime";
import { environmentAtomList } from "./environmentAtomList";
import { peerLinkEnvironment } from "./peerLinks";

const discover = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:same-machine:discover",
  tag: WS_METHODS.peerLinksSameMachine,
});

const discoveryQuery = createEnvironmentQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:same-machine",
  idleTtlMs: 0,
  execute: (environmentId: EnvironmentId) =>
    Effect.flatMap(AtomRegistry.AtomRegistry, (registry) =>
      discover.run(registry, { environmentId, input: {} }),
    ).pipe(Effect.timeout("15 seconds")),
});

export const sameMachineAtom = (environmentId: EnvironmentId) =>
  discoveryQuery({ environmentId, input: environmentId });

export const sameMachineListAtom = environmentAtomList("same-machine:lists", sameMachineAtom);

type LinkTarget = Parameters<typeof peerLinkEnvironment.link.run>[1];
type SameMachineLinkTarget = Omit<LinkTarget, "input"> & {
  readonly input: LinkTarget["input"] & { readonly expectedEnvironmentId: EnvironmentId };
};

const linkWithDeadline = {
  label: "environment-data:same-machine:link",
  run: (registry: AtomRegistry.AtomRegistry, target: SameMachineLinkTarget) =>
    peerLinkEnvironment.link.run(registry, target).pipe(Effect.timeout("30 seconds")),
};

const isPeerLinkError = Schema.is(PeerLinkError);

export async function linkSameMachine(
  registry: AtomRegistry.AtomRegistry,
  target: SameMachineLinkTarget,
): Promise<string | null> {
  const { environmentId, input } = target;
  const origin = URL.parse(input.url);
  if (
    origin === null ||
    (origin.protocol !== "http:" && origin.protocol !== "https:") ||
    !isLocalLoopbackHost(origin.hostname)
  ) {
    const m = await getMessages();
    return m(msg("A same-machine link needs a loopback address."));
  }
  const result = await runAtomCommand(registry, linkWithDeadline, target, {
    reportFailure: false,
    reportDefect: false,
  });
  registry.refresh(sameMachineAtom(environmentId));
  if (AsyncResult.isSuccess(result)) return null;

  const failure = squashAtomCommandFailure(result);
  const timedOut = Cause.isTimeoutError(failure);
  if (timedOut || isAtomCommandOutcomeUnknown(result)) {
    const links = await Effect.runPromise(
      awaitAtomResult(registry, peerLinkEnvironment.list({ environmentId, input: {} }), {
        refresh: true,
      }).pipe(Effect.timeout("15 seconds"), Effect.option),
    );
    registry.refresh(sameMachineAtom(environmentId));
    if (links._tag === "Some") {
      const link = links.value.links.find(
        (entry) =>
          entry.environmentId === input.expectedEnvironmentId && entry.status !== "expired",
      );
      if (link?.lastError) return link.lastError;
      if (link?.status === "reachable") return null;
    }
  }

  const m = await getMessages();
  if (timedOut) return m(msg("The link request timed out."));
  return isPeerLinkError(failure) ? failure.message : linkRequestFailureMessage(failure, m);
}
