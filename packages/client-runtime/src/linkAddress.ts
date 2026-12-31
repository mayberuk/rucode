import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerConfig } from "@t3tools/contracts/server";
import { httpOrigin } from "@t3tools/shared/url";
import * as Atom from "effect/reactivity/Atom";

export type LinkAddressConfigs = ReadonlyMap<EnvironmentId, Pick<ServerConfig, "settings">>;

/** A typed link address as the origin to save: empty clears it, and null is not a web address. */
export function readLinkAddress(text: string): string | null {
  const typed = text.trim();
  if (typed === "") return "";
  const origin = httpOrigin(/^[a-z][a-z\d+.-]*:\/\//i.test(typed) ? typed : `https://${typed}`);
  // Chromium escapes a space in a host and React Native keeps it, where Node refuses the address.
  return origin !== null && /^[^\s?#@%]+$/.test(origin) ? origin : null;
}

/** The origin this environment's links open on when its settings name one; undefined leaves it to the client. */
export function environmentLinkAddress(
  configs: LinkAddressConfigs,
  environmentId: EnvironmentId | null | undefined,
): string | undefined {
  const config = environmentId ? configs.get(environmentId) : undefined;
  return (config && httpOrigin(config.settings.linkAddress)) ?? undefined;
}

/** Every environment's link address, so a link copied from one reads as a thread in another. */
export function createLinkAddressesAtom(serverConfigsAtom: Atom.Atom<LinkAddressConfigs>) {
  let previous: ReadonlyArray<string> = [];
  return Atom.make((get) => {
    const configs = get(serverConfigsAtom);
    const next = new Set(
      [...configs.keys()].flatMap((id) => environmentLinkAddress(configs, id) ?? []),
    );
    // Configs change often; the same list keeps its identity so readers stay put.
    if (next.size !== previous.length || previous.some((address) => !next.has(address))) {
      previous = [...next];
    }
    return previous;
  }).pipe(Atom.withLabel("environment-link-addresses"));
}
