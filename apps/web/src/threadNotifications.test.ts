import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const SOUND_SECONDS = 0.6;

const audio = { currentTime: 0, started: 0 };

class FakeAudioContext {
  state = "running";
  destination = {};
  get currentTime() {
    return audio.currentTime;
  }
  resume() {
    return Promise.resolve();
  }
  decodeAudioData() {
    return Promise.resolve({ duration: SOUND_SECONDS });
  }
  createBufferSource() {
    return {
      buffer: null,
      connect() {},
      start() {
        audio.started += 1;
      },
    };
  }
}

async function loadUnlocked() {
  const notifications = await import("./threadNotifications");
  notifications.unlockNotificationAudio();
  return notifications;
}

beforeEach(() => {
  vi.resetModules();
  audio.currentTime = 0;
  audio.started = 0;
  vi.stubGlobal("AudioContext", FakeAudioContext);
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({ arrayBuffer: async () => new ArrayBuffer(0) })),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

it("replaces Chief and its coordinators' thread alerts only while Chief is on", async () => {
  const { chiefReplacesThread } = await import("./threadNotifications");
  const home = EnvironmentId.make("home");
  const work = EnvironmentId.make("work");
  const thread = ThreadId.make("coordinator");
  const chief = { environmentId: home, threadId: ThreadId.make("chief") };
  const routing = { chief, coordinators: new Map([[work, thread]]), questions: [] };
  expect(chiefReplacesThread(routing, home, chief.threadId)).toBe(true);
  expect(chiefReplacesThread(routing, work, thread)).toBe(true);
  expect(chiefReplacesThread(routing, home, thread)).toBe(false);
  expect(chiefReplacesThread({ ...routing, chief: null }, work, thread)).toBe(false);
});

describe("playNotificationSound", () => {
  it("preloads both sounds on unlock and reuses them for playback", async () => {
    const { unlockNotificationAudio, playNotificationSound } = await loadUnlocked();
    expect(fetch).toHaveBeenCalledTimes(2);
    unlockNotificationAudio();
    await playNotificationSound("completion", () => true);
    await playNotificationSound("input", () => true);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(audio.started).toBe(2);
  });
});
