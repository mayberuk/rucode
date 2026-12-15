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
import { callsBadge, CoordinatorCallsTab } from "./CoordinatorCallsTab";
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

const decideWith = (known: ReadonlyArray<string>, reply: (value: any) => unknown) =>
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

const renderTab = () => render(<CoordinatorCallsTab environmentId={ENV} />);

const setup = () => {
  rpc.decide.mockReset();
  rpc.ask.mockReset();
  feedStore.nowEnvironments.length = 0;
  feedStore.set({ kind: "loading" });
  generation = 0;
};

describe("callsBadge", () => {
  it("adds the two open counts and flags a wait only when one waits for the person", () => {
    setup();
    expect(callsBadge(snapshot({ counts: { waitsForYou: 2, toReview: 3 } }))).toEqual({
      count: 5,
      waits: true,
    });
    expect(callsBadge(snapshot({ counts: { waitsForYou: 0, toReview: 3 } }))).toEqual({
      count: 3,
      waits: false,
    });
    expect(callsBadge(snapshot({ counts: { waitsForYou: 0, toReview: 0 } }))).toEqual({
      count: 0,
      waits: false,
    });
  });
});

describe("CoordinatorCallsTab groups", () => {
  it("lists a waiting call under Waits for you and a coordinator-made call under To review", async () => {
    setup();
    await setFeed(liveFeed(snapshot({ open: [waiting("w1"), review("r1"), waiting("w2")] })));
    await using screen = await renderTab();

    expect(idsIn(sectionOf(screen, "Waits for you"))).toEqual(["call_w1", "call_w2"]);
    expect(idsIn(sectionOf(screen, "To review"))).toEqual(["call_r1"]);
    expect(sectionOf(screen, "Waits for you")?.textContent).toContain("2");
    expect(sectionOf(screen, "To review")?.textContent).toContain("after the fact");

    const waits = sectionOf(screen, "Waits for you")!;
    const buttons = (section: Element) =>
      Array.from(
        section.querySelectorAll("article")[0]!.querySelectorAll("button:not([role=radio])"),
        (b) => b.textContent?.trim(),
      ).filter((text) => text);
    expect(buttons(waits)).toEqual(["Approve", "Not now", "Ask why"]);
    expect(buttons(sectionOf(screen, "To review")!)).toEqual(["Keep", "Reverse", "Ask why"]);
    expect(rpc.decide).not.toHaveBeenCalled();
  });

  it("reads the time from the coordinator environment's clock", async () => {
    setup();
    await setFeed(liveFeed(snapshot({ open: [waiting("w1")] })));
    await using _screen = await renderTab();
    expect(feedStore.nowEnvironments.length).toBeGreaterThan(0);
    expect(new Set(feedStore.nowEnvironments)).toEqual(new Set([ENV]));
  });

  it("shows Nothing to review when no call is open", async () => {
    setup();
    await setFeed(liveFeed(snapshot()));
    await using screen = await renderTab();

    await expect.element(screen.getByText("Nothing to review")).toBeVisible();
    await expect
      .element(screen.getByText("Direction calls land here after the coordinator makes them."))
      .toBeVisible();
  });

  it("shows four skeleton cards while loading, then the groups when the snapshot arrives", async () => {
    setup();
    await using screen = await renderTab();
    expect(screen.container.querySelectorAll('[data-slot="skeleton"]')).toHaveLength(4);
    expect(screen.container.querySelector("article")).toBeNull();

    await setFeed(liveFeed(snapshot({ open: [waiting("w1")] })));
    expect(screen.container.querySelectorAll('[data-slot="skeleton"]')).toHaveLength(0);
    expect(idsIn(sectionOf(screen, "Waits for you"))).toEqual(["call_w1"]);
  });

  it("settles from loading to the empty state", async () => {
    setup();
    await using screen = await renderTab();
    await setFeed(liveFeed(snapshot()));
    await expect.element(screen.getByText("Nothing to review")).toBeVisible();
    expect(screen.container.querySelectorAll('[data-slot="skeleton"]')).toHaveLength(0);
  });

  it("renders nothing for a server without a coordinator", async () => {
    setup();
    await setFeed({ kind: "unavailable", reason: "not-supported" });
    await using screen = await renderTab();
    expect(screen.container.textContent).toBe("");
  });

  it("reports a failed feed with its detail and a working retry", async () => {
    setup();
    const retry = vi.fn();
    await setFeed({ kind: "failed", detail: "Store unreadable", retry });
    await using screen = await renderTab();

    await expect.element(screen.getByText("Store unreadable")).toBeVisible();
    await screen.getByRole("button", { name: "Retry" }).click();
    expect(retry).toHaveBeenCalledTimes(1);
  });
});

