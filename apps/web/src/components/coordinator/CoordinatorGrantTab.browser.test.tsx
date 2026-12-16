import "~/index.css";

import {
  CoordinatorError,
  DEFAULT_CLIENT_SETTINGS,
  EnvironmentId,
  ThreadId,
  type CoordinatorSnapshot,
  type GrantAction,
  type GrantEntry,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import {
  __resetClientSettingsPersistenceForTests,
  __setClientSettingsForTests,
} from "~/hooks/useSettings";

import { render, type Screen } from "../../../test/render";
import { CoordinatorGrantTab } from "./CoordinatorGrantTab";
import { CoordinatorReadOnlyProvider } from "./coordinatorReadOnly";
import type { CoordinatorFeed } from "./coordinatorView.logic";

const harness = vi.hoisted(() => ({
  feed: { kind: "loading" } as CoordinatorFeed,
  now: new Date(0),
  upsertGrant: vi.fn(),
}));

vi.mock("./useCoordinator", () => ({
  useCoordinatorFeed: () => harness.feed,
  useCoordinatorNow: () => harness.now,
}));
vi.mock("../../rpc/coordinator", () => ({
  upsertCoordinatorGrantEntry: harness.upsertGrant,
  setCoordinatorRuleEffect: vi.fn(),
  snoozeCoordinatorRule: vi.fn(),
  removeCoordinatorWatch: vi.fn(),
  upsertCoordinatorStandingOrder: vi.fn(),
  retireCoordinatorStandingOrder: vi.fn(),
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: unknown) => command,
}));

const ENVIRONMENT = EnvironmentId.make("environment-grant");
const NOW = new Date(2026, 11, 14, 12, 0);
const GENERATED_AT = NOW.toISOString();
const at = (hours: number, minutes = 0) => new Date(2026, 11, 14, hours, minutes).toISOString();

const accepted = AsyncResult.success(undefined);
const refused = (detail: string) =>
  AsyncResult.failure(Cause.fail(new CoordinatorError({ reason: "grant_refused", detail })));
const lostReply = AsyncResult.failure(Cause.interrupt());

const entry = (id: string, action: GrantAction, over: Partial<GrantEntry> = {}): GrantEntry => ({
  id: `grant_${id}` as GrantEntry["id"],
  section: "without-asking",
  action,
  label: `Label ${id}`,
  words: `Words ${id}`,
  saidOn: "2026-12-01",
  limits: {},
  enabled: true,
  updatedAt: at(8),
  retiredAt: null,
  usedToday: 0,
  ...over,
});

const MERGE = entry("merge", "merge", {
  label: "Merge green pull requests",
  words: "merge it if checks are green",
  limits: { repositories: ["acme/web", "acme/api"] },
  usedToday: 2,
});
const RAISE = entry("raise", "raise-spend-ceiling", {
  label: "Raise the spend ceiling",
  words: "bump it a little when needed",
  limits: { maxRaiseFraction: 0.25, requireIdle: "no-pending-wait-or-subagent" },
  enabled: false,
});
const DRIVER = entry("driver", "start-driver", {
  label: "Start a driver",
  limits: { requireIdle: "no-run-mid-step" },
});
const SECRETS = entry("secrets", "secrets", {
  section: "still-yours",
  label: "Handle secrets",
  words: "never touch secrets",
});
const PUBLIC = entry("public", "make-public", {
  section: "still-yours",
  label: "Make things public",
});
const RETIRED_ALLOWED = entry("old-allowed", "publish", {
  label: "Retired allowed",
  retiredAt: at(9),
});
const RETIRED_YOURS = entry("old-yours", "post-in-your-name", {
  section: "still-yours",
  label: "Retired yours",
  retiredAt: at(9),
});
const GRANT = [MERGE, RAISE, DRIVER, SECRETS, PUBLIC, RETIRED_ALLOWED, RETIRED_YOURS];

