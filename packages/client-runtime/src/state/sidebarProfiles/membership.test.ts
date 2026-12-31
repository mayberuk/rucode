import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import type { SidebarProfile } from "@t3tools/contracts/settings";
import { describe, expect, it } from "vite-plus/test";

import { presentThreadShell } from "../models.ts";
import { v2ThreadShell } from "../orchestrationV2TestFixtures.ts";
import {
  coordinatorLoginTakenBy,
  profileForEnvironment,
  profileTag,
  resolveThreadMemberships,
  resolveThreadProfiles,
  seedProfiles,
} from "./membership.ts";

type Source = Partial<Omit<OrchestrationV2ThreadShell, "id">>;

const home = EnvironmentId.make("home");
const office = EnvironmentId.make("office");
const shared = EnvironmentId.make("shared");
const unlisted = EnvironmentId.make("unlisted");

const profile = (
  id: string,
  environmentIds: ReadonlyArray<EnvironmentId>,
  coordinatorEnvironmentId: EnvironmentId | null = null,
): SidebarProfile => ({
  id,
  name: id,
  icon: "folder",
  iconColor: "teal",
  theme: null,
  environmentIds,
  coordinatorEnvironmentId,
});
const profiles = [
  profile("personal", [home]),
  profile("work", [office, shared]),
  profile("lab", [shared]),
];

function shell(id: string, environmentId: EnvironmentId, source: Source = {}) {
  const threadId = ThreadId.make(id);
  return presentThreadShell(environmentId, {
    ...v2ThreadShell,
    lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
    ...source,
    id: threadId,
  });
}
const under = (parent: string): Source => ({
  lineage: {
    rootThreadId: ThreadId.make(parent),
    parentThreadId: ThreadId.make(parent),
    relationshipToParent: "subagent",
  },
});
const delegatedFrom = (environmentId: EnvironmentId, id: string): Source => ({
  delegatedFrom: { environmentId, threadId: ThreadId.make(id), title: id },
});
const overseenBy = (id: string): Source => ({ overseenByThreadId: ThreadId.make(id) });
const departedTag = (): Source => ({ tags: ["profile:lab"] });

