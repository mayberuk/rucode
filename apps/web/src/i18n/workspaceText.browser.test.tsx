import "~/index.css";

import { PrimaryConnectionTarget } from "@t3tools/client-runtime/connection";
import type { ThreadAsk } from "@t3tools/client-runtime/state/sidebar-profiles/attention";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  DEFAULT_CLIENT_SETTINGS,
  DEFAULT_SERVER_SETTINGS,
  type SidebarProfile,
} from "@t3tools/contracts/settings";
import { formatDuration } from "@t3tools/shared/usageLimitsCopy";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { getMessages, type M, msg, part, plural, setLocale } from "gt-react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render, type Screen } from "../../test/render";
import { AskMark } from "../components/sidebar/profiles/AskMark";
import {
  CoordinatorTile,
  type CoordinatorTileProps,
} from "../components/sidebar/profiles/CoordinatorTile";
import { DockedShelves } from "../components/sidebar/profiles/DockedShelves";
import { DriverFoldList } from "../components/sidebar/profiles/DriverRow";
import { ProfileEditor } from "../components/sidebar/profiles/ProfileEditor";
import { ProfileSwitcher } from "../components/sidebar/profiles/ProfileSwitcher";
import { environmentCatalog } from "../connection/catalog";
import { connectionAtomRuntime } from "../connection/runtime";
import {
  __resetClientSettingsPersistenceForTests,
  __setClientSettingsForTests,
} from "../hooks/useSettings";
import { AppAtomRegistryProvider, appAtomRegistry } from "../rpc/atomRegistry";
import { serverEnvironment } from "../state/server";
import { makeThreadFixture } from "../test-fixtures";
import { formatDayAwareTimestamp } from "../timestampFormat";
import { DEFAULT_LOCALE, SUPPORTED_LOCALES } from "./locales";

const HOME = EnvironmentId.make("home");
const COORDINATOR = ThreadId.make("coordinator");
const NOW = new Date(2026, 11, 14, 12, 50).getTime();
const HEARD = new Date(2026, 11, 14, 12, 3);
const MINUTE = 60_000;

const PROFILE: SidebarProfile = {
  id: "personal",
  name: "Personal",
  icon: "house",
  iconColor: "violet",
  theme: null,
  environmentIds: [HOME],
  coordinatorEnvironmentId: null,
};

const thread = (id: string) =>
  makeThreadFixture({ environmentId: HOME, id: ThreadId.make(id), title: id });

const ask = (kind: ThreadAsk["kind"], more = 0): ThreadAsk => ({
  kind,
  text: null,
  more,
  askedAt: null,
});

function tile(overrides: Partial<CoordinatorTileProps>) {
  return (
    <CoordinatorTile
      environmentId={HOME}
      name="Jarvis"
      feed={{
        kind: "live",
        snapshot: { coordinatorThreadId: COORDINATOR } as never,
        receivedAt: new Date(NOW),
      }}
      connection={{ phase: "connected", error: null }}
      ask={null}
      driverCount={0}
      nowMs={NOW}
      expanded={false}
      driverListId="drivers"
      onToggleDrivers={() => {}}
      {...overrides}
    />
  );
}

function seed<A>(releases: DisposableStack, atom: Atom.Atom<A>, value: A) {
  // Skipping the atom's own first run keeps the real connection from replacing the value.
  const node = appAtomRegistry.ensureNode(atom) as unknown as {
    setInitialValue: (value: A, skipInitialRun: boolean) => void;
  };
  node.setInitialValue(value, true);
  releases.defer(appAtomRegistry.mount(atom));
}

/** What the server last sent: one profile and one machine. No connection starts. */
function serverState() {
  const releases = new DisposableStack();
  localStorage.clear();
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  releases.defer(__resetClientSettingsPersistenceForTests);
  appAtomRegistry.reset();
  seed(releases, connectionAtomRuntime, AsyncResult.initial());
  seed(
    releases,
    environmentCatalog.catalogAtom,
    AsyncResult.success({
      isReady: true,
      entries: new Map([
        [
          HOME,
          {
            target: new PrimaryConnectionTarget({
              environmentId: HOME,
              label: "Desk",
              httpBaseUrl: "http://home.test",
              wsBaseUrl: "ws://home.test",
            }),
            profile: Option.none(),
            enabled: true,
          },
        ],
      ]),
    }),
  );
  const config = Atom.make<unknown>(null);
  seed(releases, config, {
    settings: { ...DEFAULT_SERVER_SETTINGS, sidebarProfiles: [PROFILE] },
    environment: { capabilities: {} },
    providers: [],
  });
  const spy = vi
    .spyOn(serverEnvironment, "configValueAtom")
    .mockImplementation(() => config as never);
  releases.defer(() => spy.mockRestore());
  return releases;
}

/** Both languages' wording. Disposing puts English back for the files that follow. */
async function useLocale(locale: string) {
  await setLocale(DEFAULT_LOCALE);
  const english = await getMessages();
  await setLocale(locale);
  const local = await getMessages();
  return {
    local,
    /** Fails when the catalog has the English wording, which hard-coded text would match. */
    translated(message: Parameters<M>[0]) {
      const text = local(message)!;
      expect(text).not.toBe(english(message));
      return text;
    },
    [Symbol.asyncDispose]: async () => {
      await setLocale(DEFAULT_LOCALE);
    },
  };
}

