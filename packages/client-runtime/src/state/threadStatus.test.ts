import type { AccountRunWait } from "@t3tools/contracts/accountSwitching";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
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

const held = { ...queued, runtime: null, messageHeld: true } satisfies ThreadListStatusInput;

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
  { name: "a held message", thread: held, status: "held" },
  {
    name: "a held message after a failed turn",
    thread: { ...held, runtime: { ...queued.runtime, status: "failed" } },
    status: "held",
  },
  {
    name: "a turn at work beside a held message",
    thread: { ...held, runtime: { ...queued.runtime, status: "running" } },
    status: "working",
  },
  {
    name: "work awaited beside a held message",
    thread: { ...held, runtime: { ...queued.runtime, status: "idle" } },
    status: "waiting",
  },
  {
    name: "a question beside a held message",
    thread: { ...held, hasPendingUserInput: true },
    status: "input",
  },
] as const)("shows $status for $name", ({ thread, status }) => {
  expect(resolveThreadListStatus(thread)).toBe(status);
});
