#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AccountKey,
  AccountLabel,
  AccountPoolKey,
  AccountProvider,
  AccountRegistryEntry,
  AccountSignInOrigin,
  EnvironmentId,
  MachineAccountScope,
  ProviderInstanceId,
  ServerSettings,
  type AccountPoolBook,
} from "@t3tools/contracts";
import { emptyPoolBook, mergePoolBooks } from "@t3tools/shared/accountPoolBook";
import { fromLenientJson } from "@t3tools/shared/schemaJson";
import * as Clock from "effect/Clock";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FileSystem from "effect/FileSystem";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import * as Stdio from "effect/Stdio";
import { CliConfig, Command, Flag, GlobalFlag } from "effect/cli";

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

function differences(
  books: readonly AccountPoolBook[],
  merged: AccountPoolBook,
  accountName: (key: string) => string,
  poolName: (key: string) => string,
) {
  const differences = [];
  for (const pool of merged.pools) {
    const values = books.flatMap((book) => {
      const row = book.pools.find((row) => row.id === pool.id);
      return row ? [row.settings] : [];
    });
    for (const setting of ["keep", "switchAutomatically", "name"] as const) {
      const read = (row: typeof pool.settings) => {
        if (setting === "name") return row.name && poolName(row.name);
        if (setting === "switchAutomatically") return row.switchAutomatically;
        return row.keep._tag === "percent" ? row.keep.left : row.keep.dollars;
      };
      if (new Set(values.map(read)).size < 2) continue;
      const name = pool.settings.name
        ? poolName(pool.settings.name)
        : pool.settings.owner !== "personal"
          ? "Company"
          : pool.provider === "codex"
            ? "Codex"
            : "Personal";
      differences.push({
        pool: name,
        setting,
        values: Object.fromEntries(values.map((row) => [row.stamp.by, read(row)])),
        result: read(pool.settings),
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
      });
    }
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
    const name = `Machine ${index + 1}`;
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

function formatReport(result: Effect.Success<ReturnType<typeof preview>>) {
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
    }[diff.setting];
    const display = (value: typeof diff.result) =>
      typeof value === "boolean"
        ? value
          ? "on"
          : "off"
        : typeof value === "number"
          ? `${value}%`
          : (value ?? "unnamed");
    const values = Object.entries(diff.values).map(
      ([machine, value]) => `${machine} ${display(value)}`,
    );
    lines.push(
      `${"pool" in diff ? diff.pool : diff.account} — ${title} (${values.join(", ")}) → ${display(diff.result)}`,
    );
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
      yield* Console.log(args.json ? yield* encodeReport(result) : formatReport(result));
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