const shows = (screen: Screen, text: string) =>
  expect.element(screen.getByText(text, { exact: true }).first()).toBeInTheDocument();
const marked = (screen: Screen, label: string) =>
  expect.element(screen.getByRole("img", { name: label, exact: true })).toBeInTheDocument();
const names = (screen: Screen, label: string) =>
  expect.element(screen.getByRole("button", { name: label, exact: true })).toBeInTheDocument();

describe.each(SUPPORTED_LOCALES.filter((locale) => locale !== DEFAULT_LOCALE))(
  "workspace text in %s",
  (locale) => {
    it("in the coordinator tile", async () => {
      await using text = await useLocale(locale);
      const count = 2;
      await using screen = await render(tile({ ask: ask("decision"), driverCount: count }), {
        locale,
      });

      await marked(screen, text.translated(msg`Needs a decision`));
      await names(
        screen,
        text.translated(
          msg`${plural({ count }, { one: part`${{ count }} driver`, other: part`${{ count }} drivers` })}`,
        ),
      );
    });

    it("on the ask marks", async () => {
      await using text = await useLocale(locale);
      const count = 3;
      await using screen = await render(
        <>
          <AskMark ask={ask("possible-question")} />
          <AskMark ask={ask("request")} />
          <AskMark ask={ask("decision")} />
          <AskMark ask={ask("action", count - 1)} />
        </>,
        { locale },
      );

      await marked(screen, text.translated(msg`May have a question`));
      await marked(screen, text.translated(msg`Has a request`));
      await marked(screen, text.translated(msg`Needs a decision`));
      await marked(
        screen,
        text.translated(
          msg`${plural({ count }, { one: part`${{ count }} action waiting on you`, other: part`${{ count }} actions waiting on you` })}`,
        ),
      );
    });

    it("on the docked shelves", async () => {
      await using text = await useLocale(locale);
      localStorage.clear();
      using releases = new DisposableStack();
      releases.defer(() => localStorage.clear());
      await using screen = await render(
        <DockedShelves
          container={null}
          onInlineChange={() => {}}
          inProgress={{ count: 1, children: null }}
          snoozed={{ count: 2, children: null }}
          settled={{
            count: 3,
            today: [],
            putAwayToday: [<li key="away">away</li>],
            earlier: [],
            hiddenCount: 0,
            loading: false,
            failed: false,
            onShowMore: () => {},
          }}
        />,
        { locale },
      );
      const headings = () => [
        ...screen.container.querySelectorAll<HTMLButtonElement>("button[aria-expanded]"),
      ];

      expect(headings().map((button) => button.textContent)).toEqual([
        `${text.translated(msg`In progress`)}1`,
        `${text.translated(msg`Snoozed`)}2`,
        `${text.translated(msg`Settled`)}3`,
      ]);
      await userEvent.click(headings()[2]!);
      await shows(screen, text.translated(msg`Put away today`));
    });

    it("in the driver rows", async () => {
      await using text = await useLocale(locale);
      const idle = 38 * MINUTE;
      const drivers = Array.from({ length: 7 }, (_, index) => ({
        thread: thread(`driver-${index}`),
        pill: null,
        fact: { kind: "idle" as const, sinceMs: NOW - idle },
        spend: null,
      }));
      await using screen = await render(
        <DriverFoldList
          id="drivers"
          open
          drivers={drivers}

          nowMs={NOW}
          compact={false}
        />,
        { locale },
      );

      await shows(
        screen,
        text.translated(msg`Draft · idle ${{ duration: formatDuration(idle, text.local) }}`),
      );
    });

    it("on the workspace switcher", async () => {
      await using text = await useLocale(locale);
      const name = "Work";
      const count = 2;
      const time = formatDayAwareTimestamp(
        HEARD.toISOString(),
        DEFAULT_CLIENT_SETTINGS.timestampFormat,
        NOW,
        undefined,
        text.local,
      );
      using _server = serverState();
      await using screen = await render(
        <AppAtomRegistryProvider>
          <ProfileSwitcher
            items={[
              { profile: PROFILE, waitingCount: 0, lostSince: HEARD },
              { profile: { ...PROFILE, id: "work", name }, waitingCount: count, lostSince: null },
            ]}
            activeId="personal"
            nowMs={NOW}
            switchTo={() => {}}
          />
        </AppAtomRegistryProvider>,
        { locale },
      );

      await names(screen, text.translated(msg`${{ name: "Personal" }}, last heard ${{ time }}`));
      await names(
        screen,
        text.translated(
          msg`${{ name }}, ${plural(
            { count },
            { one: part`${{ count }} waiting`, other: part`${{ count }} waiting` },
          )}`,
        ),
      );
      await page.getByRole("button", { pressed: true }).click();
      await shows(screen, text.translated(msg`Edit workspace`));
    });

    it("in the workspace editor", async () => {
      await using text = await useLocale(locale);
      using _server = serverState();
      await using screen = await render(
        <AppAtomRegistryProvider>
          <ProfileEditor profileId="personal" />
        </AppAtomRegistryProvider>,
        { locale },
      );

      await shows(screen, text.translated(msg`Icon colour`));
      await shows(screen, text.translated(msg`Keep current theme`));
      await shows(screen, text.translated(msg`Coordinator runs on`));
      await shows(screen, text.translated(msg`Machines and logins`));
      await names(screen, text.translated(msg`House`));
      await names(screen, text.translated(msg`Teal`));
    });
  },
);
