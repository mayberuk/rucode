import "~/index.css";

import {
  CoordinatorCallId,
  CoordinatorError,
  EnvironmentId,
  type CallSummary,
  type CoordinatorCall,
  type CoordinatorSnapshot,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { RpcClientError } from "effect/rpc";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render, type Screen } from "../../../test/render";
import { CoordinatorDesk } from "./CoordinatorDesk";
import { useCoordinatorFeed } from "./useCoordinator";
import { CoordinatorReadOnlyProvider } from "./coordinatorReadOnly";
import type { CoordinatorFeed } from "./coordinatorView.logic";

const ENV = EnvironmentId.make("environment-1");

const rpc = vi.hoisted(() => ({ decide: vi.fn(), ask: vi.fn() }));
vi.mock("../../rpc/coordinator", () => ({
  decideCoordinatorCall: { tag: "decide" },
  askCoordinatorWhy: { tag: "ask" },
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: { tag: "decide" | "ask" }) => (value: unknown) =>
    rpc[command.tag](value),
}));

const feedStore = vi.hoisted(() => {
  let feed: unknown = { kind: "loading" };
  const listeners = new Set<() => void>();
  return {
    get: () => feed,
    set: (next: unknown) => {
      feed = next;
      for (const listener of listeners) listener();
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    nowEnvironments: [] as Array<string>,
    now: new Date(0),
  };
});
vi.mock("./useCoordinator", async () => {
  const { useSyncExternalStore } = await import("react");
  return {
    useCoordinatorFeed: () => useSyncExternalStore(feedStore.subscribe, feedStore.get),
    useCoordinatorNow: (environmentId: string) => {
      feedStore.nowEnvironments.push(environmentId);
      return feedStore.now;
    },
  };
});

const NOW = new Date(2026, 11, 14, 15, 0, 0);
feedStore.now = NOW;
const localIso = (day: number, hour: number, minute: number) =>
  new Date(2026, 11, day, hour, minute, 0).toISOString();

let generation = 0;
const callId = (suffix: string) => CoordinatorCallId.make(`call_${suffix}`);

const noFact = {
  value: null,
  source: "rucode-events",
  observedAt: localIso(14, 14, 0),
  budgetSeconds: 60,
} as const;

const call = (suffix: string, over: Partial<CoordinatorCall> = {}): CoordinatorCall => ({
  id: callId(suffix),
  createdAt: localIso(14, 13, 0),
  threadId: null,
  class: "direction",
  status: "waits-for-you",
  question: `Question ${suffix}?`,
  options: [
    { key: "shared-db", label: "Shared DB" },
    { key: "docker", label: "Docker" },
  ],
  recommended: "shared-db",
  chosen: null,
  why: [
    { text: "Reason one", source: { kind: "repo", ref: "src/db.ts", label: "db.ts" } },
    { text: "Reason two", source: { kind: "memory", ref: "mem-1", label: "Test infra note" } },
  ],
  rejected: [{ option: "docker", text: "Slower to start" }],
  reverse: {
    reversible: true,
    how: "Flip the env var",
    cost: "Re-run 14 jobs",
    undoEstimate: "5 min",
  },
  evidence: [],
  evidenceNote: "none",
  grantEntryId: null,
  outsideGrant: false,
  comparison: null,
  actedAt: null,
  reviewedAt: null,
  previousStatus: null,
  askWhy: [],
  dispatchDecision: null,
  helperThreadId: null,
  ...over,
});

const waiting = (suffix: string, over: Partial<CoordinatorCall> = {}) => call(suffix, over);
const review = (suffix: string, over: Partial<CoordinatorCall> = {}) =>
  call(suffix, { status: "to-review", chosen: "shared-db", ...over });

const summary = (
  suffix: string,
  status: CallSummary["status"],
  at: string,
  question = `Done ${suffix}?`,
): CallSummary => ({ id: callId(suffix), question, status, at, threadId: null });

const snapshot = (
  calls: {
    open?: ReadonlyArray<CoordinatorCall>;
    reviewedToday?: ReadonlyArray<CallSummary>;
    implementationToday?: ReadonlyArray<CallSummary>;
    counts?: { waitsForYou: number; toReview: number };
  } = {},
): CoordinatorSnapshot => {
  const open = calls.open ?? [];
  generation += 1;
  return {
    generatedAt: new Date(2026, 11, 14, 14, 0, generation).toISOString(),
    coordinatorThreadId: null,
    sources: [],
    threads: [],
    calls: {
      open,
      reviewedToday: calls.reviewedToday ?? [],
      implementationToday: calls.implementationToday ?? [],
      counts: calls.counts ?? {
        waitsForYou: open.filter((c) => c.status === "waits-for-you").length,
        toReview: open.filter((c) => c.status === "to-review").length,
      },
    },
    rules: [],
    cacheWindow: noFact,
    nextBatchAt: null,
    pendingBatch: 0,
    watches: [],
    grant: [],
    standingOrders: [],
    host: noFact,
    spend: noFact,
    modelMix: noFact,
    flags: { open: 0, latest: [] },
    lastWake: null,
    delegate: noFact,
  };
};

const liveFeed = (snap: CoordinatorSnapshot): CoordinatorFeed => ({
  kind: "live",
  snapshot: snap,
  receivedAt: NOW,
});
const lostFeed = (snap: CoordinatorSnapshot): CoordinatorFeed => ({
  kind: "lost",
  snapshot: snap,
  receivedAt: NOW,
});

const setFeed = (feed: CoordinatorFeed) => act(async () => feedStore.set(feed));

const refusal = (detail: string) =>
  AsyncResult.failure(
    Cause.fail(new CoordinatorError({ reason: "call_transition_refused", detail })),
  );
const lostReply = () =>
  AsyncResult.failure(
    Cause.fail(
      new RpcClientError.RpcClientError({
        reason: new RpcClientError.RpcClientDefect({
          message: "socket closed",
          cause: new Error("socket closed"),
        }),
      }),
    ),
  );

const decideWith = (
  known: ReadonlyArray<string>,
  reply: (value: { input: { callId: string } }) => unknown,
) =>
  rpc.decide.mockImplementation((value: { environmentId: string; input: { callId: string } }) => {
    if (value.environmentId !== ENV) throw new Error(`decide sent to ${value.environmentId}`);
    if (!known.includes(value.input.callId)) throw new Error(`unknown call ${value.input.callId}`);
    return Promise.resolve(reply(value));
  });

const sectionOf = (screen: Screen, heading: string) =>
  Array.from(screen.container.querySelectorAll("section")).find((section) =>
    section.textContent?.startsWith(heading),
  );
const idsIn = (section: Element | undefined) =>
  Array.from(section?.querySelectorAll("article[data-call-id]") ?? [], (el) =>
    el.getAttribute("data-call-id"),
  );

function Calls() {
  const feed = useCoordinatorFeed(ENV);
  if (feed.kind !== "live" && feed.kind !== "lost") throw new Error("Missing snapshot");
  return <CoordinatorDesk feed={feed} environmentId={ENV} />;
}
vi.mock("../../state/session", async (original) => ({
  ...(await original<typeof import("../../state/session")>()),
  useEnvironmentScopeDenied: () => false,
}));
const renderTab = () => render(<Calls />);

const setup = () => {
  rpc.decide.mockReset();
  rpc.ask.mockReset();
  feedStore.nowEnvironments.length = 0;
  feedStore.set({ kind: "loading" });
  generation = 0;
};

describe("Desk call decisions", () => {
  it("acts on nothing until Approve, then sends the recommended option by default", async () => {
    setup();
    await setFeed(liveFeed(snapshot({ open: [waiting("w1")] })));
    decideWith(["call_w1"], () => AsyncResult.success({ call: waiting("w1") }));
    await using screen = await renderTab();

    await expect
      .element(screen.getByRole("radio", { name: /Shared DB$/ }))
      .toHaveAttribute("aria-checked", "true");
    expect(rpc.decide).not.toHaveBeenCalled();

    await screen.getByRole("button", { name: "Approve" }).click();
    expect(rpc.decide).toHaveBeenCalledExactlyOnceWith({
      environmentId: ENV,
      input: { callId: "call_w1", decision: { action: "approve", option: "shared-db" } },
    });
  });

  it("approves the option the person selected instead of the recommended one", async () => {
    setup();
    await setFeed(liveFeed(snapshot({ open: [waiting("w1")] })));
    decideWith(["call_w1"], () => AsyncResult.success({ call: waiting("w1") }));
    await using screen = await renderTab();

    await screen.getByRole("radio", { name: "Docker" }).click();
    await expect
      .element(screen.getByRole("radio", { name: "Docker" }))
      .toHaveAttribute("aria-checked", "true");
    await expect
      .element(screen.getByRole("radio", { name: /Shared DB$/ }))
      .toHaveAttribute("aria-checked", "false");
    expect(rpc.decide).not.toHaveBeenCalled();

    await screen.getByRole("button", { name: "Approve" }).click();
    expect(rpc.decide).toHaveBeenCalledExactlyOnceWith({
      environmentId: ENV,
      input: { callId: "call_w1", decision: { action: "approve", option: "docker" } },
    });
  });

  it("moves between the options with the arrow keys, selecting as it goes, with one tab stop", async () => {
    setup();
    await setFeed(liveFeed(snapshot({ open: [waiting("w1")] })));
    decideWith(["call_w1"], () => AsyncResult.success({ call: waiting("w1") }));
    await using screen = await renderTab();
    const radio = (key: string) =>
      screen.container.querySelector<HTMLElement>(`[role=radio][data-option="${key}"]`)!;
    const stops = () =>
      Array.from(screen.container.querySelectorAll<HTMLElement>("[role=radio]"))
        .filter((element) => element.tabIndex === 0)
        .map((element) => element.dataset.option);

    expect(stops()).toEqual(["shared-db"]);
    radio("shared-db").focus();

    await userEvent.keyboard("{ArrowRight}");
    expect(document.activeElement).toBe(radio("docker"));
    expect(radio("docker").getAttribute("aria-checked")).toBe("true");
    expect(radio("shared-db").getAttribute("aria-checked")).toBe("false");
    expect(stops()).toEqual(["docker"]);

    await userEvent.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(radio("shared-db"));
    await userEvent.keyboard("{ArrowLeft}");
    expect(document.activeElement).toBe(radio("docker"));
    await userEvent.keyboard("{Home}");
    expect(document.activeElement).toBe(radio("shared-db"));
    await userEvent.keyboard("{End}");
    expect(document.activeElement).toBe(radio("docker"));
    await userEvent.keyboard("{ArrowUp}");
    expect(document.activeElement).toBe(radio("shared-db"));
    await userEvent.keyboard("{ArrowUp}");
    expect(document.activeElement).toBe(radio("docker"));

    await screen.getByRole("button", { name: "Approve" }).click();
    expect(rpc.decide).toHaveBeenCalledExactlyOnceWith({
      environmentId: ENV,
      input: { callId: "call_w1", decision: { action: "approve", option: "docker" } },
    });
  });

  it("sends not-now, keep and reverse for their own buttons only", async () => {
    setup();
    await setFeed(liveFeed(snapshot({ open: [waiting("w1"), review("r1"), review("r2")] })));
    decideWith(["call_w1", "call_r1", "call_r2"], (value) =>
      AsyncResult.success({ call: call(value.input.callId.slice(5)) }),
    );
    await using screen = await renderTab();
    await screen.getByRole("button", { name: /Decided for you/ }).click();
    const within = (id: string) => {
      const article = screen.container.querySelector(`[data-call-id="call_${id}"]`)!;
      return (name: string) =>
        Array.from(article.querySelectorAll("button")).find((b) => b.textContent?.trim() === name)!;
    };

    within("w1")("Not now").click();
    await vi.waitFor(() => expect(rpc.decide).toHaveBeenCalledTimes(1));
    within("r1")("Keep").click();
    await vi.waitFor(() => expect(rpc.decide).toHaveBeenCalledTimes(2));
    within("r2")("Reverse").click();
    await vi.waitFor(() => expect(rpc.decide).toHaveBeenCalledTimes(3));

    expect(rpc.decide.mock.calls.map(([value]) => value)).toEqual([
      { environmentId: ENV, input: { callId: "call_w1", decision: { action: "not-now" } } },
      { environmentId: ENV, input: { callId: "call_r1", decision: { action: "keep" } } },
      { environmentId: ENV, input: { callId: "call_r2", decision: { action: "reverse" } } },
    ]);
  });

  it("disables the card's buttons while its decision is in flight", async () => {
    setup();
    await setFeed(liveFeed(snapshot({ open: [waiting("w1"), waiting("w2")] })));
    let finish: (value: unknown) => void = () => {};
    rpc.decide.mockImplementation(() => new Promise((resolve) => (finish = resolve)));
    await using screen = await renderTab();

    const first = screen.container.querySelector('[data-call-id="call_w1"]')!;
    const second = screen.container.querySelector('[data-call-id="call_w2"]')!;
    const state = (article: Element) =>
      Array.from(article.querySelectorAll("button"), (b) => [b.textContent?.trim(), b.disabled]);

    await screen.getByRole("button", { name: "Approve" }).first().click();
    expect(rpc.decide).toHaveBeenCalledExactlyOnceWith({
      environmentId: ENV,
      input: { callId: "call_w1", decision: { action: "approve", option: "shared-db" } },
    });
    await vi.waitFor(() => expect(rpc.decide).toHaveBeenCalledTimes(1));
    expect(state(first).filter(([text]) => text === "Approve" || text === "Not now")).toEqual([
      ["Approve", true],
      ["Not now", true],
    ]);
    expect(state(second).filter(([text]) => text === "Approve" || text === "Not now")).toEqual([
      ["Approve", false],
      ["Not now", false],
    ]);

    await act(async () =>
      finish(AsyncResult.success({ call: waiting("w1", { chosen: "shared-db" }) })),
    );
  });

  it("marks the option the decision result names as Chosen until the snapshot moves the card", async () => {
    setup();
    await setFeed(liveFeed(snapshot({ open: [waiting("w1")] })));
    decideWith(["call_w1"], () =>
      AsyncResult.success({ call: waiting("w1", { status: "approved", chosen: "docker" }) }),
    );
    await using screen = await renderTab();

    await screen.getByRole("radio", { name: "Docker" }).click();
    await screen.getByRole("button", { name: "Approve" }).click();
    expect(rpc.decide).toHaveBeenCalledExactlyOnceWith({
      environmentId: ENV,
      input: { callId: "call_w1", decision: { action: "approve", option: "docker" } },
    });

    await vi.waitFor(() => {
      const marks = Array.from(screen.container.querySelectorAll("[data-option-mark]"), (el) => [
        el.closest("[data-option]")?.getAttribute("data-option"),
        el.getAttribute("data-option-mark"),
      ]);
      expect(marks).toEqual([["docker", "chosen"]]);
    });
    await userEvent.hover(screen.container.querySelector('[data-option-mark="chosen"]')!);
    await expect.element(page.getByText("Chosen")).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Approve" })).toBeDisabled();
    await expect.element(screen.getByRole("button", { name: "Not now" })).toBeDisabled();
    expect(screen.container.querySelector('[role="radio"]')).toBeNull();
  });

  it("keeps the card and shows the server's detail when the transition is refused", async () => {
    setup();
    await setFeed(liveFeed(snapshot({ open: [waiting("w1")] })));
    decideWith(["call_w1"], () => refusal("Already approved from the command line"));
    await using screen = await renderTab();

    await screen.getByRole("button", { name: "Approve" }).click();
    expect(rpc.decide).toHaveBeenCalledExactlyOnceWith({
      environmentId: ENV,
      input: { callId: "call_w1", decision: { action: "approve", option: "shared-db" } },
    });

    await expect
      .element(screen.getByRole("alert"))
      .toHaveTextContent("Already approved from the command line");
    expect(idsIn(sectionOf(screen, "Needs you"))).toEqual(["call_w1"]);
    await expect.element(screen.getByRole("button", { name: "Approve" })).toBeEnabled();
    await expect.element(screen.getByRole("radio", { name: /Shared DB$/ })).toBeVisible();
    expect(screen.container.querySelector("[data-option-mark='chosen']")).toBeNull();
    expect(screen.container.textContent).not.toContain("Not confirmed");
  });

  it("keeps the card with Not confirmed and Retry when the reply is lost, and Retry resends the same decision", async () => {
    setup();
    await setFeed(liveFeed(snapshot({ open: [waiting("w1")] })));
    decideWith(["call_w1"], () => lostReply());
    await using screen = await renderTab();

    await screen.getByRole("radio", { name: "Docker" }).click();
    await screen.getByRole("button", { name: "Approve" }).click();
    expect(rpc.decide).toHaveBeenCalledExactlyOnceWith({
      environmentId: ENV,
      input: { callId: "call_w1", decision: { action: "approve", option: "docker" } },
    });

    await expect.element(screen.getByText("Not confirmed")).toBeVisible();
    expect(idsIn(sectionOf(screen, "Needs you"))).toEqual(["call_w1"]);
    await expect.element(screen.getByRole("button", { name: "Approve" })).toBeDisabled();

    await screen.getByRole("button", { name: "Retry" }).click();
    expect(rpc.decide).toHaveBeenCalledTimes(2);
    expect(rpc.decide.mock.calls[1]![0]).toEqual({
      environmentId: ENV,
      input: { callId: "call_w1", decision: { action: "approve", option: "docker" } },
    });
  });

  it("settles Not confirmed from the next snapshot when the decision was not applied", async () => {
    setup();
    await setFeed(liveFeed(snapshot({ open: [waiting("w1")] })));
    decideWith(["call_w1"], () => lostReply());
    await using screen = await renderTab();
    await screen.getByRole("button", { name: "Approve" }).click();
    expect(rpc.decide).toHaveBeenCalledExactlyOnceWith({
      environmentId: ENV,
      input: { callId: "call_w1", decision: { action: "approve", option: "shared-db" } },
    });
    await expect.element(screen.getByText("Not confirmed")).toBeVisible();

    await setFeed(liveFeed(snapshot({ open: [waiting("w1")] })));

    expect(screen.container.textContent).not.toContain("Not confirmed");
    await expect.element(screen.getByRole("button", { name: "Approve" })).toBeEnabled();
  });

  it("settles Not confirmed from the next snapshot when the decision was applied", async () => {
    setup();
    await setFeed(liveFeed(snapshot({ open: [waiting("w1")] })));
    decideWith(["call_w1"], () => lostReply());
    await using screen = await renderTab();
    await screen.getByRole("button", { name: "Approve" }).click();
    expect(rpc.decide).toHaveBeenCalledExactlyOnceWith({
      environmentId: ENV,
      input: { callId: "call_w1", decision: { action: "approve", option: "shared-db" } },
    });
    await expect.element(screen.getByText("Not confirmed")).toBeVisible();

    await setFeed(
      liveFeed(snapshot({ reviewedToday: [summary("w1", "approved", localIso(14, 14, 30))] })),
    );

    await vi.waitFor(() => expect(screen.container.querySelector("article")).toBeNull());
    expect(screen.container.textContent).not.toContain("Not confirmed");
  });
});

describe("Desk call ask why", () => {
  it("sends the question, shows it with 'Coordinator is answering…', then the answer from the next snapshot", async () => {
    setup();
    await setFeed(liveFeed(snapshot({ open: [review("w1")] })));
    const asked = {
      at: localIso(14, 14, 5),
      question: "Why not Docker?",
      answer: null,
      answeredAt: null,
    };
    rpc.ask.mockImplementation(() =>
      Promise.resolve(AsyncResult.success({ call: review("w1", { askWhy: [asked] }) })),
    );
    await using screen = await renderTab();
    await screen.getByRole("button", { name: /Decided for you/ }).click();

    await screen.getByRole("button", { name: "Ask why" }).click();
    await screen.getByRole("textbox", { name: "Ask about this call" }).fill("Why not Docker?");
    await screen.getByRole("button", { name: "Send question" }).click();

    expect(rpc.ask).toHaveBeenCalledExactlyOnceWith({
      environmentId: ENV,
      input: { callId: "call_w1", question: "Why not Docker?" },
    });
    await expect.element(screen.getByText("Coordinator is answering…")).toBeVisible();
    const text = screen.container.querySelector("[data-call-ask]")!.textContent!;
    expect(text.indexOf("Why not Docker?")).toBeLessThan(text.indexOf("Coordinator is answering…"));
    await expect
      .element(screen.getByRole("textbox", { name: "Ask about this call" }))
      .toHaveValue("");

    await setFeed(
      liveFeed(
        snapshot({
          open: [
            review("w1", {
              askWhy: [
                {
                  ...asked,
                  answer: "It took 44 minutes a run.",
                  answeredAt: localIso(14, 14, 6),
                },
              ],
            }),
          ],
        }),
      ),
    );
    await expect.element(screen.getByText("It took 44 minutes a run.")).toBeVisible();
    expect(screen.container.textContent).not.toContain("Coordinator is answering…");
  });

  it("does not send an empty question", async () => {
    setup();
    await setFeed(liveFeed(snapshot({ open: [review("w1")] })));
    await using screen = await renderTab();
    await screen.getByRole("button", { name: /Decided for you/ }).click();

    await screen.getByRole("button", { name: "Ask why" }).click();
    await expect.element(screen.getByRole("button", { name: "Send question" })).toBeDisabled();
    expect(rpc.ask).not.toHaveBeenCalled();
  });

  it("shows the server's detail when the question is refused and keeps the typed text", async () => {
    setup();
    await setFeed(liveFeed(snapshot({ open: [review("w1")] })));
    rpc.ask.mockResolvedValue(
      AsyncResult.failure(
        Cause.fail(new CoordinatorError({ reason: "not_found", detail: "No such call" })),
      ),
    );
    await using screen = await renderTab();
    await screen.getByRole("button", { name: /Decided for you/ }).click();

    await screen.getByRole("button", { name: "Ask why" }).click();
    await screen.getByRole("textbox", { name: "Ask about this call" }).fill("Why?");
    await screen.getByRole("button", { name: "Send question" }).click();

    expect(rpc.ask).toHaveBeenCalledExactlyOnceWith({
      environmentId: ENV,
      input: { callId: "call_w1", question: "Why?" },
    });
    await expect.element(screen.getByRole("alert")).toHaveTextContent("No such call");
    await expect
      .element(screen.getByRole("textbox", { name: "Ask about this call" }))
      .toHaveValue("Why?");
  });

  it("shows earlier questions on a call without opening the input", async () => {
    setup();
    await setFeed(
      liveFeed(
        snapshot({
          open: [
            review("w1", {
              askWhy: [
                {
                  at: localIso(14, 13, 0),
                  question: "Is it safe?",
                  answer: "Yes, reversible.",
                  answeredAt: localIso(14, 13, 1),
                },
              ],
            }),
          ],
        }),
      ),
    );
    await using screen = await renderTab();
    await screen.getByRole("button", { name: /Decided for you/ }).click();

    await expect.element(screen.getByText("Is it safe?")).toBeVisible();
    await expect.element(screen.getByText("Yes, reversible.")).toBeVisible();
    expect(screen.container.querySelector("input")).toBeNull();
  });
});

describe("Desk call read-only access", () => {
  it("disables every decision control, and says why on hover", async () => {
    setup();
    await setFeed(
      liveFeed(
        snapshot({
          open: [waiting("w1"), review("r1")],
          reviewedToday: [summary("k1", "kept", localIso(14, 13, 49), "Kept one?")],
        }),
      ),
    );
    await using screen = await render(
      <CoordinatorReadOnlyProvider value>
        <Calls />
      </CoordinatorReadOnlyProvider>,
    );
    await screen.getByRole("button", { name: /Decided for you/ }).click();

    for (const name of ["Approve", "Not now", "Keep", "Reverse"]) {
      await expect.element(screen.getByRole("button", { name })).toBeDisabled();
    }
    for (const ask of screen.getByRole("button", { name: "Ask why" }).all()) {
      await expect.element(ask).toBeDisabled();
    }
    await expect.element(screen.getByRole("radio", { name: "Docker" }).first()).toBeDisabled();

    await userEvent.hover(screen.container.querySelector("[data-call-read-only]")!);
    await expect.element(page.getByText("Read-only access")).toBeVisible();
  });

  it("leaves the controls enabled when the client may operate", async () => {
    setup();
    await setFeed(liveFeed(snapshot({ open: [waiting("w1")] })));
    await using screen = await renderTab();

    await expect.element(screen.getByRole("button", { name: "Approve" })).toBeEnabled();
    expect(screen.container.querySelector("[data-call-read-only]")).toBeNull();
  });
});

it("prevents stale decisions until the connection recovers", async () => {
  setup();
  const snap = snapshot({ open: [waiting("w1"), review("r1")] });
  await setFeed(lostFeed(snap));
  await using screen = await renderTab();
  await screen.getByRole("button", { name: /Decided for you/ }).click();
  for (const name of ["Approve", "Not now", "Keep", "Reverse", "Ask why"])
    await expect.element(screen.getByRole("button", { name, exact: true })).toBeDisabled();
  expect(rpc.decide).not.toHaveBeenCalled();
  await setFeed(liveFeed(snap));
  await expect.element(screen.getByRole("button", { name: "Approve" })).toBeEnabled();
});
