import { EnvironmentId, ThreadId, MessageId, RunId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_READ_ALOUD_SETTINGS } from "@t3tools/contracts/readAloud";
import { readAloudText } from "@t3tools/shared/read-aloud";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { type ReactElement } from "react";
import { createPortal } from "react-dom";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { userEvent, page } from "vite-plus/test/browser";
import { act, render } from "../../test/render";
import "../index.css";
import { filesystemEnvironment } from "../state/filesystem";
import { hostRightPanel, useRightPanelStore } from "../rightPanelStore";
import { setMarkdownTaskChecked } from "@t3tools/shared/markdownTaskEdits";
import { HostImageUrlContext } from "./chat/hostImageUrl";
import { markdownTree } from "../markdown/wordsHast";
import ChatMarkdown from "./ChatMarkdown";
import { ChunkedMarkdown } from "./files/ChunkedMarkdown";
import { markdownPieces } from "./files/markdownPieces";
import {
  chatMarkdownClipboardPayload,
  serializeRenderedMarkdownFragment,
  serializeTableElementForChat,
  serializeTableElementToCsv,
  serializeTableElementToHtml,
} from "@t3tools/shared/markdownClipboard";
import { readAloudController } from "../speech/readAloud";
import {
  jumpReadAloudOnClick,
  readAloudHighlightRoot,
  readAloudSourceAt,
} from "../speech/readAloudHighlight";
import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";
import * as Atom from "effect/reactivity/Atom";
import { AppAtomRegistryProvider, appAtomRegistry } from "../rpc/atomRegistry";
import { environmentThreadDetails } from "../state/threads";
import { useConfirmBlockMode } from "./chat/confirmBlock/useConfirmBlockMode";
import { useComposerDraftStore } from "../composerDraftStore";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { buildAnswersBlock, type HeldAnswers } from "./chat/confirmBlock/confirmBlock.logic";
import { useComposerAnswers } from "./chat/confirmBlock/AnswersPill";
import { useHeldAnswersStore } from "./chat/confirmBlock/heldAnswersStore";
import { assistantCitationFromLocation } from "../lib/assistantCitationNavigation";
import { UserMessageRow } from "./chat/TimelineUserMessageRow";
import { TimelineRowCtx, type TimelineRowSharedState } from "./chat/timelineRowContext";
import { SharedTooltipProvider } from "./ui/shared-tooltip";

const { workspaceSearch, filesystemMetadata } = vi.hoisted(() => ({
  workspaceSearch: vi.fn(),
  filesystemMetadata: vi.fn(),
}));

const parsedSources = vi.hoisted(() => [] as string[]);

const nativeFileDrag = vi.hoisted(() => ({ enabled: false }));

vi.mock(import("../useNativeFileDrag"), async (original) => {
  const actual = await original();
  return {
    useNativeFileDrag: (...args: Parameters<typeof actual.useNativeFileDrag>) => {
      const drag = actual.useNativeFileDrag(...args);
      return nativeFileDrag.enabled ? { ...drag, draggable: true } : drag;
    },
  };
});

vi.mock(import("../markdown/wordsHast"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    wordsHast: (source, options) => {
      parsedSources.push(source);
      return actual.wordsHast(source, options);
    },
  };
});

const modelMentionScans = vi.hoisted(() => ({ count: 0 }));
vi.mock(import("@t3tools/client-runtime/composer-model-mentions"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    collectComposerModelMentions: (text) => {
      modelMentionScans.count += 1;
      return actual.collectComposerModelMentions(text);
    },
  };
});

vi.mock(import("../state/use-atom-query-runner"), async (original) => ({
  ...(await original()),
  useAtomQueryRunner: ((family: unknown) =>
    family === filesystemEnvironment.getMetadata ? filesystemMetadata : workspaceSearch) as never,
}));

// Atoms derived from the server config run in the real registry over a missing config.
vi.mock(import("../state/server"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const noConfig = Atom.make(null);
  const modelsConfig = Atom.make({
    environment: { platform: { os: "darwin" }, capabilities: {} },
    availableEditors: [],
    settings: { providerInstances: {} },
    providers: [
      {
        instanceId: "codex",
        driver: "codex",
        displayName: "Codex",
        models: [{ slug: "gpt-6.1", name: "GPT-6.1", isCustom: false, capabilities: {} }],
      },
    ],
  });
  const hostConfig = (os: string, windowsDrivePaths: boolean) =>
    Atom.make({
      environment: { platform: { os }, capabilities: { windowsDrivePaths } },
      availableEditors: [],
      settings: { providerInstances: {} },
      providers: [],
    });
  const hostConfigs: Record<string, ReturnType<typeof hostConfig>> = {
    "host-linux": hostConfig("linux", false),
    "host-windows": hostConfig("windows", true),
  };
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      configValueAtom: ((environmentId: string) =>
        environmentId === "models"
          ? modelsConfig
          : (hostConfigs[environmentId] ?? noConfig)) as never,
    },
  };
});

vi.mock(import("../state/session"), async (original) => {
  const { AuthStandardClientScopes } = await import("@t3tools/contracts/auth");
  const granted = new Set<string>(AuthStandardClientScopes);
  const hasScope = (environmentId: unknown, scope: string) =>
    environmentId !== null && granted.has(scope);
  return {
    ...(await original()),
    useEnvironmentScope: hasScope as never,
    readEnvironmentScope: hasScope as never,
    readPreparedConnection: ((environmentId: unknown) =>
      environmentId === "media" ? { httpBaseUrl: "http://media.test" } : null) as never,
  };
});

const deniedEnvironmentId = vi.hoisted(() => "denied-environment");

vi.mock(import("../state/filesystem"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useFilesystemReadAccess: ((environmentId: EnvironmentId | null) =>
      environmentId === deniedEnvironmentId
        ? { canReadFiles: false, isPending: false, error: null }
        : actual.useFilesystemReadAccess(environmentId)) as never,
  };
});

const contextMenuChoice = vi.hoisted(() => ({ value: null as string | null }));
vi.mock(import("../localApi"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    readLocalApi: (() =>
      contextMenuChoice.value === null
        ? actual.readLocalApi()
        : { contextMenu: { show: async () => contextMenuChoice.value } }) as never,
  };
});

const threadWorktrees = vi.hoisted(() => new Map<string, string>());

vi.mock(import("../state/entities"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    readThreadShell: ((ref: { threadId: string }) => {
      const worktreePath = threadWorktrees.get(ref.threadId);
      return worktreePath === undefined ? actual.readThreadShell(ref as never) : { worktreePath };
    }) as never,
  };
});

vi.mock(import("../remoteOpen"), async (original) => ({
  ...(await original()),
  useRemoteOpenResolution: () => ({ state: { mode: "local-exec" }, isResolved: true }) as never,
}));

const { renderDiagram } = vi.hoisted(() => ({
  renderDiagram: vi.fn<(source: string) => Promise<string> | undefined>(),
}));

// Control rendering latency without running Mermaid layout.
vi.mock(import("./chat/MermaidDiagram"), async (original) => {
  const { use } = await import("react");
  return {
    ...(await original()),
    MermaidDiagram: ({ source }: { source: string }) => {
      const pending = renderDiagram(source);
      return <svg role="img" aria-label={pending ? use(pending) : "Diagram"} />;
    },
  };
});

const appearance = vi.hoisted(() => ({
  value: "light" as "light" | "dark",
  listeners: new Set<() => void>(),
}));

vi.mock(import("../hooks/useTheme"), async (original) => {
  const { useSyncExternalStore } = await import("react");
  const subscribe = (listener: () => void) => {
    appearance.listeners.add(listener);
    return () => appearance.listeners.delete(listener);
  };
  return {
    ...(await original()),
    useRenderedAppearance: () => useSyncExternalStore(subscribe, () => appearance.value),
  };
});

const settingsOverrides = vi.hoisted(() => ({ mathRenderingEnabled: false }));

vi.mock(import("../hooks/useSettings"), async (original) => {
  const actual = await original();
  type Settings = ReturnType<typeof actual.getClientSettings>;
  function useClientSettings<T = Settings>(select?: (settings: Settings) => T): T {
    const settings = { ...actual.getClientSettings(), ...settingsOverrides };
    return select ? select(settings) : (settings as T);
  }
  return { ...actual, useClientSettings };
});

// Read aloud speaks through a playback that reports the words the test names.
const readAloudWords = vi.hoisted(() => ({
  emit: (_word: { start: number; end: number } | null) => {},
}));

// Words for formulas, as Speech Rule Engine says them, when a test renders math.
const readAloudMath = vi.hoisted(() => ({
  words: undefined as ((tex: string) => string | undefined) | undefined,
}));

vi.mock(import("../speech/readAloud"), async () => {
  const { createReadAloudController } = await import("@t3tools/client-runtime/read-aloud");
  return {
    warmReadAloud: () => {},
    readAloudController: createReadAloudController(
      async () => {
        const finished = Promise.withResolvers<void>();
        return {
          play: async () => {},
          pause: () => {},
          stop: () => finished.resolve(),
          finished: finished.promise,
          words: (listener) => {
            readAloudWords.emit = listener;
            return () => {
              readAloudWords.emit = () => {};
            };
          },
        };
      },
      undefined,
      () => readAloudMath.words,
    ),
  };
});

it("paints the block and the repeated word being read aloud, and clears them on stop", async () => {
  const markdown =
    "Status amber complete.\n\nStatus cedar complete.\n\n- The cat saw the **cat** nap.\n  - nested cat\n\nThen:\n\n1. The server starts.\n\n   The server stops.\n\n- Check the logs.\n  > Check the docs.\n\nSources:\n\n- See https://github.com/pingdotgg/t3code\n  - Nested child one\n  - More on GitHub\n- > Quoted alpha words.";
  const reply = (isStreaming: boolean) => (
    <div ref={readAloudHighlightRoot("reply")}>
      <ChatMarkdown
        cwd={undefined}
        text={markdown}
        streamingId="reply"
        isStreaming={isStreaming}
        speechOffsets
      />
    </div>
  );
  await using screen = await render(reply(true));
  await screen.rerender(reply(false));
  const reading = readAloudController.start("reply", markdown, {
    ...DEFAULT_READ_ALOUD_SETTINGS,
    provider: "system",
  });
  // A failed expectation must not leave the reply reading for the next test.
  onTestFinished(() => readAloudController.stop());
  await vi.waitFor(() => expect(readAloudController.getSnapshot().status).toBe("playing"));
  // The read-aloud ::highlight rules match only under this marker, set before the first word.
  const marked = () => document.documentElement.hasAttribute("data-read-aloud-highlights");
  expect(marked()).toBe(true);
  const spoken = readAloudText(markdown, true);
  const painted = (name: string) => [...(CSS.highlights.get(name) ?? [])].map(String);
  for (const word of ["amber", "cedar"]) {
    const start = spoken.indexOf(word);
    await act(() => readAloudWords.emit({ start, end: start + word.length }));
    expect(painted("t3-read-aloud-block")).toEqual([`Status ${word} complete.`]);
    expect(painted("t3-read-aloud-word")).toEqual([word]);
  }
  const second = spoken.indexOf("cat nap");
  await act(() => readAloudWords.emit({ start: second, end: second + 3 }));
  expect(painted("t3-read-aloud-word")).toEqual(["cat"]);
  expect(
    [...(CSS.highlights.get("t3-read-aloud-word") ?? [])][0]?.startContainer.parentElement?.tagName,
  ).toBe("STRONG");
  expect(painted("t3-read-aloud-block")).toEqual(["The cat saw the cat nap."]);
  // Only the list item has a range; its second paragraph must not light the first.
  const stops = spoken.indexOf("The server stops");
  await act(() => readAloudWords.emit({ start: stops, end: stops + 3 }));
  expect(painted("t3-read-aloud-block")).toEqual(["The server stops."]);
  expect([...(CSS.highlights.get("t3-read-aloud-word") ?? [])][0]?.startContainer.textContent).toBe(
    "The server stops.",
  );
  // A tight item shows its words bare, so a quote under it must not take them.
  const logs = spoken.indexOf("Check the logs");
  await act(() => readAloudWords.emit({ start: logs, end: logs + 5 }));
  expect(painted("t3-read-aloud-block")).toEqual(["Check the logs."]);
  // The quote under it is its own block, though only the item has a range.
  const docs = spoken.indexOf("Check the docs");
  await act(() => readAloudWords.emit({ start: docs, end: docs + 5 }));
  expect(painted("t3-read-aloud-block")).toEqual(["Check the docs."]);
  expect([...(CSS.highlights.get("t3-read-aloud-word") ?? [])][0]?.startContainer.textContent).toBe(
    "Check the docs.",
  );
  // A link spoken by name shows no "on" or "GitHub"; the sublist under it must not take them.
  const on = spoken.indexOf("on GitHub");
  await act(() => readAloudWords.emit({ start: on, end: on + 2 }));
  expect(painted("t3-read-aloud-block").map((block) => block.trim())).toEqual([
    "See https://github.com/pingdotgg/t3code",
  ]);
  expect(painted("t3-read-aloud-word")).toEqual([]);
  // An item that starts with a quote shows no words of its own; the quote's are found.
  const alpha = spoken.indexOf("alpha");
  await act(() => readAloudWords.emit({ start: alpha, end: alpha + 5 }));
  expect(painted("t3-read-aloud-block")).toEqual(["Quoted alpha words."]);
  expect(painted("t3-read-aloud-word")).toEqual(["alpha"]);
  readAloudController.stop();
  await reading;
  expect(marked()).toBe(false);
  expect(painted("t3-read-aloud-word")).toEqual([]);
  expect(painted("t3-read-aloud-block")).toEqual([]);
});

it("reads from a clicked block or a selected point only while that reply is read", async () => {
  const markdown =
    "Intro.\n\nSecond **part** here.\n\n- First item\n- Second item\n\n```sh\nls\n```\n\n| Step | Result |\n| --- | --- |\n| Read | 1 file |\n| Edit | 12 passed |";
  await using screen = await render(
    <div
      ref={readAloudHighlightRoot("reply")}
      onClick={(event) => void jumpReadAloudOnClick("reply", markdown, event.nativeEvent)}
    >
      <ChatMarkdown cwd={undefined} text={markdown} speechOffsets />
    </div>,
  );
  const settings = { ...DEFAULT_READ_ALOUD_SETTINGS, provider: "system" as const };
  const blockRead = async () => {
    await act(() => readAloudWords.emit({ start: 0, end: 1 }));
    return readAloudController.getHighlight()?.block.start;
  };
  const paragraph = screen.getByText("here.", { exact: false });
  await paragraph.click();
  expect(readAloudController.isReading("reply")).toBe(false);

  const reading = readAloudController.start("reply", markdown, settings);
  await vi.waitFor(() => expect(readAloudController.getSnapshot().status).toBe("playing"));
  // Words gives paragraphs no source range, so their words find the block.
  await paragraph.click();
  await vi.waitFor(async () => expect(await blockRead()).toBe(markdown.indexOf("Second")));
  await screen.getByText("Second item").click();
  await vi.waitFor(async () => expect(await blockRead()).toBe(markdown.indexOf("Second item")));
  // Code blocks keep their clicks.
  await screen.getByText("ls").click();
  expect(await blockRead()).toBe(markdown.indexOf("Second item"));

  const part = screen.getByText("part").element().firstChild;
  expect(part && readAloudSourceAt("reply", markdown, part, 2)).toBe(markdown.indexOf("part"));
  // A list item's source range must not pull a later word back to the item's start.
  const item = screen.getByText("Second item").element().firstChild;
  expect(item && readAloudSourceAt("reply", markdown, item, 7)).toBe(markdown.lastIndexOf("item"));
  // Cells hold no whitespace between them; a cell's word must not run into its neighbors.
  const cell = screen.getByText("Edit", { exact: true }).element().firstChild;
  expect(cell && readAloudSourceAt("reply", markdown, cell, 0)).toBe(markdown.indexOf("Edit"));
  expect(readAloudSourceAt("other", markdown, document.body, 0)).toBeNull();
  readAloudController.stop();
  await reading;
});

it("highlights the words of a block whose last word renders as a chip or with a footnote mark", async () => {
  const markdown =
    "Run the tests and open `apps/server/src/speech/SpeechAligner.ts:120`\n\nThis is cited[^1]\n\nSeen[^1] in 1 place, per the docs[^2] and guide[^2].\n\n[^1]: Spec.\n\n[^2]: https://Example.COM/docs explains details.";
  await using screen = await render(
    <div ref={readAloudHighlightRoot("reply")}>
      <ChatMarkdown cwd="/tmp/project" text={markdown} speechOffsets />
    </div>,
  );
  const reading = readAloudController.start("reply", markdown, {
    ...DEFAULT_READ_ALOUD_SETTINGS,
    provider: "system",
  });
  await vi.waitFor(() => expect(readAloudController.getSnapshot().status).toBe("playing"));
  const spoken = readAloudText(markdown, true);
  const painted = async (word: string, at = spoken.indexOf(word)) => {
    await act(() => readAloudWords.emit({ start: at, end: at + word.length }));
    return [...(CSS.highlights.get("t3-read-aloud-word") ?? [])].map(
      (range) =>
        `${range.startContainer.parentElement?.closest("sup") ? "mark " : ""}${String(range)}`,
    );
  };
  expect(await painted("tests")).toEqual(["tests"]);
  expect(await painted("This")).toEqual(["This"]);
  // The mark is not said, so the spoken "1" is the reply's own.
  expect(await painted("1", spoken.indexOf(" 1 ") + 1)).toEqual(["1"]);
  expect(await painted("explains")).toEqual(["explains"]);
  const spec = screen.getByText("Spec.", { exact: false }).element().firstChild;
  expect(spec && readAloudSourceAt("reply", markdown, spec, 0)).toBe(markdown.indexOf("Spec."));
  readAloudController.stop();
  await reading;
});