const snapshot = (over: Partial<CoordinatorSnapshot> = {}): CoordinatorSnapshot => ({
  generatedAt: GENERATED_AT,
  coordinatorThreadId: ThreadId.make("thread-coordinator"),
  sources: [],
  threads: [],
  calls: {
    open: [],
    reviewedToday: [],
    implementationToday: [],
    counts: { waitsForYou: 0, toReview: 0 },
  },
  rules: [],
  cacheWindow: { value: null, source: "coordinator", observedAt: GENERATED_AT, budgetSeconds: 60 },
  nextBatchAt: null,
  pendingBatch: 0,
  watches: [],
  grant: GRANT,
  standingOrders: [],
  host: { value: null, source: "host", observedAt: GENERATED_AT, budgetSeconds: 60 },
  spend: { value: null, source: "host", observedAt: GENERATED_AT, budgetSeconds: 60 },
  modelMix: { value: null, source: "host", observedAt: GENERATED_AT, budgetSeconds: 60 },
  flags: { open: 0, latest: [] },
  lastWake: null,
  delegate: { value: null, source: "host", observedAt: GENERATED_AT, budgetSeconds: 60 },
  ...over,
});

const feedOf = (
  kind: "live" | "lost",
  over: Partial<CoordinatorSnapshot> = {},
): CoordinatorFeed => ({
  kind,
  snapshot: snapshot(over),
  receivedAt: NOW,
});

const rowOf = (screen: Screen, grant: GrantEntry) => {
  const row = screen.container.querySelector<HTMLElement>(`[data-grant="${grant.id}"]`);
  if (row === null) throw new Error(`no row for ${grant.id}`);
  return row;
};
const within = (element: HTMLElement) => page.elementLocator(element);
const switchOf = (screen: Screen, grant: GrantEntry) =>
  within(rowOf(screen, grant)).getByRole("switch");
const headingOf = (title: string) => page.getByText(title, { exact: true }).element().parentElement;

const upsertInput = (grant: GrantEntry, over: Partial<GrantEntry> = {}) => ({
  environmentId: ENVIRONMENT,
  input: {
    id: grant.id,
    section: grant.section,
    action: grant.action,
    label: grant.label,
    words: grant.words,
    saidOn: grant.saidOn,
    limits: grant.limits,
    enabled: grant.enabled,
    ...over,
  },
});

const arrange = (feed: CoordinatorFeed = feedOf("live")) => {
  harness.now = NOW;
  harness.feed = feed;
  harness.upsertGrant.mockResolvedValue(accepted);
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, timestampFormat: "24-hour" });
  return {
    [Symbol.dispose]() {
      vi.resetAllMocks();
      __resetClientSettingsPersistenceForTests();
    },
  };
};

const lostFeed = () => feedOf("lost", { generatedAt: at(11, 41) });