describe("CoordinatorCallsTab card encodings", () => {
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

  it("marks the recommended option and draws one card per option", async () => {
    setup();
    await setFeed(liveFeed(snapshot({ open: [full] })));
    await using screen = await renderTab();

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
    await using screen = await renderTab();
    const article = screen.container.querySelector("article")!;

    const why = Array.from(article.querySelectorAll("li")).filter((li) =>
      li.querySelector("[data-evidence-kind]"),
    );
    expect(why.map((li) => li.textContent?.trim())).toEqual([
      "The repo already pins it db.ts",
      "Last time it was fine PM-1",
    ]);
    const link = why[0]!.querySelector("a")!;
    expect(link.getAttribute("href")).toBe("https://example.test/db");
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
    expect(lock.textContent).toBe("outside grant");
    expect(lock.className).toContain("text-warning-foreground");
    expect(article.querySelector("[data-call-evidence-note]")!.textContent).toBe(
      "no work-tool evidence",
    );
  });

  it("draws the comparison as two labelled bars scaled to the larger value", async () => {
    setup();
    await setFeed(liveFeed(snapshot({ open: [full] })));
    await using screen = await renderTab();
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
            waiting("irr", {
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
    await using screen = await renderTab();
    const chip = screen.container.querySelector('[data-call-reverse="irreversible"]')!;

    expect(chip.textContent).toBe("can't undo");
    expect(chip.className).toContain("text-warning-foreground");
    expect(screen.container.querySelector('[data-call-reverse="reversible"]')).toBeNull();
  });

  it("omits the optional chips and bars when the call carries none", async () => {
    setup();
    await setFeed(liveFeed(snapshot({ open: [waiting("plain")] })));
    await using screen = await renderTab();

    expect(screen.container.querySelector("[data-call-outside-grant]")).toBeNull();
    expect(screen.container.querySelector("[data-call-evidence-note]")).toBeNull();
    expect(screen.container.querySelector("[data-call-comparison]")).toBeNull();
  });
});

describe("CoordinatorCallsTab decisions", () => {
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

  it("moves the approved card to Reviewed today with its action and time and no option cards", async () => {
    setup();
    await setFeed(liveFeed(snapshot({ open: [waiting("w1")] })));
    await using screen = await renderTab();

    await setFeed(
      liveFeed(
        snapshot({
          reviewedToday: [summary("w1", "approved", localIso(14, 13, 49), "Question w1?")],
        }),
      ),
    );

    await vi.waitFor(() => expect(screen.container.querySelector("article")).toBeNull());
    await screen.getByRole("button", { name: /Reviewed today/ }).click();
    const row = screen.container.querySelector('[data-reviewed-call="call_w1"]')!;
    expect(row.textContent).toContain("Question w1?");
    expect(row.textContent).toMatch(/Approved at 1:49|Approved at 13:49/);
    expect(row.querySelector("[data-option]")).toBeNull();
    expect(row.querySelector('[role="radio"], [role="radiogroup"], [role="group"]')).toBeNull();
    await expect.element(screen.getByText("Nothing to review")).toBeVisible();
  });

  it("collapses a card the snapshot resolved before removing it", async () => {
    setup();
    await setFeed(liveFeed(snapshot({ open: [waiting("w1"), waiting("w2")] })));
    await using screen = await renderTab();

    await setFeed(liveFeed(snapshot({ open: [waiting("w2")] })));
    const wrap = screen.container.querySelector('[data-call-wrap="call_w1"]')!;
    expect(wrap.hasAttribute("data-leaving")).toBe(true);
    expect(wrap.hasAttribute("inert")).toBe(true);
    expect(sectionOf(screen, "Waits for you")?.textContent?.startsWith("Waits for you1")).toBe(
      true,
    );

    await vi.waitFor(() =>
      expect(screen.container.querySelector('[data-call-wrap="call_w1"]')).toBeNull(),
    );
    expect(idsIn(sectionOf(screen, "Waits for you"))).toEqual(["call_w2"]);
  });

  it("removes a resolved card at once under reduced motion", async () => {
    setup();
    await setFeed(liveFeed(snapshot({ open: [waiting("w1"), waiting("w2")] })));
    await using screen = await renderTab();
    using _reducedMotion = vi.spyOn(window, "matchMedia").mockImplementation(
      (query) =>
        ({
          matches: query === "(prefers-reduced-motion: reduce)",
          media: query,
          onchange: null,
          addEventListener: () => {},
          removeEventListener: () => {},
          addListener: () => {},
          removeListener: () => {},
          dispatchEvent: () => false,
        }) as MediaQueryList,
    );

    await setFeed(liveFeed(snapshot({ open: [waiting("w2")] })));
    expect(screen.container.querySelector('[data-call-wrap="call_w1"]')).toBeNull();
  });

  it("keeps the card and shows the server's detail when the transition is refused", async () => {
    setup();
    await setFeed(liveFeed(snapshot({ open: [waiting("w1")] })));
    decideWith(["call_w1"], () => refusal("Already approved from the command line"));
    await using screen = await renderTab();

    await screen.getByRole("button", { name: "Approve" }).click();

    await expect
      .element(screen.getByRole("alert"))
      .toHaveTextContent("Already approved from the command line");
    expect(idsIn(sectionOf(screen, "Waits for you"))).toEqual(["call_w1"]);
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

    await expect.element(screen.getByText("Not confirmed")).toBeVisible();
    expect(idsIn(sectionOf(screen, "Waits for you"))).toEqual(["call_w1"]);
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
    await expect.element(screen.getByText("Not confirmed")).toBeVisible();

    await setFeed(
      liveFeed(snapshot({ reviewedToday: [summary("w1", "approved", localIso(14, 14, 30))] })),
    );

    await vi.waitFor(() => expect(screen.container.querySelector("article")).toBeNull());
    expect(screen.container.textContent).not.toContain("Not confirmed");
  });
});

describe("CoordinatorCallsTab reviewed today and implementation calls", () => {
  it("shows action and time for each reviewed call, and Undo only for today's", async () => {
    setup();
    await setFeed(
      liveFeed(
        snapshot({
          reviewedToday: [
            summary("k1", "kept", localIso(14, 13, 49), "Kept one?"),
            summary("d1", "declined", localIso(13, 23, 30), "Yesterday's?"),
          ],
        }),
      ),
    );
    await using screen = await renderTab();

    await screen.getByRole("button", { name: /Reviewed today/ }).click();
    const today = screen.container.querySelector('[data-reviewed-call="call_k1"]')!;
    const earlier = screen.container.querySelector('[data-reviewed-call="call_d1"]')!;

    expect(today.textContent).toMatch(/Kept at (1:49|13:49)/);
    expect(earlier.textContent).toContain("Declined at");
    expect(today.textContent).toContain("Undo");
    expect(earlier.textContent).not.toContain("Undo");
  });

  it("sends undo for the reviewed call", async () => {
    setup();
    await setFeed(
      liveFeed(snapshot({ reviewedToday: [summary("k1", "kept", localIso(14, 13, 49))] })),
    );
    decideWith(["call_k1"], () => AsyncResult.success({ call: waiting("k1") }));
    await using screen = await renderTab();

    await screen.getByRole("button", { name: /Reviewed today/ }).click();
    await screen.getByRole("button", { name: "Undo" }).click();

    expect(rpc.decide).toHaveBeenCalledExactlyOnceWith({
      environmentId: ENV,
      input: { callId: "call_k1", decision: { action: "undo" } },
    });
  });

  it("shows a refused undo's detail on its row", async () => {
    setup();
    await setFeed(
      liveFeed(snapshot({ reviewedToday: [summary("k1", "kept", localIso(14, 13, 49))] })),
    );
    decideWith(["call_k1"], () => refusal("Too late to undo"));
    await using screen = await renderTab();

    await screen.getByRole("button", { name: /Reviewed today/ }).click();
    await screen.getByRole("button", { name: "Undo" }).click();

    await expect.element(screen.getByRole("alert")).toHaveTextContent("Too late to undo");
  });

  it("keeps Reviewed today collapsed until opened", async () => {
    setup();
    await setFeed(
      liveFeed(snapshot({ reviewedToday: [summary("k1", "kept", localIso(14, 13, 49))] })),
    );
    await using screen = await renderTab();

    expect(screen.container.querySelector('[data-reviewed-call="call_k1"]')).toBeNull();
    await screen.getByRole("button", { name: /Reviewed today/ }).click();
    expect(screen.container.querySelector('[data-reviewed-call="call_k1"]')).not.toBeNull();
  });

  it("lists implementation calls collapsed with their count, one line each", async () => {
    setup();
    await setFeed(
      liveFeed(
        snapshot({
          implementationToday: [
            summary("i1", "logged", localIso(14, 9, 0), "Used a retry wrapper"),
            summary("i2", "logged", localIso(14, 10, 0), "Split the migration"),
          ],
        }),
      ),
    );
    await using screen = await renderTab();

    const header = screen.getByRole("button", { name: /Implementation calls/ });
    await expect.element(header).toBeVisible();
    expect(header.element().textContent).toBe("Implementation calls2on their runs");
    expect(screen.container.textContent).not.toContain("Used a retry wrapper");

    await header.click();
    await expect.element(screen.getByText("Used a retry wrapper")).toBeVisible();
    await expect.element(screen.getByText("Split the migration")).toBeVisible();
  });
});

describe("CoordinatorCallsTab ask why", () => {
  it("sends the question, shows it with 'Coordinator is answering…', then the answer from the next snapshot", async () => {
    setup();
    await setFeed(liveFeed(snapshot({ open: [waiting("w1")] })));
    const asked = {
      at: localIso(14, 14, 5),
      question: "Why not Docker?",
      answer: null,
      answeredAt: null,
    };
    rpc.ask.mockImplementation(() =>
      Promise.resolve(AsyncResult.success({ call: waiting("w1", { askWhy: [asked] }) })),
    );
    await using screen = await renderTab();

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
            waiting("w1", {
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
    await setFeed(liveFeed(snapshot({ open: [waiting("w1")] })));
    await using screen = await renderTab();

    await screen.getByRole("button", { name: "Ask why" }).click();
    await expect.element(screen.getByRole("button", { name: "Send question" })).toBeDisabled();
    expect(rpc.ask).not.toHaveBeenCalled();
  });

  it("shows the server's detail when the question is refused and keeps the typed text", async () => {
    setup();
    await setFeed(liveFeed(snapshot({ open: [waiting("w1")] })));
    rpc.ask.mockResolvedValue(
      AsyncResult.failure(
        Cause.fail(new CoordinatorError({ reason: "not_found", detail: "No such call" })),
      ),
    );
    await using screen = await renderTab();

    await screen.getByRole("button", { name: "Ask why" }).click();
    await screen.getByRole("textbox", { name: "Ask about this call" }).fill("Why?");
    await screen.getByRole("button", { name: "Send question" }).click();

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
            waiting("w1", {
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

    await expect.element(screen.getByText("Is it safe?")).toBeVisible();
    await expect.element(screen.getByText("Yes, reversible.")).toBeVisible();
    expect(screen.container.querySelector("input")).toBeNull();
  });
});

describe("CoordinatorCallsTab lost feed", () => {
  it("keeps the cards, disables every action with a Reconnecting tooltip, and recovers when live", async () => {
    setup();
    const snap = snapshot({ open: [waiting("w1"), review("r1")] });
    await setFeed(lostFeed(snap));
    await using screen = await renderTab();

    expect(idsIn(sectionOf(screen, "Waits for you"))).toEqual(["call_w1"]);
    expect(idsIn(sectionOf(screen, "To review"))).toEqual(["call_r1"]);
    const labels = ["Approve", "Not now", "Ask why", "Keep", "Reverse", "Ask why"];
    const actionButtons = () =>
      Array.from(
        screen.container.querySelectorAll<HTMLButtonElement>("article button:not([role=radio])"),
      ).filter((button) => button.textContent?.trim());
    expect(actionButtons().map((button) => button.textContent?.trim())).toEqual(labels);
    expect(actionButtons().every((button) => button.disabled)).toBe(true);
    await expect.element(screen.getByRole("radio", { name: "Docker" })).toBeDisabled();

    await userEvent.hover(screen.container.querySelector("[data-call-reconnecting]")!);
    await expect.element(page.getByText("Reconnecting")).toBeVisible();

    await setFeed(liveFeed(snap));
    expect(actionButtons().map((button) => button.textContent?.trim())).toEqual(labels);
    expect(actionButtons().some((button) => button.disabled)).toBe(false);
    expect(screen.container.querySelector("[data-call-reconnecting]")).toBeNull();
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
    await using screen = await renderTab();

    await screen.getByRole("button", { name: /Reviewed today/ }).click();
    await expect.element(screen.getByRole("button", { name: "Undo" })).toBeDisabled();
    const row = screen.container.querySelector('[data-reviewed-call="call_k1"]')!;
    await userEvent.hover(page.elementLocator(row));
    await userEvent.hover(page.elementLocator(row.querySelector("span[tabindex='0']")!));
    await expect.element(page.getByText("Reconnecting")).toBeVisible();
  });

  it("does not send a decision from a lost feed", async () => {
    setup();
    await setFeed(lostFeed(snapshot({ open: [waiting("w1")] })));
    await using screen = await renderTab();

    const approve = screen.getByRole("button", { name: "Approve" });
    await expect.element(approve).toBeDisabled();
    screen.container.querySelector<HTMLButtonElement>("article button:not([role=radio])")!.click();
    expect(rpc.decide).not.toHaveBeenCalled();
  });
});

describe("CoordinatorCallsTab read-only access", () => {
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
        <CoordinatorCallsTab environmentId={ENV} />
      </CoordinatorReadOnlyProvider>,
    );
    await screen.getByRole("button", { name: /Reviewed today/ }).click();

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