it("highlights and seeks words on either side of raw <br> tags", async () => {
  const markdown = "| Step | Result |\n| --- | --- |\n| Run tests<br>Fix lint | Done |";
  await using screen = await render(
    <div
      ref={readAloudHighlightRoot("reply")}
      onClick={(event) => void jumpReadAloudOnClick("reply", markdown, event.nativeEvent)}
    >
      <ChatMarkdown cwd={undefined} text={markdown} speechOffsets />
    </div>,
  );
  const reading = readAloudController.start("reply", markdown, {
    ...DEFAULT_READ_ALOUD_SETTINGS,
    provider: "system",
  });
  await vi.waitFor(() => expect(readAloudController.getSnapshot().status).toBe("playing"));
  const spoken = readAloudText(markdown, true);
  const fixAt = spoken.indexOf("Fix");
  expect(fixAt).toBeGreaterThan(-1);
  await act(() => readAloudWords.emit({ start: fixAt, end: fixAt + 3 }));
  expect([...(CSS.highlights.get("t3-read-aloud-word") ?? [])].map(String)).toEqual(["Fix"]);
  const cell = screen.getByText("Fix lint", { exact: false }).element();
  const fixNode = [...cell.childNodes].find((node) => node.textContent?.includes("Fix"));
  expect(fixNode && readAloudSourceAt("reply", markdown, fixNode, 0)).toBe(markdown.indexOf("Fix"));
  readAloudController.stop();
  await reading;
});

it.each([
  ["a file chip", "/tmp/project"],
  ["inline code", undefined],
])("highlights the words a reply repeats after a path shown as %s", async (_shown, cwd) => {
  const markdown = "Open `src/app.ts:12` then L, the next line of app.ts in src";
  await using _screen = await render(
    <div ref={readAloudHighlightRoot("reply")}>
      <ChatMarkdown cwd={cwd} text={markdown} speechOffsets />
    </div>,
  );
  const reading = readAloudController.start("reply", markdown, {
    ...DEFAULT_READ_ALOUD_SETTINGS,
    provider: "system",
  });
  await vi.waitFor(() => expect(readAloudController.getSnapshot().status).toBe("playing"));
  const spoken = readAloudText(markdown, true);
  expect(spoken).toBe("Open app.ts line 12 then L, the next line of app.ts in src.");
  const painted = async (at: number, word: string) => {
    await act(() => readAloudWords.emit({ start: at, end: at + word.length }));
    return [...(CSS.highlights.get("t3-read-aloud-word") ?? [])].map(
      (range) =>
        `${range.startContainer.parentElement?.closest("code, .chat-markdown-file-link") ? "path" : "prose"}: ${String(range)}`,
    );
  };
  expect(await painted(spoken.indexOf("app.ts"), "app.ts")).toEqual(["path: app.ts"]);
  // "line" is said for the path but shown nowhere in it, so the reply's own "line" stays unlit.
  expect(await painted(spoken.indexOf("line"), "line")).toEqual([]);
  expect(await painted(spoken.indexOf("12"), "12")).toEqual(["path: 12"]);
  // The chip's "L12" and the path's folder are not words the reply says.
  expect(await painted(spoken.indexOf("L,"), "L")).toEqual(["prose: L"]);
  expect(await painted(spoken.lastIndexOf("line"), "line")).toEqual(["prose: line"]);
  expect(await painted(spoken.lastIndexOf("app.ts"), "app.ts")).toEqual(["prose: app.ts"]);
  expect(await painted(spoken.lastIndexOf("src"), "src")).toEqual(["prose: src"]);
  readAloudController.stop();
  await reading;
});

it("highlights an inline-code path inside a link label as written", async () => {
  const markdown = "See [`/tmp/a.ts`](https://example.com) then `/tmp/a.ts`";
  await using _screen = await render(
    <div ref={readAloudHighlightRoot("reply")}>
      <ChatMarkdown cwd="/tmp/project" text={markdown} speechOffsets />
    </div>,
  );
  const reading = readAloudController.start("reply", markdown, {
    ...DEFAULT_READ_ALOUD_SETTINGS,
    provider: "system",
  });
  await vi.waitFor(() => expect(readAloudController.getSnapshot().status).toBe("playing"));
  const spoken = readAloudText(markdown, true);
  expect(spoken).toBe("See /tmp/a.ts then a.ts.");
  const pathAt = spoken.indexOf("/tmp/a.ts");
  await act(() => readAloudWords.emit({ start: pathAt, end: pathAt + "/tmp/a.ts".length }));
  expect([...(CSS.highlights.get("t3-read-aloud-word") ?? [])].map(String)).toEqual(["/tmp/a.ts"]);
  const fileAt = spoken.lastIndexOf("a.ts");
  await act(() => readAloudWords.emit({ start: fileAt, end: fileAt + "a.ts".length }));
  expect([...(CSS.highlights.get("t3-read-aloud-word") ?? [])].map(String)).toEqual(["a.ts"]);
  readAloudController.stop();
  await reading;
});

it("finds a paragraph whose last word is a rendered formula, not an earlier heading that starts alike", async () => {
  settingsOverrides.mathRenderingEnabled = true;
  const spokenMath: Record<string, string> = {
    "L = \\sum_{i=1}^{n} (y_i - \\hat{y}_i)^2":
      "L equals the sum from i equals 1 to n of open paren y sub i minus y hat sub i close paren squared",
    n: "n",
    "\\hat{y}_i": "y hat sub i",
    i: "i",
  };
  readAloudMath.words = (tex) => spokenMath[tex];
  const markdown =
    "## The math behind the alignment\n\nThe aligner minimizes the squared error $L = \\sum_{i=1}^{n} (y_i - \\hat{y}_i)^2$ over $n$ samples, where $\\hat{y}_i$ is the predicted start of word $i$.";
  await using _screen = await render(
    <div ref={readAloudHighlightRoot("reply")}>
      <ChatMarkdown cwd={undefined} text={markdown} speechOffsets />
    </div>,
  );
  const reading = readAloudController.start("reply", markdown, {
    ...DEFAULT_READ_ALOUD_SETTINGS,
    provider: "system",
  });
  await vi.waitFor(() => expect(readAloudController.getSnapshot().status).toBe("playing"));
  const spoken = readAloudText(markdown, true, { math: readAloudMath.words });
  const at = spoken.indexOf("The aligner");
  await act(() => readAloudWords.emit({ start: at, end: at + 3 }));
  const word = [...(CSS.highlights.get("t3-read-aloud-word") ?? [])][0];
  expect(String(word)).toBe("The");
  expect(word?.startContainer.parentElement?.tagName).toBe("P");

  // A formula's words tint it whole; no text highlight runs through math, whose glyphs it covers.
  const hat = spoken.lastIndexOf("y hat sub i");
  await act(() => readAloudWords.emit({ start: hat, end: hat + 1 }));
  const tinted = (level: string) =>
    [...document.querySelectorAll(`[data-read-aloud="${level}"]`)].map((element) =>
      element.querySelector("svg")?.getAttribute("aria-label"),
    );
  expect(tinted("word")).toEqual(["\\hat{y}_i"]);
  expect(tinted("block")).toHaveLength(3);
  expect([...(CSS.highlights.get("t3-read-aloud-word") ?? [])]).toEqual([]);
  const svgs = [...document.querySelectorAll("svg")];
  for (const painted of CSS.highlights.get("t3-read-aloud-block") ?? [])
    expect(svgs.some((svg) => (painted as Range).intersectsNode(svg))).toBe(false);
  readAloudController.stop();
  await reading;
  expect(document.querySelector("[data-read-aloud]")).toBeNull();
  readAloudMath.words = undefined;
});

it("tints a block formula while its words are spoken", async () => {
  settingsOverrides.mathRenderingEnabled = true;
  readAloudMath.words = (tex) =>
    tex.includes("\\pi") ? "e to the i pi plus one equals zero" : undefined;
  const markdown = "Euler wrote:\n\n$$\ne^{i\\pi} + 1 = 0\n$$\n\nAnd that was that.";
  await using _screen = await render(
    <div ref={readAloudHighlightRoot("reply")}>
      <ChatMarkdown cwd={undefined} text={markdown} speechOffsets />
    </div>,
  );
  const reading = readAloudController.start("reply", markdown, {
    ...DEFAULT_READ_ALOUD_SETTINGS,
    provider: "system",
  });
  await vi.waitFor(() => expect(readAloudController.getSnapshot().status).toBe("playing"));
  const spoken = readAloudText(markdown, true, { math: readAloudMath.words });
  const plus = spoken.indexOf("plus");
  await act(() => readAloudWords.emit({ start: plus, end: plus + 4 }));
  const tinted = document.querySelector<HTMLElement>('[data-read-aloud="word"]');
  expect(tinted?.dataset.markdownMath).toBe("display");
  // The next paragraph is read as text again.
  const after = spoken.indexOf("that.");
  await act(() => readAloudWords.emit({ start: after, end: after + 4 }));
  expect(document.querySelector('[data-read-aloud="word"]')).toBeNull();
  expect([...(CSS.highlights.get("t3-read-aloud-word") ?? [])].map(String)).toEqual(["that"]);
  readAloudController.stop();
  await reading;
  readAloudMath.words = undefined;
});

function setup() {
  appearance.value = "light";
  parsedSources.length = 0;
  settingsOverrides.mathRenderingEnabled = false;
  nativeFileDrag.enabled = false;
  renderDiagram.mockReset();
  threadWorktrees.clear();
  contextMenuChoice.value = null;
  workspaceSearch.mockReset().mockResolvedValue(AsyncResult.success({ entries: [] }));
  filesystemMetadata.mockReset().mockResolvedValue(AsyncResult.success({ entries: [null] }));
}

function renderText(text: string, props: Partial<Parameters<typeof ChatMarkdown>[0]> = {}) {
  return render(<ChatMarkdown cwd="/tmp/project" text={text} {...props} />);
}

function buttonsLabelled(container: HTMLElement, label: string) {
  return [...container.querySelectorAll<HTMLButtonElement>("button")].filter(
    (button) => button.getAttribute("aria-label") === label,
  );
}

const USER_MESSAGE = { userMessage: true };

it("loads a host image through the page's own route when there is no environment", async () => {
  setup();
  const pixel =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
  const hostImageUrl = vi.fn((_path: string) => pixel);
  await using screen = await render(
    <HostImageUrlContext value={hostImageUrl}>
      <ChatMarkdown cwd={undefined} text="![Shot](</work/my shot.png>)" />
    </HostImageUrlContext>,
  );
  await expect.element(screen.getByAltText("Shot")).toHaveAttribute("src", pixel);
  // Loaded images can be dragged out of the thread into other apps.
  await expect
    .poll(() => (screen.getByAltText("Shot").element() as HTMLImageElement).draggable)
    .toBe(true);
  expect(new Set(hostImageUrl.mock.calls.map(([path]) => path))).toEqual(
    new Set(["/work/my shot.png"]),
  );
});

it("treats a thread link on the app's own origin as a thread, not a web page", async () => {
  setup();
  const origin = window.location.origin;
  const otherPort = new URL(origin);
  otherPort.port = String(Number(otherPort.port || 80) + 1);
  await using screen = await render(
    <ChatMarkdown
      cwd={undefined}
      text={[
        "- [Hosted](https://app.t3.codes/threads/env-1/thread-1)",
        `- [Short](${origin}/env-1/thread-1)`,
        `- [Canonical](${origin}/threads/env-1/thread-1)`,
        `- [Elsewhere](${otherPort.origin}/threads/env-1/thread-1)`,
      ].join("\n")}
    />,
  );
  await expect.element(screen.getByText("Elsewhere")).toBeVisible();
  const webLinks = [...screen.container.querySelectorAll("a[target=_blank]")].map(
    (anchor) => anchor.textContent,
  );
  expect(webLinks).toEqual(["Elsewhere"]);
});

it("keeps a relative workflow run link in the app instead of opening a new window", async () => {
  setup();
  await using screen = await render(
    <ChatMarkdown cwd={undefined} text="[Open workflow run](/workflows?env=env-1&run=run-1)" />,
  );
  await expect.element(screen.getByText("Open workflow run")).toBeVisible();
  expect(screen.container.querySelectorAll("a[target=_blank]")).toHaveLength(0);
  await userEvent.click(screen.getByRole("link", { name: "Open workflow run" }));
  await vi.waitFor(() => {
    expect(screen.router?.state.location.pathname).toBe("/workflows");
    expect(screen.router?.state.location.search).toMatchObject({ env: "env-1", run: "run-1" });
  });
});

it("reuses the parse of a remounted message that has stable extensions", async () => {
  setup();
  const extensions = { userMessage: true };
  const message = <ChatMarkdown cwd="/tmp/project" text="Cached text" extensions={extensions} />;
  {
    await using first = await render(
      <ChatMarkdown cwd="/tmp/project" text="Cached text" extensions={extensions} isStreaming />,
    );
    await first.rerender(message);
  }
  await using screen = await render(message);
  await expect.element(screen.getByText("Cached text")).toBeVisible();
  const parses = () => parsedSources.filter((source) => source === "Cached text").length;
  expect(parses()).toBe(1);
  await screen.rerender(
    <ChatMarkdown cwd="/tmp/project" text="Cached text" extensions={{ userMessage: true }} />,
  );
  expect(parses()).toBe(2);
});

describe("Markdown fence previews", () => {
  it.each(["markdown"])(
    "switches a %s fence between source and rendered Markdown",
    async (language) => {
      setup();
      const source = "# Release notes\n\nThis is **ready**.";
      const text = [`\`\`\`${language}`, source, "```"].join("\n");
      const message = (isStreaming: boolean) => (
        <ChatMarkdown
          cwd="/tmp/project"
          text={text}
          isStreaming={isStreaming}
          previewMarkdownFences
        />
      );

      await using screen = await render(message(true));
      const showPreview = screen.getByRole("button", { name: "Show rendered markdown" });
      const heading = screen.getByRole("heading", { name: "Release notes" });
      await expect.element(showPreview).not.toBeInTheDocument();

      await screen.rerender(message(false));
      await expect.element(heading).not.toBeInTheDocument();
      await showPreview.click();
      await expect.element(heading).toBeVisible();
      expect(screen.container.querySelector("strong")?.textContent).toBe("ready");

      using write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
      await screen.getByRole("button", { name: "Copy code" }).click();
      expect(write).toHaveBeenCalledWith(source);

      await screen.getByRole("button", { name: "Show markdown source" }).click();
      await expect.element(heading).not.toBeInTheDocument();
      await expect.element(showPreview).toBeVisible();
    },
  );
});

describe("ChatMarkdown code block language", () => {
  it("labels a gitignore fence as gitignore while it highlights as ini", async () => {
    setup();
    await using screen = await render(
      <ChatMarkdown cwd="/tmp/project" text={"```gitignore\n# deps\nnode_modules/\n```"} />,
    );

    await expect.element(screen.getByText("gitignore", { exact: true })).toBeVisible();
    expect(screen.container.querySelector("[aria-label='Language: ini']")).toBeNull();
    expect(screen.container.querySelector("[data-language]")?.getAttribute("data-language")).toBe(
      "gitignore",
    );
    // Plain-text fallback paints every token one colour; ini colours the comment apart.
    await expect
      .poll(
        () =>
          new Set(
            Array.from(
              screen.container.querySelectorAll<HTMLElement>(".chat-markdown-shiki span[style]"),
              (span) => span.style.color,
            ).filter(Boolean),
          ).size,
      )
      .toBeGreaterThan(1);
  });
});

describe("ChatMarkdown raw HTML code block", () => {
  it("keeps the lines of a raw HTML code block split by <br>", async () => {
    setup();
    await using screen = await render(
      <ChatMarkdown cwd="/tmp/project" text={"<pre><code>npm install<br>npm test</code></pre>"} />,
    );

    await vi.waitFor(() =>
      expect(screen.container.querySelector(".chat-markdown-shiki")?.textContent).toBe(
        "npm install\nnpm test",
      ),
    );
    using write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
    await screen.getByRole("button", { name: "Copy code" }).click();
    expect(write).toHaveBeenCalledWith("npm install\nnpm test");
  });
});

