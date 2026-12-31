// oxlint-disable effecttsgo/node-builtin-import -- Ids are minted with node:crypto's synchronous randomUUID.
import * as NodeCrypto from "node:crypto";

import { AccountKey } from "@t3tools/contracts/accounts";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
} from "@t3tools/contracts/orchestrationV2";
import { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { stableStringify } from "@t3tools/shared/relaySigning";
import { truncate } from "@t3tools/shared/String";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import type { McpInvocationScope } from "../../mcp/McpInvocationContext.ts";
import { runtimeModeRank } from "../../mcp/delegatedTaskModes.ts";
import {
  ACCOUNT_ASK_NOTE,
  REPEAT_OPEN_QUESTIONS,
} from "../../orchestration-v2/needsYouQuestions.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import {
  latestActiveRun,
  ThreadManagementService,
} from "../../orchestration-v2/ThreadManagementService.ts";
import { forkParked } from "../../serverActivation.ts";
import { AccountTurnPlannerSlot } from "../switching/AccountTurnPlanner.ts";
import { ACCOUNT_ASK_PREFIX, type AccountGrant, AccountAskSlot } from "./accountGrant.ts";

/** The tools whose refusal can be asked. Each starts one piece of work. */
export const ASKABLE_TOOLS: ReadonlySet<string> = new Set([
  "delegate_task",
  "create_threads",
  "t3_thread_launch",
  "t3_thread_fresh_handoff",
]);

const Args = Schema.Record(Schema.String, Schema.Unknown);
const RAN: ReadonlySet<string> = new Set(["running", "waiting", "completed"]);
const isRuntimeMode = Schema.is(RuntimeMode);

const Request = Schema.Union([
  Schema.TaggedStruct("tool", {
    tool: Schema.String,
    args: Args,
    scope: Schema.Struct({
      environmentId: EnvironmentId,
      requestNamespace: Schema.String,
      capabilities: Schema.Array(Schema.String),
      issuedAt: Schema.Number,
      thread: Schema.Unknown,
    }),
    askedRunId: Schema.NullOr(RunId),
  }),
  Schema.TaggedStruct("turn", { targetThreadId: ThreadId, runId: RunId }),
]);
type Request = typeof Request.Type;
type ToolRequest = Extract<Request, { _tag: "tool" }>;

const encodeRequest = Schema.encodeSync(Schema.fromJsonString(Request));
const decodeRequest = Schema.decodeUnknownOption(Schema.fromJsonString(Request));

export type ToolReplay = (input: {
  readonly tool: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly scope: McpInvocationScope;
  readonly grant: AccountGrant;
}) => Effect.Effect<{ readonly failed: boolean; readonly text: string }>;

export interface AccountAsk {
  readonly id: string;
  readonly threadId: ThreadId;
  readonly chatTitle: string;
  readonly accountName: string;
  /** The agent's own name for the work, to be shown as the agent's. */
  readonly words: string;
  readonly limitUsd: number | null;
  readonly createdAt: string;
}

interface Row {
  readonly id: string;
  readonly thread_id: string;
  readonly account_key: string;
  readonly request_key: string;
  readonly request_json: string;
  readonly words: string;
  readonly limit_usd: number | null;
  readonly state: string;
  readonly reason: string | null;
  readonly created_at: string;
}

const textOf = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : "");

const WHO_RUNS = new Set([
  "target",
  "modelSelection",
  "account",
  "pool",
  "clientRequestId",
  "mode",
]);

/** Everything a call asked for but who runs it. A field missed above leaves a card open. */
function workOf(tool: string, args: Readonly<Record<string, unknown>>) {
  const strip = (value: object) =>
    Object.fromEntries(Object.entries(value).filter(([key]) => !WHO_RUNS.has(key)));
  const threads = Array.isArray(args.threads) ? args.threads.map(strip) : args.threads;
  return `${tool}:${stableStringify(strip({ ...args, threads }))}`;
}

