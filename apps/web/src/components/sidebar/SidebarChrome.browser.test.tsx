import * as Atom from "effect/reactivity/Atom";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { slackEnvironment } from "../../state/slack";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { readIssueListPreferences, writeIssueListPreferences } from "../issue/issueListPreferences";
import {
  readPullRequestListPreferences,
  writePullRequestListPreferences,
} from "../pullRequest/pullRequestListPreferences";
import { SidebarProvider } from "../ui/sidebar";
import { SidebarChromeFooter } from "./SidebarChrome";

const flags = vi.hoisted(() => ({
  pullRequestsSupported: true,
  issuesSupported: true,
  jarvisEnabled: false,
  slackEnvironmentId: null as string | null,
}));

vi.mock(import("../../state/environments"), async (importOriginal) => ({
  ...(await importOriginal()),
  usePullRequestsSupported: () => flags.pullRequestsSupported,
  useIssuesSupported: () => flags.issuesSupported,
}));
vi.mock("../slack/page/useSlackPageEnvironmentId", () => ({
  useSlackPageEnvironmentId: () =>
    flags.slackEnvironmentId === null ? null : EnvironmentId.make(flags.slackEnvironmentId),
}));
vi.mock("../jarvis/useJarvisToday", () => ({
  useJarvisEnabled: () => flags.jarvisEnabled,
}));

function setup(state: Partial<typeof flags> = {}) {
  flags.pullRequestsSupported = state.pullRequestsSupported ?? true;
  flags.issuesSupported = state.issuesSupported ?? true;
  flags.jarvisEnabled = state.jarvisEnabled ?? false;
  flags.slackEnvironmentId = state.slackEnvironmentId ?? null;
}

function footer(hiddenDecisionCount?: number, router = "/", width = 256) {
  return render(
    <SidebarProvider>
      <div style={{ width }}>
        <SidebarChromeFooter
          {...(hiddenDecisionCount === undefined ? {} : { hiddenDecisionCount })}
        />
      </div>
    </SidebarProvider>,
    { router },
  );
}

const footerButtons = () => [
  ...document.querySelectorAll<HTMLElement>('[data-slot="sidebar-footer"] ul > li > button'),
];
const menuItemNames = () =>
  page
    .getByRole("menuitem")
    .elements()
    .map((item) => item.textContent);

function savedListPreferences() {
  const keys = ["t3.pullRequests.preferences", "t3.issues.preferences"];
  const previous = keys.map((key) => [key, localStorage.getItem(key)] as const);
  return {
    [Symbol.dispose]() {
      for (const [key, value] of previous) {
        if (value === null) localStorage.removeItem(key);
        else localStorage.setItem(key, value);
      }
    },
  };
}

async function openMenu() {
  await page.getByRole("button", { name: "More", exact: true }).click();
  await expect.element(page.getByRole("menuitem").first()).toBeVisible();
}