describe("CoordinatorGrantTab", () => {
  const mount = () => render(<CoordinatorGrantTab environmentId={ENVIRONMENT} />);

  describe("what the coordinator may do without asking", () => {
    it("renders as the Permissions settings group with the lock line, an Edit button and every live entry", async () => {
      using _arranged = arrange();
      await using _screen = await mount();

      const heading = page.getByRole("heading", { level: 2, name: "Permissions" });
      await expect.element(heading).toBeVisible();
      await expect.element(page.getByText("you set · agents read-only")).toBeVisible();
      await expect.element(page.getByRole("button", { name: "Edit", exact: true })).toBeVisible();
      const section = heading.element().closest("section");
      expect(section?.id).toBe("coordinator-permissions");
      const group = section?.querySelector("[data-slot=settings-group]");
      expect(
        Array.from(
          group?.querySelectorAll<HTMLElement>("[data-grant]") ?? [],
          (row) => row.dataset.grant,
        ),
      ).toEqual([MERGE.id, RAISE.id, DRIVER.id, SECRETS.id, PUBLIC.id]);
    });

    it("lists the entries that need no asking with a count, a used-today header and no retired ones", async () => {
      using _arranged = arrange();
      await using screen = await mount();

      expect(headingOf("Without asking")?.textContent).toBe("Without asking3used today");
      for (const grant of [MERGE, RAISE, DRIVER]) {
        expect(rowOf(screen, grant).textContent).toContain(grant.label);
      }
      expect(screen.container.querySelector(`[data-grant="${RETIRED_ALLOWED.id}"]`)).toBeNull();
    });

    it("shows how many times each was used today and mutes a zero", async () => {
      using _arranged = arrange();
      await using screen = await mount();

      const used = (grant: GrantEntry) =>
        rowOf(screen, grant).querySelector<HTMLElement>("[data-used-today]");
      expect(used(MERGE)?.textContent).toBe("2");
      expect(used(RAISE)?.textContent).toBe("0");
      expect(used(MERGE)?.className).not.toContain("text-muted-foreground");
      expect(used(RAISE)?.className).toContain("text-muted-foreground");
    });

    it("says Used N today on the count's tooltip", async () => {
      using _arranged = arrange();
      await using screen = await mount();

      const badge = rowOf(screen, MERGE).querySelector<HTMLElement>("[data-used-today]");
      await userEvent.hover(within(badge as HTMLElement));

      await expect.element(page.getByText("Used 2 today")).toBeVisible();
    });

    it("quotes the words and the day they were said on the label's tooltip", async () => {
      using _arranged = arrange();
      await using screen = await mount();

      await userEvent.hover(within(rowOf(screen, MERGE)).getByText(MERGE.label));

      await expect.element(page.getByText("“merge it if checks are green” · Dec 1")).toBeVisible();
      expect(screen.container.querySelectorAll("[data-grant]")).toHaveLength(5);
    });

    it("shows the limits as chips: repositories, the raise cap as a percentage, and when idle", async () => {
      using _arranged = arrange();
      await using screen = await mount();

      const chips = (grant: GrantEntry) =>
        Array.from(rowOf(screen, grant).querySelectorAll("[data-limit]"), (chip) => [
          chip.getAttribute("data-limit"),
          chip.textContent,
        ]);
      expect(chips(MERGE)).toEqual([
        ["repository", "acme/web"],
        ["repository", "acme/api"],
      ]);
      expect(chips(RAISE)).toEqual([
        ["raise", "≤ +25%"],
        ["idle", "when idle"],
      ]);
      expect(chips(DRIVER)).toEqual([["idle", "when idle"]]);
    });

    it("shows no limit chips for an entry with no limits and none for an empty repository list", async () => {
      using _arranged = arrange();
      harness.feed = feedOf("live", {
        grant: [
          entry("plain", "publish"),
          entry("empty", "merge", { limits: { repositories: [] } }),
        ],
      });

      await using screen = await mount();

      expect(screen.container.querySelectorAll("[data-limit]")).toHaveLength(0);
    });

    it("explains when idle on its tooltip", async () => {
      using _arranged = arrange();
      await using screen = await mount();

      await userEvent.hover(within(rowOf(screen, DRIVER)).getByText("when idle"));

      await expect.element(page.getByText("Only when no run is mid-step")).toBeVisible();
    });

    it("dims a disabled entry and not an enabled one", async () => {
      using _arranged = arrange();
      await using screen = await mount();

      expect(rowOf(screen, RAISE).getAttribute("data-enabled")).toBe("false");
      expect(rowOf(screen, MERGE).getAttribute("data-enabled")).toBe("true");
      const labelClass = (grant: GrantEntry) =>
        within(rowOf(screen, grant)).getByText(grant.label).element().className;
      expect(labelClass(RAISE)).toContain("opacity-50");
      expect(labelClass(MERGE)).not.toContain("opacity-50");
    });
  });

  describe("the switch", () => {
    it("reflects whether each entry is enabled", async () => {
      using _arranged = arrange();
      await using screen = await mount();

      await expect.element(switchOf(screen, MERGE)).toBeChecked();
      await expect.element(switchOf(screen, RAISE)).not.toBeChecked();
    });

    it("sends the entry unchanged except enabled false when an enabled entry is switched off", async () => {
      using _arranged = arrange();
      await using screen = await mount();

      await userEvent.click(switchOf(screen, MERGE));

      expect(harness.upsertGrant).toHaveBeenCalledExactlyOnceWith(
        upsertInput(MERGE, { enabled: false }),
      );
    });

    it("sends enabled true when a disabled entry is switched on", async () => {
      using _arranged = arrange();
      await using screen = await mount();

      await userEvent.click(switchOf(screen, RAISE));

      expect(harness.upsertGrant).toHaveBeenCalledExactlyOnceWith(
        upsertInput(RAISE, { enabled: true }),
      );
    });

    it("keeps the limits in the update so toggling never drops them", async () => {
      using _arranged = arrange();
      await using screen = await mount();

      await userEvent.click(switchOf(screen, RAISE));

      const sent = harness.upsertGrant.mock.calls[0]?.[0].input;
      expect(sent.limits).toEqual({
        maxRaiseFraction: 0.25,
        requireIdle: "no-pending-wait-or-subagent",
      });
      expect(sent.saidOn).toBe("2026-12-01");
      expect(sent.words).toBe("bump it a little when needed");
    });

    it("keeps showing the snapshot value until the next snapshot carries the change", async () => {
      using _arranged = arrange();
      await using screen = await mount();

      await userEvent.click(switchOf(screen, MERGE));
      await expect.element(switchOf(screen, MERGE)).toBeChecked();

      harness.feed = feedOf("live", {
        grant: [{ ...MERGE, enabled: false }],
        generatedAt: at(12, 1),
      });
      await screen.rerender(<CoordinatorGrantTab environmentId={ENVIRONMENT} />);

      await expect.element(switchOf(screen, MERGE)).not.toBeChecked();
    });
  });

  describe("what is still the person's", () => {
    it("lists the entries with a count, a lock and no switch", async () => {
      using _arranged = arrange();
      await using screen = await mount();

      expect(headingOf("Still yours")?.textContent).toBe("Still yours2");
      for (const grant of [SECRETS, PUBLIC]) {
        const row = rowOf(screen, grant);
        expect(row.textContent).toContain(grant.label);
        expect(row.querySelector("[role=switch]")).toBeNull();
        expect(row.querySelector("svg")).not.toBeNull();
      }
      expect(screen.container.querySelector(`[data-grant="${RETIRED_YOURS.id}"]`)).toBeNull();
      expect(screen.container.querySelectorAll("[role=switch]")).toHaveLength(3);
    });

    it("shows no used-today badge on a still-yours row", async () => {
      using _arranged = arrange();
      await using screen = await mount();

      expect(rowOf(screen, SECRETS).querySelector("[data-used-today]")).toBeNull();
    });
  });

  describe("an empty grant", () => {
    it("keeps both headers with a zero count and draws no rows", async () => {
      using _arranged = arrange();
      harness.feed = feedOf("live", { grant: [RETIRED_ALLOWED, RETIRED_YOURS] });

      await using screen = await mount();

      expect(headingOf("Without asking")?.textContent).toBe("Without asking0used today");
      expect(headingOf("Still yours")?.textContent).toBe("Still yours0");
      expect(screen.container.querySelectorAll("[data-grant]")).toHaveLength(0);
    });
  });

  describe("editing", () => {
    const enterEditMode = async () => {
      await userEvent.click(page.getByRole("button", { name: "Edit", exact: true }));
    };

    it("offers no per-row edit until Edit is pressed, then one per live row, and leaves again with Done", async () => {
      using _arranged = arrange();
      await using screen = await mount();

      expect(page.getByRole("button", { name: /^Edit Label|^Edit .+/ }).elements()).toHaveLength(0);
      await enterEditMode();

      for (const grant of [MERGE, RAISE, DRIVER, SECRETS, PUBLIC]) {
        await expect
          .element(
            within(rowOf(screen, grant)).getByRole("button", { name: `Edit ${grant.label}` }),
          )
          .toBeVisible();
      }
      expect(screen.container.querySelector(`[data-grant="${RETIRED_ALLOWED.id}"]`)).toBeNull();
      await userEvent.click(page.getByRole("button", { name: "Done" }));
      expect(page.getByRole("button", { name: /^Edit .+/ }).elements()).toHaveLength(0);
    });

    it("opens a dialog with the current label and words and saves both with everything else unchanged", async () => {
      using _arranged = arrange();
      await using screen = await mount();
      await enterEditMode();

      await userEvent.click(
        within(rowOf(screen, RAISE)).getByRole("button", { name: `Edit ${RAISE.label}` }),
      );
      const label = page.getByRole("textbox", { name: "Label" });
      const words = page.getByRole("textbox", { name: "Your words" });
      await expect.element(label).toHaveValue("Raise the spend ceiling");
      await expect.element(words).toHaveValue("bump it a little when needed");
      await userEvent.fill(label, "Raise the ceiling by a quarter");
      await userEvent.fill(words, "up to a quarter, only when idle");
      await userEvent.click(page.getByRole("button", { name: "Save" }));

      expect(harness.upsertGrant).toHaveBeenCalledExactlyOnceWith(
        upsertInput(RAISE, {
          label: "Raise the ceiling by a quarter",
          words: "up to a quarter, only when idle",
        }),
      );
      await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
    });

    it("trims what was typed before saving", async () => {
      using _arranged = arrange();
      await using screen = await mount();
      await enterEditMode();

      await userEvent.click(
        within(rowOf(screen, MERGE)).getByRole("button", { name: `Edit ${MERGE.label}` }),
      );
      await userEvent.fill(page.getByRole("textbox", { name: "Label" }), "  Merge  ");
      await userEvent.click(page.getByRole("button", { name: "Save" }));

      expect(harness.upsertGrant.mock.calls[0]?.[0].input.label).toBe("Merge");
    });

    it("edits a still-yours entry through the same update and keeps it in its section", async () => {
      using _arranged = arrange();
      await using screen = await mount();
      await enterEditMode();

      await userEvent.click(
        within(rowOf(screen, SECRETS)).getByRole("button", { name: `Edit ${SECRETS.label}` }),
      );
      await userEvent.fill(page.getByRole("textbox", { name: "Your words" }), "no secrets, ever");
      await userEvent.click(page.getByRole("button", { name: "Save" }));

      expect(harness.upsertGrant).toHaveBeenCalledExactlyOnceWith(
        upsertInput(SECRETS, { words: "no secrets, ever" }),
      );
      expect(harness.upsertGrant.mock.calls[0]?.[0].input.section).toBe("still-yours");
    });

    it("sends nothing and closes when the dialog is cancelled", async () => {
      using _arranged = arrange();
      await using screen = await mount();
      await enterEditMode();

      await userEvent.click(
        within(rowOf(screen, MERGE)).getByRole("button", { name: `Edit ${MERGE.label}` }),
      );
      await userEvent.fill(page.getByRole("textbox", { name: "Label" }), "Something else");
      await userEvent.click(page.getByRole("button", { name: "Cancel" }));

      expect(harness.upsertGrant).not.toHaveBeenCalled();
      await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
    });

    it("will not save an empty label or empty words", async () => {
      using _arranged = arrange();
      await using screen = await mount();
      await enterEditMode();

      await userEvent.click(
        within(rowOf(screen, MERGE)).getByRole("button", { name: `Edit ${MERGE.label}` }),
      );
      const save = page.getByRole("button", { name: "Save" });
      await userEvent.fill(page.getByRole("textbox", { name: "Label" }), "   ");
      await expect.element(save).toBeDisabled();
      await userEvent.fill(page.getByRole("textbox", { name: "Label" }), "Merge");
      await expect.element(save).toBeEnabled();
      await userEvent.fill(page.getByRole("textbox", { name: "Your words" }), "");
      await expect.element(save).toBeDisabled();

      expect(harness.upsertGrant).not.toHaveBeenCalled();
    });

    it("shows the server's refusal inside the dialog and keeps it open with the typed text", async () => {
      using _arranged = arrange();
      harness.upsertGrant.mockResolvedValue(refused("A merge grant needs a repository."));
      await using screen = await mount();
      await enterEditMode();

      await userEvent.click(
        within(rowOf(screen, MERGE)).getByRole("button", { name: `Edit ${MERGE.label}` }),
      );
      await userEvent.fill(page.getByRole("textbox", { name: "Label" }), "Merge anything");
      await userEvent.click(page.getByRole("button", { name: "Save" }));

      await expect
        .element(page.getByRole("dialog").getByRole("alert"))
        .toHaveTextContent("A merge grant needs a repository.");
      await expect
        .element(page.getByRole("textbox", { name: "Label" }))
        .toHaveValue("Merge anything");
    });
  });

  describe("when a command fails", () => {
    it("shows the server detail on that row only and leaves the switch on the snapshot value", async () => {
      using _arranged = arrange();
      harness.upsertGrant.mockResolvedValue(refused("Merging is paused by policy."));
      await using screen = await mount();

      await userEvent.click(switchOf(screen, MERGE));

      await expect
        .element(within(rowOf(screen, MERGE)).getByRole("alert"))
        .toHaveTextContent("Merging is paused by policy.");
      expect(rowOf(screen, RAISE).querySelector("[role=alert]")).toBeNull();
      await expect.element(switchOf(screen, MERGE)).toBeChecked();
      await expect.element(switchOf(screen, MERGE)).toBeEnabled();
    });

    it("falls back to a plain sentence when the failure carries no detail", async () => {
      using _arranged = arrange();
      harness.upsertGrant.mockResolvedValue(AsyncResult.failure(Cause.fail({ unexpected: true })));
      await using screen = await mount();

      await userEvent.click(switchOf(screen, MERGE));

      await expect
        .element(within(rowOf(screen, MERGE)).getByRole("alert"))
        .toHaveTextContent("The coordinator did not accept the change.");
    });

    it("clears the refusal once the same switch succeeds", async () => {
      using _arranged = arrange();
      harness.upsertGrant.mockResolvedValueOnce(refused("Merging is paused by policy."));
      await using screen = await mount();

      await userEvent.click(switchOf(screen, MERGE));
      await expect.element(within(rowOf(screen, MERGE)).getByRole("alert")).toBeVisible();
      await userEvent.click(switchOf(screen, MERGE));

      expect(harness.upsertGrant).toHaveBeenCalledTimes(2);
      expect(rowOf(screen, MERGE).querySelector("[role=alert]")).toBeNull();
    });
  });

  describe("when a command's reply never arrives", () => {
    it("says Not confirmed with a Retry and holds only that row's switch", async () => {
      using _arranged = arrange();
      harness.upsertGrant.mockResolvedValue(lostReply);
      await using screen = await mount();

      await userEvent.click(switchOf(screen, MERGE));

      const alert = within(rowOf(screen, MERGE)).getByRole("alert");
      await expect.element(alert.getByText("Not confirmed")).toBeVisible();
      await expect.element(alert.getByRole("button", { name: "Retry" })).toBeVisible();
      await expect.element(switchOf(screen, MERGE)).toBeDisabled();
      await expect.element(switchOf(screen, RAISE)).toBeEnabled();
    });

    it("sends the same change again on Retry", async () => {
      using _arranged = arrange();
      harness.upsertGrant.mockResolvedValueOnce(lostReply);
      await using screen = await mount();

      await userEvent.click(switchOf(screen, MERGE));
      await userEvent.click(within(rowOf(screen, MERGE)).getByRole("button", { name: "Retry" }));

      expect(harness.upsertGrant).toHaveBeenCalledTimes(2);
      expect(harness.upsertGrant).toHaveBeenLastCalledWith(upsertInput(MERGE, { enabled: false }));
      expect(rowOf(screen, MERGE).querySelector("[role=alert]")).toBeNull();
    });

    it("settles from the next snapshot and re-enables the switch", async () => {
      using _arranged = arrange();
      harness.upsertGrant.mockResolvedValue(lostReply);
      await using screen = await mount();

      await userEvent.click(switchOf(screen, MERGE));
      await expect.element(within(rowOf(screen, MERGE)).getByRole("alert")).toBeVisible();

      harness.feed = feedOf("live", {
        grant: [{ ...MERGE, enabled: false }],
        generatedAt: at(12, 2),
      });
      await screen.rerender(<CoordinatorGrantTab environmentId={ENVIRONMENT} />);

      expect(rowOf(screen, MERGE).querySelector("[role=alert]")).toBeNull();
      await expect.element(switchOf(screen, MERGE)).not.toBeChecked();
      await expect.element(switchOf(screen, MERGE)).toBeEnabled();
    });
  });

  describe("while loading", () => {
    it("shows five skeleton rows and no entries, then settles to the list", async () => {
      using _arranged = arrange();
      harness.feed = { kind: "loading" };
      await using screen = await mount();

      expect(screen.container.querySelectorAll("[data-skeleton-row]")).toHaveLength(5);
      expect(screen.container.querySelectorAll("[data-grant]")).toHaveLength(0);

      harness.feed = feedOf("live");
      await screen.rerender(<CoordinatorGrantTab environmentId={ENVIRONMENT} />);

      expect(screen.container.querySelectorAll("[data-skeleton-row]")).toHaveLength(0);
      expect(screen.container.querySelectorAll("[data-grant]")).toHaveLength(5);
    });
  });

  describe("while the feed is lost", () => {
    it("disables every switch and the Edit button and leaves the switches undecided", async () => {
      using _arranged = arrange(lostFeed());
      await using screen = await mount();

      for (const grant of [MERGE, RAISE, DRIVER]) {
        await expect.element(switchOf(screen, grant)).toBeDisabled();
        await expect.element(switchOf(screen, grant)).toHaveAttribute("aria-checked", "mixed");
      }
      await expect.element(page.getByRole("button", { name: "Edit", exact: true })).toBeDisabled();
    });

    it("sends nothing when a disabled switch is pressed", async () => {
      using _arranged = arrange(lostFeed());
      await using screen = await mount();

      await userEvent.click(switchOf(screen, MERGE), { force: true });

      expect(harness.upsertGrant).not.toHaveBeenCalled();
    });

    it("says Reconnecting on the disabled control's tooltip", async () => {
      using _arranged = arrange(lostFeed());
      await using screen = await mount();

      const gate = rowOf(screen, MERGE).querySelector<HTMLElement>(
        "span[tabindex='0']:has([role=switch])",
      );
      await userEvent.hover(within(gate as HTMLElement));

      await expect.element(page.getByText("Reconnecting")).toBeVisible();
    });

    it("reads the used-today counts as unknown since the snapshot time and hides the limits", async () => {
      using _arranged = arrange(lostFeed());
      await using screen = await mount();

      for (const grant of [MERGE, RAISE, DRIVER]) {
        const row = rowOf(screen, grant);
        expect(row.querySelector("[data-used-today]")).toBeNull();
        expect(row.querySelector("[data-unknown-since]")?.textContent).toContain("11:41");
        expect(row.querySelector("[data-limit]")).toBeNull();
        expect(row.hasAttribute("data-enabled")).toBe(false);
      }
    });
  });

  describe("when the feed has no snapshot", () => {
    it("reports a failed feed with its detail and a retry that calls the feed's retry", async () => {
      using _arranged = arrange();
      const retry = vi.fn();
      harness.feed = { kind: "failed", detail: "disk is full", retry };
      await using _screen = await mount();

      await expect.element(page.getByRole("alert").getByText("disk is full")).toBeVisible();
      await userEvent.click(page.getByRole("button", { name: "Retry" }));

      expect(retry).toHaveBeenCalledOnce();
    });

    it("tells a viewer without permission that they cannot see it", async () => {
      using _arranged = arrange();
      harness.feed = { kind: "unavailable", reason: "no-permission" };
      await using screen = await mount();

      await expect
        .element(page.getByText("You do not have permission to see the coordinator."))
        .toBeVisible();
      expect(screen.container.querySelectorAll("[data-grant]")).toHaveLength(0);
    });
  });

  describe("read-only access", () => {
    it("disables the grant switches and the Edit button, and says why", async () => {
      using _arranged = arrange();
      await using screen = await render(
        <CoordinatorReadOnlyProvider value>
          <CoordinatorGrantTab environmentId={ENVIRONMENT} />
        </CoordinatorReadOnlyProvider>,
      );

      for (const grant of [MERGE, RAISE, DRIVER]) {
        await expect.element(switchOf(screen, grant)).toBeDisabled();
      }
      await expect.element(page.getByRole("button", { name: "Edit", exact: true })).toBeDisabled();

      await userEvent.hover(
        screen.container.querySelector("span[tabindex][class*='inline-flex']")!,
      );
      await expect.element(page.getByText("Read-only access")).toBeVisible();
    });

    it("keeps keyboard focus on the toggle when Edit becomes Done", async () => {
      using _arranged = arrange();
      await using _screen = await render(
        <CoordinatorReadOnlyProvider value={false}>
          <CoordinatorGrantTab environmentId={ENVIRONMENT} />
        </CoordinatorReadOnlyProvider>,
      );
      const edit = page.getByRole("button", { name: "Edit", exact: true }).element() as HTMLElement;
      edit.focus();
      await userEvent.keyboard("{Enter}");

      expect(document.activeElement).toBe(page.getByRole("button", { name: "Done" }).element());
    });

    it("disables Save in an open editor and still lets the person leave edit mode when read-only turns on", async () => {
      using _arranged = arrange();
      await using screen = await render(
        <CoordinatorReadOnlyProvider value={false}>
          <CoordinatorGrantTab environmentId={ENVIRONMENT} />
        </CoordinatorReadOnlyProvider>,
      );
      await userEvent.click(page.getByRole("button", { name: "Edit", exact: true }));
      await userEvent.click(
        within(rowOf(screen, MERGE)).getByRole("button", { name: `Edit ${MERGE.label}` }),
      );
      await expect.element(page.getByRole("button", { name: "Save" })).toBeEnabled();

      await screen.rerender(
        <CoordinatorReadOnlyProvider value>
          <CoordinatorGrantTab environmentId={ENVIRONMENT} />
        </CoordinatorReadOnlyProvider>,
      );

      await expect.element(page.getByRole("button", { name: "Save" })).toBeDisabled();
      await userEvent.click(page.getByRole("button", { name: "Cancel" }));
      await expect.element(page.getByRole("button", { name: "Done" })).toBeEnabled();
      const done = page.getByRole("button", { name: "Done" }).element();
      expect(done.closest("span[tabindex]")).toBeNull();
      await userEvent.hover(done);
      expect(page.getByText("Read-only access").elements()).toHaveLength(0);
      expect(page.getByText("Reconnecting").elements()).toHaveLength(0);
      await userEvent.click(page.getByRole("button", { name: "Done" }));
      expect(page.getByRole("button", { name: /^Edit .+/ }).elements()).toHaveLength(0);
      expect(harness.upsertGrant).not.toHaveBeenCalled();
    });
  });
});
