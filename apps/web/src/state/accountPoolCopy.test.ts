import { AccountPoolError } from "@t3tools/contracts/accountPools";
import { AccountSwitchCause } from "@t3tools/contracts/accountSwitching";
import { mSource } from "gt-react";
import { describe, expect, it } from "vite-plus/test";

import { accountPoolCopy } from "./accountPoolCopy";

const moves = {
  keepReached: "The previous account reached the amount you chose to keep.",
  limited: "The previous account reached its limit.",
  limitedMidTurn: "The previous account ran out mid-turn.",
  signInLost: "The previous account's sign-in ended.",
  removedFromPool: "The previous account was removed from this pool.",
  modelMissing: "The previous account could not use this model.",
  leftBackup: "An account ahead of Backup can run again.",
  cacheExpired: "The previous account's cache expired.",
  picked: "You picked an account for this thread.",
  pinned: "You pinned this thread to an account.",
  poolChanged: "This thread changed pools.",
  returnedAfterReset: "The account is back after its reset.",
  notAllowedHere: "The previous account cannot run on this machine.",
  memoryUnavailable: "The pool's memory folder could not be used.",
};

const refusals = {
  crossingNotAccepted: "Review the warning and confirm again.",
  poolNotFound: "This pool could not be found.",
  accountNotFound: "This account could not be found.",
  replacementRequired: "Choose a replacement pool before deleting this one.",
  providerMismatch: "The account and pool must use the same provider.",
  personRequired: "A person needs to make this change.",
  stillSignedIn: "Sign out of this account on every machine before removing it.",
  bookReadOnly: "Account pool changes cannot be saved on this machine.",
  nothingToUndo: "There is no pool conversion to undo.",
};

describe("account pool reason copy", () => {
  it("covers the full set of reasons by name", () => {
    expect(Object.keys(accountPoolCopy.markers.causes).sort()).toEqual(
      [...AccountSwitchCause.literals].sort(),
    );
    expect(Object.keys(accountPoolCopy.errors.reasons).sort()).toEqual(
      [...AccountPoolError.fields.reason.literals].sort(),
    );
  });

  it.each(AccountSwitchCause.literals)("move %s", (reason) => {
    expect(mSource(accountPoolCopy.markers.causes[reason])).toBe(moves[reason]);
  });

  it.each(AccountPoolError.fields.reason.literals)("refusal %s", (reason) => {
    expect(mSource(accountPoolCopy.errors.reasons[reason])).toBe(refusals[reason]);
  });
});

describe("account pool messages", () => {
  it("keeps the three owner crossing warnings exact", () => {
    expect(mSource(accountPoolCopy.dialogs.companyToPersonal("Forge", "Home"))).toBe(
      "Forge's admins may be able to read conversations that move to it, and Home's project memory. Forge may also get usage records for that work.",
    );
    expect(mSource(accountPoolCopy.dialogs.personalToCompany)).toBe(
      "Conversations in this pool can run on your personal plan.",
    );
    expect(mSource(accountPoolCopy.dialogs.companyInThread("Forge", "Home"))).toBe(
      "Forge's admins may be able to read this conversation, and Home's project memory. Forge may also get usage records for that work.",
    );
  });

  it("gives loading, empty, failed and retry states their own copy", () => {
    const { loading, empty, failed, retry } = accountPoolCopy.page;
    expect([loading, empty, failed, retry].map((message) => mSource(message))).toEqual([
      "Loading accounts…",
      "No accounts yet",
      "Could not load accounts.",
      "Retry",
    ]);
  });

  it("offers pool creation and both keyboard-accessible backup order actions", () => {
    expect(mSource(accountPoolCopy.page.newPool)).toBe("New pool");
    expect(mSource(accountPoolCopy.poolDetails.moveUp)).toBe("Move up");
    expect(mSource(accountPoolCopy.poolDetails.moveDown)).toBe("Move down");
  });

  it("names the account a model runs on and explains why a pin blocks a model", () => {
    expect(mSource(accountPoolCopy.modelPicker.runsOn("Forge"))).toBe("runs on Forge");
    expect(mSource(accountPoolCopy.modelPicker.pinnedModelMissing("Studio", "Opus 5.6"))).toBe(
      "This thread is pinned to Studio, which cannot use Opus 5.6.",
    );
  });

  it("offers to shorten a conversation before moving it", () => {
    expect(mSource(accountPoolCopy.dialogs.shortenFirst)).toBe("Shorten this conversation first?");
  });
});