describe("sidebar footer More menu", () => {
  it("ends the row with More and keeps Pull requests, Issues and Usage out of it", async () => {
    setup();
    await using _screen = await footer();
    await expect.element(page.getByRole("button", { name: "More", exact: true })).toBeVisible();

    expect(footerButtons().map((button) => button.getAttribute("aria-label"))).toEqual([
      "Settings",
      "Notes",
      "Slack",
      "Machines",
      "Wrapped 2026",
      "Board",
      "More",
    ]);
  });

  it("shows Back and no More button on a utility page", async () => {
    setup();
    await using _screen = await footer(undefined, "/slack");

    await expect.element(page.getByRole("button", { name: "Back", exact: true })).toBeVisible();
    expect(page.getByRole("button", { name: "More", exact: true }).query()).toBeNull();
  });

  it.each([
    {
      state: "both supported",
      support: {},
      names: ["Needs you", "Pull requests", "Issues", "Usage"],
    },
    {
      state: "pull requests unsupported",
      support: { pullRequestsSupported: false },
      names: ["Needs you", "Issues", "Usage"],
    },
    {
      state: "issues unsupported",
      support: { issuesSupported: false },
      names: ["Needs you", "Pull requests", "Usage"],
    },
    {
      state: "neither supported",
      support: { pullRequestsSupported: false, issuesSupported: false },
      names: ["Needs you", "Usage"],
    },
  ])("lists $names when $state", async ({ support, names }) => {
    setup(support);
    await using _screen = await footer();
    await openMenu();

    expect(menuItemNames()).toEqual(names);
    for (const item of page.getByRole("menuitem").elements()) {
      expect(item.querySelector("svg")).not.toBeNull();
    }
    if (support.issuesSupported === false) {
      expect(page.getByRole("button", { name: "Notes", exact: true }).query()).toBeNull();
    }
  });

  it.each([
    { item: "Needs you", pathname: "/needs-you" },
    { item: "Pull requests", pathname: "/pull-requests" },
    { item: "Issues", pathname: "/issues" },
    { item: "Usage", pathname: "/usage" },
  ])("opens $pathname from $item and closes the menu", async ({ item, pathname }) => {
    setup();
    using _saved = savedListPreferences();
    writePullRequestListPreferences({ involvement: "authored", state: "closed" });
    writeIssueListPreferences({ who: "all", status: "closed" });
    await using screen = await footer();
    await openMenu();

    await page.getByRole("menuitem", { name: item, exact: true }).click();

    await vi.waitFor(() => expect(screen.router!.state.location.pathname).toBe(pathname));
    await expect.element(page.getByRole("menuitem").first()).not.toBeInTheDocument();
    const { search } = screen.router!.state.location;
    if (pathname === "/pull-requests") {
      expect(search).toMatchObject({ involvement: "authored", state: "closed" });
      expect(search).toEqual(readPullRequestListPreferences());
    } else if (pathname === "/issues") {
      expect(search).toMatchObject({ who: "all", status: "closed" });
      expect(search).toEqual(readIssueListPreferences());
    } else {
      expect(search).toEqual({});
    }
  });

  it("keeps all seven footer items on one row within the sidebar with Jarvis and the largest Slack badge, with Wrapped in More", async () => {
    setup({ slackEnvironmentId: "local", jarvisEnabled: true });
    using _unseenCount = vi.spyOn(slackEnvironment, "unseenCount").mockReturnValue(Atom.make(120));
    await using _screen = await footer(1);
    await expect
      .element(page.getByRole("button", { name: "Slack, 120 new", exact: true }))
      .toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Board, 1 decision waiting", exact: true }))
      .toBeVisible();

    const footerRect = document
      .querySelector<HTMLElement>('[data-slot="sidebar-footer"]')!
      .getBoundingClientRect();
    const rects = footerButtons().map((button) => button.getBoundingClientRect());
    expect(rects).toHaveLength(7);
    const bottoms = rects.map((rect) => rect.bottom);
    expect(Math.max(...bottoms) - Math.min(...bottoms)).toBeLessThanOrEqual(1);
    for (const rect of rects) {
      expect(rect.left).toBeGreaterThanOrEqual(footerRect.left);
      expect(rect.right).toBeLessThanOrEqual(footerRect.right);
    }

    await openMenu();
    expect(menuItemNames()).toEqual([
      "Needs you",
      "Pull requests",
      "Issues",
      "Usage",
      "Wrapped 2026",
    ]);
  });

  it("keeps all seven footer items on one row in the narrowest sidebar", async () => {
    setup({ jarvisEnabled: true });
    // The 208px minimum less the sidebar's own border.
    await using _screen = await footer(undefined, "/", 207);
    await expect.element(page.getByRole("button", { name: "More", exact: true })).toBeVisible();

    const tops = footerButtons().map((button) => button.getBoundingClientRect().top);
    expect(tops).toHaveLength(7);
    expect(Math.max(...tops) - Math.min(...tops)).toBeLessThanOrEqual(1);
  });

  it("opens from the keyboard, focuses the first item, and activates another with the arrow keys", async () => {
    setup();
    await using screen = await footer();
    const more = page.getByRole("button", { name: "More", exact: true });
    await expect.element(more).toBeVisible();
    (more.element() as HTMLElement).focus();

    await userEvent.keyboard("{Enter}");
    await expect
      .element(page.getByRole("menuitem", { name: "Needs you", exact: true }))
      .toHaveFocus();
    await userEvent.keyboard("{ArrowDown}{ArrowDown}");
    await expect.element(page.getByRole("menuitem", { name: "Issues", exact: true })).toHaveFocus();
    await userEvent.keyboard("{Enter}");

    await vi.waitFor(() => expect(screen.router!.state.location.pathname).toBe("/issues"));
  });
});
