import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ProviderSetupError } from "@t3tools/contracts/providerSetup";
import * as NodeDns from "node:dns";
import * as NodeNet from "node:net";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";

import { loadUndici } from "../outboundHttp.ts";

export const FOREIGN_CALLBACK_DETAIL =
  "That address isn't this sign-in's callback. Paste the code, or the address the browser ended on.";

export class LoopbackCallbackInstanceId extends Context.Service<
  LoopbackCallbackInstanceId,
  ProviderInstanceId
>()("t3/provider/loopbackCallback/LoopbackCallbackInstanceId") {}

function isLoopbackHttp(url: URL | null): url is URL {
  return (
    url?.protocol === "http:" &&
    (url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]")
  );
}

const isLoopbackAddress = (address: string) =>
  address === "::1" || (NodeNet.isIPv4(address) && address.startsWith("127."));

/** Resolves like dns.lookup but yields only loopback addresses, so a name never routes the code off this machine. */
export const loopbackOnlyLookup: NodeNet.LookupFunction = (hostname, options, callback) => {
  NodeDns.lookup(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) return callback(error, "", 4);
    const loopback = addresses.filter((entry) => isLoopbackAddress(entry.address));
    const first = loopback[0];
    if (!first) {
      return callback(
        Object.assign(new Error(`${hostname} does not resolve to a loopback address`), {
          code: "ENOTFOUND",
        }),
        "",
        4,
      );
    }
    return options.all ? callback(null, loopback) : callback(null, first.address, first.family);
  });
};

function loopbackRedirectUri(authorizationUrl: string | null): URL | null {
  const redirectUri =
    authorizationUrl && URL.parse(authorizationUrl)?.searchParams.get("redirect_uri");
  const redirect = redirectUri ? URL.parse(redirectUri) : null;
  return isLoopbackHttp(redirect) ? redirect : null;
}

export function classifyPastedSignIn(
  pasted: string,
  authorizationUrl: string | null,
):
  | { _tag: "code"; code: string }
  | { _tag: "callback"; url: URL; redirect: URL }
  | { _tag: "foreignAddress" } {
  const text = pasted.trim();
  const url = URL.parse(text);
  if (!url) return { _tag: "code", code: text };
  const redirect = loopbackRedirectUri(authorizationUrl);
  if (
    isLoopbackHttp(url) &&
    redirect &&
    url.hostname === redirect.hostname &&
    url.port === redirect.port &&
    url.pathname === redirect.pathname
  ) {
    return { _tag: "callback", url, redirect };
  }
  return { _tag: "foreignAddress" };
}

export const forwardLoopbackCallback = Effect.fn("forwardLoopbackCallback")(function* (
  url: URL,
  redirect: URL,
) {
  const instanceId = yield* LoopbackCallbackInstanceId;
  const client = yield* HttpClient.HttpClient;
  const destination = new URL(redirect.origin);
  destination.pathname = redirect.pathname;
  destination.search = url.search;

  // The one-time code must never go through the server's process-wide proxy.
  const undici = loadUndici();
  const dispatcher = yield* Effect.acquireRelease(
    Effect.sync(() => new undici.Agent({ connect: { lookup: loopbackOnlyLookup } })),
    (agent) => Effect.promise(() => agent.destroy()),
  );
  const fetch =
    Context.getOrUndefined(yield* Effect.context(), FetchHttpClient.Fetch) ??
    (undici.fetch as typeof globalThis.fetch);
  const response = yield* HttpClient.withScope(client)
    .get(destination)
    .pipe(
      Effect.timeout("10 seconds"),
      // HTTP spans can record the one-time code from the request URL or the Location header.
      Effect.withTracerEnabled(false),
      Effect.provideService(FetchHttpClient.Fetch, (input, init) => {
        const directInit = { ...init, dispatcher };
        return fetch(input, directInit as Omit<typeof directInit, "dispatcher">);
      }),
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
      // Only the tag: the request error carries the URL, which holds the one-time code.
      Effect.tapError((error) =>
        Effect.logWarning("Sign-in callback request failed.", { error: error._tag }),
      ),
      Effect.mapError(
        () =>
          new ProviderSetupError({
            instanceId,
            operation: "complete",
            detail:
              "Could not reach the sign-in callback. Check that sign-in is still running and try again.",
          }),
      ),
    );
  if (response.status < 200 || response.status >= 400) {
    return yield* new ProviderSetupError({
      instanceId,
      operation: "complete",
      detail: "The sign-in page did not accept the address. Try again.",
    });
  }
}, Effect.scoped);
