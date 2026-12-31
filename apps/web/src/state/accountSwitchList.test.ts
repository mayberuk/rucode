import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import { keepSwitchesWhilePending, type AccountSwitchListView } from "./accountSwitchList";

const devbox = EnvironmentId.make("devbox-biruk");
const row = { switchId: "one" } as AccountSwitchListView["switches"][number];
const settled: AccountSwitchListView = { switches: [row], pending: false, failedEnvironments: [] };
const loading: AccountSwitchListView = { switches: [], pending: true, failedEnvironments: [] };
const kept = { shape: "week", view: settled };

describe("keepSwitchesWhilePending", () => {
  it("keeps the last rows, marked pending, while a new range start has not answered", () => {
    expect(keepSwitchesWhilePending(kept, "week", loading)).toEqual({
      switches: [row],
      pending: true,
      failedEnvironments: [],
    });
  });

  it("shows what the new read has once it answers", () => {
    const answered: AccountSwitchListView = {
      switches: [],
      pending: false,
      failedEnvironments: [devbox],
    };
    expect(keepSwitchesWhilePending(kept, "week", answered)).toBe(answered);
  });

  it("does not carry rows over to other machines or filters", () => {
    expect(keepSwitchesWhilePending(kept, "another thread", loading)).toBe(loading);
    expect(keepSwitchesWhilePending(null, "week", loading)).toBe(loading);
  });
});
