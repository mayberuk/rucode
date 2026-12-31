import type { AccountPoolBook, PoolBookInstance } from "@t3tools/contracts/accountPools";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { expect, it } from "vite-plus/test";

import { book, laptop, main, office, personal, spare, stamp, studio, team } from "../testkit/pools";
import { poolUse } from "./poolUse.logic";

const login = (environmentId: typeof laptop, accountKey: typeof main): PoolBookInstance => ({
  environmentId,
  instanceId: ProviderInstanceId.make(accountKey),
  accountKey,
  poolId: null,
  sharesLoginOf: null,
  stamp,
});
const known: AccountPoolBook = {
  ...book,
  instances: [login(laptop, main), login(studio, office), login(studio, main)],
};
const site = ProjectId.make("site");
const notes = ProjectId.make("notes");
const thread = (environmentId: typeof laptop, accountKey: typeof main, projectId = notes) => ({
  environmentId,
  projectId,
  providerInstanceId: ProviderInstanceId.make(accountKey),
  archivedAt: null,
});

it("counts threads by the pool they resolve to: their own, else the project's, else the machine's", () => {
  const use = poolUse({
    book: known,
    snapshots: [],
    projects: [{ environmentId: laptop, projectId: site, pools: { claudeAgent: team } }],
    shells: [
      thread(laptop, main),
      thread(laptop, main, site),
      { ...thread(laptop, main, site), accountPool: { poolId: personal, from: "thread" } },
      { ...thread(laptop, main), archivedAt: "2026-12-19T12:00:00Z" },
      thread(studio, office),
    ],
  });
  expect(use.ofPool(personal)).toEqual({ threads: 2, projects: 0 });
  expect(use.ofPool(team)).toEqual({ threads: 2, projects: 1 });
});

it("counts an account's threads by where they run and by what they are pinned to", () => {
  const use = poolUse({
    book: known,
    snapshots: [],
    projects: [],
    shells: [
      thread(laptop, main),
      { ...thread(laptop, main), accountChoice: { _tag: "pinned", accountKey: spare } },
      thread(studio, office),
    ],
  });
  expect(use.threadsOfAccount(main)).toBe(2);
  expect(use.threadsOfAccount(spare)).toBe(1);
  expect(use.threadsOfAccount(office)).toBe(1);
});
