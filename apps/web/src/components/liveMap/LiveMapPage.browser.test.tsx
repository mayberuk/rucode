import {
  type ChiefSnapshot,
  EnvironmentId,
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2ShellStreamItem,
  type OrchestrationV2ThreadShell,
  RunId,
  ThreadId,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";

import { openCommandPalette } from "../../commandPaletteBus";
import { READY_HASH } from "../needsYou/readyHash";
import { act } from "../../../test/render";
import {
  addSecondEnvironment,
  answerRpc,
  ENVIRONMENT_ID,
  fakeDriver,
  installFakeDriver,
  installFakeEnvironment,
  threadWithHistory,
} from "../../../test/fakeEnvironment";

const asked = vi.hoisted(() => new Set<string>());

vi.mock("../../state/entities", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../state/entities")>();
  return {
    ...actual,
    useQuietThreadShell: (ref: Parameters<typeof actual.useQuietThreadShell>[0]) => {
      if (ref !== null) asked.add(ref.threadId);
      return actual.useQuietThreadShell(ref);
    },
  };
});

await installFakeDriver();
const { openApp } = await import("../../../test/openApp");
const { appAtomRegistry } = await import("~/rpc/atomRegistry");

const LAPTOP = EnvironmentId.make("environment-laptop");

const NO_CHIEF: ChiefSnapshot = {
  cards: [],
  chiefThreadId: null,
  profile: null,
  comingUp: [],
  done: [],
  finished: [],
  handedOn: [],
  memories: [],
};

const working = (name: string) => ({
  status: "running" as const,
  activeRunId: RunId.make(`${name}-run-0`),
});

const chats = (prefix: string) =>
  Array.from({ length: 60 }, (_, index) => threadWithHistory(`${prefix}:${index}`, 1));

/** Lets the test send one changed thread to the first environment. */
function controlShell() {
  const extra = Effect.runSync(Queue.unbounded<OrchestrationV2ShellStreamItem>());
  const shells = new Map<string, OrchestrationV2ThreadShell>();
  const connect = fakeDriver.connect;
  const spy = vi.spyOn(fakeDriver, "connect").mockImplementation((entry) =>
    entry.target.environmentId !== ENVIRONMENT_ID
      ? connect(entry)
      : connect(entry).pipe(
          Effect.map((lease) => ({
            ...lease,
            session: {
              ...lease.session,
              client: new Proxy(lease.session.client, {
                get: (target, method) => {
                  const original = Reflect.get(target, method) as (
                    input: unknown,
                  ) => Stream.Stream<OrchestrationV2ShellStreamItem>;
                  if (method !== ORCHESTRATION_V2_WS_METHODS.subscribeShell) return original;
                  return (input: unknown) =>
                    Stream.merge(
                      original(input).pipe(
                        Stream.tap((item) =>
                          Effect.sync(() => {
                            if (item.kind !== "snapshot") return;
                            for (const shell of item.snapshot.threads) shells.set(shell.id, shell);
                          }),
                        ),
                      ),
                      Stream.fromQueue(extra),
                    );
                },
              }),
            },
          })),
        ),
  );
  let sequence = 1_000;
  return {
    change: (id: string, patch: Partial<OrchestrationV2ThreadShell>) => {
      sequence += 1;
      Effect.runSync(
        Queue.offer(extra, {
          kind: "thread.updated",
          sequence,
          location: "active",
          thread: { ...shells.get(id)!, ...patch },
        }),
      );
    },
    [Symbol.dispose]: () => spy.mockRestore(),
  };
}

function install(fixtures: ReturnType<typeof chats>) {
  const stack = new DisposableStack();
  stack.use(installFakeEnvironment(fixtures, { capabilities: { threadFollowers: true } }));
  stack.use(
    answerRpc(WS_METHODS.chiefSubscribe, () =>
      Stream.concat(Stream.succeed(NO_CHIEF), Stream.never),
    ),
  );
  return stack;
}

const card = (environmentId: EnvironmentId, id: string) =>
  document.querySelector<HTMLElement>(`[data-map-node="chat:${environmentId}:${id}"]`)!;

const cardsOf = (environmentId: EnvironmentId) => [
  ...document.querySelectorAll<HTMLElement>(`[data-map-node^="chat:${environmentId}:"]`),
];

/** The elements the map changed, leaving out running timers. */
function watchMap() {
  const records: MutationRecord[] = [];
  const observer = new MutationObserver((batch) => records.push(...batch));
  observer.observe(document.querySelector('[data-page="map"]')!, {
    subtree: true,
    childList: true,
    characterData: true,
    attributes: true,
  });
  return {
    changed: () => {
      records.push(...observer.takeRecords());
      return records
        .map(({ target }) => (target instanceof Element ? target : target.parentElement!))
        .filter((element) => element.closest("[data-map-time]") === null);
    },
    [Symbol.dispose]: () => observer.disconnect(),
  };
}

