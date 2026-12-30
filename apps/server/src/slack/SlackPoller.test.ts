import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  applySlackStreamEvent,
  type SlackActivityState,
  slackMessageKey,
  SlackChannelId,
  SlackTs,
} from "@t3tools/contracts";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { layer } from "./SlackLayer.ts";
import * as SlackService from "./SlackService.ts";

const NOW_S = 1_800_000_000;
const ME = "U0000000001";
const ADA = "U0000000002";
const DM = "D0000000001";
const CHANNEL = "C0000000001";

const ts = (offset: number) => `${NOW_S + offset}.000100`;
const key = (channel: string, offset: number) =>
  slackMessageKey(SlackChannelId.make(channel), SlackTs.make(ts(offset)));

const output = (body: unknown): ProcessRunner.ProcessRunOutput => ({
  code: ChildProcessSpawner.ExitCode(0),
  stdout: JSON.stringify(body),
  stderr: "",
  timedOut: false,
  stdoutTruncated: false,
  stderrTruncated: false,
  stdoutInvalidUtf8: false,
  stderrInvalidUtf8: false,
});

interface FakeSlack {
  dms: Array<number>;
  replies: Array<number>;
  live: boolean;
  installed: boolean;
  rateLimited: boolean;
  hang: boolean;
}