describe("ChatMarkdown favicon privacy", () => {
  it("suppresses private link images while preserving public links across updates", async () => {
    setup();
    const markdown = (url: string) => <ChatMarkdown cwd="/tmp/project" text={`[Link](${url})`} />;
    await using screen = await render(markdown("https://example.com"));
    const { container, rerender } = screen;
    expect(container.querySelector("a")?.getAttribute("href")).toBe("https://example.com");
    for (const url of ["http://192.168.1.10:8080", "http://localhost:3000", "http://home.arpa"]) {
      await rerender(markdown(url));
      expect(container.querySelectorAll("img")).toHaveLength(0);
    }
    await rerender(markdown("https://example.com"));
    expect(container.querySelector("a")?.getAttribute("href")).toBe("https://example.com");
    await rerender(markdown("https://github.com/pingdotgg/t3code/pull/1"));
    expect(container.querySelectorAll("img")).toHaveLength(0);
    expect(container.querySelector("a svg")).not.toBeNull();
  });
  it("renders no image for an external link, only a local icon", async () => {
    setup();
    const markdown = (url: string) => <ChatMarkdown cwd="/tmp/project" text={`[Link](${url})`} />;
    await using screen = await render(markdown("https://example.com"));
    const { container, rerender } = screen;
    expect(container.querySelectorAll("img")).toHaveLength(0);
    expect(container.querySelector("a svg")).not.toBeNull();
    await rerender(markdown("https://github.com/pingdotgg/t3code/pull/1"));
    expect(container.querySelectorAll("img")).toHaveLength(0);
    expect(container.querySelector("a svg")).not.toBeNull();
  });
});

describe("ChatMarkdown details", () => {
  it("opens collapsed details by click, and by keyboard without losing focus", async () => {
    setup();
    await using screen = await render(
      <ChatMarkdown
        cwd="/tmp/project"
        text={
          "<details><summary>First</summary>\n\nHidden one\n\n</details>\n\n<details><summary>Second</summary>\n\nHidden two\n\n</details>"
        }
      />,
    );
    await userEvent.click(screen.getByRole("button", { name: "First" }));
    await expect.element(screen.getByText("Hidden one")).toBeVisible();
    await userEvent.tab();
    const second = screen.getByRole("button", { name: "Second" });
    await expect.element(second).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    await expect.element(screen.getByText("Hidden two")).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Second" })).toHaveFocus();
  });
});

describe("ChatMarkdown streaming", () => {
  it("runs only a complete single-line shell block after a click", async () => {
    setup();
    const onRunShellCommand = vi.fn();
    const message = (text: string, isStreaming = false) => (
      <ChatMarkdown
        cwd="/tmp/project"
        text={text}
        isStreaming={isStreaming}
        onRunShellCommand={onRunShellCommand}
      />
    );
    await using screen = await render(message("```bash\necho hello\n```", true));
    const { container, rerender } = screen;
    const runButtons = () => buttonsLabelled(container, "Run in terminal");
    expect(runButtons()).toHaveLength(0);

    await rerender(message("```bash\necho hello\n```"));
    await act(async () => runButtons()[0]!.click());
    expect(onRunShellCommand).toHaveBeenCalledExactlyOnceWith("echo hello");

    for (const text of [
      "~~~bash\necho tilde\n~~~",
      "> ```bash\n> echo quote\n> ```",
      "````bash\necho four\n````",
      "- Command\n\n  ```bash\n  echo list\n  ```",
      "```bash\r\necho crlf\r\n```\r",
    ]) {
      await rerender(message(text));
      expect(runButtons()).toHaveLength(1);
    }

    for (const text of [
      "```bash\necho one\necho two\n```",
      "```typescript\necho hello\n```",
      "```bash\n\n```",
      "```bash\necho hello\n\n```",
      "```bash\necho hello\\\n```",
      "```bash\necho safe \u202e#\n```",
      "```bash\necho incomplete",
      "~~~bash\necho incomplete",
      "````bash\necho incomplete\n```",
      '<pre><code class="language-bash">echo html</code></pre>',
    ]) {
      await rerender(message(text));
      expect(runButtons()).toHaveLength(0);
    }
  });

  it("edits the current task text and marker after reusing a renderer", async () => {
    setup();
    let editedText: string | undefined;
    let rerender: (next: ReactElement) => Promise<void> = async () => {};
    const message = (text: string): ReactElement => (
      <ChatMarkdown
        cwd="/tmp/project"
        text={text}
        onTaskListChange={({ markerOffset, checked }) => {
          editedText = setMarkdownTaskChecked(text, markerOffset, checked);
          void rerender(message(editedText));
        }}
      />
    );
    await using rendered = await render(message("- [ ] First\n- [ ] Second"));
    rerender = rendered.rerender;
    const { container } = rendered;
    const checkboxes = () => container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
    const original = checkboxes()[1]!;
    await rerender(message("- [ ] A longer first task\n- [ ] Second"));
    expect(checkboxes()[1]).toBe(original);

    await act(async () => original.click());
    expect(editedText).toBe("- [ ] A longer first task\n- [x] Second");
    await vi.waitFor(() => expect(checkboxes()[1]!.checked).toBe(true));
    await rerender(message("- [ ] A longer first task\n- [ ] Second"));
    expect(checkboxes()[1]).toBe(original);
    expect(checkboxes()[1]!.checked).toBe(false);
  });
});

describe("ChatMarkdown workspace file opens", () => {
  const threadRef = {
    environmentId: EnvironmentId.make("workspace"),
    threadId: ThreadId.make("thread"),
  };

  it("opens a path from markdown rendered in another checkout under that checkout", async () => {
    setup();
    const scratchThread = { ...threadRef, threadId: ThreadId.make("scratch-thread") };
    threadWorktrees.set(scratchThread.threadId, "/scratch/thread");
    filesystemMetadata.mockResolvedValue(AsyncResult.success({ entries: [{ kind: "file" }] }));
    using openFile = vi.spyOn(useRightPanelStore.getState(), "openFile");
    await using screen = await renderText("[State](packages/state/filesystem.ts)", {
      cwd: "/repo-a",
      threadRef: scratchThread,
    });
    // A text label is the link itself, with no file chip after it.
    expect([...screen.container.querySelectorAll("a")].map((a) => a.textContent)).toEqual([
      "State",
    ]);
    await act(async () => screen.container.querySelector("a")!.click());

    await vi.waitFor(() =>
      expect(openFile).toHaveBeenCalledExactlyOnceWith(
        scratchThread,
        "/repo-a/packages/state/filesystem.ts",
        undefined,
      ),
    );
  });

  // regression: #59716, a side chat's panel is its parent's, which reads relative paths elsewhere
  it("opens a side chat's own file under the side chat's folder in the parent's panel", async () => {
    setup();
    const parentThread = { ...threadRef, threadId: ThreadId.make("parent-thread") };
    const sideThread = { ...threadRef, threadId: ThreadId.make("side-thread") };
    threadWorktrees.set(parentThread.threadId, "/scratch/side");
    threadWorktrees.set(sideThread.threadId, "/scratch/side");
    using _hosted = { [Symbol.dispose]: hostRightPanel(sideThread, parentThread) };
    await using screen = await renderText(
      "[example](/scratch/side/example.txt:10)\n\n![shot](shot.png)",
      {
        cwd: "/scratch/side",
        threadRef: sideThread,
      },
    );
    // Move the parent after mounting so memoized media rows must resolve the host root on click.
    threadWorktrees.set(parentThread.threadId, "/repo-parent");
    using openFile = vi.spyOn(useRightPanelStore.getState(), "openFile");
    await act(async () => screen.container.querySelector("a")!.click());

    await vi.waitFor(() => expect(openFile).toHaveBeenCalledOnce());
    expect(openFile.mock.lastCall?.slice(1)).toEqual(["/scratch/side/example.txt", 10]);

    contextMenuChoice.value = "open-file";
    await act(async () =>
      screen.container
        .querySelector('[data-markdown-copy="![shot](shot.png)"]')!
        .dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })),
    );

    await vi.waitFor(() => expect(openFile).toHaveBeenCalledTimes(2));
    expect(openFile.mock.lastCall?.slice(1)).toEqual(["/scratch/side/shot.png"]);
  });

  // regression: a reply cites a file its delegate wrote with a leading `./`
  it("opens a ./ path from the agent's folders without searching for it", async () => {
    setup();
    filesystemMetadata.mockImplementation(async ({ input }: { input: { paths: string[] } }) =>
      AsyncResult.success({
        entries: input.paths.map((path) => (path.startsWith("/child/") ? { kind: "file" } : null)),
      }),
    );
    using openFile = vi.spyOn(useRightPanelStore.getState(), "openFile");
    await using screen = await renderText("`./src/newFile.ts:12` and `././src/newFile.ts`", {
      cwd: "/repo",
      threadRef,
      agentDirectories: () => ({ worked: [() => ["/child"]] }),
    });
    const opened = [];
    for (const link of screen.container.querySelectorAll("a")) {
      await act(async () => link.click());
      await vi.waitFor(() => expect(openFile).toHaveBeenCalledTimes(opened.length + 1));
      opened.push(openFile.mock.lastCall?.slice(1));
    }

    expect(opened).toEqual([
      ["/child/src/newFile.ts", 12],
      ["/child/src/newFile.ts", undefined],
    ]);
    expect(workspaceSearch).not.toHaveBeenCalled();
  });
  // regression: #63956 a Windows host finds a file under any case, in a folder `git -C` named too
  it("opens the workspace's file under another case before one where git -C ran", async () => {
    setup();
    filesystemMetadata.mockImplementation(async ({ input }: { input: { paths: string[] } }) =>
      AsyncResult.success({
        entries: input.paths.map((path) =>
          path.startsWith("C:\\other") ? { kind: "file" } : null,
        ),
      }),
    );
    workspaceSearch.mockResolvedValue(
      AsyncResult.success({ entries: [{ path: "packages/app/SRC/utils.ts", kind: "file" }] }),
    );
    using openFile = vi.spyOn(useRightPanelStore.getState(), "openFile");
    await using screen = await renderText("`src/utils.ts`", {
      cwd: "C:\\chat",
      threadRef,
      agentDirectories: () => ({ worked: [], git: () => ["C:\\other"] }),
    });
    await act(async () => screen.container.querySelector("a")!.click());

    await vi.waitFor(() => expect(openFile).toHaveBeenCalledOnce());
    expect(openFile.mock.lastCall?.slice(1)).toEqual(["packages/app/SRC/utils.ts", undefined]);
  });
});

describe("ChatMarkdown media previews", () => {
  it("previews a media link from the agent's working directory it names", async () => {
    setup();
    const threadRef = { environmentId: EnvironmentId.make("media"), threadId: ThreadId.make("t") };
    filesystemMetadata.mockImplementation(async ({ input }: { input: { paths: string[] } }) =>
      AsyncResult.success({
        entries: input.paths.map((path) => (path === "/agent/shot.png" ? { kind: "file" } : null)),
      }),
    );
    await using screen = await renderText("[Shot](shot.png)", {
      cwd: "/repo",
      threadRef,
      agentDirectories: () => ({ worked: [() => ["/agent"]] }),
    });
    contextMenuChoice.value = "preview-media";
    await act(async () =>
      screen.container
        .querySelector("a")!
        .dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })),
    );

    await vi.waitFor(() =>
      expect(workspaceSearch).toHaveBeenCalledWith({
        environmentId: threadRef.environmentId,
        input: { resource: expect.objectContaining({ path: "/agent/shot.png" }) },
      }),
    );
  });

  it("names a linked audio file by its decoded filename and plays the escaped URL", async () => {
    setup();
    // These URLs don't serve audio; a load error would swap each player for its failed chip.
    const stopLoadError = (event: Event) => event.stopPropagation();
    document.addEventListener("error", stopLoadError, true);
    onTestFinished(() => document.removeEventListener("error", stopLoadError, true));
    await using screen = await renderText(
      "![](https://example.com/My%20Song.mp3?v=1)\n\n![](https://example.com/bad%E0%A4%A.mp3)",
    );
    const load = screen.getByRole("button", { name: "Load audio from example.com" });
    await expect.element(load.first()).toBeVisible();
    expect(screen.container.querySelectorAll("audio")).toHaveLength(0);
    await userEvent.click(load.first());
    await userEvent.click(load);

    await vi.waitFor(() => {
      const audio = [...screen.container.querySelectorAll("audio")];
      expect(audio.map((element) => element.getAttribute("aria-label"))).toEqual([
        "My Song.mp3",
        "bad%E0%A4%A.mp3",
      ]);
      expect(audio[0]!.getAttribute("src")).toBe("https://example.com/My%20Song.mp3?v=1");
    });
  });
});

describe("ChatMarkdown model mentions", () => {
  it("renders a model mention in a table cell as a chip, as in a paragraph", async () => {
    setup();
    await using screen = await renderText(
      "Use model:codex/gpt-6.1 here.\n\n| Delegate | Score |\n| --- | --- |\n| model:codex/gpt-6.1 | 9.5/10 |",
      { environmentId: EnvironmentId.make("models") },
    );

    const paragraph = screen.container.querySelector("p")!;
    const cell = screen.container.querySelector("td")!;
    expect(buttonsLabelled(paragraph, "Model GPT-6.1. Show details")).toHaveLength(1);
    expect(buttonsLabelled(cell, "Model GPT-6.1. Show details")).toHaveLength(1);
    expect(cell.textContent).not.toContain("model:codex/gpt-6.1");
  });

  it("renders a model in curly quotes or before ’s as a chip and keeps the punctuation", async () => {
    setup();
    await using screen = await renderText(
      "Ask “model:codex/gpt-6.1” for model:codex/gpt-6.1’s view.",
      {
        environmentId: EnvironmentId.make("models"),
      },
    );

    const paragraph = screen.container.querySelector("p")!;
    await vi.waitFor(() =>
      expect(buttonsLabelled(paragraph, "Model GPT-6.1. Show details")).toHaveLength(2),
    );
    expect(paragraph.textContent).toMatch(/^Ask “.*” for .*’s view\.$/);
    expect(paragraph.textContent).not.toContain("model:");
  });

  it("reclassifies chips only when the skills change, not on every renderer update", async () => {
    setup();
    const text = "Plain words.\n\n- Use $design here.\n  - Nested item.";
    const noSkills: ReadonlyArray<{ name: string; displayName: string }> = [];
    const message = (skills = noSkills) => (
      <ChatMarkdown cwd="/tmp/project" text={text} skills={skills} onRunShellCommand={() => {}} />
    );
    await using screen = await render(message());
    const item = () => screen.container.querySelector("li")!;
    expect(item().textContent).toContain("$design");

    modelMentionScans.count = 0;
    await screen.rerender(message());
    expect(modelMentionScans.count).toBe(0);

    const skills = [{ name: "design", displayName: "Design" }];
    await screen.rerender(message(skills));
    expect(item().textContent).not.toContain("$design");
    expect(item().textContent).toContain("Design");
    await screen.rerender(message());
    expect(item().textContent).toContain("$design");
  });
});

describe("ChatMarkdown inline code selection", () => {
  it("selects the whole line on triple-click beside a favicon link or a file chip", async () => {
    setup();
    await using screen = await renderText(
      "Before [docs](https://example.com/docs) after words\n\nBefore [App.tsx](/tmp/project/src/App.tsx) after words",
    );
    const tripleClickWord = async (paragraph: HTMLElement, word: string) => {
      const text = [...paragraph.childNodes].find((node) => node.textContent?.includes(word))!;
      const range = document.createRange();
      range.setStart(text, text.textContent!.indexOf(word));
      range.setEnd(text, text.textContent!.indexOf(word) + word.length);
      const wordBox = range.getBoundingClientRect();
      const paragraphBox = paragraph.getBoundingClientRect();
      window.getSelection()?.removeAllRanges();
      await userEvent.tripleClick(paragraph, {
        position: {
          x: wordBox.left - paragraphBox.left + wordBox.width / 2,
          y: wordBox.top - paragraphBox.top + wordBox.height / 2,
        },
      });
      return window.getSelection()?.toString().trim();
    };

    const paragraphs = screen.container.querySelectorAll("p");
    expect(paragraphs).toHaveLength(2);
    const selections = [];
    const lines = [];
    for (const paragraph of paragraphs) {
      lines.push(paragraph.textContent?.trim(), paragraph.textContent?.trim());
      selections.push(
        await tripleClickWord(paragraph, "Before"),
        await tripleClickWord(paragraph, "after"),
      );
    }
    expect(selections).toEqual(lines);
  });

  it("selects the whole line on triple-click beside a desktop-draggable inline-code file chip", async () => {
    setup();
    // Desktop on macOS and Windows makes local file chips draggable for native file drags.
    nativeFileDrag.enabled = true;
    filesystemMetadata.mockResolvedValue(AsyncResult.success({ entries: [{ kind: "file" }] }));
    await using screen = await renderText(
      "The template (`config/app.yaml.example`) and two docs still say 5 fps.",
      {
        threadRef: {
          environmentId: EnvironmentId.make("workspace"),
          threadId: ThreadId.make("thread"),
        },
      },
    );
    await vi.waitFor(() =>
      expect(
        screen.container.querySelector("a.chat-markdown-file-link")?.getAttribute("draggable"),
      ).toBe("true"),
    );
    const paragraph = screen.container.querySelector("p")!;
    const text = [...paragraph.childNodes].find((node) =>
      node.textContent?.includes("and two docs"),
    )!;
    const range = document.createRange();
    range.setStart(text, text.textContent!.indexOf("and"));
    range.setEnd(text, text.textContent!.indexOf("and") + 3);
    const wordBox = range.getBoundingClientRect();
    const paragraphBox = paragraph.getBoundingClientRect();
    await userEvent.tripleClick(paragraph, {
      position: {
        x: wordBox.left - paragraphBox.left + wordBox.width / 2,
        y: wordBox.top - paragraphBox.top + wordBox.height / 2,
      },
    });
    expect(window.getSelection()?.toString().trim()).toBe(paragraph.textContent?.trim());
  });
});

