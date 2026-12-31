import { SlackError } from "@t3tools/contracts/slack";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import { SlackEventSource } from "./SlackGateway.ts";
import { makeSlackSseDecoder } from "./slackSse.ts";

const LOOPBACK_HOST = /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])$/;

const isAllowedStreamUrl = (streamUrl: string) => {
  const url = URL.parse(streamUrl);
  if (url === null) return false;
  return (
    url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK_HOST.test(url.hostname))
  );
};

const statusError = (status: number) =>
  status === 401
    ? new SlackError({ reason: "unauthenticated", message: "Slack rejected the stream ticket." })
    : status === 404
      ? new SlackError({ reason: "not-found", message: "The Slack event stream was not found." })
      : new SlackError({
          reason: "unavailable",
          message: `The Slack event stream answered HTTP ${status}.`,
        });

// A healthy stream answers its headers at once; an unroutable host would otherwise hold the first
// connect for the OS TCP timeout (about 75 s on macOS) before Slack falls back to the ticket.
const OPEN_TIMEOUT = "15 seconds";

const unavailable = (cause: unknown) =>
  new SlackError({ reason: "unavailable", message: "The Slack event stream failed.", cause });

export const make = Effect.gen(function* () {
  const httpClient = HttpClient.withScope(yield* HttpClient.HttpClient);
  return SlackEventSource.of({
    connect: ({ streamUrl, ticket, lastEventId }) =>
      Stream.unwrap(
        Effect.gen(function* () {
          // The ticket must never travel in clear text off this machine.
          if (!isAllowedStreamUrl(streamUrl)) {
            return yield* new SlackError({
              reason: "failed",
              message: "Refused a Slack stream URL that is not https.",
            });
          }
          const response = yield* httpClient
            .execute(
              HttpClientRequest.get(streamUrl).pipe(
                HttpClientRequest.setHeaders({
                  authorization: `Bearer ${Redacted.value(ticket)}`,
                  accept: "text/event-stream",
                  ...(lastEventId === undefined ? {} : { "last-event-id": lastEventId }),
                }),
              ),
            )
            .pipe(
              // Client spans record request headers, and these carry the ticket.
              Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
              Effect.timeout(OPEN_TIMEOUT),
              Effect.mapError(unavailable),
            );
          if (response.status < 200 || response.status > 299) {
            return yield* statusError(response.status);
          }
          const decoder = makeSlackSseDecoder();
          return response.stream.pipe(
            Stream.decodeText(),
            Stream.mapError(unavailable),
            Stream.mapEffect((chunk) => Effect.fromResult(decoder.feed(chunk))),
            Stream.flattenIterable,
          );
        }),
      ),
  });
});
