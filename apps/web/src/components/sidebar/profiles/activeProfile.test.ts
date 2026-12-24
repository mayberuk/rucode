import * as Schema from "effect/Schema";
import { describe, expect, it, vi } from "vite-plus/test";

import { getLocalStorageItem, setLocalStorageItem } from "../../../hooks/useLocalStorage";
import {
  ACTIVE_PROFILE_STORAGE_KEY,
  activateProfile,
  readActiveProfileState,
  rememberScrollTop,
  savedScrollTop,
  saveRoute,
} from "./activeProfile";

const store = (value: unknown) =>
  setLocalStorageItem(ACTIVE_PROFILE_STORAGE_KEY, value, Schema.Unknown);
const stored = () => getLocalStorageItem(ACTIVE_PROFILE_STORAGE_KEY, Schema.Unknown);
const nothingSaved = { activeId: null, places: {} };

describe("the saved workspace", () => {
  it.each([
    ["another shape", ["work"]],
    ["an id that is not text", { activeId: 3, places: {} }],
    ["a place without its scroll offset", { activeId: "work", places: { work: { route: null } } }],
  ])("reads %s as nothing saved, and saves over it", (_name, value) => {
    using _error = vi.spyOn(console, "error").mockImplementation(() => {});
    store(value);
    expect(readActiveProfileState()).toEqual(nothingSaved);
    activateProfile("personal");
    expect(readActiveProfileState()).toEqual({ activeId: "personal", places: {} });
  });

  it("keeps each workspace's route and scroll offset apart", () => {
    store(nothingSaved);
    const chat = { href: "/home/a", threadKey: "home:a" };
    const board = { href: "/board", threadKey: null };
    activateProfile("personal");
    saveRoute("personal", chat);
    rememberScrollTop("personal", 120);
    rememberScrollTop("personal", 240);
    expect(savedScrollTop("personal")).toBe(240);
    expect(savedScrollTop("work")).toBe(0);

    activateProfile("work");
    saveRoute("work", board);
    expect(stored()).toEqual({
      activeId: "work",
      places: {
        personal: { route: chat, scrollTop: 240 },
        work: { route: board, scrollTop: 0 },
      },
    });
    expect(savedScrollTop("personal")).toBe(240);
  });
});