/** What the card says about a tool call, or null when the call would start more than one thing. */
function askFacts(args: Readonly<Record<string, unknown>>) {
  const threads = args.threads;
  if (Array.isArray(threads) && threads.length !== 1) return null;
  const one = (Array.isArray(threads) ? threads[0] : args) as Readonly<Record<string, unknown>>;
  const parts = [one.title, one.task, one.prompt, one.message, one.file];
  const words = parts.map(textOf).filter(Boolean).join(": ") || "New chat";
  const limit = one.driverBudgetUsd;
  return {
    words: truncate(words.replace(/\s+/g, " "), 2_000),
    limitUsd: typeof limit === "number" ? limit : null,
  };
}

/** Drops a mode the asker no longer has, so the start takes the smaller one. */
function narrowArgs(
  args: Readonly<Record<string, unknown>>,
  current: Pick<OrchestrationV2AppThread, "runtimeMode" | "interactionMode">,
): Readonly<Record<string, unknown>> {
  const narrow = (value: Readonly<Record<string, unknown>>) => {
    const narrowed = { ...value };
    const asked = value.runtimeMode;
    if (isRuntimeMode(asked) && runtimeModeRank(asked) > runtimeModeRank(current.runtimeMode))
      delete narrowed.runtimeMode;
    if (value.interactionMode === "default" && current.interactionMode === "plan")
      delete narrowed.interactionMode;
    return narrowed;
  };
  const threads = args.threads;
  return Array.isArray(threads) ? { ...narrow(args), threads: threads.map(narrow) } : narrow(args);
}

