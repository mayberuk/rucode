import { threadChipCopyTarget } from "@t3tools/client-runtime/thread-reference";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { buildNewThreadLink } from "@t3tools/shared/promptLinks";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  buildHostedChannelSelectionUrl,
  buildHostedPairingUrl,
  configuredHostedAppUrl,
  hasHostedPairingRequest,
  isHostedStaticApp,
  readHostedPairingRequest,
} from "./hostedPairing";

describe("hostedPairing", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("reads hosted pairing host and query token parameters", () => {
    const url = new URL("https://app.t3.codes/pair?host=100.64.1.2:3773&token=ABCD1234");

    expect(readHostedPairingRequest(url)).toEqual({
      host: "100.64.1.2:3773",
      token: "ABCD1234",
      label: "",
    });
    expect(hasHostedPairingRequest(url)).toBe(true);
  });

  it("prefers hash tokens so generated hosted links do not put credentials in search params", () => {
    vi.stubEnv("VITE_HOSTED_APP_URL", "https://preview.t3.codes");

    const url = new URL(
      buildHostedPairingUrl({
        host: "https://backend.example.com:3773",
        token: "pairing-token",
        label: "Workstation",
      }),
    );

    expect(url.origin).toBe("https://preview.t3.codes");
    expect(url.pathname).toBe("/pair");
    expect(url.searchParams.get("host")).toBe("https://backend.example.com:3773");
    expect(url.searchParams.get("label")).toBe("Workstation");
    expect(url.searchParams.has("token")).toBe(false);
    expect(url.hash).toBe("#token=pairing-token");
  });
});

