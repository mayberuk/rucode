import { PEER_LINK_USAGE_READ_ROUTE } from "@t3tools/contracts/peerLink";
import { UsageMachineAnswer, UsageReadRequest } from "@t3tools/contracts/usageLedger";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as UsageFederation from "../usage/ledger/UsageFederation.ts";

const NO_STORE = { "cache-control": "no-store" };

const decodeRequest = Schema.decodeUnknownEffect(Schema.toCodecJson(UsageReadRequest));
const encodeAnswer = Schema.encodeEffect(Schema.toCodecJson(UsageMachineAnswer));

const refusal = (status: number, error: string) =>
  HttpServerResponse.jsonUnsafe({ error }, { status, headers: NO_STORE });

/** Admits a peer link's session as the link thread routes do, before any body is read. */
const admitLink = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  if (request.headers.origin !== undefined) return refusal(403, "origin_not_allowed");
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const settings = yield* ServerSettings.ServerSettingsService;
  const client = yield* auth.authenticateMcpClient(request).pipe(Effect.option);
  if (client._tag === "None") return refusal(401, "unauthorized");
  if (!client.value.peerLink) return refusal(403, "not_a_link_session");
  if (settings.managedPolicy?.limits?.linkedEnvironments === false) {
    return refusal(403, "linked_environments_off");
  }
  return { request, linkExpiresAt: client.value.linkExpiresAt };
});

/**
 * This machine's own usage answer for a linked environment's fleet read. It never asks this
 * machine's own links, so a fleet read reaches each machine once.
 */
export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const federation = yield* UsageFederation.UsageFederation;
    return HttpRouter.add(
      "POST",
      PEER_LINK_USAGE_READ_ROUTE,
      Effect.gen(function* () {
        const admitted = yield* admitLink;
        if (HttpServerResponse.isHttpServerResponse(admitted)) return admitted;
        const usageRequest = yield* admitted.request.json.pipe(
          Effect.flatMap(decodeRequest),
          Effect.option,
        );
        if (usageRequest._tag === "None") return refusal(400, "invalid_request");
        const read = yield* federation.read({ request: usageRequest.value, reach: "machine" });
        const answer = read.answers[0];
        if (answer === undefined) return refusal(503, "ledger_unavailable");
        const body = yield* encodeAnswer(answer).pipe(Effect.orDie);
        const headers =
          admitted.linkExpiresAt === undefined
            ? NO_STORE
            : {
                ...NO_STORE,
                [McpInvocationContext.LINK_EXPIRES_AT_HEADER]: DateTime.formatIso(
                  admitted.linkExpiresAt,
                ),
              };
        return HttpServerResponse.jsonUnsafe(body, { headers });
      }),
    );
  }),
);
