import * as NodeServices from "@effect/platform-node/NodeServices";
import { it as effectIt } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as UrlParams from "effect/http/UrlParams";
import { describe, expect, it } from "vite-plus/test";

import * as ClaudeResetCredits from "./claudeResetCredits.ts";

const NOW = Date.parse("2026-09-22T12:00:00.000Z");
const grant = (overrides: Record<string, unknown>) => ({
  id: "grant_a",
  resets_left: 1,
  usable_now: true,
  ...overrides,
});

const writeLogin = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped();
  yield* fs.writeFileString(
    path.join(directory, ".credentials.json"),
    '{"claudeAiOauth":{"accessToken":"oauth-token"}}',
  );
  const accountConfigPath = path.join(directory, ".claude.json");
  yield* fs.writeFileString(accountConfigPath, '{"oauthAccount":{"organizationUuid":"org-1"}}');
  return { configDir: directory, accountConfigPath };
});

const respond = (status: number, body: unknown) =>
  HttpClient.make((request) =>
    Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(body, { status }))),
  );

describe("claudeResetCreditsToContract", () => {
  it.each([
    ["weekly", { type: "weekly" }, ["seven_day"]],
    ["full", { type: "full" }, ["five_hour", "seven_day"]],
    [
      "explicit windows override the kind",
      { type: "full", clears: ["seven_day_opus"] },
      ["seven_day_opus"],
    ],
    [
      "Fable with weekly giveback",
      { type: "weekly", gives_back_weekly: true, clears: ["seven_day"] },
      ["seven_day_fable"],
    ],
    ["Fable type", { type: "fable" }, ["seven_day_fable"]],
    ["provider alias", { clears: ["seven_day_overage_included"] }, ["seven_day_fable"]],
    ["unknown kind relies on the later reading", { clears: [null, "  ", 2] }, undefined],
    ["empty weekly list", { type: "weekly", clears: [] }, ["seven_day"]],
    ["invalid session ids", { type: "session", clears: [null, 2, " "] }, ["five_hour"]],
    ["unreadable weekly list", { type: "weekly", clears: "?" }, ["seven_day"]],
    ["Fable without window ids", { gives_back_weekly: true }, ["seven_day_fable"]],
  ] as const)("names the refilled windows for %s", (_, fields, expected) => {
    const credits = ClaudeResetCredits.claudeResetCreditsToContract(
      { eligible: true, next_grant_id: "grant_a", grants: [grant(fields)] },
      NOW,
    );
    expect(credits?.options?.[0]?.clears).toEqual(expected);
  });

  it("offers each kind of reset by its own grant", () => {
    const credits = ClaudeResetCredits.claudeResetCreditsToContract(
      {
        eligible: true,
        next_grant_id: "weekly_a",
        grants: [
          grant({ id: "weekly_a", clears: ["seven_day"], ends_at: "2026-12-10T22:00:00Z" }),
          grant({
            id: "fable_a",
            clears: ["seven_day_overage_included"],
            gives_back_weekly: true,
            ends_at: "2027-03-09T07:59:00Z",
          }),
          grant({ id: "fable_b", gives_back_weekly: true, type: "weekly" }),
          grant({ id: "session_a", type: "session" }),
          grant({ id: "spent", clears: ["seven_day"], resets_left: 0 }),
        ],
      },
      NOW,
    );
    expect(
      credits?.options?.map(({ creditId, label, availableCount, clears }) => [
        creditId,
        label,
        availableCount,
        clears,
      ]),
    ).toEqual([
      ["session_a", "5-hour reset", 1, ["five_hour"]],
      ["weekly_a", "Weekly reset", 1, ["seven_day"]],
      ["fable_a", "Fable reset", 2, ["seven_day_fable"]],
    ]);
    expect(credits).toMatchObject({ availableCount: 4, nextCreditId: "weekly_a" });
  });
});

effectIt.layer(NodeServices.layer)("readClaudeResetCredits", (it) => {
  it.effect("reads the grants with the CLI's request", () =>
    Effect.gen(function* () {
      const { configDir } = yield* writeLogin;
      const client = HttpClient.make((request) => {
        expect(request.method).toBe("GET");
        expect(request.url).toBe("https://api.anthropic.com/api/oauth/usage");
        expect(UrlParams.toString(request.urlParams)).toBe("cedar_ember=1&skip_spend=1");
        expect(request.headers.authorization).toBe("Bearer oauth-token");
        expect(request.headers["anthropic-beta"]).toBe("oauth-2025-04-20");
        expect(request.headers["user-agent"]).toBe("claude-cli/2.1.0 (external, cli)");
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            Response.json({
              cedar_ember: { eligible: true, next_grant_id: "grant_a", grants: [grant({})] },
            }),
          ),
        );
      });
      const credits = yield* ClaudeResetCredits.readClaudeResetCredits(configDir, "2.1.0").pipe(
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provideService(HttpClient.HttpClient, client),
      );
      expect(credits).toMatchObject({ availableCount: 1, nextCreditId: "grant_a" });
    }),
  );
});

