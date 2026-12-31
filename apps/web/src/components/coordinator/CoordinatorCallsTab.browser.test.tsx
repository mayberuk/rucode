import "~/index.css";

import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  CoordinatorCallId,
  CoordinatorError,
  type CallSummary,
  type CoordinatorCall,
  type CoordinatorSnapshot,
} from "@t3tools/contracts/coordinator";
import * as Cause from "effect/Cause";
import * as RpcClientError from "effect/rpc/RpcClientError";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render, type Screen } from "../../../test/render";
import { CoordinatorDesk } from "./CoordinatorDesk";
import { useCoordinatorFeed } from "./useCoordinator";
import { CoordinatorReadOnlyProvider } from "./coordinatorReadOnly";
import type { CoordinatorFeed } from "./coordinatorView.logic";

const ENV = EnvironmentId.make("environment-1");
vi.mock("../chief/useChief", () => ({ useChiefOn: () => false }));

const rpc = vi.hoisted(() => ({ decide: vi.fn(), ask: vi.fn() }));
vi.mock("../../rpc/coordinator", () => ({
  decideCoordinatorCall: { tag: "decide" },
  askCoordinatorWhy: { tag: "ask" },
  releaseThread: { tag: "release" },
  overseeThread: { tag: "oversee" },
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

const sectionOf = (screen: Screen, label: string) =>
  screen.container.querySelector(`section[aria-label="${label}"]`) ?? undefined;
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

async function openGroup(screen: Screen, name: RegExp) {
  const trigger = screen.getByRole("button", { name });
  await trigger.click();
  // While it opens, scrolling a clipped button into view moves it off the mouse again.
  await vi.waitFor(() => {
    const panel = document.getElementById(trigger.element().getAttribute("aria-controls")!)!;
    expect(panel.clientHeight).toBe(panel.scrollHeight);
  });
}

describe("Desk call card encodings", () => {
  const full = waiting("full", {
    options: [
      { key: "shared-db", label: "Shared DB" },
      { key: "docker", label: "Docker" },
      { key: "sqlite", label: "SQLite" },
    ],
    why: [
      {
        text: "The repo already pins it",
        source: { kind: "repo", ref: "https://example.test/db", label: "db.ts" },
      },
      { text: "Last time it was fine", source: { kind: "jira", ref: "PM-1", label: "PM-1" } },
    ],
    rejected: [
      { option: "docker", text: "44 minutes per run" },
      { option: null, text: "Waiting a week" },
    ],
    evidence: [
      { label: "14 jobs idle", tone: "info", source: { kind: "event", ref: "e1", label: "x" } },
      {
        label: "Spend near cap",
        tone: "warn",
        source: { kind: "measurement", ref: "m1", label: "y" },
      },
    ],
    evidenceNote: "no-work-tool-evidence",
    outsideGrant: true,
    comparison: [
      { label: "Shared DB", value: 7, unit: "min" },
      { label: "Docker", value: 44, unit: "min" },
    ],
  });

  it("marks the recommended option and lists every option", async () => {
    setup();
    await setFeed(liveFeed(snapshot({ open: [full] })));
    await using screen = await render(<Calls />);

    const options = Array.from(screen.container.querySelectorAll("[data-option]"));
    expect(options.map((el) => el.getAttribute("data-option"))).toEqual([
      "shared-db",
      "docker",
      "sqlite",
    ]);
    const marks = Array.from(screen.container.querySelectorAll("[data-option-mark]"), (el) => [
      el.closest("[data-option]")?.getAttribute("data-option"),
      el.getAttribute("data-option-mark"),
      el.getAttribute("aria-label"),
    ]);
    expect(marks).toEqual([["shared-db", "recommended", "Recommended"]]);

    await userEvent.hover(screen.container.querySelector('[data-option-mark="recommended"]')!);
    await expect.element(page.getByText("Recommended")).toBeVisible();
  });

  it("draws why, rejected, reverse, evidence, grant and note encodings", async () => {
    setup();
    await setFeed(liveFeed(snapshot({ open: [full] })));
    await using screen = await render(<Calls />);
    const article = screen.container.querySelector("article")!;
    expect(article.querySelector("[data-evidence-kind]")).toBeNull();
    await screen.getByRole("button", { name: "Why", exact: true }).click();

    const why = Array.from(article.querySelectorAll("li")).filter((li) =>
      li.querySelector("[data-evidence-kind]"),
    );
    expect(why.map((li) => li.textContent?.trim())).toEqual([
      "The repo already pins it db.ts",
      "Last time it was fine PM-1",
    ]);
    const link = why[0]!.querySelector("a")!;
    expect(link.getAttribute("href")).toBe("https://example.test/db");
    expect(link.getAttribute("rel")).toContain("noopener");
    expect(why[1]!.querySelector("a")).toBeNull();
    expect(why[0]!.querySelector("[data-evidence-kind]")!.getAttribute("data-evidence-kind")).toBe(
      "repo",
    );
    expect(why[1]!.querySelector("[data-evidence-kind]")!.getAttribute("data-evidence-kind")).toBe(
      "jira",
    );

    const rejected = Array.from(
      article.querySelectorAll("[data-call-rejected] li"),
      (li) => li.textContent,
    );
    expect(rejected).toEqual(["Docker: 44 minutes per run", "Waiting a week"]);

    const reverse = article.querySelector('[data-call-reverse="reversible"]')!;
    expect(reverse.textContent).toBe("undo ≈ 5 min");
    await userEvent.hover(reverse);
    await expect.element(page.getByText("Re-run 14 jobs")).toBeVisible();

    const chips = Array.from(
      article.querySelectorAll('[data-evidence-tone="info"], [data-evidence-tone="warn"]'),
    ).filter((chip) => chip.closest("li") === null);
    expect(
      chips.map((chip) => [chip.textContent, chip.getAttribute("data-evidence-tone")]),
    ).toEqual([
      ["14 jobs idle", "info"],
      ["Spend near cap", "warn"],
    ]);
    expect(chips[1]!.className).toContain("text-warning-foreground");
    expect(chips[0]!.className).not.toContain("text-warning-foreground");

    const lock = article.querySelector("[data-call-outside-grant]")!;
    expect(lock.querySelector(".lucide-lock")).not.toBeNull();
    expect(lock.textContent).toBe("outside grant");
    expect(lock.className).toContain("text-warning-foreground");
    expect(article.querySelector("[data-call-evidence-note]")!.textContent).toBe(
      "no work-tool evidence",
    );
  });

  it("draws the comparison as two labelled bars scaled to the larger value", async () => {
    setup();
    await setFeed(liveFeed(snapshot({ open: [full] })));
    await using screen = await render(<Calls />);
    expect(screen.container.querySelector("[data-call-comparison]")).toBeNull();
    await screen.getByRole("button", { name: "Why", exact: true }).click();
    const comparison = screen.container.querySelector("[data-call-comparison]")!;

    expect(comparison.textContent).toContain("Shared DB");
    expect(comparison.textContent).toContain("7 min");
    expect(comparison.textContent).toContain("Docker");
    expect(comparison.textContent).toContain("44 min");
    const shares = Array.from(comparison.querySelectorAll("[data-bar-share]"), (bar) =>
      Number(bar.getAttribute("data-bar-share")),
    );
    expect(shares).toEqual([7 / 44, 1]);
  });

  it("names an irreversible call as unable to be undone, in warning", async () => {
    setup();
    await setFeed(
      liveFeed(
        snapshot({
          open: [
            review("irr", {
              reverse: {
                reversible: false,
                how: "Cannot",
                cost: "Published packages stay public",
                undoEstimate: null,
              },
            }),
          ],
        }),
      ),
    );
    await using screen = await render(<Calls />);
    await openGroup(screen, /Done without asking/);
    expect(screen.container.querySelector("[data-call-reverse]")).toBeNull();
    await screen.getByRole("button", { name: "Ask why" }).click();
    const chip = screen.container.querySelector<HTMLElement>('[data-call-reverse="irreversible"]')!;

    expect(chip.textContent).toBe("can't undo");
    await userEvent.keyboard("{Shift}");
    chip.focus();
    await expect.element(page.getByText("Published packages stay public")).toBeVisible();
    expect(chip.className).toContain("text-warning-foreground");
    expect(screen.container.querySelector('[data-call-reverse="reversible"]')).toBeNull();
  });

  it("omits the optional chips and bars when the call carries none", async () => {
    setup();
    await setFeed(liveFeed(snapshot({ open: [waiting("plain")] })));
    await using screen = await render(<Calls />);

    await screen.getByRole("button", { name: "Why", exact: true }).click();
    await expect.element(screen.getByText("undo ≈ 5 min")).toBeVisible();
    expect(screen.container.querySelector("[data-call-outside-grant]")).toBeNull();
    expect(screen.container.querySelector("[data-call-evidence-note]")).toBeNull();
    expect(screen.container.querySelector("[data-call-comparison]")).toBeNull();
  });
});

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
    await openGroup(screen, /Done without asking/);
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
    await openGroup(screen, /Done without asking/);
    expect(screen.container.querySelector('[data-reviewed-call="call_w1"]')).toMatchTextContent(
      /Approved at (2:30|14:30)/,
    );
    await expect.element(screen.getByRole("button", { name: "Undo" })).toBeEnabled();
  });
});