describe("ChatMarkdown copy", () => {
  it("round-trips footnote references and rich definitions", async () => {
    setup();
    const source = [
      "# Title[^a]",
      "",
      "1. [More](https://example.com/)[^a]",
      "",
      "| Item |",
      "| --- |",
      "| Cell[^my-note] |",
      "",
      "[^a]: First paragraph.",
      "",
      "    Second paragraph.",
      "",
      "    - List item.",
      "",
      "    > Quote.",
      "",
      "    ```text",
      "    sample()",
      "    ```",
      "",
      "[^my-note]: Other note.",
    ].join("\n");
    await using screen = await renderText(source);
    const footnotes = screen.container.querySelector("section[data-footnotes]")!;
    await vi.waitFor(() =>
      expect(footnotes.querySelector("pre:not([aria-hidden])")?.textContent).toContain("sample()"),
    );
    const range = document.createRange();
    range.selectNodeContents(screen.container);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    const copied = chatMarkdownClipboardPayload(selection)?.text;
    expect(copied).toBe(source.replaceAll("[^a]", "[^1]").replaceAll("[^my-note]", "[^2]"));
    await using pasted = await renderText(copied!);
    await vi.waitFor(() =>
      expect(
        pasted.container.querySelector("section pre:not([aria-hidden])")?.textContent,
      ).toContain("sample()"),
    );
    expect(pasted.container.querySelector("section[data-footnotes]")?.textContent).toBe(
      footnotes.textContent,
    );
  });

  it.each([
    ["<ul><li>Parent<ul><li>Child</li></ul></li></ul>", "- Parent\n  - Child"],
    ["<ul><li>Intro<p>Details</p></li></ul>", "- Intro\n\n  Details"],
    ["<ul><li>Note<blockquote>Quoted</blockquote></li></ul>", "- Note\n  > Quoted"],
    ["<ul><li>Intro<h3>Title</h3></li></ul>", "- Intro\n  ### Title"],
  ])("copies compact raw HTML %s with each block on its own line", async (source, copy) => {
    setup();
    // Raw HTML as a Markdown file preview renders it: compact tags with no line breaks.
    await using screen = await renderText(source);
    expect(screen.container.querySelector("li li, li p, li blockquote, li h3")).not.toBeNull();
    const range = document.createRange();
    range.selectNodeContents(screen.container);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    expect(chatMarkdownClipboardPayload(selection)?.text).toBe(copy);
  });

  it("copies a compact raw HTML definition list with each term and definition on its own line", async () => {
    setup();
    await using screen = await renderText(
      "<dl><dt>Term</dt><dd>Meaning</dd><dt>Other</dt><dd>Second</dd></dl>",
    );
    expect(screen.container.querySelector("dl dt + dd")).not.toBeNull();
    const range = document.createRange();
    range.selectNodeContents(screen.container);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    expect(chatMarkdownClipboardPayload(selection)?.text).toBe(
      "Term\n\nMeaning\n\nOther\n\nSecond",
    );
  });

  it.each([
    ["<blockquote>Lead<ul><li>Item</li></ul></blockquote>", "> Lead\n>\n> - Item"],
    ["<blockquote>Lead<p>Details</p></blockquote>", "> Lead\n>\n> Details"],
    ["<blockquote>Lead<h3>Title</h3></blockquote>", "> Lead\n>\n> ### Title"],
  ])("copies compact raw HTML quote %s with each block on its own line", async (source, copy) => {
    setup();
    await using screen = await renderText(source);
    expect(
      screen.container.querySelector("blockquote ul, blockquote p, blockquote h3"),
    ).not.toBeNull();
    const range = document.createRange();
    range.selectNodeContents(screen.container);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    expect(chatMarkdownClipboardPayload(selection)?.text).toBe(copy);
  });

  it.each([
    [
      "<ul><li>Sizes<table><tr><th>Name</th></tr><tr><td>a</td></tr></table></li></ul>",
      "- Sizes\n  | Name |\n  | --- |\n  | a |",
    ],
    [
      "<blockquote>Sizes<table><tr><th>Name</th></tr><tr><td>a</td></tr></table></blockquote>",
      "> Sizes\n>\n> | Name |\n> | --- |\n> | a |",
    ],
    [
      '<ul><li>Run<pre><code class="language-ts">const x = 1;</code></pre></li></ul>',
      "- Run\n  const x = 1;",
    ],
  ])(
    "copies a wrapped table or code block after text in compact raw HTML %s on its own line",
    async (source, copy) => {
      setup();
      // Chat tables and highlighted code render inside wrappers, not as a bare table or pre.
      await using screen = await renderText(source);
      expect(
        screen.container.querySelector(".chat-markdown-table-container table, [data-language]"),
      ).not.toBeNull();
      const range = document.createRange();
      range.selectNodeContents(screen.container);
      const selection = window.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
      // Highlighted code fills in after the first paint.
      await vi.waitFor(() => expect(chatMarkdownClipboardPayload(selection)?.text).toBe(copy));
    },
  );

  it.each([
    ["<ul><li>Intro<div>Block</div></li></ul>", "- Intro\n  Block"],
    ["<blockquote>Intro<div>Block</div></blockquote>", "> Intro\n>\n> Block"],
    ["<div>Intro<section>Block</section></div>", "Intro\n\nBlock"],
  ])("copies a compact raw HTML block after text in %s on its own line", async (source, copy) => {
    setup();
    await using screen = await renderText(source);
    expect(screen.container.textContent).toContain("IntroBlock");
    const range = document.createRange();
    range.selectNodeContents(screen.container);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    expect(chatMarkdownClipboardPayload(selection)?.text).toBe(copy);
  });

  it.each([
    [
      "> first quoted line\n>\n> second quoted line",
      "first",
      "second quoted line",
      "> first quoted line\n>\n> second quoted line",
    ],
    [
      "> - quoted item a\n> - quoted item b",
      "item a",
      "quoted item b",
      "> - item a\n> - quoted item b",
    ],
    [
      "> outer\n>\n> > inner one\n> >\n> > inner two",
      "inner one",
      "inner two",
      "> > inner one\n> >\n> > inner two",
    ],
    ["> first quoted line\n>\n> second quoted line", "quoted", "quoted", "quoted"],
    ["> [!NOTE]\n> - item a\n> - item b", "item a", "item b", "> [!NOTE]\n> - item a\n> - item b"],
    [
      "> [!NOTE]\n> first para\n>\n> second para",
      "first",
      "second para",
      "> [!NOTE]\n> first para\n>\n> second para",
    ],
    [
      "> [!TIP]\n> > inner one\n> >\n> > inner two",
      "inner one",
      "two",
      "> [!TIP]\n> > inner one\n> >\n> > inner two",
    ],
    ["> - outer\n>   - child a\n>   - child b", "child a", "child b", "> - child a\n> - child b"],
    [
      "> | k | v |\n> | - | - |\n> | r1a | r1b |\n> | r2a | r2b |",
      "r1a",
      "r2b",
      "> | r1a | r1b |\n> | --- | --- |\n> | r2a | r2b |",
    ],
    [
      "> [!NOTE]\n> | k | v |\n> | - | - |\n> | r1a | r1b |\n> | r2a | r2b |",
      "r1a",
      "r2b",
      "> [!NOTE]\n> | r1a | r1b |\n> | --- | --- |\n> | r2a | r2b |",
    ],
    [
      "> - item\n>\n>   | k | v |\n>   | - | - |\n>   | r1a | r1b |\n>   | r2a | r2b |",
      "r1a",
      "r2b",
      "> | r1a | r1b |\n> | --- | --- |\n> | r2a | r2b |",
    ],
    ["> | k | v |\n> | - | - |\n> | **bold** tail | x |", "bold", "tail", "**bold** tail"],
    [
      "> 1. outer\n>    1. child a\n>    2. child b\n>    3. child c",
      "child b",
      "child c",
      "> 2. child b\n> 3. child c",
    ],
    [
      "> - outer\n>   - child a\n>   - child b",
      "outer",
      "child b",
      "> outer\n> - child a\n> - child b",
    ],
  ])("keeps the quote when copying %j from %j to %j", async (source, from, to, copy) => {
    setup();
    await using screen = await renderText(source);
    const walker = document.createTreeWalker(screen.container, NodeFilter.SHOW_TEXT);
    const texts: Text[] = [];
    while (walker.nextNode()) texts.push(walker.currentNode as Text);
    const start = texts.find((text) => text.data.includes(from))!;
    const end = texts.find((text) => text.data.includes(to))!;
    const range = document.createRange();
    range.setStart(start, start.data.indexOf(from));
    range.setEnd(end, end.data.indexOf(to) + to.length);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    const payload = chatMarkdownClipboardPayload(selection);
    expect(payload?.text).toBe(copy);
    const html = new DOMParser().parseFromString(payload?.html ?? "", "text/html");
    expect(html.querySelectorAll("li:not(ul > li, ol > li)")).toHaveLength(0);
  });

  it("copies matching footnote labels from separate rendered file chunks", async () => {
    setup();
    const text = `Claim[^1].\n\n${"Words. ".repeat(1300)}\n\nAgain[^note].\n\n[^1]: First.\n[^note]: Second.`;
    const pieces = markdownPieces(text, false);
    expect(pieces.length).toBeGreaterThan(1);
    await using screen = await render(
      <div className="flex h-[600px] flex-col">
        <ChunkedMarkdown
          text={text}
          pieces={pieces}
          cwd="/tmp/project"
          relativePath="notes.md"
          threadRef={{ environmentId: EnvironmentId.make("test"), threadId: ThreadId.make("test") }}
          workspaceMutationId={null}
        />
      </div>,
    );
    const root = screen.container;
    const ref = 'a[data-footnote-ref][href="#user-content-fn-2"]';
    await vi.waitFor(() => expect(root.querySelector(ref)?.textContent).toBe("2"));
    const anchor = root.querySelector(ref)!;
    const note = root.querySelector(
      'section[data-footnotes] li[id="user-content-user-content-fn-2"]',
    )!;
    expect(copiedMarkdown(anchor.closest("p")!.parentElement!)).toBe("Again[^2].");

    const range = document.createRange();
    const selection = window.getSelection()!;
    range.selectNodeContents(anchor.firstChild!);
    selection.removeAllRanges();
    selection.addRange(range);
    const clipboardData = new DataTransfer();
    anchor.dispatchEvent(new ClipboardEvent("copy", { bubbles: true, clipboardData }));
    expect(clipboardData.getData("text/plain")).toBe("[^2]");

    range.selectNode(note);
    selection.removeAllRanges();
    selection.addRange(range);
    const payload = chatMarkdownClipboardPayload(selection)!;
    expect(payload.text).toBe("[^2]: Second.");
    const pasted = new DOMParser().parseFromString(payload.html, "text/html").body;
    expect(pasted.textContent?.trim()).toBe("Second.");
  });

  it("copies part of inline code without prose escapes", async () => {
    setup();
    await using screen = await renderText("Read `items[0]*_x` and a*b*c.");
    const code = screen.container.querySelector("p code")!.firstChild!;
    const range = document.createRange();
    range.setStart(code, 0);
    range.setEnd(code, "items[0]*_".length);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    expect(chatMarkdownClipboardPayload(selection)?.text).toBe("items[0]*_");
  });

  it("copies an image's literal character references as text", async () => {
    setup();
    await using screen = await renderText(
      'See ![Q&amp;amp;A](missing.png "Use &amp;copy; here") now.',
    );
    const paragraph = screen.container.querySelector("p")!;
    const range = document.createRange();
    range.selectNodeContents(paragraph);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    const text = chatMarkdownClipboardPayload(selection)?.text;
    expect(text).toBe('See ![Q\\&amp;A](missing.png "Use \\&copy; here") now.');
    // Pasted back, the image reads as it did.
    await using pasted = await renderText(text!);
    expect(pasted.container.querySelector("p")!.textContent).toBe(paragraph.textContent);
  });

  const PIXEL =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

  function copiedMarkdown(container: HTMLElement): string | undefined {
    const paragraph = container.querySelector("p")!;
    const range = document.createRange();
    range.selectNodeContents(paragraph);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    return chatMarkdownClipboardPayload(selection)?.text;
  }

  const imageSourceCases: ReadonlyArray<{
    readonly label: string;
    readonly markdown: string;
    readonly copy: string;
    readonly pastedCopy?: string;
    readonly target?: string;
    readonly theme?: "dark";
  }> = [
    {
      label: "a literal character reference in a file name",
      markdown: "See ![Shot](Q&amp;amp;A.png) now.",
      copy: "![Shot](Q&amp;amp;A.png)",
      target: "/tmp/project/Q&amp;A.png",
    },
    {
      label: "an ordinary query ampersand in a URL",
      markdown: "See ![Shot](https://example.com/a.png?a=1&b=2) now.",
      copy: "![Shot](https://example.com/a.png?a=1&b=2)",
    },
    {
      label: "a drive path with a space and parentheses",
      markdown: String.raw`See ![Shot](<C:\My (Shots)\a.png>) now.`,
      copy: String.raw`![Shot](<C:\My%20(Shots)\a.png>)`,
      target: "C:/My (Shots)/a.png",
    },
    {
      label: "a non-drive backslash in a theme image",
      theme: "dark",
      markdown: String.raw`See <picture><source media="(prefers-color-scheme: dark)" srcset="dir\.t3\shot.png"><img src="fallback.png" alt="Shot"></picture> now.`,
      copy: String.raw`![Shot](dir\\.t3\\shot.png)`,
      pastedCopy: "![Shot](dir%5C.t3%5Cshot.png)",
      target: String.raw`/tmp/project/dir\.t3\shot.png`,
    },
  ];

  it.each(imageSourceCases)(
    "copies $label so the pasted image keeps its source",
    async ({ markdown, copy, pastedCopy = copy, target, theme }) => {
      setup();
      if (theme !== undefined) appearance.value = theme;
      const hostImageUrl = vi.fn((_path: string) => PIXEL);
      const renderImageMessage = (text: string) =>
        render(
          <HostImageUrlContext value={hostImageUrl}>
            <ChatMarkdown cwd="/tmp/project" text={text} />
          </HostImageUrlContext>,
        );
      const copyAttribute = (container: HTMLElement) =>
        container.querySelector("[data-markdown-copy]")?.getAttribute("data-markdown-copy");

      await using screen = await renderImageMessage(markdown);
      expect(copyAttribute(screen.container)).toBe(copy);
      expect(copiedMarkdown(screen.container)).toBe(`See ${copy} now.`);

      // Pasted back, the image still points at the same file.
      await using pasted = await renderImageMessage(`See ${copy} now.`);
      expect(copyAttribute(pasted.container)).toBe(pastedCopy);
      expect(copiedMarkdown(pasted.container)).toBe(`See ${pastedCopy} now.`);
      expect(new Set(hostImageUrl.mock.calls.map(([path]) => path))).toEqual(
        target === undefined ? new Set() : new Set([target]),
      );
    },
  );

  it.each([
    "See ![a\\*b\\*c](missing.png) now.",
    "See ![the \\`config\\` file](missing.png) now.",
    "See ![x \\~\\~old\\~\\~ y](missing.png) now.",
    "See ![\\_draft\\_ shot](missing.png) now.",
    String.raw`See ![C:\Users\alice\shot_1.png](missing.png) now.`,
    "See ![\\<https://example.com\\> and \\<dev@example.com\\>](missing.png) now.",
    'See <img src="missing.png" alt="&amp;#10; one&#10;&#10;# two"> now.',
    'See <img src="missing.png" alt="Shot" title="one&#13;&#10;&#13;&#10;two"> now.',
    'See ![Shot](<> "my caption") now.',
    "See ![costs \\$a\\$ or \\$b\\$](missing.png) now.",
  ])("copies an image's literal Markdown as text: %s", async (source) => {
    setup();
    settingsOverrides.mathRenderingEnabled = true;
    await using screen = await renderText(source);
    const paragraph = screen.container.querySelector("p")!;
    const range = document.createRange();
    range.selectNodeContents(paragraph);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    const text = chatMarkdownClipboardPayload(selection)?.text;
    // Pasted back, the image reads as it did.
    await using pasted = await renderText(text!);
    expect(pasted.container.querySelector("p")!.textContent).toBe(paragraph.textContent);
  });

  it.each([
    {
      source: "10. First\n11. Second\n12. Third\n\nAfter.",
      from: "Second",
      text: "11. Second\n12. Third\n\nAfter.",
    },
    {
      source: "1. A\n2. B\n7. C\n8. D\n\nAfter.",
      from: "D",
      userMessage: true,
      text: "8. D\n\nAfter.",
    },
    {
      source: "1. Outer\n2. Next\n   1. Inner\n   2. Deeper\n\nAfter.",
      from: "Deeper",
      text: "2. 2. Deeper\n\nAfter.",
    },
    {
      source: "1. Install\n2. Configure\n3. Deploy",
      from: "Configure",
      to: "Deploy",
      text: "2. Configure\n3. Deploy",
    },
    {
      source: "1. A\n2. B\n7. C\n8. D",
      from: "B",
      to: "C",
      userMessage: true,
      text: "2. B\n7. C",
    },
    {
      source: "- Install\n- Configure\n- Deploy",
      from: "Configure",
      to: "Deploy",
      text: "- Configure\n- Deploy",
    },
  ])(
    "copies $text with the markers its list shows",
    async ({ source, from, to, userMessage, text }) => {
      setup();
      await using screen = await renderText(
        source,
        userMessage ? { extensions: USER_MESSAGE } : {},
      );
      const itemText = (shown: string) =>
        [...screen.container.querySelectorAll("li")]
          .flatMap((item) => [...item.childNodes])
          .find((node) => node.nodeType === Node.TEXT_NODE && node.textContent === shown)!;
      const end = to
        ? itemText(to)
        : [...screen.container.querySelectorAll("p")].at(-1)!.firstChild!;
      const range = document.createRange();
      range.setStart(itemText(from), 0);
      range.setEnd(end, end.textContent!.length);
      const selection = window.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
      const payload = chatMarkdownClipboardPayload(selection);
      expect(payload?.text).toBe(text);
      // Rich paste reads back as the same list.
      expect(
        serializeRenderedMarkdownFragment(
          new DOMParser().parseFromString(payload!.html, "text/html").body,
        ),
      ).toBe(text);
    },
  );

  it.each([
    {
      label: "the full table",
      from: "Name",
      to: "20",
      text: "| Name | Role | Score |\n| :--- | :---: | ---: |\n| Alice | Engineer | 10 |\n| Bob | Designer | 20 |",
      cells: 9,
    },
    {
      label: "cells in one row",
      from: "Alice",
      to: "Engineer",
      text: "| Alice | Engineer |\n| :--- | :---: |",
      cells: 2,
    },
    {
      label: "a row whose selection stops at the start of the next row",
      from: "Name",
      to: "Alice",
      skipTo: true,
      text: "| Name | Role | Score |\n| :--- | :---: | ---: |",
      cells: 3,
    },
    {
      label: "one cell whose selection stops at the start of the next cell, as plain text",
      from: "Alice",
      to: "Engineer",
      skipTo: true,
      text: "Alice",
      cells: 0,
    },
    {
      label: "an empty cell the selection ends in",
      source: "| Item | Note |\n| --- | --- |\n| Alpha |  |",
      from: "Item",
      to: "",
      text: "| Item | Note |\n| --- | --- |\n| Alpha |  |",
      cells: 4,
    },
    {
      label: "cells from a middle column into the next row",
      from: "Engineer",
      to: "20",
      text: "|  | Engineer | 10 |\n| :--- | :---: | ---: |\n| Bob | Designer | 20 |",
      cells: 6,
    },
    {
      label: "cells from a middle column into the paragraph after the table",
      source:
        "| Key | Pair | Note |\n| --- | --- | --- |\n| A1 | B1 | C1 |\n| A2 | B2 | C2 |\n\nAfter",
      from: "B1",
      to: "After",
      text: "|  | B1 | C1 |\n| --- | --- | --- |\n| A2 | B2 | C2 |\n\nAfter",
      cells: 6,
    },
    {
      label: "cells from a nested table's second cell into the next outer row",
      source:
        "<table><tr><td><table><tr><td>I1</td><td>I2</td></tr></table></td><td>O1</td></tr><tr><td>O2</td><td>O3</td></tr></table>",
      from: "I2",
      to: "O3",
      text: "| \\| I2 \\| \\| --- \\| | O1 |\n| --- | --- |\n| O2 | O3 |",
      cells: 5,
    },
  ])(
    "copies $label from a rendered table",
    async ({
      source = "| Name | Role | Score |\n| :--- | :---: | ---: |\n| Alice | Engineer | 10 |\n| Bob | Designer | 20 |",
      from,
      to,
      skipTo,
      text,
      cells,
    }) => {
      setup();
      await using screen = await renderText(source);
      const cellNode = (shown: string) => {
        const cell = [...screen.container.querySelectorAll("th, td, p")].find(
          (cell) => cell.textContent === shown,
        )!;
        return cell.firstChild ?? cell;
      };
      const end = cellNode(to);
      const range = document.createRange();
      range.setStart(cellNode(from), 0);
      range.setEnd(end, skipTo ? 0 : end.textContent!.length);
      const selection = window.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);

      const payload = chatMarkdownClipboardPayload(selection);
      expect(payload?.text).toBe(text);
      const pasted = new DOMParser().parseFromString(payload!.html, "text/html");
      expect(serializeRenderedMarkdownFragment(pasted.body)).toBe(text);
      expect(pasted.querySelectorAll("table th, table td")).toHaveLength(cells);
    },
  );

  it("keeps a checkbox cell the selection ends at", async () => {
    setup();
    await using screen = await renderText(
      '| Task | Done |\n| --- | --- |\n| Alpha | <input type="checkbox"> |\n| Beta | <input type="checkbox" checked> |',
    );
    const cells = screen.container.querySelectorAll("th, td");
    const end = cells[3]!;
    const range = document.createRange();
    range.setStart(cells[0]!, 0);
    range.setEnd(end, end.childNodes.length);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);

    expect(chatMarkdownClipboardPayload(selection)?.text).toBe(
      "| Task | Done |\n| --- | --- |\n| Alpha | [ ] |",
    );
  });

  it("copies a checkbox cell selected by itself as its marker", async () => {
    setup();
    await using screen = await renderText(
      '| Task | Done |\n| --- | --- |\n| Alpha | <input type="checkbox"> |\n| Beta | <input type="checkbox" checked> |',
    );
    const cells = screen.container.querySelectorAll("td");
    const copied = (cell: Element) => {
      const range = document.createRange();
      range.selectNodeContents(cell);
      const selection = window.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
      return chatMarkdownClipboardPayload(selection)?.text;
    };

    expect([copied(cells[1]!), copied(cells[3]!)]).toEqual(["[ ]", "[x]"]);
  });
});

