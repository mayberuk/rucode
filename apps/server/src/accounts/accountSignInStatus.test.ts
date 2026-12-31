import { expect, it } from "@effect/vitest";
import { AccountKey } from "@t3tools/contracts/accounts";
import * as DateTime from "effect/DateTime";

import { signInStatusFor } from "./accountSignInStatus.ts";
import type { ProviderLoginProbe } from "./ProviderLoginIdentity.ts";

const now = DateTime.makeUnsafe("2026-12-20T00:00:00Z");
const accountKey = AccountKey.make("claudeAgent:0123456789abcdef:none");
const different = AccountKey.make("claudeAgent:0000000000000000:none");
const moved = AccountKey.make("claudeAgent:0123456789abcdef:1");
const login = {
  _tag: "signedIn",
  provider: "claudeAgent",
  accountKey,
  plan: "max",
  organizationId: null,
  loginExpiresAt: null,
} as const;

it.each([
  ["signed out", { _tag: "signedOut" }, "signedOut"],
  ["expired token", { _tag: "expired" }, "expired"],
  ["probe failure", { _tag: "failed", message: "Timed out" }, "unknown"],
  ["unsupported login", { _tag: "unsupported", reason: "apiKey" }, "unknown"],
] as const)("%s cannot be used automatically", (_, probe, status) => {
  expect(signInStatusFor({ accountKey }, probe, now)).toEqual({
    status,
    mismatchKind: null,
    observedAccountKey: null,
    loginExpiresAt: null,
    eligibleForAutomatic: false,
  });
});

it.each([
  ["no deadline", null, "signedIn", true],
  ["past", "2026-12-19T23:59:59Z", "expired", false],
  ["now", "2026-12-20T00:00:00Z", "expired", false],
  ["one millisecond left", "2026-12-20T00:00:00.001Z", "expiring", true],
  ["72 hours left", "2026-12-23T00:00:00Z", "expiring", true],
  ["over 72 hours left", "2026-12-23T00:00:00.001Z", "signedIn", true],
] as const)("classifies a matching login with %s", (_, expiry, status, eligibleForAutomatic) => {
  const loginExpiresAt = expiry === null ? null : DateTime.makeUnsafe(expiry);
  expect(signInStatusFor({ accountKey }, { ...login, loginExpiresAt }, now)).toEqual({
    status,
    mismatchKind: null,
    observedAccountKey: accountKey,
    loginExpiresAt,
    eligibleForAutomatic,
  });
});

it.each([
  [different, "otherAccount", null],
  [moved, "otherOrganization", "1"],
] as const)(
  "prioritizes a mismatched key %s over imminent expiry",
  (observedAccountKey, mismatchKind, organizationId) => {
    const loginExpiresAt = DateTime.makeUnsafe("2026-12-21T00:00:00Z");
    const probe: ProviderLoginProbe = {
      ...login,
      accountKey: observedAccountKey,
      organizationId,
      loginExpiresAt,
    };
    expect(signInStatusFor({ accountKey }, probe, now)).toEqual({
      status: "mismatch",
      mismatchKind,
      observedAccountKey,
      loginExpiresAt,
      eligibleForAutomatic: false,
    });
  },
);
