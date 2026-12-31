import {
  type AccountSwitchList,
  type AccountSwitchListInput,
  AccountSwitchRecord,
  AccountSwitchingError,
} from "@t3tools/contracts/accountSwitching";
import { mergeSwitchLists, SWITCH_LOG_RETENTION_DAYS } from "@t3tools/shared/accountSwitching";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../../config.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import { forkParked } from "../../serverActivation.ts";

const RETENTION_MS = Duration.toMillis(Duration.days(SWITCH_LOG_RETENTION_DAYS));
const PRUNE_INTERVAL = Duration.hours(24);
const STREAM_RETRY_INTERVAL = Duration.seconds(10);
const DEFAULT_LIMIT = 50;

const Line = Schema.fromJsonString(Schema.toCodecJson(AccountSwitchRecord));
const decodeLine = Schema.decodeUnknownOption(Line);
const encodeLine = Schema.encodeSync(Line);

export class AccountSwitchLog extends Context.Service<
  AccountSwitchLog,
  {
    readonly list: (
      input: AccountSwitchListInput,
    ) => Effect.Effect<AccountSwitchList, AccountSwitchingError>;
  }
>()("t3/accounts/switching/AccountSwitchLog") {}

const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const filePath = path.join(config.stateDir, "accounts", "switches.ndjson");
  const writes = yield* Semaphore.make(1);
  const records = new Map<string, AccountSwitchRecord>();
  // Set while an unreadable file is still in place, which no write may then touch.
  let unavailable = false;

  // Colons are not valid in Windows file names, so the time is in ISO basic form.
  const moveAside = Effect.fn("AccountSwitchLog.moveAside")(function* (cause: unknown) {
    const at = DateTime.formatIso(yield* DateTime.now).replaceAll(":", "");
    yield* Effect.logWarning("Moving the unreadable account switch log aside", { cause });
    yield* fileSystem.rename(filePath, `${filePath}.unreadable-${at}`).pipe(
      Effect.catch((error) => {
        unavailable = true;
        return Effect.logWarning("Could not move the account switch log aside", { cause: error });
      }),
    );
  });

  const load = Effect.fn("AccountSwitchLog.load")(function* () {
    const text = yield* fileSystem.readFileString(filePath).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed(""),
      ),
      Effect.catch((error) => moveAside(error).pipe(Effect.as(""))),
    );
    const written = text.split("\n").filter((line) => line.trim() !== "");
    for (const line of written) {
      const record = decodeLine(line);
      if (Option.isSome(record)) records.set(record.value.switchId, record.value);
    }
    // A few bad lines are torn writes; none decoding means this is not a switch log.
    if (written.length > 0 && records.size === 0) yield* moveAside("no line decodes");
  });

  const prune = Effect.fn("AccountSwitchLog.prune")(
    function* () {
      const cutoffMs = (yield* Clock.currentTimeMillis) - RETENTION_MS;
      yield* Effect.gen(function* () {
        for (const [switchId, record] of records) {
          if (DateTime.toEpochMillis(record.at) < cutoffMs) records.delete(switchId);
        }
        if (unavailable) return;
        yield* writeFileStringAtomically({
          filePath,
          contents: Array.from(records.values(), (record) => `${encodeLine(record)}\n`),
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
        );
      }).pipe(writes.withPermits(1));
    },
    Effect.catch((cause) => Effect.logWarning("Could not prune the account switch log", { cause })),
  );

  const append = Effect.fn("AccountSwitchLog.append")(
    function* (record: AccountSwitchRecord) {
      yield* Effect.gen(function* () {
        records.set(record.switchId, record);
        if (unavailable) return;
        yield* fileSystem.makeDirectory(path.dirname(filePath), { recursive: true });
        yield* fileSystem.writeFileString(filePath, `${encodeLine(record)}\n`, { flag: "a" });
      }).pipe(writes.withPermits(1));
    },
    Effect.catch((cause) => Effect.logWarning("Could not record an account switch", { cause })),
  );

  const list = Effect.fn("AccountSwitchLog.list")(function* (input: AccountSwitchListInput) {
    const nowMs = yield* Clock.currentTimeMillis;
    const sinceMs = DateTime.toEpochMillis(input.since);
    if (sinceMs > nowMs || sinceMs < nowMs - RETENTION_MS) {
      return yield* new AccountSwitchingError({
        reason: "invalidRange",
        message: `The range must start within the last ${SWITCH_LOG_RETENTION_DAYS} days.`,
      });
    }
    if (unavailable) {
      return yield* new AccountSwitchingError({
        reason: "logUnavailable",
        message: "The account switch log cannot be read.",
      });
    }
    const accounts = input.accountKeys === undefined ? null : new Set(input.accountKeys);
    const matching = Array.from(records.values()).filter(
      (record) =>
        DateTime.toEpochMillis(record.at) >= sinceMs &&
        (input.threadId === undefined || record.threadId === input.threadId) &&
        (accounts === null ||
          (record.fromAccountKey && accounts.has(record.fromAccountKey)) ||
          accounts.has(record.toAccountKey)),
    );
    return { switches: mergeSwitchLists([matching]).slice(0, input.limit ?? DEFAULT_LIMIT) };
  });

  yield* load();
  yield* prune();
  // Each retry reopens from the latest sequence, so moves made during an outage go unrecorded.
  yield* orchestrator.streamDomainEvents.pipe(
    Stream.tapError((cause) =>
      Effect.logWarning("Lost the account switch event stream, reopening it", { cause }),
    ),
    Stream.retry(Schedule.spaced(STREAM_RETRY_INTERVAL)),
    Stream.runForEach((event) =>
      event.type === "turn-item.updated" && event.payload.type === "account_switch"
        ? append(event.payload.switch)
        : Effect.void,
    ),
    Effect.catch((cause) => Effect.logWarning("Stopped recording account switches", { cause })),
    forkParked,
  );
  yield* prune().pipe(Effect.schedule(Schedule.spaced(PRUNE_INTERVAL)), forkParked);

  return AccountSwitchLog.of({ list });
});

export const layer = Layer.effect(AccountSwitchLog, make);