describe("ChatMarkdown editor deep links", () => {
  const hrefs = (container: HTMLElement) =>
    [...container.querySelectorAll("a")].map((link) => link.getAttribute("href"));

  it("keeps local editor file links", async () => {
    setup();
    await using screen = await renderText(
      "[file.md line 3](cursor://file/Users/me/repo/file.md:3) and [same](vscode://file/Users/me/repo/file.md:3:7)",
    );
    expect(hrefs(screen.container)).toEqual([
      "cursor://file/Users/me/repo/file.md:3",
      "vscode://file/Users/me/repo/file.md:3:7",
    ]);
  });

  it("still drops other editor links and unknown schemes", async () => {
    setup();
    await using screen = await renderText(
      "[prompt](cursor://anysphere.cursor-deeplink/prompt?text=hi) [user](cursor://me@file/Users/me/file.md) [unknown](foo://file/Users/me/file.md)",
    );
    expect(screen.container.innerHTML).not.toContain("://");
    expect(hrefs(screen.container).filter(Boolean)).toEqual([]);
  });
});

describe("ChatMarkdown Windows file links", () => {
  const environmentId = EnvironmentId.make("env-windows");
  const renderWindows = (text: string, parseRawHtml: boolean) =>
    renderText(text, {
      cwd: "C:/Users/shawn/project",
      environmentId,
      lineBreaks: !parseRawHtml,
      parseRawHtml,
    });
  const fileHrefs = (container: HTMLElement) =>
    [...container.querySelectorAll(".chat-markdown-file-link")].map((chip) =>
      chip.getAttribute("href"),
    );

  it("still rejects unsafe schemes", async () => {
    setup();
    for (const parseRawHtml of [true, false]) {
      await using screen = await renderWindows(
        "[unsafe](javascript:alert(1)) and [unknown](d:alert(1))",
        parseRawHtml,
      );
      const { container } = screen;
      expect(container.innerHTML).not.toContain("javascript:");
      expect(container.innerHTML).not.toContain("d:alert");
      expect(fileHrefs(container)).toEqual([]);
    }
  });
});

describe("ChatMarkdown inline code paths of another OS", () => {
  const windowsPath = String.raw`C:\Users\alice\Downloads\report.pdf`;
  const posixPath = "/home/alice/notes/plan.md";

  it.each([
    // A Linux host cannot reach `C:\…`; the reply names a file on another machine.
    { host: "host-linux", chips: [posixPath] },
    // Windows reads root paths on its current drive.
    { host: "host-windows", chips: [windowsPath, posixPath] },
    // Older servers do not say, so their chips stay.
    { host: "host-older", chips: [windowsPath, posixPath] },
  ])("links on $host: $chips", async ({ host, chips }) => {
    setup();
    await using screen = await renderText(`See \`${windowsPath}\` and \`${posixPath}\`.`, {
      cwd: host === "host-windows" ? "C:/Users/alice/project" : "/home/alice/project",
      environmentId: EnvironmentId.make(host),
    });
    const { container } = screen;
    await vi.waitFor(() =>
      expect(
        [...container.querySelectorAll(".chat-markdown-file-link")].map((chip) =>
          chip.getAttribute("href"),
        ),
      ).toEqual(chips),
    );
    // An unlinked path still reads as code.
    if (!chips.includes(windowsPath)) {
      expect(container.querySelector("code")?.textContent).toBe(windowsPath);
    }
  });

  // Prose drive paths link as a Markdown link to them does, through a file URL.
  const windowsUrlPath = windowsPath.replaceAll("\\", "/");

  it.each([
    { host: "host-linux", chips: [posixPath] },
    { host: "host-windows", chips: [windowsUrlPath, posixPath] },
    { host: "host-older", chips: [windowsUrlPath, posixPath] },
  ])("links prose paths on $host: $chips", async ({ host, chips }) => {
    setup();
    await using screen = await renderText(`See ${windowsPath} and ${posixPath}.`, {
      cwd: host === "host-windows" ? "C:/Users/alice/project" : "/home/alice/project",
      environmentId: EnvironmentId.make(host),
    });
    const { container } = screen;
    await vi.waitFor(() =>
      expect(
        [...container.querySelectorAll(".chat-markdown-file-link")].map((chip) =>
          chip.getAttribute("href"),
        ),
      ).toEqual(chips),
    );
    // An unlinked path still reads as written.
    if (!chips.includes(windowsUrlPath)) {
      expect(container.textContent).toContain(`See ${windowsPath} and`);
    }
  });

  it.each([
    // Unlinked `C:\…` code does not make a chip with the same name show its folder.
    { host: "host-linux", labels: ["app.ts"] },
    { host: "host-windows", labels: ["app.ts · ci/src", "app.ts · project/src"] },
    { host: "host-older", labels: ["app.ts · ci/src", "app.ts · project/src"] },
  ])("names chips on $host: $labels", async ({ host, labels }) => {
    setup();
    await using screen = await renderText("See `C:\\ci\\src\\app.ts` and `src/app.ts`.", {
      cwd: host === "host-windows" ? "C:/Users/alice/project" : "/home/alice/project",
      environmentId: EnvironmentId.make(host),
    });
    await vi.waitFor(() =>
      expect(
        [...screen.container.querySelectorAll(".chat-markdown-file-link")].map(
          (chip) => chip.textContent,
        ),
      ).toEqual(labels),
    );
  });
});

describe("ChatMarkdown copy of file link labels", () => {
  it.each([
    "file:///C:/work/[id]/page.tsx",
    String.raw`file:///C:\work\app\page.tsx`,
    "file:///home/me/[id]/page.tsx",
  ])("copies the label as shown: %s", async (url) => {
    setup();
    await using screen = await renderText(`See <${url}> here`, {
      className: "user-message-markdown",
      lineBreaks: true,
      parseRawHtml: false,
      extensions: { userMessage: true, leadingWhitespace: true },
    });
    const copy = screen.container
      .querySelector("[data-markdown-copy]")
      ?.getAttribute("data-markdown-copy");
    const link = markdownTree(copy ?? "", { singleTilde: false }).children[0];
    const label = (node: unknown): string => {
      const n = node as { value?: string; children?: unknown[] };
      return n.value ?? (n.children ?? []).map(label).join("");
    };
    expect(label(link)).toBe(url);
  });

  it("copies a destination with an unmatched parenthesis that parses back to the file", async () => {
    setup();
    const url = "file:///home/me/a(b/page.tsx";
    await using screen = await renderText(`See <${url}> here`, {
      className: "user-message-markdown",
      lineBreaks: true,
      parseRawHtml: false,
      extensions: { userMessage: true, leadingWhitespace: true },
    });
    const copy = screen.container
      .querySelector("[data-markdown-copy]")
      ?.getAttribute("data-markdown-copy");
    type Node = { tagName?: string; properties?: { href?: unknown }; children?: Node[] };
    const hrefs = (node: Node): unknown[] =>
      node.tagName === "a" ? [node.properties?.href] : (node.children ?? []).flatMap(hrefs);
    expect(hrefs(markdownTree(copy ?? "", { singleTilde: false }) as Node)).toEqual([
      "/home/me/a(b/page.tsx",
    ]);
  });
});

describe("ChatMarkdown copy of line breaks", () => {
  it.each([{ text: "first line\nsecond line", user: true }])(
    "copies each line break once: $text",
    async ({ text, user }) => {
      setup();
      await using screen = await renderText(
        text,
        user
          ? {
              className: "user-message-markdown",
              lineBreaks: true,
              parseRawHtml: false,
              extensions: { userMessage: true, leadingWhitespace: true },
            }
          : undefined,
      );
      const range = document.createRange();
      range.selectNodeContents(screen.container);
      const selection = window.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);

      expect(chatMarkdownClipboardPayload(selection)?.text).toBe("first line\nsecond line");
    },
  );
});

it("reads a list item's word from its text, not from a formula's TeX beside it", async () => {
  settingsOverrides.mathRenderingEnabled = true;
  const markdown = "- alpha $x$ x";
  await using _screen = await render(
    <div ref={readAloudHighlightRoot("reply")}>
      <ChatMarkdown cwd={undefined} text={markdown} speechOffsets />
    </div>,
  );
  const item = document.querySelector("li")!;
  const last = [...item.childNodes].findLast(
    (node) => node instanceof Text && node.data.includes("x"),
  );
  expect(last && readAloudSourceAt("reply", markdown, last, (last as Text).data.indexOf("x"))).toBe(
    markdown.lastIndexOf("x"),
  );
});