const start = Effect.fnUntraced(function* (initial: Partial<FakeSlack> = {}) {
  yield* TestClock.setTime(NOW_S * 1_000);
  const slack: FakeSlack = {
    dms: [],
    replies: [],
    live: false,
    installed: true,
    rateLimited: false,
    hang: false,
    ...initial,
  };
  // Every Slack call the server makes, and the timer's own searches on their own.
  const calls: Array<string> = [];
  const looks: Array<string> = [];
  let interrupted = 0;

  const root = { ts: ts(-500), user: ME, text: "Parent" };
  const reply = (offset: number) => ({
    ts: ts(offset),
    thread_ts: root.ts,
    user: ADA,
    text: "Reply",
  });
  const respond = (tool: string, args: Record<string, string>): unknown => {
    switch (tool) {
      case "slack_stream_ticket":
        return { ticket: "t", stream_url: "https://stream.invalid/slack", user_id: ME };
      case "slack_search": {
        if (args.query === "*") {
          return {
            results: {
              messages: slack.dms.toReversed().map((offset) => ({
                channel_id: DM,
                message_ts: ts(offset),
                author_user_id: ADA,
                content: "Hello",
              })),
            },
          };
        }
        if (args.query !== "is:thread from:me") return {};
        return {
          results: {
            messages: [
              {
                channel_id: CHANNEL,
                message_ts: ts(-400),
                author_user_id: ME,
                content: "Mine",
                permalink: `https://x.invalid/p?thread_ts=${root.ts}`,
              },
            ],
          },
        };
      }
      case "slack_get_channel_history":
        return {
          messages: slack.dms
            .filter((offset) => ts(offset) < args.latest!)
            .slice(-1)
            .map((offset) => ({ ts: ts(offset), user: ADA, text: "Hello" })),
        };
      case "slack_get_thread_replies": {
        const latest = slack.replies.at(-1);
        const parent = {
          ...root,
          reply_users: [ADA],
          ...(latest === undefined ? {} : { latest_reply: ts(latest), reply_count: 1 }),
        };
        const after = args.oldest;
        return {
          messages:
            after === undefined
              ? [parent]
              : [parent, ...slack.replies.filter((at) => ts(at) > after).map(reply)],
        };
      }
      case "slack_get_channel_info":
        return { channel: { id: args.channel_id, name: "x", last_read: ts(-1_000) } };
      case "slack_get_users":
        return { members: [] };
      default:
        return {};
    }
  };

  const run: ProcessRunner.ProcessRunner["Service"]["run"] = (input) =>
    Effect.suspend(() => {
      const tool = input.args![1]!;
      const args = JSON.parse(String(input.stdin || "{}")) as Record<string, string>;
      if (!slack.installed) {
        calls.push(tool);
        return Effect.fail(
          new ProcessRunner.ProcessSpawnError({
            command: input.command,
            argumentCount: 0,
            cause: PlatformError.systemError({
              _tag: "NotFound",
              module: "ChildProcess",
              method: "spawn",
            }),
          }),
        );
      }
      if (tool !== "slack_get_users") calls.push(tool);
      if (args.query === "*" || args.query === "is:thread from:me") {
        looks.push(args.query === "*" ? "dms" : "threads");
        if (slack.rateLimited) {
          return Effect.succeed(output({ ok: false, error: "ratelimited", retry_after: 30 }));
        }
        if (slack.hang) {
          return Effect.never.pipe(Effect.onInterrupt(() => Effect.sync(() => interrupted++)));
        }
      }
      return Effect.succeed(output(respond(tool, args)));
    });

  const feed = yield* Queue.unbounded<string>();
  const frame = (event: string, data: unknown) =>
    `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  const http = HttpClient.make((request) =>
    Effect.gen(function* () {
      if (!slack.live) {
        return HttpClientResponse.fromWeb(request, new Response("", { status: 503 }));
      }
      yield* Queue.offer(feed, frame("snapshot", { user_id: ME }));
      const body = yield* Stream.toReadableStreamEffect(
        Stream.fromQueue(feed).pipe(Stream.map((text) => new TextEncoder().encode(text))),
      );
      return HttpClientResponse.fromWeb(
        request,
        new Response(body, { headers: { "content-type": "text/event-stream" } }),
      );
    }),
  );

  const context = yield* Layer.build(
    layer.pipe(
      Layer.provideMerge(ServerSettingsService.layerTest()),
      Layer.provide(
        Layer.mergeAll(
          ServerConfig.layerTest(process.cwd(), { prefix: "t3-slack-timer-" }),
          SqlitePersistence.layerMemory,
          Layer.succeed(ProcessRunner.ProcessRunner, { run }),
          Layer.succeed(HttpClient.HttpClient, http),
        ),
      ),
      Layer.provide(NodeServices.layer),
      Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({}))),
    ),
  );
  const service = Context.get(context, SlackService.SlackService);
  const settings = Context.get(context, ServerSettingsService);
  let state: SlackActivityState | undefined;
  const upserts: Array<string> = [];
  yield* service.subscribe.pipe(
    Stream.runForEach((event) =>
      Effect.sync(() => {
        state = applySlackStreamEvent(state, event);
        if (event._tag === "activity-upsert") upserts.push(event.row.key);
      }),
    ),
    Effect.forkScoped,
  );

  // Small steps let each retry and look run before the next timer is due.
  const pass = Effect.fnUntraced(function* (seconds: number) {
    for (let at = 0; at < seconds; at += 15) {
      yield* TestClock.adjust(`${Math.min(15, seconds - at)} seconds`);
    }
  });
  return {
    slack,
    calls,
    looks,
    upserts,
    pass,
    interrupted: () => interrupted,
    keys: () => (state?.rows ?? []).map((row) => row.key),
    setTimer: (checkOnTimer: boolean) => settings.updateSettings({ slack: { checkOnTimer } }),
    send: (channel: string, offset: number, eventId: string) =>
      Queue.offer(
        feed,
        frame("trigger", {
          type: "trigger",
          state: {
            event_id: eventId,
            kind: "message",
            channel,
            ts: ts(offset),
            reasons: ["dm"],
          },
        }),
      ),
    list: service.listConversations,
  };
});

it.layer(NodeServices.layer)("SlackPoller", (test) => {
  test.effect("shows a direct message and a thread reply while the feed is down", () =>
    Effect.gen(function* () {
      const { slack, keys, pass, list } = yield* start();
      yield* pass(90);
      slack.dms.push(100);
      slack.replies.push(110);
      yield* pass(10 * 60);
      expect(keys()).toContain(key(DM, 100));
      expect((yield* list({ tab: "dms" })).rows.map((row) => row.ts)).toStrictEqual([ts(100)]);
      yield* pass(20 * 60);
      expect(keys()).toContain(key(CHANNEL, 110));
      expect((yield* list({ tab: "threads" })).rows.map((row) => row.ts)).toStrictEqual([ts(110)]);
    }),
  );

  test.effect("reads nothing while the feed is live", () =>
    Effect.gen(function* () {
      const { looks, pass } = yield* start({ live: true, dms: [-10] });
      yield* pass(45 * 60);
      expect(looks).toStrictEqual([]);
    }),
  );

  test.effect("stops at once when switched off, mid-read too, and starts when switched on", () =>
    Effect.gen(function* () {
      const { slack, looks, pass, setTimer, interrupted } = yield* start({ hang: true });
      yield* pass(90);
      expect(looks).toStrictEqual(["dms"]);
      yield* setTimer(false);
      yield* pass(1);
      expect(interrupted()).toBe(1);
      slack.hang = false;
      yield* pass(45 * 60);
      expect(looks).toStrictEqual(["dms"]);
      yield* setTimer(true);
      yield* pass(90);
      expect(looks).toStrictEqual(["dms", "dms", "threads"]);
    }),
  );

  test.effect("shows a message once when the timer and then the feed find it", () =>
    Effect.gen(function* () {
      const { slack, keys, upserts, pass, send } = yield* start({ dms: [-10] });
      yield* pass(90);
      expect(keys()).toStrictEqual([key(DM, -10)]);
      slack.live = true;
      yield* pass(10 * 60);
      yield* send(DM, -10, "e1");
      yield* pass(60);
      expect(keys()).toStrictEqual([key(DM, -10)]);
      expect(upserts).toStrictEqual([key(DM, -10)]);
    }),
  );

  test.effect("slows down when Slack says too many requests, then recovers", () =>
    Effect.gen(function* () {
      const { slack, looks, pass } = yield* start({ rateLimited: true });
      const dms = () => looks.filter((tab) => tab === "dms").length;
      yield* pass(90);
      expect(dms()).toBe(1);
      yield* pass(15 * 60);
      expect(dms()).toBe(1);
      slack.rateLimited = false;
      yield* pass(10 * 60);
      expect(dms()).toBe(2);
      yield* pass(10 * 60);
      expect(dms()).toBe(3);
    }),
  );

  test.effect("reads nothing for a login without a Slack connection", () =>
    Effect.gen(function* () {
      const { calls, pass } = yield* start({ installed: false });
      yield* pass(45 * 60);
      expect(new Set(calls.filter((tool) => tool !== "slack_get_users"))).toStrictEqual(
        new Set(["slack_stream_ticket"]),
      );
    }),
  );
});
