import { useAtomValue } from "@effect/atom-react";
import {
  createLinkAddressesAtom,
  environmentLinkAddress,
  type LinkAddressConfigs,
} from "@t3tools/client-runtime/link-address";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { registerThreadLinkAddresses } from "@t3tools/shared/threadLinks";

import { configuredHostedAppUrl } from "../hostedPairing";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentServerConfigsAtom } from "./server";

export const linkAddressesAtom = createLinkAddressesAtom(environmentServerConfigsAtom);

/** The origin a copied link to this environment opens on: its link address, else this app's own. */
export const linkOrigin = (
  configs: LinkAddressConfigs,
  environmentId: EnvironmentId | null | undefined,
) => environmentLinkAddress(configs, environmentId) ?? configuredHostedAppUrl();

export const readLinkOrigin = (environmentId: EnvironmentId | null | undefined) =>
  linkOrigin(appAtomRegistry.get(environmentServerConfigsAtom), environmentId);

export const useLinkOrigin = (environmentId: EnvironmentId | null | undefined) =>
  useAtomValue(environmentServerConfigsAtom, (configs) => linkOrigin(configs, environmentId));

export const startLinkAddressSync = () =>
  appAtomRegistry.subscribe(linkAddressesAtom, registerThreadLinkAddresses, { immediate: true });
