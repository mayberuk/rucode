import { useAtomValue } from "@effect/atom-react";
import {
  createLinkAddressesAtom,
  environmentLinkAddress,
} from "@t3tools/client-runtime/link-address";
import type { EnvironmentId } from "@t3tools/contracts";
import { registerThreadLinkAddresses } from "@t3tools/shared/threadLinks";

import { appAtomRegistry } from "./registry.ts";
import { environmentServerConfigsAtom } from "./threadList.ts";

/** The origin a copied link to this environment opens on, or undefined for app.t3.codes. */
export const readLinkOrigin = (environmentId: EnvironmentId | null | undefined) =>
  environmentLinkAddress(appAtomRegistry.get(environmentServerConfigsAtom), environmentId);

export const useLinkOrigin = (environmentId: EnvironmentId | null | undefined) =>
  useAtomValue(environmentServerConfigsAtom, (configs) =>
    environmentLinkAddress(configs, environmentId),
  );

export const installLinkAddressSync = () =>
  appAtomRegistry.subscribe(
    createLinkAddressesAtom(environmentServerConfigsAtom),
    registerThreadLinkAddresses,
    { immediate: true },
  );