const readOrganization = (accountConfig: string | undefined) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped();
    const accountConfigPath = path.join(directory, ".claude.json");
    if (accountConfig !== undefined) yield* fs.writeFileString(accountConfigPath, accountConfig);
    return yield* ClaudeResetCredits.readClaudeOrganization(accountConfigPath);
  });

effectIt.layer(NodeServices.layer)("readClaudeOrganization", (it) => {
  it.effect("reads the id and the trimmed name", () =>
    Effect.gen(function* () {
      expect(
        yield* readOrganization(
          '{"oauthAccount":{"organizationUuid":"org-1","organizationName":" Sezzle "}}',
        ),
      ).toEqual({ id: "org-1", name: "Sezzle" });
    }),
  );

  it.effect("trims the id", () =>
    Effect.gen(function* () {
      expect(
        yield* readOrganization(
          '{"oauthAccount":{"organizationUuid":" org-1 ","organizationName":"Sezzle"}}',
        ),
      ).toEqual({ id: "org-1", name: "Sezzle" });
    }),
  );

  it.effect("reads no name for a blank or non-string one, and keeps the id", () =>
    Effect.gen(function* () {
      for (const name of ['"   "', "42", "null", '{"a":1}']) {
        expect(
          yield* readOrganization(
            `{"oauthAccount":{"organizationUuid":"org-1","organizationName":${name}}}`,
          ),
        ).toEqual({ id: "org-1", name: undefined });
      }
    }),
  );

  it.effect("reads no name when the account has none", () =>
    Effect.gen(function* () {
      expect(yield* readOrganization('{"oauthAccount":{"organizationUuid":"org-1"}}')).toEqual({
        id: "org-1",
        name: undefined,
      });
    }),
  );

  it.effect("reads a name without an id", () =>
    Effect.gen(function* () {
      expect(
        yield* readOrganization(
          '{"oauthAccount":{"organizationUuid":"  ","organizationName":"Sezzle"}}',
        ),
      ).toEqual({ id: undefined, name: "Sezzle" });
    }),
  );

  it.effect("reads nothing when the file or the account is missing", () =>
    Effect.gen(function* () {
      const nothing = { id: undefined, name: undefined };
      expect(yield* readOrganization(undefined)).toEqual(nothing);
      expect(yield* readOrganization("{}")).toEqual(nothing);
      expect(yield* readOrganization("not json")).toEqual(nothing);
    }),
  );
});

const ClaimBody = Schema.fromJsonString(
  Schema.Struct({ program: Schema.String, grant_id: Schema.String, request_id: Schema.String }),
);
const decodeClaimBody = Schema.decodeEffect(ClaimBody);

const consume = (client: HttpClient.HttpClient, ids = { grantId: "grant_a", requestId: "r-1" }) =>
  Effect.gen(function* () {
    const login = yield* writeLogin;
    return yield* ClaudeResetCredits.consumeClaudeResetCredit({
      ...login,
      version: "2.1.0",
      ...ids,
    }).pipe(
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(HttpClient.HttpClient, client),
      Effect.result,
    );
  });

effectIt.layer(NodeServices.layer)("consumeClaudeResetCredit", (it) => {
  it.effect("claims the grant for the organization", () =>
    Effect.gen(function* () {
      const client = HttpClient.make((request) =>
        Effect.gen(function* () {
          expect(request.method).toBe("POST");
          expect(request.url).toBe(
            "https://api.anthropic.com/api/organizations/org-1/reset_rate_limits",
          );
          expect(request.headers.authorization).toBe("Bearer oauth-token");
          const body =
            request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";
          expect(yield* decodeClaimBody(body)).toEqual({
            program: "cedar_ember",
            grant_id: "grant_a",
            request_id: "r-1",
          });
          return HttpClientResponse.fromWeb(request, Response.json({ result: "reset" }));
        }).pipe(Effect.orDie),
      );
      expect(yield* consume(client)).toMatchObject({ _tag: "Success", success: "reset" });
    }),
  );

  it.effect("maps each answer to an outcome or a failure", () =>
    Effect.gen(function* () {
      for (const [result, outcome] of [
        ["not_limited", "nothingToReset"],
        ["already_used", "alreadyRedeemed"],
        ["ineligible", "noCredit"],
      ] as const) {
        expect(yield* consume(respond(200, { result }))).toMatchObject({ success: outcome });
      }
      for (const client of [
        respond(200, { result: "cooldown" }),
        respond(429, {}),
        respond(401, {}),
      ]) {
        const result = yield* consume(client);
        expect(result).toMatchObject({ _tag: "Failure" });
        if (result._tag === "Failure") {
          expect(ClaudeResetCredits.isSettledClaudeResetCreditFailure(result.failure)).toBe(true);
        }
      }
      for (const client of [respond(500, {}), respond(200, { result: "unavailable" })]) {
        const unanswered = yield* consume(client);
        expect(unanswered).toMatchObject({ _tag: "Failure" });
        if (unanswered._tag === "Failure") {
          expect(ClaudeResetCredits.isSettledClaudeResetCreditFailure(unanswered.failure)).toBe(
            false,
          );
        }
      }
    }),
  );
});