describe("Desk done without asking", () => {
  it("shows action and time for each reviewed call, Undo only for today's, and why one was superseded", async () => {
    setup();
    await setFeed(
      liveFeed(
        snapshot({
          reviewedToday: [
            summary("k1", "kept", localIso(14, 13, 49), "Kept one?"),
            summary("d1", "declined", localIso(13, 23, 30), "Yesterday's?"),
            {
              ...summary("s1", "superseded", localIso(14, 13, 50), "Outdated one?"),
              note: "The pull request merged",
            },
          ],
        }),
      ),
    );
    await using screen = await render(<Calls />);

    await openGroup(screen, /Done without asking/);
    const today = screen.container.querySelector('[data-reviewed-call="call_k1"]')!;
    const earlier = screen.container.querySelector('[data-reviewed-call="call_d1"]')!;

    expect(today.textContent).toMatch(/Kept at (1:49|13:49)/);
    expect(earlier.textContent).toContain("Declined at");
    expect(today.textContent).toContain("Undo");
    expect(earlier.textContent).not.toContain("Undo");

    const superseded = screen.container.querySelector('[data-reviewed-call="call_s1"]')!;
    expect(superseded.textContent).toMatch(/Superseded at (1:50|13:50)/);
    expect(superseded.textContent).toContain("The pull request merged");
    expect(superseded.textContent).not.toContain("Undo");
  });

  it("sends undo for the reviewed call", async () => {
    setup();
    await setFeed(
      liveFeed(snapshot({ reviewedToday: [summary("k1", "kept", localIso(14, 13, 49))] })),
    );
    decideWith(["call_k1"], () => AsyncResult.success({ call: review("k1") }));
    await using screen = await render(<Calls />);

    await openGroup(screen, /Done without asking/);
    await screen.getByRole("button", { name: "Undo" }).click();

    expect(rpc.decide).toHaveBeenCalledExactlyOnceWith({
      environmentId: ENV,
      input: { callId: "call_k1", decision: { action: "undo" } },
    });
    await expect.element(screen.getByRole("button", { name: "Undo" })).toBeDisabled();
    await setFeed(liveFeed(snapshot({ open: [review("k1")] })));
    expect(screen.container.querySelector("[data-reviewed-call]")).toBeNull();
    await expect.element(screen.getByRole("button", { name: "Keep" })).toBeEnabled();
  });

  it("shows a refused undo's detail on its row", async () => {
    setup();
    await setFeed(
      liveFeed(snapshot({ reviewedToday: [summary("k1", "kept", localIso(14, 13, 49))] })),
    );
    decideWith(["call_k1"], () => refusal("Too late to undo"));
    await using screen = await render(<Calls />);

    await openGroup(screen, /Done without asking/);
    await screen.getByRole("button", { name: "Undo" }).click();

    await expect.element(screen.getByRole("alert")).toHaveTextContent("Too late to undo");
  });

  it("keeps Done without asking closed until opened, counting everything in it", async () => {
    setup();
    await setFeed(
      liveFeed(
        snapshot({
          open: [review("r1")],
          reviewedToday: [summary("k1", "kept", localIso(14, 13, 49))],
          implementationToday: [summary("l1", "logged", localIso(14, 13, 10), "Logged one?")],
        }),
      ),
    );
    await using screen = await render(<Calls />);

    await expect
      .element(screen.getByRole("button", { name: /Done without asking.*3/ }))
      .toHaveAttribute("aria-expanded", "false");
    expect(screen.container.querySelector("[data-reviewed-call],article")).toBeNull();
    await openGroup(screen, /Done without asking/);
    expect(screen.container.querySelector('[data-call-id="call_r1"]')).not.toBeNull();
    expect(screen.container.querySelector('[data-reviewed-call="call_k1"]')).not.toBeNull();
    const logged = screen.container.querySelector('[data-reviewed-call="call_l1"]')!;
    expect(logged.textContent).toContain("Logged one?");
    expect(logged.textContent).not.toContain("Undo");
  });

  it("disables Undo on a reviewed call and says Reconnecting on its tooltip", async () => {
    setup();
    await setFeed(
      lostFeed(
        snapshot({
          reviewedToday: [summary("k1", "kept", localIso(14, 13, 49), "Kept one?")],
        }),
      ),
    );
    await using screen = await render(<Calls />);

    await openGroup(screen, /Done without asking/);
    await expect.element(screen.getByRole("button", { name: "Undo" })).toBeDisabled();
    const row = screen.container.querySelector('[data-reviewed-call="call_k1"]')!;
    await userEvent.hover(page.elementLocator(row));
    await userEvent.hover(page.elementLocator(row.querySelector("span[tabindex='0']")!));
    await expect.element(page.getByText("Reconnecting")).toBeVisible();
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
    await openGroup(screen, /Done without asking/);

    // The group slides open and can carry the button away between mouse down and mouse up.
    const askWhy = screen.getByRole("button", { name: "Ask why" });
    await expect.element(askWhy).toBeInViewport({ ratio: 1 });
    await askWhy.click();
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
    await openGroup(screen, /Done without asking/);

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
    await openGroup(screen, /Done without asking/);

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
    await openGroup(screen, /Done without asking/);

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
    await openGroup(screen, /Done without asking/);
    for (const name of ["Approve", "Not now", "Keep", "Reverse", "Undo"]) {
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
  await openGroup(screen, /Done without asking/);
  for (const name of ["Approve", "Not now", "Keep", "Reverse", "Ask why"]) {
    const action = screen.getByRole("button", { name, exact: true });
    await expect.element(action).toBeDisabled();
    await action.click({ force: true });
  }
  expect(rpc.decide).not.toHaveBeenCalled();
  await expect
    .element(screen.getByRole("button", { name: "Ask why", exact: true }))
    .toHaveAttribute("aria-expanded", "false");
  const reconnecting = page.getByText("Reconnecting", { exact: true });
  for (const id of ["w1", "r1"]) {
    const trigger = page.elementLocator(
      screen.container.querySelector(`[data-call-id="${callId(id)}"] [data-call-reconnecting]`)!,
    );
    await trigger.hover();
    await expect.element(reconnecting).toBeVisible();
    await trigger.unhover();
    await expect.element(reconnecting).not.toBeInTheDocument();
  }
  await setFeed(liveFeed(snap));
  await expect.element(screen.getByRole("button", { name: "Approve" })).toBeEnabled();
});