describe("the live map", () => {
  it("draws only the changed chat's card, and marks a dropped server's chats offline", async () => {
    using shell = controlShell();
    using _environment = install(chats("near"));
    await using app = await openApp("/map");
    await using laptop = await addSecondEnvironment(
      chats("far").map((thread, index) =>
        index === 0 ? { ...thread, shell: working("far:0") } : thread,
      ),
      { environmentId: LAPTOP, label: "Laptop" },
    );

    await app.getByRole("button", { name: /\d+ more$/ }).click();
    await vi.waitFor(() => {
      expect(cardsOf(ENVIRONMENT_ID)).toHaveLength(60);
      expect(cardsOf(LAPTOP)).toHaveLength(60);
      expect(card(LAPTOP, "far:0").textContent).toContain("Working");
    });

    {
      using map = watchMap();
      asked.clear();
      shell.change("near:7", working("near:7"));
      await vi.waitFor(() =>
        expect(card(ENVIRONMENT_ID, "near:7").textContent).toContain("Working"),
      );
      expect([...asked]).toEqual(["near:7"]);
      const target = card(ENVIRONMENT_ID, "near:7");
      expect(map.changed().filter((element) => !target.contains(element))).toEqual([]);
    }

    {
      using map = watchMap();
      asked.clear();
      shell.change("near:9", {
        pendingRuntimeRequest: { id: "request-1", kind: "command" } as never,
      });
      const count = document.querySelector("[data-map-count]")!;
      await vi.waitFor(() => expect(count.textContent).toBe("1"));
      await vi.waitFor(() =>
        expect(card(ENVIRONMENT_ID, "near:9").textContent).toContain("Approval"),
      );
      expect([...asked]).toEqual(["near:9"]);
      const target = card(ENVIRONMENT_ID, "near:9");
      expect(
        map.changed().filter((element) => !target.contains(element) && !count.contains(element)),
      ).toEqual([]);
    }

    laptop.drop();
    await vi.waitFor(() => {
      for (const element of cardsOf(LAPTOP)) {
        expect(element.textContent).toContain("Offline");
        expect(element.textContent).not.toContain("Working");
      }
    });
    expect(cardsOf(LAPTOP)).toHaveLength(60);
    expect(document.querySelector("[data-map-count]")!.textContent).toBe("1+");
  });

  it("says in one line that nothing is open and keeps the footer", async () => {
    using _environment = install([]);
    await using app = await openApp("/map");

    await expect.element(app.getByText("No open chats")).toBeVisible();
    await expect.element(app.getByText("0 chats")).toBeVisible();
  });

  it("opens from the sidebar, Chief's chat and the command palette", async () => {
    const { innerWidth, innerHeight } = window;
    onTestFinished(() => page.viewport(innerWidth, innerHeight));
    await page.viewport(1600, 900);
    const chief = ThreadId.make("thread-chief");
    const mapButton = page.getByRole("button", { name: "Open map" });
    const openFromPalette = async () => {
      openCommandPalette({ query: "map" });
      await page.getByRole("option", { name: "Open map", exact: true }).click();
    };

    {
      appAtomRegistry.reset();
      using _environment = installFakeEnvironment([threadWithHistory(chief, 0)], {
        settings: { chiefThreadId: chief },
      });
      using _chief = answerRpc(WS_METHODS.chiefSubscribe, () =>
        Stream.concat(
          Stream.succeed({
            ...NO_CHIEF,
            chiefThreadId: chief,
            profile: {
              on: true,
              createdAt: "2026-12-20T09:00:00.000Z",
              maySettings: true,
              notify: "questions",
            },
          } satisfies ChiefSnapshot),
          Stream.never,
        ),
      );
      using _pools = answerRpc(WS_METHODS.accountsPoolsSubscribe, () => Stream.never);
      await using app = await openApp("/chief");
      const onMap = () =>
        vi.waitFor(() => expect(app.router.state.location.pathname).toBe("/map"));
      // Needs you without the hash sends an empty list back to Chief.
      const leave = () => act(() => app.router.navigate({ to: "/needs-you", hash: READY_HASH }));

      const header = () => document.querySelector<HTMLElement>("[data-chat-header]");
      await expect.poll(() => header()?.textContent).toBe("Chief");
      await page.elementLocator(header()!).getByRole("button", { name: "Open map" }).click();
      await onMap();

      await leave();
      await mapButton.click();
      await onMap();
      await expect.element(mapButton).toHaveAttribute("aria-current", "page");

      await leave();
      await openFromPalette();
      await onMap();

      await page.viewport(390, 844);
      await leave();
      await page.getByRole("button", { name: "Toggle Sidebar" }).first().click();
      await expect.element(mapButton).toBeVisible();
      await mapButton.click();
      await onMap();
      await expect
        .poll(() => document.querySelector('[data-mobile="true"]')?.checkVisibility() ?? false)
        .toBe(false);
      await page.viewport(1600, 900);
    }

    appAtomRegistry.reset();
    using _environment = install([]);
    await using app = await openApp("/needs-you");
    await openFromPalette();
    await vi.waitFor(() => expect(app.router.state.location.pathname).toBe("/map"));
  });
});