describe("copied link origin", () => {
  const ref = { environmentId: EnvironmentId.make("devbox"), threadId: ThreadId.make("fix") };

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it.each([
    {
      page: "https://devbox.example.ts.net/devbox/fix?panel=changes#message",
      configured: "https://preview.t3.codes",
      origin: "https://devbox.example.ts.net",
    },
    {
      page: "http://localhost:3773/devbox/fix",
      configured: undefined,
      origin: "http://localhost:3773",
    },
    {
      page: "https://devbox.example.ts.net:8443/",
      configured: "invalid URL",
      origin: "https://devbox.example.ts.net:8443",
    },
  ])("copies thread and prompt links on $origin", ({ page, configured, origin }) => {
    vi.stubGlobal("window", { location: new URL(page) });
    vi.stubEnv("VITE_HOSTED_APP_URL", configured);

    const copyOrigin = configuredHostedAppUrl();
    expect(copyOrigin).toBe(origin);
    expect(threadChipCopyTarget(ref, "Fix", copyOrigin).value).toBe(`${origin}/threads/devbox/fix`);
    expect(buildNewThreadLink({ prompt: "Fix the build", origin: copyOrigin })).toBe(
      `${origin}/new?prompt=Fix+the+build`,
    );
  });

  it.each([
    {
      name: "a configured desktop URL",
      page: "t3code://app",
      configured: "  https://preview.t3.codes  ",
      origin: "https://preview.t3.codes",
    },
    {
      name: "an unset desktop URL",
      page: "t3code://app",
      configured: undefined,
      origin: "https://app.t3.codes",
    },
    {
      name: "a blank desktop URL",
      page: "t3code://app",
      configured: "  ",
      origin: "https://app.t3.codes",
    },
    {
      name: "a non-HTTP page with an HTTPS origin",
      page: "blob:https://devbox.example.ts.net/blob-id",
      configured: "https://preview.t3.codes",
      origin: "https://preview.t3.codes",
    },
  ])("uses the hosted fallback for $name", ({ page, configured, origin }) => {
    vi.stubGlobal("window", { location: new URL(page) });
    vi.stubEnv("VITE_HOSTED_APP_URL", configured);

    expect(configuredHostedAppUrl()).toBe(origin);
  });

  it("registers the devbox origin on import so copied links parse in plain text", async () => {
    vi.resetModules();
    vi.stubGlobal("window", { location: new URL("https://devbox.example.ts.net/chat") });
    vi.stubEnv("VITE_HOSTED_APP_URL", "https://preview.t3.codes");
    const { hostedThreadLink, parseThreadLinkHref, threadLinkRefs } =
      await import("@t3tools/shared/threadLinks");
    const href = "https://devbox.example.ts.net/threads/devbox/fix";
    expect(parseThreadLinkHref(href)).toBeNull();

    const { configuredHostedAppUrl } = await import("./hostedPairing");
    const parsed = { environmentId: "devbox", threadId: "fix", hosted: true };
    expect(parseThreadLinkHref(href)).toEqual(parsed);
    expect(hostedThreadLink(ref, configuredHostedAppUrl())).toBe(href);
    expect(threadLinkRefs(`See ${href} for details.`, EnvironmentId.make("other"))).toEqual([
      { environmentId: "devbox", threadId: "fix" },
    ]);
    expect(parseThreadLinkHref("https://app.t3.codes/threads/devbox/fix")).toEqual(parsed);
  });

  it("registers the configured fallback when the desktop page loads", async () => {
    vi.resetModules();
    vi.stubGlobal("window", { location: new URL("t3code://app") });
    vi.stubEnv("VITE_HOSTED_APP_URL", "https://preview.t3.codes");
    const { parseThreadLinkHref } = await import("@t3tools/shared/threadLinks");

    await import("./hostedPairing");
    expect(parseThreadLinkHref("https://preview.t3.codes/threads/devbox/fix")).toEqual({
      environmentId: "devbox",
      threadId: "fix",
      hosted: true,
    });
  });

  it("uses the hosted URL without registering it when there is no window", async () => {
    vi.resetModules();
    vi.stubGlobal("window", undefined);
    vi.stubEnv("VITE_HOSTED_APP_URL", "https://preview.t3.codes");
    const { parseThreadLinkHref } = await import("@t3tools/shared/threadLinks");

    const { configuredHostedAppUrl } = await import("./hostedPairing");
    expect(configuredHostedAppUrl()).toBe("https://preview.t3.codes");
    expect(parseThreadLinkHref("https://preview.t3.codes/threads/devbox/fix")).toBeNull();
  });

  it.each([
    { configured: "  https://preview.t3.codes  ", origin: "https://preview.t3.codes" },
    { configured: undefined, origin: "https://app.t3.codes" },
    { configured: "  ", origin: "https://app.t3.codes" },
  ])(
    "keeps pairing, channel selection and hosted-static detection on $origin",
    ({ configured, origin }) => {
      vi.stubGlobal("window", { location: new URL("https://devbox.example.ts.net") });
      vi.stubEnv("VITE_HOSTED_APP_URL", configured);
      vi.stubEnv("VITE_HOSTED_APP_CHANNEL", undefined);
      vi.stubEnv("VITE_HTTP_URL", undefined);
      vi.stubEnv("VITE_WS_URL", undefined);

      expect(buildHostedPairingUrl({ host: "backend.example.com", token: "code" })).toBe(
        `${origin}/pair?host=backend.example.com#token=code`,
      );
      expect(buildHostedChannelSelectionUrl({ channel: "latest" })).toBe(
        `${origin}/__t3code/channel?channel=latest`,
      );
      expect(buildHostedChannelSelectionUrl({ channel: "nightly" })).toBe(
        `${origin}/__t3code/channel?channel=nightly`,
      );
      expect(isHostedStaticApp()).toBe(false);
      expect(isHostedStaticApp(new URL(`${origin}/pair`))).toBe(true);
    },
  );

  it("rejects a malformed hosted URL when building a pairing link", () => {
    vi.stubGlobal("window", { location: new URL("https://devbox.example.ts.net") });
    vi.stubEnv("VITE_HOSTED_APP_URL", "invalid URL");

    expect(() => buildHostedPairingUrl({ host: "backend.example.com", token: "code" })).toThrow(
      TypeError,
    );
  });

  it("rejects a malformed hosted URL when building a channel link", () => {
    vi.stubGlobal("window", { location: new URL("https://devbox.example.ts.net") });
    vi.stubEnv("VITE_HOSTED_APP_URL", "invalid URL");

    expect(() => buildHostedChannelSelectionUrl({ channel: "latest" })).toThrow(TypeError);
  });

  it("does not treat a page as hosted-static with a malformed hosted URL", () => {
    vi.stubGlobal("window", { location: new URL("https://devbox.example.ts.net") });
    vi.stubEnv("VITE_HOSTED_APP_URL", "invalid URL");
    vi.stubEnv("VITE_HOSTED_APP_CHANNEL", undefined);
    vi.stubEnv("VITE_HTTP_URL", undefined);
    vi.stubEnv("VITE_WS_URL", undefined);

    expect(isHostedStaticApp()).toBe(false);
  });
});
