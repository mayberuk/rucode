import { AuthRequestsAnswerScope } from "@t3tools/contracts/auth";
import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import {
  PendingInboxAlreadyAnsweredError,
  PendingInboxNotAnswerableError,
  PendingInboxNotFoundError,
} from "@t3tools/contracts/pendingRequestInbox";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as HttpEffect from "effect/http/HttpEffect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import {
  annotateEnvironmentRequest,
  failEnvironmentInternal,
  requireEnvironmentScope,
} from "../auth/http.ts";
import * as PendingRequestInbox from "./PendingRequestInbox.ts";

const isRefusal = Schema.is(
  Schema.Union([
    PendingInboxAlreadyAnsweredError,
    PendingInboxNotFoundError,
    PendingInboxNotAnswerableError,
  ]),
);
type Refusal =
  | PendingInboxAlreadyAnsweredError
  | PendingInboxNotFoundError
  | PendingInboxNotAnswerableError;

const noStore = HttpEffect.appendPreResponseHandler((_request, response) =>
  Effect.succeed(HttpServerResponse.setHeader(response, "cache-control", "no-store")),
);

export const layer = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "pendingRequests",
  Effect.fnUntraced(function* (handlers) {
    const inbox = yield* PendingRequestInbox.PendingRequestInbox;
    return handlers
      .handle(
        "list",
        Effect.fn("environment.pendingRequests.list")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.name);
          yield* requireEnvironmentScope(AuthRequestsAnswerScope);
          yield* noStore;
          return yield* inbox
            .list()
            .pipe(Effect.catch((cause) => failEnvironmentInternal("internal_error", cause)));
        }),
      )
      .handle(
        "answer",
        Effect.fn("environment.pendingRequests.answer")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.name);
          yield* requireEnvironmentScope(AuthRequestsAnswerScope);
          yield* noStore;
          const answered = inbox.answer({
            threadId: args.params.threadId,
            requestId: args.params.requestId,
            body: args.payload,
          });
          return yield* answered.pipe(
            Effect.catchIf(
              (cause): cause is Exclude<Effect.Error<typeof answered>, Refusal> =>
                !isRefusal(cause),
              (cause) => failEnvironmentInternal("internal_error", cause),
            ),
          );
        }),
      );
  }),
);
