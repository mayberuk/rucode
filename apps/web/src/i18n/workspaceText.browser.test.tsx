import "~/index.css";

import { PrimaryConnectionTarget } from "@t3tools/client-runtime/connection";
import type { ThreadAsk } from "@t3tools/client-runtime/state/sidebar-profiles/attention";
import {
  DEFAULT_CLIENT_SETTINGS,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  type SidebarProfile,
  ThreadId,
} from "@t3tools/contracts";
import { formatDuration } from "@t3tools/shared/usageLimitsCopy";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import { getMessages, type M, msg, part, plural, setLocale } from "gt-react";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render, type Screen } from "../../test/render";
import { AskLine } from "../components/sidebar/profiles/AskLine";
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
      login="devbox · biruk"
      environmentId={HOME}
      name="Jarvis"
      feed={{
        kind: "live",
        snapshot: { coordinatorThreadId: COORDINATOR } as never,
        receivedAt: new Date(NOW),
      }}
      connection={{ phase: "connected", error: null }}
      arrangement={{ coordinator: null, drivers: [], waiting: [] }}
      pill={null}
      nowMs={NOW}
      compact={false}
      expanded={false}
      driverListId="drivers"
      onToggleDrivers={() => {}}
      onOpenWorkspaceSettings={() => {}}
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
const names = (screen: Screen, label: string) =>
  expect.element(screen.getByRole("button", { name: label, exact: true })).toBeInTheDocument();

describe.each(SUPPORTED_LOCALES.filter((locale) => locale !== DEFAULT_LOCALE))(
  "workspace text in %s",
  (locale) => {
    it("in the coordinator tile", async () => {
      await using text = await useLocale(locale);
      const time = formatDayAwareTimestamp(
        HEARD.toISOString(),
        DEFAULT_CLIENT_SETTINGS.timestampFormat,
        NOW,
        undefined,
        text.local,
      );
      const count = 2;
      await using screen = await render(
        <>
          {tile({ environmentId: null })}
          {tile({ feed: { kind: "loading" }, connection: null })}
          {tile({
            arrangement: {
              coordinator: { thread: thread("coordinator"), ask: ask("decision") },
              drivers: [thread("one"), thread("two")],
              waiting: [],
            },
            pill: { kind: "gate", startedAtMs: null, sourceThreadKey: "key" },
          })}
          {tile({
            feed: {
              kind: "lost",
              snapshot: { coordinatorThreadId: COORDINATOR } as never,
              receivedAt: HEARD,
              lostSince: HEARD,
            },
          })}
        </>,
        { locale },
      );

      await names(screen, text.translated(msg`Open workspace settings`));
      await shows(screen, text.translated(msg`Waiting for first report`));
      await shows(screen, text.translated(msg`Waiting for your decision`));
      await names(
        screen,
        text.translated(
          msg`${plural({ count }, { one: part`${{ count }} driver`, other: part`${{ count }} drivers` })}`,
        ),
      );
      await shows(screen, text.translated(msg`Gate`));
      await shows(screen, text.translated(msg`as of ${{ time }}`));
    });

    it("in the ask line", async () => {
      await using text = await useLocale(locale);
      const count = 2;
      await using screen = await render(
        <>
          <AskLine
            ask={ask("possible-question", count)}
            nowMs={NOW}
            compact={false}
            onDismiss={() => {}}
          />
          <AskLine ask={ask("request")} nowMs={NOW} compact={false} />
          <AskLine ask={ask("decision")} nowMs={NOW} compact={false} />
        </>,
        { locale },
      );

      await shows(screen, text.translated(msg`Has a question`));
      await shows(screen, text.translated(msg`Has a request`));
      await shows(screen, text.translated(msg`Needs a decision`));
      await shows(screen, text.translated(msg`+${{ count }} more`));
      await shows(
        screen,
        text.translated(
          msg`${plural({ count }, { one: part`${{ count }} more question`, other: part`${{ count }} more questions` })}`,
        ),
      );
      await names(screen, text.translated(msg`Dismiss possible question`));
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
          environmentId={HOME}
          coordinatorThreadId={COORDINATOR}
          nowMs={NOW}
          compact={false}
          stale={false}
        />,
        { locale },
      );

      await shows(
        screen,
        text.translated(msg`Draft · idle ${{ duration: formatDuration(idle, text.local) }}`),
      );
      await shows(screen, text.translated(msg`+${{ count: 2 }} more`));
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
      await using screen = await render(
        <ProfileSwitcher
          items={[
            { profile: PROFILE, waitingCount: 0, lostSince: HEARD },
            { profile: { ...PROFILE, id: "work", name }, waitingCount: count, lostSince: null },
          ]}
          activeId="personal"
          nowMs={NOW}
          switchTo={() => {}}
        />,
        { locale },
      );

      await names(screen, text.translated(msg`Edit workspace`));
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
