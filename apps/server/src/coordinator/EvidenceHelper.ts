// oxlint-disable effecttsgo/node-builtin-import -- Ids are minted with node:crypto's synchronous randomUUID.
import { CommandId, type ProjectId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  CoordinatorError,
  type CoordinatorCall,
  type CoordinatorCallId,
  type EvidenceSource,
} from "@t3tools/contracts/coordinator";
import {
  defaultInstanceIdForDriver,
  ProviderDriverKind,
} from "@t3tools/contracts/providerInstance";
import * as NodeCrypto from "node:crypto";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as CoordinatorStore from "../persistence/CoordinatorStore.ts";
import {
  BUNDLED_CLAUDE_MODEL_CATALOG,
  resolveClaudeModelSlug,
} from "../provider/ClaudeModelCatalog.ts";
import { nowIso, storeFailed, truncate, type GrantCaller } from "./CoordinatorGrant.ts";
import { CoordinatorRegistry } from "./CoordinatorRegistry.ts";

interface GatherInput {
  readonly question: string;
  readonly callId?: CoordinatorCallId;
  readonly workTools: boolean;
  readonly projectId?: ProjectId;
}

interface AttachInput {
  readonly callId?: CoordinatorCallId;
  readonly items: ReadonlyArray<{ readonly text: string; readonly source: EvidenceSource }>;
  readonly noWorkToolEvidence: boolean;
}

export class EvidenceHelper extends Context.Service<
  EvidenceHelper,
  {
    /** Launches the helper thread and returns at once; it reports through `attach`. */
    readonly gather: (
      caller: GrantCaller,
      input: GatherInput,
    ) => Effect.Effect<{ readonly helperThreadId: ThreadId }, CoordinatorError>;
    /** `helperThreadId` is the calling thread; only the helper a call names may attach to it. */
    readonly attach: (
      helperThreadId: ThreadId,
      input: AttachInput,
    ) => Effect.Effect<{ readonly attached: number }, CoordinatorError>;
  }
>()("t3/coordinator/EvidenceHelper") {}

const MAX_ITEMS = 12;
const TITLE_QUESTION_CHARS = 60;
const EVIDENCE_LABEL_MAX = 60;
const CALL_SCAN_LIMIT = 500;

const CLAUDE_DRIVER = ProviderDriverKind.make("claudeAgent");

const helperMessage = (input: GatherInput) =>
  [
    input.question,
    "Gather evidence from the repo, design decisions and memory. Label common-sense points as such, with source kind common-sense.",
    ...(input.workTools
      ? [
          "Also read Slack, Confluence and Jira, read-only, through mcp-gateway. If they hold nothing relevant, report with noWorkToolEvidence true.",
        ]
      : []),
    `Report through coordinator_attach_evidence with at most ${MAX_ITEMS} items, each with a source.`,
    "Never post, write or change anything.",
  ].join("\n\n");

const refused = (detail: string) => new CoordinatorError({ reason: "grant_refused", detail });

