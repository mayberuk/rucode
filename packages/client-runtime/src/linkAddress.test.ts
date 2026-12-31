import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it } from "vite-plus/test";

import {
  createLinkAddressesAtom,
  environmentLinkAddress,
  type LinkAddressConfigs,
  readLinkAddress,
} from "./linkAddress.ts";

const HOME = EnvironmentId.make("home");
const WORK = EnvironmentId.make("work");
const configs = (addresses: Record<string, string>): LinkAddressConfigs =>
  new Map(
    Object.entries(addresses).map(([id, linkAddress]) => [
      EnvironmentId.make(id),
      { settings: { ...DEFAULT_SERVER_SETTINGS, linkAddress } },
    ]),
  );

describe("readLinkAddress", () => {
  it.each([
    ["  ", ""],
    ["https://devbox.example.ts.net/", "https://devbox.example.ts.net"],
    ["https://devbox.example.ts.net:8443/env/thread?x=1", "https://devbox.example.ts.net:8443"],
    ["http://192.168.1.4:3773", "http://192.168.1.4:3773"],
    ["devbox.example.ts.net:8443", "https://devbox.example.ts.net:8443"],
    ["t3code://app", null],
    ["javascript:alert(1)", null],
    ["my devbox", null],
  ])("reads %j as %j", (typed, address) => {
    expect(readLinkAddress(typed)).toBe(address);
  });
});

it("gives each environment its own address, and none for an empty or unreadable one", () => {
  const all = configs({ [HOME]: "https://home.example", [WORK]: "https://work.example", new: "" });
  expect(environmentLinkAddress(all, HOME)).toBe("https://home.example");
  expect(environmentLinkAddress(all, WORK)).toBe("https://work.example");
  expect(environmentLinkAddress(all, EnvironmentId.make("new"))).toBeUndefined();
  expect(environmentLinkAddress(configs({ [HOME]: "not a url" }), HOME)).toBeUndefined();
});

it("keeps one list until an address changes, so chat links do not render on every config push", () => {
  const registry = AtomRegistry.make();
  const configsAtom = Atom.make(configs({ [HOME]: "https://home.example", [WORK]: "" }));
  const addressesAtom = createLinkAddressesAtom(configsAtom);
  const seen: Array<ReadonlyArray<string>> = [];
  registry.subscribe(addressesAtom, (addresses) => void seen.push(addresses), { immediate: true });

  registry.set(configsAtom, configs({ [HOME]: "https://home.example", [WORK]: "" }));
  expect(seen).toEqual([["https://home.example"]]);

  registry.set(configsAtom, configs({ [HOME]: "", [WORK]: "https://work.example" }));
  expect(seen).toEqual([["https://home.example"], ["https://work.example"]]);
});