describe("resolveThreadProfiles", () => {
  const boss = shell("boss", home, { tags: ["profile:lab"] });
  const parent = shell("parent", home, { tags: ["profile:work"] });

  it.each([
    [
      "its own tag before its parent, its coordinator and its login",
      [
        shell("t", home, {
          tags: ["keep", "profile:personal"],
          ...under("parent"),
          ...overseenBy("boss"),
        }),
        parent,
        boss,
      ],
      { "home:t": "personal", "home:parent": "work", "home:boss": "lab" },
    ],
    [
      "its parent before its coordinator",
      [shell("t", home, { ...under("parent"), ...overseenBy("boss") }), parent, boss],
      { "home:t": "work", "home:parent": "work", "home:boss": "lab" },
    ],
    [
      "a parent on another machine before its own login",
      [shell("t", office, delegatedFrom(home, "far")), shell("far", home)],
      { "office:t": "personal", "home:far": "personal" },
    ],
    [
      "a parent through every generation",
      [
        shell("t", office, delegatedFrom(home, "child")),
        shell("child", home, under("parent")),
        parent,
      ],
      { "office:t": "work", "home:child": "work", "home:parent": "work" },
    ],
    [
      "its coordinator before its login",
      [shell("t", home, overseenBy("boss")), boss],
      { "home:t": "lab", "home:boss": "lab" },
    ],
    [
      "its coordinator when its parent is not loaded",
      [shell("t", home, { ...under("gone"), ...overseenBy("boss") }), boss],
      { "home:t": "lab", "home:boss": "lab" },
    ],
    [
      "the only workspace that lists its login",
      [shell("t", office), shell("same-id-elsewhere", home)],
      { "office:t": "work", "home:same-id-elsewhere": "personal" },
    ],
    [
      "the first workspace when two list its login",
      [shell("t", shared)],
      { "shared:t": "personal" },
    ],
    [
      "the first workspace when none lists its login",
      [shell("t", unlisted)],
      { "unlisted:t": "personal" },
    ],
    [
      "the next step when its tag names a deleted workspace",
      [shell("t", home, { tags: ["profile:deleted"], ...under("parent") }), parent],
      { "home:t": "work", "home:parent": "work" },
    ],
    [
      "the newest tag while a move still holds the old one",
      [shell("t", home, { tags: ["profile:personal", "profile:work"] })],
      { "home:t": "work" },
    ],
    [
      "its login when threads delegate in a circle",
      [
        shell("a", office, under("b")),
        shell("b", office, under("a")),
        shell("self", office, under("self")),
      ],
      { "office:a": "work", "office:b": "work", "office:self": "work" },
    ],
  ] as const)("takes %s", (_name, threads, expected) => {
    expect(Object.fromEntries(resolveThreadProfiles(threads, profiles))).toEqual(expected);
    expect(Object.fromEntries(resolveThreadProfiles(threads.toReversed(), profiles))).toEqual(
      expected,
    );
  });

  it("visits each thread of a long chain once", () => {
    let visits = 0;
    const chain = Array.from({ length: 1000 }, (_, index) => {
      const thread = shell(`t${index}`, home, index === 999 ? {} : under(`t${index + 1}`));
      const { lineage } = thread;
      return Object.defineProperty({ ...thread }, "lineage", {
        get: () => {
          visits += 1;
          return lineage;
        },
      });
    });
    expect(resolveThreadProfiles(chain, profiles).size).toBe(1000);
    expect(visits).toBe(1000);
  });

  it("keeps a chosen coordinator and its drivers in the workspace that names its login", () => {
    const hosting = [profile("personal", [shared]), profile("work", [shared], shared)];
    const threads = [
      shell("chief", shared, { tags: ["profile:personal"] }),
      shell("driver", shared, overseenBy("chief")),
      shell("other", shared),
    ];
    const coordinators = new Map([[shared, ThreadId.make("chief")]]);

    expect(Object.fromEntries(resolveThreadProfiles(threads, hosting, coordinators))).toEqual({
      "shared:chief": "work",
      "shared:driver": "work",
      "shared:other": "personal",
    });
  });

  const handedOffFrom = (environmentId: EnvironmentId, id: string): Source => ({
    handedOffFrom: { environmentId, threadId: ThreadId.make(id), title: id, file: "handoff.md" },
  });
  const departedTo = (environmentId: EnvironmentId, id: string): Source => ({
    handoff: {
      state: "departed",
      handoffId: "handoff-1",
      environmentId,
      label: "other",
      threadId: ThreadId.make(id),
    },
  });

  it.each([
    [
      "a fresh thread that names the thread it continues",
      [shell("next", office, handedOffFrom(home, "old")), shell("old", home, departedTag())],
    ],
    [
      "a thread moved here, which only its departed copy names",
      [
        shell("next", office),
        shell("old", home, { ...departedTag(), ...departedTo(office, "next") }),
      ],
    ],
  ])("keeps the workspace of %s", (_name, threads) => {
    expect(Object.fromEntries(resolveThreadMemberships(threads, profiles))).toEqual({
      "office:next": { profileId: "lab", basis: "settled", needsTag: true },
      "home:old": { profileId: "lab", basis: "own-tag", needsTag: false },
    });
  });

  it.each([
    [
      "comes from the old thread's login",
      [shell("next", office, handedOffFrom(home, "old")), shell("old", home)],
    ],
    [
      "is outranked by a tag this client does not know",
      [
        shell("next", office, { ...handedOffFrom(home, "old"), tags: ["profile:gone"] }),
        shell("old", home, departedTag()),
      ],
    ],
    [
      "passes a thread tagged for a workspace this client does not know",
      [
        shell("next", office, handedOffFrom(office, "between")),
        shell("between", office, { ...handedOffFrom(home, "old"), tags: ["profile:gone"] }),
        shell("old", home, departedTag()),
      ],
    ],
  ])("writes no tag where the workspace %s", (_name, threads) => {
    expect(resolveThreadMemberships(threads, profiles).get("office:next")?.needsTag).toBe(false);
  });

  it("says what each workspace rests on", () => {
    const threads = [
      shell("mine", home, { tags: ["profile:work"] }),
      shell("waiting", home, under("gone")),
      shell("below", home, under("waiting")),
      shell("guessed", home, { ...under("gone"), ...overseenBy("mine") }),
      shell("plain", home),
    ];
    const basis = [...resolveThreadMemberships(threads, profiles)].map(([key, value]) => [
      key,
      value.basis,
    ]);
    expect(Object.fromEntries(basis)).toEqual({
      "home:mine": "own-tag",
      "home:waiting": "awaiting-leader",
      "home:below": "awaiting-leader",
      "home:guessed": "awaiting-leader",
      "home:plain": "settled",
    });
  });

  it("holds a chosen coordinator's login open until its coordinator is known", () => {
    const hosting = [profile("personal", [shared]), profile("work", [shared], shared)];
    const threads = [shell("chief", shared)];
    const basisWith = (coordinators: ReadonlyMap<EnvironmentId, ThreadId>) =>
      resolveThreadMemberships(threads, hosting, coordinators).get("shared:chief")?.basis;

    expect(basisWith(new Map())).toBe("awaiting-leader");
    expect(basisWith(new Map([[shared, ThreadId.make("chief")]]))).toBe("settled");
    expect(basisWith(new Map([[shared, ThreadId.make("another")]]))).toBe("settled");
  });

  it("gives no thread a workspace while none is set up", () => {
    expect(resolveThreadProfiles([boss], []).size).toBe(0);
  });
});