export class AccountAsks extends Context.Service<
  AccountAsks,
  {
    readonly setReplay: (replay: ToolReplay) => Effect.Effect<void>;
    /** Returns the reply for the agent, or null when this request stays a plain refusal. */
    readonly fileTool: (input: {
      readonly tool: string;
      readonly args: Readonly<Record<string, unknown>>;
      readonly scope: McpInvocationScope;
      readonly accountKey: AccountKey;
    }) => Effect.Effect<string | null>;
    /** For a session the owner check refused on the account the chat's agent named. */
    readonly fileTurn: NonNullable<(typeof AccountAskSlot)["Service"]["current"]>["fileTurn"];
    readonly started: (
      threadId: ThreadId,
      tool: string,
      args: Readonly<Record<string, unknown>>,
    ) => Effect.Effect<void>;
    readonly withdraw: NonNullable<(typeof AccountAskSlot)["Service"]["current"]>["withdraw"];
    readonly open: Effect.Effect<ReadonlyArray<AccountAsk>>;
    /** False when the question is no longer open. */
    readonly answer: (id: string, allow: boolean, note: string | null) => Effect.Effect<boolean>;
    readonly changes: Stream.Stream<void>;
    /** Finishes answers a restart cut short, and closes cards as chats change. */
    readonly start: Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/accounts/ask/AccountAsks") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagementService;
  const slot = yield* AccountTurnPlannerSlot;
  const changes = yield* PubSub.unbounded<void>();
  const changed = PubSub.publish(changes, undefined).pipe(Effect.asVoid);
  let replay: ToolReplay | null = null;

  const rows = (state: string) =>
    sql<Row>`SELECT * FROM account_asks WHERE state = ${state} ORDER BY created_at`.pipe(
      Effect.orDie,
    );

  /** Moves a row only from the state the caller saw, so two answers cannot both act. */
  const move = (id: string, from: string, to: string, reason: string | null = null) =>
    sql<{ id: string }>`
      UPDATE account_asks SET state = ${to}, reason = COALESCE(${reason}, reason)
      WHERE id = ${id} AND state = ${from} RETURNING id
    `.pipe(
      Effect.orDie,
      Effect.map((moved) => moved.length > 0),
    );

  const account = Effect.fnUntraced(function* (key: string) {
    const planner = slot.current;
    if (!planner?.waitSnapshot) return { name: key, removed: false };
    const { book } = yield* planner.waitSnapshot;
    const found = book.accounts.find((row) => row.key === key);
    return {
      name: found?.settings.name ?? key,
      removed: found === undefined || found.existence.removed,
    };
  });

  const liveThread = (threadId: string) =>
    projections.findThread(ThreadId.make(threadId)).pipe(
      Effect.orDie,
      Effect.map((thread) =>
        thread === null || thread.deletedAt !== null || thread.archivedAt !== null ? null : thread,
      ),
    );

  /** Never the refused chat itself: a message there starts another turn that is refused. */
  const listener = Effect.fnUntraced(function* (row: Row) {
    const request = Option.getOrUndefined(decodeRequest(row.request_json));
    if (request?._tag !== "turn" || request.targetThreadId !== row.thread_id)
      return ThreadId.make(row.thread_id);
    const records = yield* projections
      .getThreadRecords(request.targetThreadId, ["runs", "messages"])
      .pipe(Effect.orDie);
    const run = records.runs.find((candidate) => candidate.id === request.runId);
    const sender = records.messages.find(({ id }) => id === run?.userMessageId)?.senderThreadId;
    if (!sender || sender === request.targetThreadId) return null;
    return (yield* liveThread(sender)) ? sender : null;
  });

  /** Never fails the caller: a note that cannot be sent is logged and tried again after a restart. */
  const tell = Effect.fnUntraced(function* (row: Row, outcome: string, text: string) {
    const threadId = yield* listener(row);
    if (threadId === null) return true;
    return yield* threads
      .dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`${ACCOUNT_ASK_NOTE}${row.id}:${outcome}`),
        threadId,
        messageId: MessageId.make(`${ACCOUNT_ASK_NOTE}${row.id}:${outcome}`),
        text: `[RuCode, about your request to use an account] ${text}\n${REPEAT_OPEN_QUESTIONS}`,
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      })
      .pipe(
        Effect.as(true),
        Effect.catch((error) =>
          Effect.logWarning("Could not tell the chat about its account request", {
            id: row.id,
            reason: error._tag,
          }).pipe(Effect.as(false)),
        ),
      );
  });

  const close = Effect.fnUntraced(function* (row: Row, from: string, why: string | null) {
    if (!(yield* move(row.id, from, "closed", why))) return;
    if (why !== null) yield* tell(row, "closed", why);
    yield* changed;
  });

  const targetOf = (request: Request, row: Row) =>
    request._tag === "turn" ? request.targetThreadId : ThreadId.make(row.thread_id);

  /** Why an open card is no longer needed: a note for the agent, "" for none, null while needed. */
  const stale = Effect.fnUntraced(function* (row: Row, request: Request) {
    const asker = yield* liveThread(row.thread_id);
    const target =
      request._tag === "turn" ? yield* liveThread(request.targetThreadId) : (asker ?? null);
    if (asker === null || target === null) return "";
    if (request._tag === "turn") {
      if (
        target.personAccountPick?.threadId === target.id &&
        target.personAccountPick.accountKey === row.account_key
      )
        return "";
      // The chat has since run some other way, so sending the old message again is not wanted.
      const { runs } = yield* projections.getThreadRecords(target.id, ["runs"]).pipe(Effect.orDie);
      const refused = runs.find((run) => run.id === request.runId)?.ordinal ?? 0;
      if (runs.some((run) => run.ordinal > refused && RAN.has(run.status))) return "";
    }
    if ((yield* account(row.account_key)).removed)
      return "That account was removed, so the request is closed and nothing was started.";
    return null;
  });

  const settle = Effect.fnUntraced(function* (row: Row, outcome: string, text: string) {
    if (yield* tell(row, outcome, text)) yield* move(row.id, row.state, "done");
    yield* changed;
  });

  const startTool = Effect.fnUntraced(function* (
    row: Row,
    request: ToolRequest,
    asker: OrchestrationV2AppThread,
    name: string,
  ) {
    if (replay === null) return;
    const result = yield* replay({
      tool: request.tool,
      args: narrowArgs(request.args, asker),
      scope: {
        environmentId: request.scope.environmentId,
        requestNamespace: request.scope.requestNamespace,
        capabilities: new Set(request.scope.capabilities) as McpInvocationScope["capabilities"],
        issuedAt: request.scope.issuedAt,
        thread: request.scope.thread as McpInvocationScope["thread"],
        client: undefined,
      },
      grant: {
        accountKey: AccountKey.make(row.account_key),
        askedRunId: request.askedRunId,
        crossings: [],
      },
    });
    yield* settle(
      row,
      "answered",
      result.failed
        ? `The person allowed ${name}, but the start failed: ${truncate(result.text, 1000)}`
        : `The person allowed ${name}, and your request has started: ${truncate(result.text, 1000)}`,
    );
  });

  const resendTurn = Effect.fnUntraced(function* (
    row: Row,
    request: Extract<Request, { _tag: "turn" }>,
    name: string,
  ) {
    const target = request.targetThreadId;
    const records = yield* projections
      .getThreadRecords(target, ["runs", "messages"])
      .pipe(Effect.orDie);
    const run = records.runs.find((candidate) => candidate.id === request.runId);
    const message = records.messages.find((candidate) => candidate.id === run?.userMessageId);
    if (!run || !message)
      return yield* close(
        row,
        row.state,
        "The request can no longer be found, so nothing was started.",
      );
    const id = `${ACCOUNT_ASK_PREFIX}${row.id}`;
    const sent = yield* threads
      .dispatch({
        type: "thread.account-choice.set",
        commandId: CommandId.make(`${id}:pick`),
        threadId: target,
        createdBy: "user",
        choice: { _tag: "picked", accountKey: AccountKey.make(row.account_key) },
      })
      .pipe(
        Effect.andThen(
          threads.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`${id}:resend`),
            threadId: target,
            messageId: MessageId.make(id),
            text: message.text,
            attachments: message.attachments,
            ...(message.senderThreadId && { senderThreadId: message.senderThreadId }),
            ...(run.outputSchema && { outputSchema: run.outputSchema }),
            dispatchMode: { type: "queue_after_active" },
            createdBy: message.createdBy,
            creationSource: "server",
          }),
        ),
        Effect.as(null),
        Effect.catch((error) => Effect.succeed(error.message)),
      );
    if (sent !== null)
      return yield* close(
        row,
        row.state,
        `The person allowed ${name}, but the start failed: ${sent}`,
      );
    yield* settle(
      row,
      "answered",
      `The person allowed ${name}. Your request is running again in thread ${target}. It will not wake you: read it with t3_thread_wait.`,
    );
  });

  const act = Effect.fnUntraced(function* (row: Row) {
    const request = decodeRequest(row.request_json);
    if (Option.isNone(request))
      return yield* close(row, row.state, "RuCode could not read the stored request.");
    const { name } = yield* account(row.account_key);
    if (row.state === "denying") {
      return yield* settle(
        row,
        "answered",
        `The person said no to ${name}${row.reason ? `, writing: “${row.reason}”` : ""}. Choose an allowed way, such as leaving out the account.`,
      );
    }
    const asker = yield* liveThread(row.thread_id);
    if (asker === null) return yield* close(row, row.state, null);
    if ((yield* account(row.account_key)).removed)
      return yield* close(
        row,
        row.state,
        "That account was removed, so the request is closed and nothing was started.",
      );
    if (request.value._tag === "tool") return yield* startTool(row, request.value, asker, name);
    yield* resendTurn(row, request.value, name);
  });

  const running = (row: Row) =>
    act(row).pipe(
      Effect.catchCause((cause) =>
        Effect.logError("Could not finish an account request", { id: row.id, cause }),
      ),
    );

  const answer = Effect.fn("AccountAsks.answer")(function* (
    id: string,
    allow: boolean,
    note: string | null,
  ) {
    const state = allow ? "starting" : "denying";
    const [open] = (yield* rows("open")).filter((candidate) => candidate.id === id);
    const request = open && decodeRequest(open.request_json);
    if (open && request && Option.isSome(request)) {
      const why = yield* stale(open, request.value);
      if (why !== null) {
        yield* close(open, "open", why || null);
        return false;
      }
    }
    if (!(yield* move(id, "open", state, allow ? null : note?.trim() || null))) return false;
    yield* changed;
    const [row] = (yield* rows(state)).filter((candidate) => candidate.id === id);
    if (row) yield* running(row);
    return true;
  });

  const asked = (id: string) =>
    `The person has been asked, on a card in this chat and on Needs you. Go on with whatever else you can; you will be told the answer. To withdraw, call task_cancel with taskId ${ACCOUNT_ASK_PREFIX}${id}.`;

  const insert = Effect.fnUntraced(function* (input: {
    readonly id: string;
    readonly threadId: ThreadId;
    readonly accountKey: AccountKey;
    readonly requestKey: string;
    readonly request: Request;
    readonly words: string;
    readonly limitUsd: number | null;
  }) {
    yield* sql`
      UPDATE account_asks SET state = 'closed'
      WHERE thread_id = ${input.threadId} AND request_key = ${input.requestKey} AND state = 'open'
    `.pipe(Effect.orDie);
    const createdAt = DateTime.formatIso(yield* DateTime.now);
    yield* sql`
      INSERT INTO account_asks
        (id, thread_id, account_key, request_key, request_json, words, limit_usd, state, created_at)
      VALUES (${input.id}, ${input.threadId}, ${input.accountKey}, ${input.requestKey},
        ${encodeRequest(input.request)}, ${input.words}, ${input.limitUsd}, 'open', ${createdAt})
    `.pipe(Effect.orDie);
    yield* changed;
    return asked(input.id);
  });

  const fileTool: AccountAsks["Service"]["fileTool"] = Effect.fn("AccountAsks.fileTool")(
    function* ({ tool, args, scope, accountKey }) {
      const facts = askFacts(args);
      const caller = scope.thread;
      // A linked machine's call, or a batch, stays refused.
      if (!facts || !caller || scope.client !== undefined || replay === null) return null;
      const records = yield* projections
        .getThreadRecords(caller.threadId, ["runs"])
        .pipe(Effect.orDie);
      const id = NodeCrypto.randomUUID();
      const own = textOf(args.clientRequestId);
      return yield* insert({
        id,
        threadId: caller.threadId,
        accountKey,
        requestKey: own ? `${tool}:${own}` : workOf(tool, args),
        words: facts.words,
        limitUsd: facts.limitUsd,
        request: {
          _tag: "tool",
          tool,
          // A replay must not block on the helper, and its ids must not change between attempts.
          args: {
            ...args,
            ...(tool !== "t3_thread_fresh_handoff" && {
              clientRequestId: own || `${ACCOUNT_ASK_PREFIX}${id}`,
            }),
            ...(tool === "delegate_task" && { mode: "async" }),
          },
          scope: {
            environmentId: scope.environmentId,
            requestNamespace: scope.requestNamespace,
            capabilities: [...scope.capabilities],
            issuedAt: scope.issuedAt,
            thread: caller,
          },
          askedRunId: (latestActiveRun(records) ?? records.runs.at(-1))?.id ?? null,
        },
      });
    },
  );

  const fileTurn: AccountAsks["Service"]["fileTurn"] = Effect.fn("AccountAsks.fileTurn")(
    function* ({ threadId, runId, accountKey }: Parameters<AccountAsks["Service"]["fileTurn"]>[0]) {
      const target = yield* liveThread(threadId);
      // A pool that moved the chat here was not the agent's choice, so it is refused as before.
      if (target?.agentAccountPick?.accountKey !== accountKey) return null;
      // A later message to the refused chat must not take the place of its task.
      const waiting = (yield* rows("open")).find(
        (row) => row.request_key === `turn:${threadId}` && row.account_key === accountKey,
      );
      if (waiting)
        return "The person was already asked about this chat. Allow sends only its first message, so send this one again after that.";
      const { parentThreadId, relationshipToParent } = target.lineage;
      const parent =
        relationshipToParent === "subagent" && parentThreadId
          ? yield* liveThread(parentThreadId)
          : null;
      return yield* insert({
        id: NodeCrypto.randomUUID(),
        threadId: parent?.id ?? threadId,
        accountKey,
        requestKey: `turn:${threadId}`,
        words: truncate(target.title, 200),
        limitUsd: null,
        request: { _tag: "turn", targetThreadId: threadId, runId },
      });
    },
  );

  const open = Effect.gen(function* () {
    const listed: Array<AccountAsk> = [];
    for (const row of yield* rows("open")) {
      const request = decodeRequest(row.request_json);
      const why = Option.isNone(request) ? "" : yield* stale(row, request.value);
      if (why !== null) {
        yield* close(row, "open", why || null);
        continue;
      }
      const asker = yield* liveThread(row.thread_id);
      listed.push({
        id: row.id,
        threadId: ThreadId.make(row.thread_id),
        chatTitle: asker?.title ?? "",
        accountName: (yield* account(row.account_key)).name,
        words: row.words,
        limitUsd: row.limit_usd,
        createdAt: row.created_at,
      });
    }
    return listed;
  });

  /** A person or an agent stopping the chat, or the chat going away, ends its questions. */
  const onEvent = Effect.fnUntraced(function* (event: OrchestrationV2DomainEvent) {
    const stopped =
      event.type === "turn-item.updated" && event.payload.type === "run_interrupt_request";
    if (!stopped && event.type !== "thread.archived" && event.type !== "thread.deleted") return;
    for (const row of yield* rows("open")) {
      const request = decodeRequest(row.request_json);
      if (Option.isNone(request)) continue;
      if (event.threadId === row.thread_id || event.threadId === targetOf(request.value, row))
        yield* close(row, "open", null);
    }
  });

  const start = Effect.gen(function* () {
    yield* forkParked(
      threads
        .streamReactorEvents("withTurnItems")
        .pipe(Stream.runForEach(onEvent), Effect.ignoreCause({ log: true })),
    );
    yield* forkParked(
      Effect.forEach([...(yield* rows("starting")), ...(yield* rows("denying"))], running, {
        discard: true,
      }),
    );
  });

  const withdraw: AccountAsks["Service"]["withdraw"] = (id, threadId) =>
    sql`
      UPDATE account_asks SET state = 'closed'
      WHERE id = ${id} AND thread_id = ${threadId} AND state = 'open' RETURNING id
    `.pipe(
      Effect.orDie,
      Effect.tap((closed) => (closed.length > 0 ? changed : Effect.void)),
      Effect.map((closed) => closed.length > 0),
    );
  (yield* AccountAskSlot).current = { fileTurn, withdraw };

  const setReplay = (next: ToolReplay) => Effect.sync(() => void (replay = next));

  const started = Effect.fnUntraced(function* (
    threadId: ThreadId,
    tool: string,
    args: Readonly<Record<string, unknown>>,
  ) {
    const work = workOf(tool, args);
    for (const row of yield* rows("open")) {
      const request = Option.getOrUndefined(decodeRequest(row.request_json));
      if (row.thread_id !== threadId || request?._tag !== "tool") continue;
      if (workOf(request.tool, request.args) === work) yield* close(row, "open", null);
    }
  });

  return AccountAsks.of({
    setReplay,
    fileTool,
    fileTurn,
    started,
    withdraw,
    open,
    answer,
    changes: Stream.fromPubSub(changes),
    start,
  });
});

export const layer = Layer.effect(AccountAsks, make);
