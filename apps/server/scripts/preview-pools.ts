#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type { AccountPoolBook, PoolBookMembership } from "@t3tools/contracts/accountPools";
import {
  AccountKey,
  AccountLabel,
  AccountPoolKey,
  AccountProvider,
  AccountRegistryEntry,
  AccountSignInOrigin,
  MachineAccountScope,
} from "@t3tools/contracts/accounts";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ServerSettings } from "@t3tools/contracts/settings";
import { emptyPoolBook, mergePoolBooks } from "@t3tools/shared/accountPoolBook";
import { fromLenientJson } from "@t3tools/shared/schemaJson";
import * as Array from "effect/Array";
import * as Clock from "effect/Clock";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FileSystem from "effect/FileSystem";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import * as Stdio from "effect/Stdio";
import * as CliConfig from "effect/cli/CliConfig";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as GlobalFlag from "effect/cli/GlobalFlag";

import { convertToPools, type PoolConversionInput } from "../src/accounts/pools/poolConversion.ts";

const encodeReport = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const registryFile = Schema.Struct({
  version: Schema.Literal(1),
  machineScope: MachineAccountScope,
  accounts: Schema.Record(AccountKey, AccountRegistryEntry),
  bindings: Schema.Record(
    ProviderInstanceId,
    Schema.Struct({
      accountKey: AccountKey,
      origin: AccountSignInOrigin,
      boundaryOverride: Schema.Boolean,
      boundAt: Schema.DateTimeUtc,
    }),
  ),
  pending: Schema.Record(
    ProviderInstanceId,
    Schema.Struct({
      provider: AccountProvider,
      createdAt: Schema.DateTimeUtc,
    }),
  ),
  poolNames: Schema.Record(
    AccountPoolKey,
    Schema.Struct({
      name: Schema.NullOr(AccountLabel),
      updatedAt: Schema.DateTimeUtc,
    }),
  ),
});
const decodeRegistry = Schema.decodeEffect(Schema.fromJsonString(Schema.toCodecJson(registryFile)));
const decodeSettings = Schema.decodeEffect(fromLenientJson(ServerSettings));

class PreviewError extends Schema.TaggedError<PreviewError>()("PreviewError", {
  message: Schema.String,
}) {}

function numbered(prefix: string) {
  const numbers = new Map<string, number>();
  return (key: string) => {
    if (!numbers.has(key)) numbers.set(key, numbers.size + 1);
    return `${prefix} ${numbers.get(key)}`;
  };
}

function machineName(index: number) {
  return `Machine ${index + 1}`;
}

function differences(
  books: readonly AccountPoolBook[],
  merged: AccountPoolBook,
  accountName: (key: string) => string,
  poolName: (key: string) => string,
) {
  const differences = [];
  const poolLabels = new Map<AccountPoolKey, string>();
  const companies = numbered("Company");
  for (const pool of merged.pools) {
    const values = books.flatMap((book) => {
      const row = book.pools.find((row) => row.id === pool.id);
      return row ? [row.settings] : [];
    });
    const label = pool.settings.name
      ? poolName(pool.settings.name)
      : pool.settings.owner !== "personal"
        ? companies(pool.id)
        : pool.provider === "codex"
          ? "Codex"
          : "Personal";
    poolLabels.set(pool.id, label);
    for (const setting of ["keep", "switchAutomatically", "name"] as const) {
      const read = (row: typeof pool.settings) => {
        if (setting === "name") return row.name && poolName(row.name);
        if (setting === "switchAutomatically") return row.switchAutomatically;
        return row.keep._tag === "percent" ? row.keep.left : row.keep.dollars;
      };
      const entries = values.map((row) => [row.stamp.by, read(row)] as const);
      if (new Set(entries.map(([, value]) => value)).size < 2) continue;
      differences.push({
        pool: label,
        setting,
        values: Object.fromEntries(entries),
        result: read(pool.settings),
        // A saved name beats no name, so only two saved names depend on the machines' ids.
        candidates:
          setting === "name" ? Array.dedupe(values.map(read).filter((name) => name !== null)) : [],
      });
    }
  }
  const alias = numbered("Name");
  for (const account of merged.accounts) {
    const values = books.flatMap((book) => {
      const row = book.accounts.find((row) => row.key === account.key);
      return row ? [row.settings] : [];
    });
    for (const setting of ["name", "icon", "color"] as const) {
      if (new Set(values.map((row) => row[setting])).size < 2) continue;
      const read = (row: typeof account.settings) =>
        setting === "name" && row.name ? alias(row.name) : row[setting];
      differences.push({
        account: accountName(account.key),
        setting,
        values: Object.fromEntries(values.map((row) => [row.stamp.by, read(row)])),
        result: read(account.settings),
        candidates: Array.dedupe(values.map(read)),
      });
    }
  }
  const membership = ({ settings: { backup, order, keep } }: PoolBookMembership) => ({
    backup,
    order,
    keep,
  });
  for (const member of merged.memberships) {
    const { accountKey, poolId } = member;
    const values = books.map((book) => {
      const row = book.memberships.find(
        (row) => row.accountKey === accountKey && row.poolId === poolId,
      );
      return row ? membership(row) : null;
    });
    const distinct = Array.dedupe(values);
    if (distinct.length < 2) continue;
    differences.push({
      account: accountName(accountKey),
      pool: poolLabels.get(poolId)!,
      setting: "membership" as const,
      values: Object.fromEntries(values.map((value, index) => [machineName(index), value])),
      result: membership(member),
      candidates: distinct.filter((value) => value !== null),
    });
  }
  return differences;
}