const make = Effect.gen(function* () {
  const launches = yield* ThreadLaunchService.ThreadLaunchService;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const registry = yield* CoordinatorRegistry;
  const store = yield* CoordinatorStore.CoordinatorStore;

  const saveCall = (call: CoordinatorCall, createdAt: string, updatedAt: string) =>
    store
      .putRecord({
        kind: "call",
        id: call.id,
        status: call.status,
        threadId: call.threadId,
        createdAt,
        updatedAt,
        body: call,
      })
      .pipe(Effect.mapError(storeFailed));

  const loadCall = (callId: CoordinatorCallId) =>
    store.getRecord("call", callId).pipe(
      Effect.mapError(storeFailed),
      Effect.flatMap(
        Option.match({
          onNone: () =>
            Effect.fail(new CoordinatorError({ reason: "not_found", detail: `no call ${callId}` })),
          onSome: Effect.succeed,
        }),
      ),
    );

  /** Runs `step` on the call inside one transaction so two attaches cannot interleave. */
  const modifyCall = <A>(
    find: Effect.Effect<
      Option.Option<Effect.Success<ReturnType<typeof loadCall>>>,
      CoordinatorError
    >,
    step: (call: CoordinatorCall) => Effect.Effect<A, CoordinatorError>,
    change: (call: CoordinatorCall) => CoordinatorCall,
  ) =>
    store
      .inTransaction(
        Effect.gen(function* () {
          const found = yield* find;
          if (Option.isNone(found))
            return yield* refused("no call names this thread as its helper");
          const record = found.value;
          const result = yield* step(record.body);
          yield* saveCall(change(record.body), record.createdAt, yield* nowIso);
          return result;
        }),
      )
      .pipe(
        Effect.mapError((error) =>
          error._tag === "CoordinatorError" ? error : storeFailed(error),
        ),
      );

  const gather = Effect.fn("EvidenceHelper.gather")(function* (
    caller: GrantCaller,
    input: GatherInput,
  ) {
    const coordinatorThreadId = yield* registry.coordinatorThreadId;
    if (coordinatorThreadId === null) {
      return yield* new CoordinatorError({
        reason: "not_configured",
        detail: "no coordinator thread is set",
      });
    }
    if (caller.kind === "thread" && caller.threadId !== coordinatorThreadId) {
      return yield* refused("only the coordinator asks for evidence");
    }
    const coordinatorThread = yield* projections.findThread(coordinatorThreadId).pipe(
      Effect.mapError(
        (cause) =>
          new CoordinatorError({
            reason: "source_unreadable",
            detail: truncate(cause.message, 500),
          }),
      ),
    );
    if (coordinatorThread === null) {
      return yield* new CoordinatorError({
        reason: "not_found",
        detail: `coordinator thread ${coordinatorThreadId} does not exist`,
      });
    }
    // A missing call is found before the launch so it leaves no helper behind.
    if (input.callId !== undefined) yield* loadCall(input.callId);

    const launched = yield* launches
      .launch({
        origin: "evidence-helper",
        commandId: CommandId.make(`coordinator-evidence-helper:${NodeCrypto.randomUUID()}`),
        parentThreadId: coordinatorThreadId,
        projectId: input.projectId ?? coordinatorThread.projectId,
        title: `Evidence: ${[...input.question].slice(0, TITLE_QUESTION_CHARS).join("")}`,
        titleRenamed: true,
        modelSelection: {
          instanceId: defaultInstanceIdForDriver(CLAUDE_DRIVER),
          model: resolveClaudeModelSlug(BUNDLED_CLAUDE_MODEL_CATALOG, "sonnet"),
        },
        runtimeMode: coordinatorThread.runtimeMode,
        interactionMode: "default",
        workspaceStrategy: { type: "root" },
        initialMessage: { text: helperMessage(input), attachments: [] },
        createdBy: "system",
        creationSource: "server",
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new CoordinatorError({
              reason: "store_failed",
              detail: truncate(`could not launch the evidence helper: ${cause.message}`, 500),
            }),
        ),
      );
    const helperThreadId = launched.threadId;

    yield* registry.oversee({
      threadId: helperThreadId,
      reason: "evidence-helper",
      createdBy: "coordinator",
    });
    if (input.callId !== undefined) {
      yield* modifyCall(
        Effect.asSome(loadCall(input.callId)),
        () => Effect.void,
        (current) => ({ ...current, helperThreadId }),
      );
    }
    return { helperThreadId };
  });

  const attach = Effect.fn("EvidenceHelper.attach")(function* (
    helperThreadId: ThreadId,
    input: AttachInput,
  ) {
    if (input.items.length > MAX_ITEMS) {
      return yield* new CoordinatorError({
        reason: "call_card_invalid",
        detail: `at most ${MAX_ITEMS} evidence items, got ${input.items.length}`,
      });
    }
    const find =
      input.callId === undefined
        ? store.listRecords({ kind: "call", limit: CALL_SCAN_LIMIT }).pipe(
            Effect.mapError(storeFailed),
            Effect.map((records) =>
              Option.fromNullishOr(
                records.find((record) => record.body.helperThreadId === helperThreadId),
              ),
            ),
          )
        : Effect.asSome(loadCall(input.callId));
    yield* modifyCall(
      find,
      (call) =>
        call.helperThreadId === helperThreadId
          ? Effect.void
          : Effect.fail(refused("this thread is not the evidence helper of that call")),
      (call) => ({
        ...call,
        evidence: [
          ...call.evidence,
          ...input.items.map(({ text, source }) => ({
            label: truncate(text, EVIDENCE_LABEL_MAX),
            tone: "info" as const,
            source,
          })),
        ],
        evidenceNote: input.noWorkToolEvidence ? "no-work-tool-evidence" : call.evidenceNote,
      }),
    );
    // The evidence is already on the call, so a failed archive must not make the helper report again.
    yield* threads
      .dispatch({
        type: "thread.archive",
        commandId: CommandId.make(`coordinator-evidence-archive:${helperThreadId}`),
        threadId: helperThreadId,
      })
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not archive the evidence helper thread.", { cause }),
        ),
      );
    return { attached: input.items.length };
  });

  return { gather, attach };
});

export const layer = Layer.effect(EvidenceHelper, make);
