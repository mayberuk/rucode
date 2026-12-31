import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ChiefSnapshot } from "@t3tools/contracts/chief";
import { describe, expect, it } from "vite-plus/test";

import { resolveChief, type ChiefServer } from "./resolve.ts";

const laptop = EnvironmentId.make("laptop");
const devbox = EnvironmentId.make("devbox");

function server(environmentId: EnvironmentId, createdAt: string, connected = true): ChiefServer {
  const snapshot: ChiefSnapshot = {
    chiefThreadId: ThreadId.make(`chief-${environmentId}`),
    profile: { on: true, createdAt, maySettings: false, notify: "questions" },
    cards: [],
    comingUp: [],
    done: [],
    finished: [],
    handedOn: [],
    memories: [],
  };
  return { environmentId, connected, snapshot };
}

const older = server(devbox, "2026-12-01T09:00:00.000Z");
const newer = server(laptop, "2026-12-20T09:00:00.000Z");

describe("resolveChief", () => {
  it("uses the primary server's Chief when two have one", () => {
    expect(resolveChief({ primary: laptop, servers: [older, newer] })).toEqual({
      environmentId: "laptop",
      threadId: "chief-laptop",
      profile: {
        on: true,
        createdAt: "2026-12-20T09:00:00.000Z",
        maySettings: false,
        notify: "questions",
      },
      connected: true,
    });
  });

  it("otherwise uses the one created first", () => {
    const expected = {
      environmentId: "devbox",
      threadId: "chief-devbox",
      profile: {
        on: true,
        createdAt: "2026-12-01T09:00:00.000Z",
        maySettings: false,
        notify: "questions",
      },
      connected: true,
    };
    expect(resolveChief({ primary: EnvironmentId.make("phone"), servers: [newer, older] })).toEqual(
      expected,
    );
    expect(resolveChief({ primary: null, servers: [newer, older] })).toEqual(expected);
  });

  it("keeps an offline server's last known Chief", () => {
    const offline = server(laptop, "2026-12-20T09:00:00.000Z", false);
    expect(resolveChief({ primary: laptop, servers: [older, offline] })).toEqual({
      environmentId: "laptop",
      threadId: "chief-laptop",
      profile: offline.snapshot?.profile,
      connected: false,
    });
  });

  it("is null while no server has a Chief", () => {
    expect(
      resolveChief({
        primary: laptop,
        servers: [{ environmentId: laptop, connected: true, snapshot: null }],
      }),
    ).toBeNull();
  });
});