const preview = Effect.fn("previewPools")(function* (args: {
  readonly settings: readonly string[];
  readonly registry: readonly string[];
}) {
  if (args.settings.length !== args.registry.length) {
    return yield* new PreviewError({
      message: "Pass one --settings and one --registry per machine.",
    });
  }
  const fs = yield* FileSystem.FileSystem;
  const now = yield* Clock.currentTimeMillis;
  const accountName = numbered("Account");
  const poolName = numbered("Pool");
  const inputs: PoolConversionInput[] = [];
  const books: AccountPoolBook[] = [];
  const machines = [];
  for (const [index, file] of args.settings.entries()) {
    const name = machineName(index);
    const settings = yield* fs.readFileString(file).pipe(
      Effect.flatMap(decodeSettings),
      Effect.orElseSucceed(() => null),
    );
    if (!settings) return yield* new PreviewError({ message: `Cannot read settings for ${name}.` });
    const registry = yield* fs.readFileString(args.registry[index]!).pipe(
      Effect.flatMap(decodeRegistry),
      Effect.orElseSucceed(() => null),
    );
    if (!registry) return yield* new PreviewError({ message: `Cannot read registry for ${name}.` });
    const input = { environmentId: EnvironmentId.make(name), now, settings, registry };
    inputs.push(input);
    books.push(convertToPools(input).book);
    // Aliases belong only in the output. Replacing names in the books would mask merge conflicts.
    const { report } = convertToPools({
      ...input,
      settings: { ...settings, environmentName: name },
      registry: {
        ...registry,
        accounts: Record.map(registry.accounts, (row) => ({ ...row, label: accountName(row.key) })),
        poolNames: Record.map(registry.poolNames, (row) => ({
          ...row,
          name: row.name && poolName(row.name),
        })),
      },
    });
    const alias = numbered("Copy");
    const copyName = (id: ProviderInstanceId) =>
      id === "claudeAgent" || id === "codex" ? id : alias(id);
    const instances = Object.values(settings.providerInstances);
    const labels = [
      ...Object.values(registry.accounts).map((row) => row.label),
      ...Object.values(registry.poolNames).map((row) => row.name),
      ...instances.map((row) => row.displayName),
    ];
    machines.push({
      name,
      ...report,
      copies: report.copies.map((copy) => ({
        ...copy,
        instanceId: copyName(copy.instanceId),
        sharesLoginOf: copy.sharesLoginOf && copyName(copy.sharesLoginOf),
      })),
      hidden: {
        environmentValues: instances.reduce((sum, row) => sum + (row.environment?.length ?? 0), 0),
        emails: labels.filter((label) => label?.includes("@")).length,
        apiKeys: report.copies.filter((copy) => copy.result === "apiKey").length,
      },
    });
  }
  const merged = books.reduce(mergePoolBooks, emptyPoolBook());
  const second = inputs.reduce((book, input) => convertToPools({ ...input, book }).book, merged);
  return {
    machines,
    totals: {
      accounts: merged.accounts.length,
      memberships: merged.memberships.length,
      pools: merged.pools.length,
    },
    differences: differences(books, merged, accountName, poolName),
    secondRunUnchanged: Equal.equals(merged, second),
  };
});

