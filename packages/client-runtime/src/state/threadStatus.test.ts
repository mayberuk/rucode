import { ProviderInstanceId, type AccountRunWait } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { resolveThreadListStatus, type ThreadListStatusInput } from "./threadStatus.ts";

const queued = {
  hasPendingApprovals: false,
  hasPendingUserInput: false,
  runtime: {
    status: "queued",
    activeRunId: null,
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerName: "Codex",
    lastError: null,
    updatedAt: "2026-12-26T10:00:00.000Z",
  },
} satisfies ThreadListStatusInput;

const accountWait: AccountRunWait = {
  reason: "emptyPool",
  accountKey: null,
  until: null,
  canSpendKept: false,
};

it.each([
  { name: "a queued turn", thread: queued, status: "working" },
  {
    name: "a queued turn waiting for an account",
    thread: { ...queued, accountWait },
    status: "waiting",
  },
  {
    name: "an approval while waiting",
    thread: { ...queued, accountWait, hasPendingApprovals: true },
    status: "approval",
  },
  {
    name: "a question while waiting",
    thread: { ...queued, accountWait, hasPendingUserInput: true },
    status: "input",
  },
  {
    name: "a guest request while waiting",
    thread: { ...queued, accountWait, pendingGuestMessageCount: 1 },
    status: "request",
  },
  {
    name: "a lost connection while waiting",
    thread: { ...queued, accountWait, connectionPhase: "offline" },
    status: "offline",
  },
] as const)("shows $status for $name", ({ thread, status }) => {
  expect(resolveThreadListStatus(thread)).toBe(status);
});