it("builds the tag that names a workspace", () => {
  expect(profileTag("work")).toBe("profile:work");
});

it.each([
  [office, "work"],
  [shared, "personal"],
  [unlisted, "personal"],
])("puts a new thread on login %s in %s", (environmentId, expected) => {
  expect(profileForEnvironment(environmentId, profiles).id).toBe(expected);
});

describe("seedProfiles", () => {
  const login = (environmentId: EnvironmentId, name: string | null, hostsCoordinator = false) => ({
    environmentId,
    login: name,
    hostsCoordinator,
  });
  const personal = {
    id: "personal",
    name: "Personal",
    icon: "house",
    iconColor: "violet",
    theme: "t3-chat",
  };
  const work = {
    id: "work",
    name: "Work",
    icon: "briefcase",
    iconColor: "blue",
    theme: "ocean",
  };

  it("splits logins by the primary's and takes each side's only coordinator", () => {
    expect(
      seedProfiles(
        [
          login(office, "job", true),
          login(home, "me", true),
          login(shared, "me"),
          login(unlisted, null),
        ],
        home,
      ),
    ).toEqual([
      { ...personal, environmentIds: [home, shared], coordinatorEnvironmentId: home },
      { ...work, environmentIds: [office, unlisted], coordinatorEnvironmentId: office },
    ]);
  });

  it("leaves Work out for one login, and the coordinator unset when two host one", () => {
    expect(seedProfiles([login(home, "me", true), login(shared, "me", true)], home)).toEqual([
      { ...personal, environmentIds: [home, shared], coordinatorEnvironmentId: null },
    ]);
  });

  it("does not match logins that no server reports", () => {
    expect(seedProfiles([login(home, null), login(office, null)], home)).toEqual([
      { ...personal, environmentIds: [home], coordinatorEnvironmentId: null },
      { ...work, environmentIds: [office], coordinatorEnvironmentId: null },
    ]);
  });
});

it("names the other workspace whose coordinator a login hosts", () => {
  const hosting = [profile("personal", [home], home), profile("work", [office], office)];
  expect(coordinatorLoginTakenBy(hosting, "personal", office)).toEqual(hosting[1]);
  expect(coordinatorLoginTakenBy(hosting, "work", office)).toBeNull();
  expect(coordinatorLoginTakenBy(hosting, "personal", shared)).toBeNull();
});
