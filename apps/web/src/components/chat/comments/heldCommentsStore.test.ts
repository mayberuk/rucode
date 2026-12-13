import { beforeEach, describe, expect, it } from "vite-plus/test";

import { useHeldCommentsStore } from "./heldCommentsStore";

describe("useHeldCommentsStore rehydrate", () => {
  beforeEach(() => {
    useHeldCommentsStore.setState({ byThread: {} });
  });

  it.each([
    ["null byThread", { byThread: null }],
    ["string byThread", { byThread: "oops" }],
    ["array byThread", { byThread: [] }],
    ["missing byThread", {}],
    ["non-object state", "oops"],
  ] as const)("falls back to the empty tray for %s", async (_name, state) => {
    const { storage, name } = useHeldCommentsStore.persist.getOptions();
    await storage!.setItem(name!, { state: state as never, version: 0 });
    await useHeldCommentsStore.persist.rehydrate();

    expect(useHeldCommentsStore.getState().byThread).toStrictEqual({});
    expect(() => useHeldCommentsStore.getState().add("env:thread", {} as never)).not.toThrow();
  });

  it("drops malformed thread entries and keeps valid ones", async () => {
    const valid = { id: "a", citation: { text: "quote" } };
    const { storage, name } = useHeldCommentsStore.persist.getOptions();
    await storage!.setItem(name!, {
      state: {
        byThread: { good: [valid, null, { id: 1, citation: {} }], bad: "oops", empty: [] },
      },
      version: 0,
    });
    await useHeldCommentsStore.persist.rehydrate();

    expect(useHeldCommentsStore.getState().byThread).toStrictEqual({ good: [valid] });
  });
});