describe("ChatMarkdown remote media", () => {
  // The approval set lives for the whole module, so every case uses a URL no other case does.
  const pixel =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
  // A real, loadable image on the test server, so a clicked Load settles instead of failing.
  const localImage = (name: string) => `${location.origin}/favicon-16x16.png?${name}`;

  function remoteMediaSources(container: HTMLElement) {
    return [...container.querySelectorAll("img, video, audio, source")]
      .flatMap((element) => [element.getAttribute("src"), element.getAttribute("srcset")])
      .filter((value): value is string => value !== null && /^(?:https?:)?\/\//i.test(value));
  }

  it("holds a remote image behind a placeholder naming its host", async () => {
    setup();
    await using screen = await renderText("![shot](https://img.example.test/a.png)");
    expect(remoteMediaSources(screen.container)).toEqual([]);
    expect(screen.container.querySelector("img")).toBeNull();
    expect(screen.container.textContent).toContain("Image from img.example.test");
    await expect
      .element(screen.getByRole("button", { name: "Load image from img.example.test" }))
      .toBeVisible();
  });

  it("keeps the host's port in the placeholder", async () => {
    setup();
    await using screen = await renderText("![](https://port.example.test:8443/a.png)");
    expect(screen.container.textContent).toContain("Image from port.example.test:8443");
  });

  it("loads one image on one click and leaves the others held", async () => {
    setup();
    const clicked = localImage("one-click");
    const other = localImage("other");
    await using screen = await renderText(`![first](${clicked})\n\n![second](${other})`);
    expect(screen.container.querySelector("img")).toBeNull();

    await userEvent.click(
      screen.getByRole("button", { name: `Load image from ${location.host}` }).first(),
    );

    await vi.waitFor(() => {
      expect([...screen.container.querySelectorAll("img")].map((img) => img.src)).toEqual([
        clicked,
      ]);
    });
    expect(buttonsLabelled(screen.container, `Load image from ${location.host}`)).toHaveLength(1);
  });

  it("shows an approved image again without asking after a remount", async () => {
    setup();
    const url = localImage("remount");
    const message = () => <ChatMarkdown cwd="/tmp/project" text={`![shot](${url})`} />;
    await using screen = await render(message());
    await userEvent.click(screen.getByRole("button", { name: `Load image from ${location.host}` }));
    await vi.waitFor(() => expect(screen.container.querySelector("img")?.src).toBe(url));

    await screen.rerender(null);
    await screen.rerender(message());

    expect(screen.container.querySelector("img")?.src).toBe(url);
    expect(buttonsLabelled(screen.container, `Load image from ${location.host}`)).toHaveLength(0);
  });

  it("shows the unavailable label when a loaded remote image fails", async () => {
    setup();
    await using screen = await renderText(`![gone](${location.origin}/no-such-image.png?fails)`);
    await userEvent.click(screen.getByRole("button", { name: `Load image from ${location.host}` }));
    await vi.waitFor(() => expect(screen.container.textContent).toContain("Image unavailable"));
    expect(screen.container.querySelector("img")).toBeNull();
  });

  it("holds remote video and audio without creating a media element", async () => {
    setup();
    await using screen = await renderText(
      "![clip](https://video.example.test/a.mp4)\n\n![song](https://audio.example.test/a.mp3)",
    );
    expect(remoteMediaSources(screen.container)).toEqual([]);
    expect(screen.container.querySelector("video, audio, source")).toBeNull();
    expect(screen.container.textContent).toContain("Video from video.example.test");
    expect(screen.container.textContent).toContain("Audio from audio.example.test");
    expect(buttonsLabelled(screen.container, "Load video from video.example.test")).toHaveLength(1);
    expect(buttonsLabelled(screen.container, "Load audio from audio.example.test")).toHaveLength(1);
  });

  it("holds a protocol-relative image", async () => {
    setup();
    await using screen = await renderText("![p](//proto.example.test/a.png)");
    expect(remoteMediaSources(screen.container)).toEqual([]);
    expect(screen.container.textContent).toContain("Image from proto.example.test");
  });

  it("holds a raw HTML image and a <picture> for either theme", async () => {
    setup();
    await using raw = await renderText('<img src="https://raw.example.test/x.png" alt="raw">');
    expect(remoteMediaSources(raw.container)).toEqual([]);
    expect(raw.container.textContent).toContain("Image from raw.example.test");

    const picture =
      '<picture><source media="(prefers-color-scheme: dark)" srcset="https://pic.example.test/dark.png"><img src="https://pic.example.test/light.png" alt="Shot"></picture>';
    await using screen = await renderText(picture);
    expect(remoteMediaSources(screen.container)).toEqual([]);
    expect(screen.container.textContent).toContain("Image from pic.example.test");

    await act(() => {
      appearance.value = "dark";
      for (const listener of appearance.listeners) listener();
    });
    expect(remoteMediaSources(screen.container)).toEqual([]);
    expect(screen.container.textContent).toContain("Image from pic.example.test");
  });

  it.each([pixel, localImage("host-route")])(
    "renders a host-route image at once, even when its URL is %#",
    async (hostSrc) => {
      setup();
      await using screen = await render(
        <HostImageUrlContext value={() => hostSrc}>
          <ChatMarkdown cwd={undefined} text="![dot](/work/dot.png)" />
        </HostImageUrlContext>,
      );
      await expect.element(screen.getByAltText("dot")).toHaveAttribute("src", hostSrc);
      expect(screen.container.querySelector("button")).toBeNull();
      expect(screen.container.textContent).not.toContain("Image from");
    },
  );

  it.each(["![gap]()", "![gap](https://)", "![gap](//)"])(
    "shows the unavailable label and makes no request for %s",
    async (text) => {
      setup();
      await using screen = await renderText(text);
      expect(screen.container.textContent).toContain("Image unavailable");
      expect(screen.container.querySelector("img, button")).toBeNull();
    },
  );

  it("copies a held image as its Markdown", async () => {
    setup();
    await using screen = await renderText("![shot](https://copy.example.test/a.png)");
    const placeholder = screen.container.querySelector("[data-markdown-copy]");
    expect(placeholder?.getAttribute("data-markdown-copy")).toBe(
      "![shot](https://copy.example.test/a.png)",
    );
    expect(placeholder?.hasAttribute("data-thread-find-ignore")).toBe(true);
  });
});

describe("confirm block", () => {
  const confirmThread = {
    environmentId: EnvironmentId.make("confirm-environment"),
    threadId: ThreadId.make("confirm-thread"),
  };
  const KEY = scopedThreadKey(confirmThread);
  const MESSAGE_ID = "confirm-message";
  const TYPED = "Also check the docs";
  const BODY = "Here is the plan for the release.";
  const MESSAGE = [
    BODY,
    "",
    "**Just confirm — 1. Push the branch and open a draft PR?**",
    "**Needs your call — 2. Which target should get the build?**",
    "- Staging",
    "- Production (my pick)",
    "**Needs your call — 3. Pick any: Which checks should run?**",
    "- Typecheck",
    "- Unit tests",
    "- Lint",
    "**Needs your call — 4. What reconnect problem did you hit?**",
  ].join("\n");

  function setupConfirm() {
    setup();
    useComposerDraftStore.setState({ draftsByThreadKey: {} });
    useComposerDraftStore.getState().setPrompt(confirmThread, TYPED);
    useHeldAnswersStore.setState({ byThread: {} });
  }

  const draftPrompt = () =>
    useComposerDraftStore.getState().getComposerDraft(confirmThread)?.prompt ?? "";
  const heldEntry = () => useHeldAnswersStore.getState().byThread[KEY];
  const heldAnswers = () => heldEntry()?.answers ?? {};
  const holdAnswers = (messageId: string, answers: HeldAnswers) =>
    act(() => useHeldAnswersStore.getState().update(KEY, messageId, [], () => answers));
  const rowOf = (screen: { container: HTMLElement }, number: number) =>
    screen.container.querySelector<HTMLElement>(`[data-confirm-row="${number}"]`)!;
  const optionsIn = (screen: { container: HTMLElement }, number: number) => [
    ...rowOf(screen, number).querySelectorAll<HTMLButtonElement>("button[aria-pressed]"),
  ];
  const pressedIn = (screen: { container: HTMLElement }, number: number) =>
    optionsIn(screen, number).map((button) => button.getAttribute("aria-pressed") === "true");
  const stateOf = (screen: { container: HTMLElement }, number: number) =>
    rowOf(screen, number).dataset.confirmState;
  const composer = () => document.querySelector<HTMLElement>('[data-testid="composer-editor"]');
  const focusOn = (element: HTMLElement) => act(async () => element.focus());
  const pressKeyOn = (element: Element, init: KeyboardEventInit) =>
    act(async () => {
      element.dispatchEvent(
        new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }),
      );
    });
  const renderConfirm = (text: string, props: Partial<Parameters<typeof ChatMarkdown>[0]> = {}) =>
    render(
      <>
        <ChatMarkdown
          cwd={undefined}
          text={text}
          threadRef={confirmThread}
          streamingId={MESSAGE_ID}
          confirmBlock="answerable"
          {...props}
        />
        <div data-testid="composer-editor" tabIndex={0} />
      </>,
    );

  it("shows what the agent wrote around a question, where Enter opens a link instead of sending", async () => {
    setupConfirm();
    await using screen = await renderConfirm(
      [
        "Done:",
        "",
        "- Tests",
        "",
        "**Needs your call — 2. Which target?** It changes [the plan](https://plan.example.test).",
        "- Staging (my pick)",
        "- Production",
        "",
        "Nothing runs until then.",
      ].join("\n"),
    );
    const send = vi.fn(() => true);
    onTestFinished(useHeldAnswersStore.getState().registerSend(KEY, send));

    expect(optionsIn(screen, 2)).toHaveLength(2);
    await expect.element(screen.getByText("Nothing runs until then.")).toBeVisible();
    const link = screen.getByRole("link", { name: /the plan/ }).element();
    await pressKeyOn(link, { key: "Enter" });
    expect(send).not.toHaveBeenCalled();
    await pressKeyOn(optionsIn(screen, 2)[0]!, { key: "Enter" });
    expect(send).toHaveBeenCalledOnce();
  });

  it("holds a pick, an edited option, a note and an open answer without touching the composer text", async () => {
    setupConfirm();
    await using screen = await renderConfirm(MESSAGE);

    const block = screen.getByRole("group", { name: "Questions from the agent" });
    await expect.element(block).toBeVisible();
    const body = screen.getByText(BODY, { exact: true }).element();
    expect(
      body.compareDocumentPosition(block.element()) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(screen.container.querySelector("strong")).toBeNull();
    expect(getComputedStyle(block.element()).borderTopWidth).toBe("1px");
    await expect.element(screen.getByText("Just confirm", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("Needs your call", { exact: true })).toBeVisible();

    await focusOn(optionsIn(screen, 1)[0]!);
    // Read at the DOM change: focus moves on 200 ms later and collapses the row, options and all.
    const shownPick = new Promise<boolean[]>((resolve) => {
      const observer = new MutationObserver(() => {
        observer.disconnect();
        resolve(pressedIn(screen, 1));
      });
      observer.observe(rowOf(screen, 1), { subtree: true, attributeFilter: ["aria-pressed"] });
    });
    await userEvent.keyboard("1");
    expect(await shownPick).toEqual([true, false]);
    await vi.waitFor(() => expect(document.activeElement).toBe(optionsIn(screen, 2)[0]));
    expect(stateOf(screen, 1)).toBe("answered");
    expect(rowOf(screen, 1).textContent).toBe("1Push the branch and open a draft PR?Yes");

    await userEvent.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(optionsIn(screen, 2)[1]);
    await userEvent.keyboard("e");
    const edit = screen.getByRole("textbox", { name: "Edit option 2" });
    await expect.element(edit).toHaveFocus();
    await expect.element(edit).toHaveValue("Production");
    await userEvent.keyboard("{End}, after the canary{Enter}");
    expect(pressedIn(screen, 2)).toEqual([false, true]);
    expect(document.activeElement).toBe(optionsIn(screen, 2)[1]);
    expect(optionsIn(screen, 2)[1]!.textContent).toBe(
      "Production, after the canarymy pick · edited2",
    );

    await userEvent.keyboard("n");
    const note = screen.getByRole("textbox", { name: "Note on question 2" });
    await expect.element(note).toHaveFocus();
    await expect
      .element(note)
      .toHaveAttribute("placeholder", "A note for the agent on this answer");
    await expect.element(screen.getByText("Enter keeps the note · Esc closes")).toBeVisible();
    await userEvent.keyboard("Only on weekdays{Enter}");
    await expect.element(screen.getByText("Note: Only on weekdays")).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Change" })).toBeInTheDocument();
    expect(document.activeElement).toBe(optionsIn(screen, 2)[1]);

    const open = screen.getByRole("textbox", { name: "Answer to question 4" });
    await expect.element(open).toHaveAttribute("placeholder", "Type your answer");
    await userEvent.click(open);
    await userEvent.keyboard("it was more of an idea");

    expect(heldEntry()?.messageId).toBe(MESSAGE_ID);
    expect(heldEntry()?.questions.map(({ number, kind }) => [number, kind])).toEqual([
      [1, "yes-no"],
      [2, "choice"],
      [3, "choice"],
      [4, "open"],
    ]);
    expect(heldAnswers()).toEqual({
      1: { picks: [0], edits: {} },
      2: { picks: [1], edits: { 1: "Production, after the canary" }, note: "Only on weekdays" },
      4: { picks: [], edits: {}, text: "it was more of an idea" },
    });
    expect(buildAnswersBlock(heldEntry()!.questions, heldAnswers())).toBe(
      [
        "1. yes",
        "2. Production, after the canary (edited: 'after the canary')",
        "   note: Only on weekdays",
        "3. (no answer)",
        '4. "it was more of an idea"',
      ].join("\n"),
    );
    expect(draftPrompt()).toBe(TYPED);
  });

  it("undoes an edit, and holds no edit after Escape, an empty edit or an unchanged edit", async () => {
    setupConfirm();
    await using screen = await renderConfirm(MESSAGE);
    const staging = () => optionsIn(screen, 2)[0]!;
    const editBox = () => screen.getByRole("textbox", { name: "Edit option 1" });

    await focusOn(staging());
    await userEvent.keyboard("e");
    await userEvent.keyboard("{End} first{Escape}");
    await expect.element(editBox()).not.toBeInTheDocument();
    expect(document.activeElement).toBe(staging());
    expect(heldAnswers()).toEqual({});

    await userEvent.keyboard("e");
    await userEvent.keyboard("{Backspace}{Enter}");
    expect(heldAnswers()).toEqual({});
    await userEvent.keyboard("e");
    await userEvent.keyboard("{Enter}");
    expect(heldAnswers()).toEqual({});
    expect(pressedIn(screen, 2)).toEqual([false, false]);

    await userEvent.keyboard("e");
    await userEvent.keyboard("{End} first{Enter}");
    expect(heldAnswers()).toEqual({ 2: { picks: [0], edits: { 0: "Staging first" } } });
    expect(staging().textContent).toBe("Staging firstedited1");
    expect(pressedIn(screen, 2)).toEqual([true, false]);

    await userEvent.click(screen.getByRole("button", { name: "Undo edit" }));
    expect(heldAnswers()).toEqual({ 2: { picks: [0], edits: {} } });
    expect(staging().textContent).toBe("Staging1");
    await expect.element(screen.getByRole("button", { name: "Undo edit" })).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Edit option" }).nth(3));
    await expect
      .element(screen.getByRole("textbox", { name: "Edit option 2" }))
      .toHaveValue("Production");
    expect(draftPrompt()).toBe(TYPED);
  });

  it("collapses an answered question to its number, question and answer, and expands it on click", async () => {
    setupConfirm();
    await using screen = await renderConfirm(MESSAGE);
    await focusOn(optionsIn(screen, 3)[0]!);
    await userEvent.keyboard("13");
    expect(stateOf(screen, 3)).toBe("open");
    await userEvent.keyboard("{Tab}");
    await expect
      .element(screen.getByRole("textbox", { name: "Answer to question 4" }))
      .toHaveFocus();
    expect(stateOf(screen, 3)).toBe("answered");
    expect(rowOf(screen, 3).textContent).toBe("3Which checks should run?Typecheck+1");

    await userEvent.keyboard("Flaky wifi{Shift>}{Tab}{/Shift}");
    expect(stateOf(screen, 4)).toBe("answered");
    expect(rowOf(screen, 4).textContent).toBe("4What reconnect problem did you hit?Flaky wifi");
    expect(stateOf(screen, 3)).toBe("open");
    expect(document.activeElement).toBe(optionsIn(screen, 3)[0]);

    await userEvent.click(rowOf(screen, 4).querySelector("button")!);
    const open = screen.getByRole("textbox", { name: "Answer to question 4" });
    await expect.element(open).toHaveFocus();
    await expect.element(open).toHaveValue("Flaky wifi");
    expect(stateOf(screen, 3)).toBe("answered");
  });

  it("applies a held digit key once", async () => {
    setupConfirm();
    await using screen = await renderConfirm(MESSAGE);
    const typecheck = optionsIn(screen, 3)[0]!;
    await focusOn(typecheck);
    await pressKeyOn(typecheck, { key: "1" });
    await pressKeyOn(typecheck, { key: "1", repeat: true });
    await pressKeyOn(typecheck, { key: "1", repeat: true });
    await pressKeyOn(typecheck, { key: "2", repeat: true });
    expect(heldAnswers()).toEqual({ 3: { picks: [0], edits: {} } });
    await pressKeyOn(typecheck, { key: "1" });
    expect(heldAnswers()).toEqual({});

    const staging = optionsIn(screen, 2)[0]!;
    await focusOn(staging);
    await pressKeyOn(staging, { key: "2" });
    await pressKeyOn(staging, { key: "2", repeat: true });
    await pressKeyOn(staging, { key: "1", repeat: true });
    expect(heldAnswers()).toEqual({ 2: { picks: [1], edits: {} } });
  });

  it("moves with arrows and Tab across options and questions, and Tab leaves from the last", async () => {
    setupConfirm();
    await using screen = await renderConfirm(MESSAGE);
    const focused = () => document.activeElement;
    await focusOn(optionsIn(screen, 1)[0]!);

    await userEvent.keyboard("{ArrowRight}");
    expect(focused()).toBe(optionsIn(screen, 1)[1]);
    await userEvent.keyboard("{ArrowRight}");
    expect(focused()).toBe(optionsIn(screen, 1)[1]);
    await userEvent.keyboard("{ArrowLeft}{ArrowLeft}");
    expect(focused()).toBe(optionsIn(screen, 1)[0]);
    await userEvent.keyboard("{ArrowDown}");
    expect(focused()).toBe(optionsIn(screen, 2)[0]);
    await userEvent.keyboard("{ArrowDown}");
    expect(focused()).toBe(optionsIn(screen, 2)[1]);
    await userEvent.keyboard("{ArrowDown}");
    expect(focused()).toBe(optionsIn(screen, 3)[0]);
    await userEvent.keyboard("{ArrowUp}{ArrowUp}{ArrowUp}");
    expect(focused()).toBe(optionsIn(screen, 1)[1]);

    await userEvent.keyboard("{Tab}");
    expect(focused()).toBe(optionsIn(screen, 2)[0]);
    await userEvent.keyboard("{Tab}");
    expect(focused()).toBe(optionsIn(screen, 3)[0]);
    await userEvent.keyboard("{Tab}");
    await expect
      .element(screen.getByRole("textbox", { name: "Answer to question 4" }))
      .toHaveFocus();
    await userEvent.keyboard("{ArrowUp}");
    expect(focused()).toBe(optionsIn(screen, 3)[2]);
    await userEvent.keyboard("{ArrowDown}{Tab}");
    expect(focused()).toBe(composer());
    expect(heldAnswers()).toEqual({});
  });

  it("sends with Enter through the thread's registered send, and focuses the composer without one", async () => {
    setupConfirm();
    await using screen = await renderConfirm(MESSAGE);
    const send = vi.fn(() => true);
    const otherSend = vi.fn(() => true);
    const store = useHeldAnswersStore.getState();
    const unregisterOther = store.registerSend(
      scopedThreadKey({ ...confirmThread, threadId: ThreadId.make("other-thread") }),
      otherSend,
    );
    try {
      const unregister = store.registerSend(KEY, send);
      try {
        await focusOn(optionsIn(screen, 1)[0]!);
        await userEvent.keyboard("{Enter}");
        expect(send).toHaveBeenCalledTimes(1);
        expect(pressedIn(screen, 1)).toEqual([false, false]);
        expect(document.activeElement).toBe(optionsIn(screen, 1)[0]);
        await userEvent.keyboard("{Shift>}{Enter}{/Shift}");
        expect(send).toHaveBeenCalledTimes(1);

        await userEvent.click(screen.getByRole("textbox", { name: "Answer to question 4" }));
        await userEvent.keyboard("x{Enter}");
        expect(send).toHaveBeenCalledTimes(2);
      } finally {
        unregister();
      }

      await focusOn(optionsIn(screen, 2)[0]!);
      await userEvent.keyboard("{Enter}");
      expect(document.activeElement).toBe(composer());
      expect(otherSend).not.toHaveBeenCalled();
      expect(heldAnswers()).toEqual({ 4: { picks: [], edits: {}, text: "x" } });
      expect(draftPrompt()).toBe(TYPED);
    } finally {
      unregisterOther();
    }
  });

  it("shows and holds answers for every question past the ninth", async () => {
    setupConfirm();
    const twelve = [
      BODY,
      "",
      ...Array.from(
        { length: 12 },
        (_, index) => `**Needs your call — ${index + 1}. Which one for ${index + 1}?**\n- A\n- B`,
      ),
    ].join("\n");
    await using screen = await renderConfirm(twelve);
    for (let number = 1; number <= 11; number += 1) {
      expect(rowOf(screen, number).textContent).toContain(`Which one for ${number}?`);
      await userEvent.click(optionsIn(screen, number)[1]!);
    }
    await focusOn(optionsIn(screen, 12)[0]!);
    await userEvent.keyboard("1");
    expect(heldAnswers()).toEqual(
      Object.fromEntries(
        Array.from({ length: 12 }, (_, index) => [
          index + 1,
          { picks: [index === 11 ? 0 : 1], edits: {} },
        ]),
      ),
    );
    expect(rowOf(screen, 10).textContent).toBe("10Which one for 10?B");
    expect(rowOf(screen, 11).textContent).toBe("11Which one for 11?B");
  });

  it("reaches options past the ninth by arrows and click", async () => {
    setupConfirm();
    const eleven = [
      BODY,
      "",
      "**Needs your call — 1. Which option?**",
      ...Array.from({ length: 11 }, (_, index) => `- Option ${index + 1}`),
    ].join("\n");
    await using screen = await renderConfirm(eleven);
    await focusOn(optionsIn(screen, 1)[0]!);
    expect(
      optionsIn(screen, 1).map((button) => button.querySelector("kbd")?.textContent ?? null),
    ).toEqual(["1", "2", "3", "4", "5", "6", "7", "8", "9", null, null]);
    await userEvent.keyboard("{ArrowDown}".repeat(9));
    expect(document.activeElement).toBe(optionsIn(screen, 1)[9]);
    await userEvent.keyboard(" ");
    expect(heldAnswers()).toEqual({ 1: { picks: [9], edits: {} } });
    await userEvent.click(optionsIn(screen, 1)[10]!);
    expect(heldAnswers()).toEqual({ 1: { picks: [10], edits: {} } });
  });

  it("shows held answers until the send clears them, and none held for an older block", async () => {
    setupConfirm();
    await holdAnswers("older-message", { 1: { picks: [1], edits: {} } });
    await using screen = await renderConfirm(MESSAGE);
    expect(pressedIn(screen, 1)).toEqual([false, false]);
    expect(stateOf(screen, 1)).toBe("open");

    await userEvent.click(optionsIn(screen, 1)[0]!);
    expect(heldEntry()?.messageId).toBe(MESSAGE_ID);
    expect(heldAnswers()).toEqual({ 1: { picks: [0], edits: {} } });

    await act(async () => (document.activeElement as HTMLElement).blur());
    expect(rowOf(screen, 1).textContent).toBe("1Push the branch and open a draft PR?Yes");
    await act(() => useHeldAnswersStore.getState().clear(KEY));
    expect(stateOf(screen, 1)).toBe("open");
    expect(pressedIn(screen, 1)).toEqual([false, false]);
  });

  it("lets only the latest finished message with a confirm section be answered", async () => {
    setupConfirm();
    const thread = { ...confirmThread, threadId: ThreadId.make("confirm-thread-latest") };
    const assistant = (messageId: string, text: string, streaming = false) => ({
      item: { type: "assistant_message", messageId, text, streaming },
    });
    using _items = vi
      .spyOn(environmentThreadDetails, "timelineVisibleTurnItemsAtom")
      .mockReturnValue(
        Atom.make([
          assistant("old", MESSAGE),
          assistant("latest", MESSAGE),
          assistant("plain", "Nothing to ask here."),
          assistant("streaming", MESSAGE, true),
        ]) as never,
      );
    function Message({ id }: { id: string }) {
      const mode = useConfirmBlockMode(thread, id, true);
      return (
        <div data-message={id}>
          <ChatMarkdown
            cwd={undefined}
            text={MESSAGE}
            threadRef={thread}
            streamingId={id}
            confirmBlock={mode}
          />
        </div>
      );
    }
    const messages = (key = "first") => (
      <div key={key}>
        <Message id="old" />
        <Message id="latest" />
      </div>
    );
    const controlsIn = (screen: { container: HTMLElement }, id: string) =>
      screen.container.querySelectorAll(`[data-message="${id}"] :is(button, input, textarea)`);
    await using screen = await render(messages());

    expect(controlsIn(screen, "old")).toHaveLength(0);
    const yes = () =>
      screen.container.querySelector<HTMLButtonElement>(
        '[data-message="latest"] [data-confirm-row="1"] button[aria-pressed]',
      )!;
    await userEvent.click(yes());
    expect(useHeldAnswersStore.getState().byThread[scopedThreadKey(thread)]).toMatchObject({
      messageId: "latest",
      answers: { 1: { picks: [0], edits: {} } },
    });

    await screen.rerender(messages("remounted"));
    expect(
      screen.container.querySelector('[data-message="latest"] [data-confirm-row="1"]')?.textContent,
    ).toBe("1Push the branch and open a draft PR?Yes");
    expect(
      screen.container.querySelector('[data-message="old"] [data-confirm-row="1"]')?.textContent,
    ).toBe("1Push the branch and open a draft PR?");
    expect(controlsIn(screen, "old")).toHaveLength(0);
  });

  it("ends the buttons and a picked answer only when the server says it closed the questions", async () => {
    setupConfirm();
    const thread = { ...confirmThread, threadId: ThreadId.make("confirm-thread-closed") };
    const runId = RunId.make("run-asks");
    const text =
      "**Just confirm — 1. **Deploy** now?**\n**Needs your call — 2. Pick any: Which?**\n- A";
    const detail = (closedQuestions?: ReadonlyArray<{ text: string; runId: RunId }>) => ({
      projection: {
        thread: { openQuestions: [], closedQuestions },
        runs: [],
      },
    });
    const state = Atom.make(detail());
    const asking = {
      item: { type: "assistant_message", messageId: MESSAGE_ID, runId, text, streaming: false },
    };
    const items = Atom.make([asking]);
    using _items = vi
      .spyOn(environmentThreadDetails, "timelineVisibleTurnItemsAtom")
      .mockReturnValue(items as never);
    using _status = vi
      .spyOn(environmentThreadDetails, "statusAtom")
      .mockReturnValue(Atom.make("live") as never);
    using _thread = vi
      .spyOn(environmentThreadDetails, "quietThreadAtom")
      .mockReturnValue(state as never);
    function Composer() {
      return <output>{useComposerAnswers(thread, false, [])?.answersBlock}</output>;
    }
    await using screen = await render(
      <AppAtomRegistryProvider>
        <ChatMarkdown
          cwd={undefined}
          text={text}
          threadRef={thread}
          streamingId={MESSAGE_ID}
          confirmBlock="answerable"
        />
        <Composer />
      </AppAtomRegistryProvider>,
    );
    const composed = () => screen.container.querySelector("output")!.textContent;

    await userEvent.click(optionsIn(screen, 1)[0]!);
    expect(composed()).toBe("1. yes\n2. (no answer)");

    // A long chat opens with only its newest rows, which can leave the asking reply out.
    await act(() => appAtomRegistry.set(items, []));
    await act(() => appAtomRegistry.set(items, [asking]));
    expect(composed()).toBe("1. yes\n2. (no answer)");

    const first = { text: "Deploy now?", runId };
    const second = { text: "Pick any: Which?", runId };
    for (const closed of [[first], [first, { ...second, runId: RunId.make("run-before") }]]) {
      await act(() => appAtomRegistry.set(state, detail(closed)));
      expect(composed()).toBe("1. yes\n2. (no answer)");
    }
    await act(() => appAtomRegistry.set(state, detail([first, second])));
    await expect.element(screen.getByText("No answer needed any more")).toBeVisible();
    expect(optionsIn(screen, 1)).toHaveLength(0);
    expect(composed()).toBe("");
  });

  it.each([
    { name: "read-only mode", props: { confirmBlock: "readonly" as const } },
    { name: "no thread", props: { threadRef: undefined } },
    { name: "no message id", props: { streamingId: undefined } },
  ])("shows the questions with no controls for $name", async ({ props }) => {
    setupConfirm();
    await holdAnswers(MESSAGE_ID, { 1: { picks: [0], edits: {} } });
    const before = useHeldAnswersStore.getState().byThread;
    await using screen = await renderConfirm(MESSAGE, props);
    const block = screen.getByRole("group", { name: "Questions from the agent" }).element();
    expect(block.querySelectorAll("button, input, textarea, kbd, [tabindex]")).toHaveLength(0);
    expect([1, 2, 3, 4].map((number) => rowOf(screen, number).textContent)).toEqual([
      "1Push the branch and open a draft PR?",
      "2Which target should get the build?",
      "3Which checks should run?",
      "4What reconnect problem did you hit?",
    ]);
    await pressKeyOn(rowOf(screen, 1), { key: "1" });
    await pressKeyOn(rowOf(screen, 1), { key: "Enter" });
    expect(useHeldAnswersStore.getState().byThread).toBe(before);
    expect(draftPrompt()).toBe(TYPED);
  });

  it("shows the key hints only while the block has focus", async () => {
    setupConfirm();
    await using screen = await renderConfirm(MESSAGE);
    const hints = screen.container.querySelector<HTMLElement>("[data-confirm-hints]")!;
    const keys = () => [...hints.querySelectorAll("kbd")].map((key) => key.textContent);
    expect(getComputedStyle(hints).opacity).toBe("0");
    expect(getComputedStyle(hints).transitionDuration).toBe("0.15s");
    expect(rowOf(screen, 1).querySelectorAll("kbd")).toHaveLength(0);

    await focusOn(optionsIn(screen, 1)[0]!);
    await vi.waitFor(() => expect(getComputedStyle(hints).opacity).toBe("1"));
    expect(keys()).toEqual(["1", "2", "↑", "↓", "Tab", "E", "N", "Enter"]);
    expect(hints.textContent).toBe("1–2pick↑↓moveTabnextEeditNnoteEntersend all");
    expect([...rowOf(screen, 1).querySelectorAll("kbd")].map((key) => key.textContent)).toEqual([
      "1",
      "2",
    ]);
    await userEvent.keyboard("{ArrowDown}{ArrowDown}{ArrowDown}");
    expect(keys()).toEqual(["1", "3", "↑", "↓", "Tab", "E", "N", "Enter"]);
    await userEvent.keyboard("{Tab}");
    expect(keys()).toEqual(["Tab", "Enter"]);

    await act(async () => (document.activeElement as HTMLElement).blur());
    await vi.waitFor(() => expect(getComputedStyle(hints).opacity).toBe("0"));
  });

  it("renders the whole text as ordinary markdown while streaming and the block once it ends", async () => {
    setupConfirm();
    await using screen = await renderConfirm(MESSAGE, { isStreaming: true });
    expect(screen.container.querySelector("[data-confirm-row]")).toBeNull();
    expect(screen.container.querySelector("strong")?.textContent).toBe(
      "Just confirm — 1. Push the branch and open a draft PR?",
    );
    await screen.rerender(
      <ChatMarkdown
        cwd={undefined}
        text={MESSAGE}
        threadRef={confirmThread}
        streamingId={MESSAGE_ID}
        confirmBlock="answerable"
        isStreaming={false}
      />,
    );
    await expect
      .element(screen.getByRole("group", { name: "Questions from the agent" }))
      .toBeVisible();
    expect(optionsIn(screen, 1)).toHaveLength(2);
    expect(screen.container.querySelector("strong")).toBeNull();
  });

  it("renders no block without the opt-in prop", async () => {
    setupConfirm();
    await using screen = await render(
      <ChatMarkdown
        cwd={undefined}
        text={MESSAGE}
        threadRef={confirmThread}
        className="user-message-markdown"
      />,
    );
    expect(screen.container.querySelector("[data-confirm-row]")).toBeNull();
    expect(screen.container.querySelector("strong")?.textContent).toBe(
      "Just confirm — 1. Push the branch and open a draft PR?",
    );
  });

  it("renders no block and holds no answers for a message without a question block", async () => {
    setupConfirm();
    await using screen = await renderConfirm(`${BODY}\n\n1. yes\n2. Staging`);
    await expect.element(screen.getByText(BODY)).toBeVisible();
    expect(screen.container.querySelector("[data-confirm-row]")).toBeNull();
    expect(screen.container.querySelectorAll("button")).toHaveLength(0);
    await pressKeyOn(screen.getByText(BODY).element(), { key: "1" });
    expect(useHeldAnswersStore.getState().byThread).toEqual({});
  });

  it("renders a sent reply as an ordered list that keeps the written numbers", async () => {
    setupConfirm();
    await using screen = await render(
      <ChatMarkdown
        cwd={undefined}
        text={"1. yes\n3. Typecheck, Unit tests"}
        className="user-message-markdown"
        lineBreaks
        parseRawHtml={false}
        extensions={USER_MESSAGE}
      />,
    );
    const items = [...screen.container.querySelectorAll("ol > li")];
    expect(items.map((item) => item.textContent?.trim())).toEqual(["yes", "Typecheck, Unit tests"]);
    expect(items.map((item) => item.getAttribute("value"))).toEqual([null, "3"]);
    expect(getComputedStyle(items[0]!.parentElement!).listStyleType).toBe("decimal");
  });
});

describe("sent message details", () => {
  const thread = {
    environmentId: EnvironmentId.make("sent-environment"),
    threadId: ThreadId.make("sent-thread"),
  };
  const messageId = MessageId.make("sent-message");
  const at = "2026-06-18T13:07:00.000Z";
  const questions = [
    "**Just confirm — 1. Hold the release?**",
    "**Needs your call — 2. Pick any: Which maintenance jobs should I run?**",
    "- Restart the server",
    "- Stop runaway jobs",
  ].join("\n");
  const assistant = (
    text: string,
    { messageId = MessageId.make("previous-assistant"), streaming = false } = {},
  ) => ({
    item: { type: "assistant_message", messageId, text, streaming },
  });
  const user = (text: string, id = messageId) => ({
    item: { type: "user_message", messageId: id, text },
  });
  const quote = {
    version: 1,
    ...thread,
    messageId: MessageId.make("cited-message"),
    text: "Restart\nonly when idle",
    start: 7,
    end: 29,
    prefix: "Before ",
    suffix: " after",
    comment: "Slot this into the plan.",
  } as const;
  const link = serializeAssistantCitation(quote);
  const projectedQuote =
    "> Restart\n> only when idle\n> — your reply (thread sent-thread, message cited-message)\n\nSlot this into the plan.";
  const show = (text: string, id = messageId) => (
    <TimelineRowCtx
      value={
        {
          threadRef: thread,
          activeThreadEnvironmentId: thread.environmentId,
          resolvedTheme: "light",
          timestampFormat: "24-hour",
          skills: [],
        } as unknown as TimelineRowSharedState
      }
    >
      <SharedTooltipProvider>
        <UserMessageRow
          row={{
            kind: "message",
            id,
            createdAt: at,
            showAssistantMeta: false,
            showAssistantCopyButton: false,
            assistantCopyStreaming: false,
            message: {
              id,
              role: "user",
              text,
              attachments: [],
              runId: null,
              streaming: false,
              createdAt: at,
              updatedAt: at,
            },
          }}
        />
      </SharedTooltipProvider>
    </TimelineRowCtx>
  );
  function timeline(
    ...items: ReadonlyArray<ReturnType<typeof assistant> | ReturnType<typeof user>>
  ) {
    const atom = Atom.make(items);
    const spy = vi
      .spyOn(environmentThreadDetails, "timelineVisibleTurnItemsAtom")
      .mockImplementation((ref) => {
        expect(ref).toEqual(thread);
        return atom as never;
      });
    return spy;
  }
  const visiblePairs = (container: HTMLElement) =>
    [...container.querySelectorAll("a[data-sent-citation]")].map((pair) =>
      [...pair.querySelectorAll(":scope > span > span, :scope > span[dir]")].map(
        (part) => part.textContent,
      ),
    );
  const answerRows = (container: HTMLElement) =>
    [...container.querySelectorAll("[data-sent-answer]")].map((row) =>
      [...row.children].map((part) => part.textContent),
    );
  const disclosure = "What the agent receives";

  it("renders duplicate comments in order, keeps the follow-up beneath them, and links to the source", async () => {
    await using screen = await render(show(`${link}\n${link}\n\nFollow up below.`));
    expect(visiblePairs(screen.container)).toEqual([
      ["1", "Restart\nonly when idle", "Slot this into the plan."],
      ["2", "Restart\nonly when idle", "Slot this into the plan."],
    ]);
    const pairs = screen.getByRole("link", { name: /Go to quoted response/ }).elements();
    expect(pairs[0]).toHaveAccessibleDescription(
      "1 Restart only when idle Slot this into the plan.",
    );
    const own = screen.getByText("Follow up below.").element();
    expect(pairs[1]!.compareDocumentPosition(own)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    const meta = screen.getByText("2 comments", { exact: true }).element();
    expect(meta.parentElement?.querySelector("time")).toHaveAttribute("datetime", at);
    const quoteText = pairs[0]!.querySelector(".line-clamp-2")!;
    expect(getComputedStyle(quoteText).getPropertyValue("-webkit-line-clamp")).toBe("2");
    expect(getComputedStyle(quoteText).borderInlineStartWidth).toBe("1px");
    expect(
      getComputedStyle(pairs[0]!.querySelector(":scope > span[dir]")!).paddingInlineStart,
    ).toBe("22px");
    await act(() => (pairs[1] as HTMLAnchorElement).click());
    expect(assistantCitationFromLocation(screen.router!.history.location.href)).toEqual(quote);
  });

  it("keeps a legacy citation without a comment where it appears inside the message", async () => {
    const { comment: _comment, ...legacy } = quote;
    await using screen = await render(
      show(`Opening text ${serializeAssistantCitation(legacy)} closing text.`),
    );
    expect(visiblePairs(screen.container)).toEqual([["1", "Restart\nonly when idle"]]);
    const pair = screen.getByRole("link", { name: /Go to quoted response/ }).element();
    expect(pair).toHaveAccessibleDescription("1 Restart only when idle");
    expect([...pair.parentElement!.childNodes].map((node) => node.textContent)).toEqual([
      "Opening text ",
      "1Restart\nonly when idle",
      " closing text.",
    ]);
    expect(screen.getByText("1 comment", { exact: true }).element()).toHaveTextContent("1 comment");
  });

  it("numbers rendered citation links without counting citation syntax displayed as code", async () => {
    await using screen = await render(show(`\`${link}\`\n\n${link}`));
    expect(visiblePairs(screen.container)).toEqual([
      ["1", "Restart\nonly when idle", "Slot this into the plan."],
    ]);
    expect(screen.container.querySelector("code")?.textContent).toBe(link);
  });

  it("leaves a malformed citation as text without comment metadata or a disclosure", async () => {
    await using screen = await render(show("[Assistant quote](t3-citation://v1/missing)"));
    expect(visiblePairs(screen.container)).toEqual([]);
    expect(screen.container.querySelector("[data-user-message-bubble]")?.textContent).toBe(
      "YouAssistant quote",
    );
    expect(screen.getByText(/\d+ comments?/).query()).toBeNull();
    expect(screen.getByRole("button", { name: disclosure }).query()).toBeNull();
  });

  it("renders matching answers with notes, aligned picks, and own markdown after the divider", async () => {
    const text =
      "1. yes\n2. Restart the server; Stop runaway jobs\n   note: Only when idle\n\nAlso hold the doc";
    using _items = timeline(assistant(questions), user(text));
    await using screen = await render(show(text));
    expect(answerRows(screen.container)).toEqual([
      ["1", "Hold the release?", "yes"],
      [
        "2",
        "Which maintenance jobs should I run?",
        "Restart the server",
        "Stop runaway jobs",
        "Note: Only when idle",
      ],
    ]);
    const rows = [...screen.container.querySelectorAll("[data-sent-answer]")];
    const question = rows[1]!.children[1]!;
    expect(getComputedStyle(question).whiteSpace).toBe("nowrap");
    expect(getComputedStyle(question).textOverflow).toBe("ellipsis");
    expect(rows[0]!.children[0]!.getBoundingClientRect().width).toBe(20);
    expect(
      rows
        .flatMap((row) => [...row.children].slice(1))
        .map((part) => part.getBoundingClientRect().left),
    ).toEqual(Array(6).fill(question.getBoundingClientRect().left));
    await act(() => (rows[0]!.children[1] as HTMLElement).focus());
    await userEvent.keyboard("{Tab}");
    expect(question).toHaveFocus();
    await expect
      .element(page.elementLocator(question))
      .toHaveAccessibleDescription("Which maintenance jobs should I run?");
    const own = screen.getByText("Also hold the doc").element();
    expect(rows[1]!.compareDocumentPosition(own)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(getComputedStyle(own.closest("[data-sent-answer-follow-up]")!).borderTopWidth).toBe(
      "1px",
    );
    expect(screen.container.querySelector("ol")).toBeNull();
    const toggle = screen.getByRole("button", { name: disclosure });
    expect(toggle.element()).toHaveAttribute("aria-expanded", "false");
    expect(screen.container.querySelector("pre")).toBeNull();
    await toggle.click();
    expect(screen.container.querySelector("pre")?.textContent).toBe(text);
  });

  it("shows edited picks separately, keeps punctuation inside choices and open answers, and shows skipped answers", async () => {
    const text = [
      "1. Decline for now (edited from 'No')",
      "2. Restart the server; if idle; Stop runaway jobs, after checking; twice (edited: 'after checking; twice')",
      '3. "Use the notes; keep the log."',
      "4. (no answer)",
      "   note: Ask again tomorrow",
    ].join("\n");
    using _items = timeline(
      assistant(
        [
          questions.replace("- Restart the server", "- Restart the server; if idle"),
          "**Needs your call — 3. Which follow-up?**",
          "**Just confirm — 4. Delete the old logs?**",
        ].join("\n"),
      ),
      user(text),
    );
    await using screen = await render(show(text));
    expect(answerRows(screen.container)).toEqual([
      ["1", "Hold the release?", "Decline for now edited"],
      [
        "2",
        "Which maintenance jobs should I run?",
        "Restart the server; if idle",
        "Stop runaway jobs, after checking; twice edited",
      ],
      ["3", "Which follow-up?", "Use the notes; keep the log."],
      ["4", "Delete the old logs?", "No answer", "Note: Ask again tomorrow"],
    ]);
    expect(screen.container.querySelector("[data-sent-answer-follow-up]")).toBeNull();
  });

  it("keeps all question rows and the follow-up visible in a tall answers card", async () => {
    const numbers = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];
    const answers = numbers.map((number) => `${number}. yes`).join("\n");
    const text = `${answers}\n\nInclude all twelve in the report.`;
    using _items = timeline(
      assistant(numbers.map((number) => `**Just confirm — ${number}. Ready?**`).join("\n")),
      user(text),
    );
    await using screen = await render(show(text));
    const body = screen.container.querySelector<HTMLElement>("[data-user-message-body]")!;
    await act(
      () =>
        new Promise<void>((resolve) => {
          const observer = new ResizeObserver(() => {
            observer.disconnect();
            resolve();
          });
          observer.observe(body.firstElementChild!);
        }),
    );
    expect(answerRows(screen.container).map(([number]) => number)).toEqual([
      "1",
      "2",
      "3",
      "4",
      "5",
      "6",
      "7",
      "8",
      "9",
      "10",
      "11",
      "12",
    ]);
    expect(body.clientHeight).toBe(body.scrollHeight);
    const followUp = screen.getByText("Include all twelve in the report.").element();
    expect(followUp.getBoundingClientRect().bottom).toBeLessThanOrEqual(
      body.getBoundingClientRect().bottom,
    );
  });

  it.each([
    {
      name: "a plain assistant reply",
      intervening: assistant("No questions here.", {
        messageId: MessageId.make("plain-reply"),
      }),
    },
    {
      name: "a user message that does not answer the questions",
      intervening: user("I’m still checking.", MessageId.make("intervening-user")),
    },
  ])("shows a note-only answer and legacy picks after $name", async ({ intervening }) => {
    const text =
      "1. (no answer)\n   note: Await approval\n2. Restart the server, Stop runaway jobs";
    using _items = timeline(assistant(questions), intervening, user(text));
    await using screen = await render(show(text));
    expect(answerRows(screen.container)).toEqual([
      ["1", "Hold the release?", "No answer", "Note: Await approval"],
      ["2", "Which maintenance jobs should I run?", "Restart the server", "Stop runaway jobs"],
    ]);
  });

  it.each([
    { name: "no preceding block", text: "1. yes", expected: "yes" },
    {
      name: "later assistant block",
      after: [assistant(questions)],
      text: "1. yes",
      expected: "yes",
    },
    {
      name: "a preceding question block already answered by another user message",
      before: [assistant(questions), user("1. no", MessageId.make("earlier-answer"))],
      text: "1. yes",
      expected: "yes",
    },
    {
      name: "unfinished preceding block",
      before: [assistant(questions, { streaming: true })],
      text: "1. yes",
      expected: "yes",
    },
    {
      name: "unknown answer",
      before: [assistant(questions)],
      text: "1. maybe",
      expected: "maybe",
    },
    {
      name: "edit annotation referring to a different question's option",
      before: [assistant(questions)],
      text: "1. Wait (edited from 'Restart the server')",
      expected: "Wait (edited from 'Restart the server')",
    },
    { name: "missing answer", before: [assistant(questions)], text: "1. ", expected: "" },
    {
      name: "zero question number",
      before: [assistant(questions)],
      text: "0. yes",
      expected: "yes",
    },
    {
      name: "question number beyond the block",
      before: [assistant(questions)],
      text: "3. yes",
      expected: "yes",
    },
    {
      name: "duplicate question numbers",
      before: [assistant(questions)],
      text: "1. yes\n1. no",
      expected: "yes\nno",
    },
    {
      name: "out-of-order question numbers",
      before: [assistant(questions)],
      text: "2. Restart the server\n1. no",
      expected: "Restart the server\nno",
    },
    {
      name: "missing separator before the follow-up",
      before: [assistant(questions)],
      text: "1. yes\nFollow-up",
      expected: "yes\nFollow-up",
    },
  ])(
    "keeps ordinary ordered-list markdown with $name",
    async ({ before = [], after = [], text, expected }) => {
      using _items = timeline(...before, user(text), ...after);
      await using screen = await render(show(text));
      const lists = screen.container.querySelectorAll("ol");
      expect(lists).toHaveLength(1);
      expect(lists[0]!.textContent?.trim()).toBe(expected);
      expect(answerRows(screen.container)).toEqual([]);
      expect(screen.getByRole("button", { name: disclosure }).query()).toBeNull();
    },
  );

  it("keeps mixed comments, answers, and follow-up in send order and opens the exact projection", async () => {
    const text = `${link}\n\n1. yes\n\nAlso ${link} please.`;
    using _items = timeline(assistant(questions), user(text));
    await using screen = await render(show(text));
    expect(visiblePairs(screen.container).map(([number]) => number)).toEqual(["1", "2"]);
    expect(answerRows(screen.container)).toEqual([["1", "Hold the release?", "yes"]]);
    expect(
      screen.container
        .querySelector("[data-sent-citation]")!
        .compareDocumentPosition(screen.container.querySelector("[data-sent-answer]")!),
    ).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(screen.container.querySelector("[data-sent-answer-follow-up]")?.textContent).toBe(
      "Also 2Restart\nonly when idleSlot this into the plan. please.",
    );
    const toggle = screen.getByRole("button", { name: disclosure });
    expect(toggle.element()).toHaveAttribute("aria-expanded", "false");
    expect(screen.container.querySelector("pre")).toBeNull();
    await toggle.click();
    expect(toggle.element()).toHaveAttribute("aria-expanded", "true");
    expect(screen.container.querySelector("pre")?.textContent).toBe(
      `${projectedQuote}\n\n1. yes\n\nAlso\n\n${projectedQuote}\n\nplease.`,
    );
    await toggle.click();
    expect(toggle.element()).toHaveAttribute("aria-expanded", "false");
    expect(screen.container.querySelector("pre")).toBeNull();
  });

  it("starts the disclosure closed after another message's disclosure was open", async () => {
    await using screen = await render(show(link));
    const toggle = screen.getByRole("button", { name: disclosure });
    expect(toggle.element()).toHaveAttribute("aria-expanded", "false");
    await toggle.click();
    expect(screen.container.querySelector("pre")?.textContent).toBe(projectedQuote);
    await screen.rerender(show(link, MessageId.make("another-message")));
    expect(toggle.element()).toHaveAttribute("aria-expanded", "false");
    expect(screen.container.querySelector("pre")).toBeNull();
    expect(visiblePairs(screen.container).map(([number]) => number)).toEqual(["1"]);
  });
});

describe("ChatMarkdown copy of a triple-clicked paragraph", () => {
  it.each([
    "## Next steps",
    "> [!NOTE]\n> Check the logs.",
    "<details><summary>More</summary>\n\nHidden body\n\n</details>",
  ])("leaves out the block after it: %s", async (block) => {
    setup();
    await using screen = await renderText(`Intro words here\n\n${block}`);
    const paragraph = screen.container.querySelector("p")!;
    window.getSelection()?.removeAllRanges();
    await userEvent.tripleClick(paragraph, { position: { x: 5, y: 5 } });

    expect(chatMarkdownClipboardPayload(window.getSelection()!)?.text).toBe("Intro words here");
  });
});

describe("ChatMarkdown copy of a details block", () => {
  it("keeps raised and lowered numbers in its summary", async () => {
    setup();
    await using screen = await renderText(
      "<details><summary>Rate 10<sup>6</sup> of H<sub>2</sub>O</summary>\n\nHidden body\n\n</details>",
    );
    const range = document.createRange();
    range.selectNodeContents(screen.container);
    window.getSelection()?.removeAllRanges();
    window.getSelection()?.addRange(range);

    expect(chatMarkdownClipboardPayload(window.getSelection()!)?.text).toContain(
      "<summary>Rate 10⁶ of H₂O</summary>",
    );
  });

  it("keeps the line break in its summary", async () => {
    setup();
    await using screen = await renderText(
      "<details><summary>Build logs<br>12 files changed</summary>\n\nHidden body\n\n</details>",
    );
    const range = document.createRange();
    range.selectNodeContents(screen.container);
    window.getSelection()?.removeAllRanges();
    window.getSelection()?.addRange(range);

    expect(chatMarkdownClipboardPayload(window.getSelection()!)?.text).toContain(
      "<summary>Build logs<br>12 files changed</summary>",
    );
  });

  it("keeps its summary when a table holding it is copied as CSV, HTML or for chat", async () => {
    setup();
    await using screen = await renderText(
      "<table><tr><th>Step</th><th>Output</th></tr><tr><td>Build</td><td><details><summary>Logs</summary>\n\nHidden body\n\n</details></td></tr></table>",
    );
    const table = screen.container.querySelector("table")!;

    expect(serializeTableElementToCsv(table)).toBe("Step,Output\nBuild,Logs");
    expect(serializeTableElementForChat(table).text).toContain("Build  Logs");
    expect(serializeTableElementToHtml(table)).toContain(">Logs</td>");
  });

  it.each([false, true])("keeps its summary in the rich text copy (open: %s)", async (open) => {
    setup();
    await using screen = await renderText(
      "Before\n\n<details><summary>Build logs</summary>\n\nHidden body\n\n</details>\n\nAfter",
    );
    if (open) {
      await userEvent.click(screen.getByRole("button", { name: "Build logs" }));
      await expect.element(screen.getByText("Hidden body")).toBeVisible();
    }
    const range = document.createRange();
    range.selectNodeContents(screen.container);
    window.getSelection()?.removeAllRanges();
    window.getSelection()?.addRange(range);

    const html = chatMarkdownClipboardPayload(window.getSelection()!)?.html ?? "";
    const pasted = document.createElement("div");
    pasted.innerHTML = html;
    expect(pasted.textContent?.replace(/\s+/g, " ").trim()).toBe(
      open ? "Before Build logs Hidden body After" : "Before Build logs After",
    );
  });

  it("keeps the numbers of an ordered list when a table holding it is copied", async () => {
    setup();
    await using screen = await renderText(
      '<table><tr><th>Steps</th></tr><tr><td><ol start="3"><li>Install</li><li><input type="checkbox">Verify</li><li><p>Run</p><ol><li>Check</li></ol></li></ol></td></tr></table>',
    );
    const table = screen.container.querySelector("table")!;

    expect(serializeTableElementToCsv(table)).toBe("Steps\n3. Install [ ]Verify 5. Run Check");
    expect(serializeTableElementForChat(table).text).toContain("3. Install [ ]Verify 5. Run Check");
    expect(serializeTableElementToHtml(table)).toContain(
      ">3. Install<br>[ ]Verify<br>5. Run<br>Check</td>",
    );
  });
});

it("follows a link to a heading in a separate reply in the same pop-out", async () => {
  setup();
  const frame = document.body.appendChild(document.createElement("iframe"));
  onTestFinished(() => frame.remove());
  const doc = frame.contentDocument!;
  const mainScroll = vi.fn();
  const popoutScroll = vi.fn();
  await using _screen = await render(
    <>
      <ChatMarkdown cwd={undefined} text="## Details" />
      {createPortal(
        <>
          <ChatMarkdown cwd={undefined} text="[Go to details](#details)" />
          <ChatMarkdown cwd={undefined} text="## Details" />
        </>,
        doc.body,
      )}
    </>,
  );
  document.querySelector("h2")!.scrollIntoView = mainScroll;
  doc.querySelector("h2")!.scrollIntoView = popoutScroll;
  doc.querySelector("a")!.click();
  expect(popoutScroll).toHaveBeenCalledOnce();
  expect(mainScroll).not.toHaveBeenCalled();
});