type Preview = Effect.Success<ReturnType<typeof preview>>;

function jsonReport(report: Preview) {
  const dependsOnMachineIds = [];
  const differences = [];
  for (const { candidates, ...diff } of report.differences) {
    differences.push(diff);
    if (candidates.length > 1) {
      const { values: _values, result: _result, ...subject } = diff;
      dependsOnMachineIds.push({ ...subject, candidates });
    }
  }
  return { ...report, differences, dependsOnMachineIds };
}

function formatReport(result: Preview) {
  const lines: string[] = [];
  for (const machine of result.machines) {
    lines.push(machine.name);
    for (const row of machine.follows) lines.push(`  ${row.provider} follows ${row.pool}`);
    for (const copy of machine.copies) {
      const label = copy.sharesLoginOf
        ? `shares login with ${copy.sharesLoginOf}`
        : (copy.account ?? (copy.result === "apiKey" ? "API key" : "unchanged"));
      lines.push(`  ${copy.instanceId} — ${label}${copy.pool ? ` in ${copy.pool}` : ""}`);
    }
    lines.push(`  Unchanged — ${machine.unchanged.join(", ")}`, ...machine.notes);
    const { environmentValues, emails, apiKeys } = machine.hidden;
    lines.push(
      `  Hidden — ${environmentValues} environment values, ${emails} emails, ${apiKeys} API keys`,
    );
  }
  for (const diff of result.differences) {
    const title = {
      keep: "Keep",
      switchAutomatically: "Automatic switching",
      name: "Name",
      icon: "Icon",
      color: "Color",
      membership: "Membership",
    }[diff.setting];
    const display = (value: typeof diff.result) => {
      if (value === null) return diff.setting === "membership" ? "not a member" : "unnamed";
      if (typeof value === "boolean") return value ? "on" : "off";
      if (typeof value === "number") return `${value}%`;
      if (typeof value === "string") return value;
      const { backup, order, keep } = value;
      const amount = !keep
        ? "pool default"
        : keep._tag === "percent"
          ? `${keep.left}%`
          : `$${keep.dollars}/day`;
      return `${backup ? "Backup" : "Primary"}, order ${order}, keep ${amount}`;
    };
    const values = Object.entries(diff.values).map(
      ([machine, value]) => `${machine} ${display(value)}`,
    );
    const subject =
      diff.setting === "membership"
        ? `${diff.account} in ${diff.pool}`
        : "pool" in diff
          ? diff.pool
          : diff.account;
    const outcome =
      diff.candidates.length > 1
        ? `depends on real machine IDs (${diff.candidates.map(display).join(" or ")})`
        : display(diff.result);
    lines.push(`${subject} — ${title} (${values.join(", ")}) → ${outcome}`);
  }
  const { accounts, memberships, pools } = result.totals;
  lines.push(`${accounts} accounts, ${memberships} memberships, ${pools} pools`);
  lines.push(result.secondRunUnchanged ? "Second run unchanged" : "Second run changed the book");
  return lines.join("\n");
}

const command = Command.make(
  "preview-pools",
  {
    settings: Flag.String("settings").pipe(Flag.atLeast(1)),
    registry: Flag.String("registry").pipe(Flag.atLeast(1)),
    json: Flag.Boolean("json").pipe(Flag.withDefault(false)),
  },
  (args) =>
    Effect.gen(function* () {
      const result = yield* preview(args);
      yield* Console.log(
        args.json ? yield* encodeReport(jsonReport(result)) : formatReport(result),
      );
    }),
);

const run = Command.runWith(command, { version: "0.0.0", renderErrors: false });
export const runPreviewPools = Effect.fn("runPreviewPools")(function* (args: readonly string[]) {
  yield* run(args).pipe(
    Effect.provide(CliConfig.layer({ builtIns: [GlobalFlag.Help] })),
    Effect.mapError((error) =>
      error._tag === "PreviewError"
        ? error
        : new PreviewError({ message: "Pass one --settings and one --registry per machine." }),
    ),
  );
});

if (import.meta.main) {
  Stdio.Stdio.use(({ args }) => Effect.flatMap(args, runPreviewPools)).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
