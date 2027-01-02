import { pastedSecretReference } from "@t3tools/client-runtime/secret-request";
import type { AssistantCitation } from "@t3tools/contracts/assistantCitations";
import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";
import { composerMathRanges } from "@t3tools/shared/composerInlineTokens";
import { describe, expect, it } from "vite-plus/test";

import {
  selectionTouchesMentionBoundary,
  splitPromptIntoComposerSegments,
} from "@t3tools/client-runtime/composer-editor/mentions";
import {
  endingName,
  finishedText,
  labelPastedLinks,
  typedChangeRequestSource,
  typedTicketSource,
} from "@t3tools/client-runtime/composer-editor/link-labels";
import type { RepositoryIdentity } from "@t3tools/contracts/environment";
import type { IssueTrackerConnectionList } from "@t3tools/contracts/issue";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import { formatTerminalContextReference } from "./lib/terminalContext";
import { markdownMathRanges } from "./markdown/wordsHast";

const citation: AssistantCitation = {
  version: 1,
  environmentId: EnvironmentId.make("remote/環境"),
  threadId: ThreadId.make("thread-1"),
  messageId: MessageId.make("message-1"),
  text: 'Use @AGENTS.md, $review and "雪 ❄️" (carefully).',
  start: 4,
  end: 50,
  prefix: "前: ",
  suffix: " 後",
};

describe("splitPromptIntoComposerSegments", () => {
  it("splits mention tokens followed by whitespace into mention segments", () => {
    expect(splitPromptIntoComposerSegments("Inspect @AGENTS.md please")).toEqual([
      { type: "text", text: "Inspect " },
      { type: "mention", path: "AGENTS.md", source: "@AGENTS.md" },
      { type: "text", text: " please" },
    ]);
  });

  it("splits quoted mention tokens containing whitespace", () => {
    expect(splitPromptIntoComposerSegments('Inspect @"My File.md" please')).toEqual([
      { type: "text", text: "Inspect " },
      { type: "mention", path: "My File.md", source: '@"My File.md"' },
      { type: "text", text: " please" },
    ]);
  });

  it("splits generated markdown file links into mention segments", () => {
    expect(
      splitPromptIntoComposerSegments(
        "Inspect [package.json](path/to/package.json) before continuing",
      ),
    ).toEqual([
      { type: "text", text: "Inspect " },
      {
        type: "mention",
        path: "path/to/package.json",
        source: "[package.json](path/to/package.json)",
      },
      { type: "text", text: " before continuing" },
    ]);
  });

  it("collapses the entire saved key reference without turning the file into a link", () => {
    const file = "/home/me/.t3/userdata/secrets/files/0439a05833b753350439a05833b75335";
    const prompt = `Use ${pastedSecretReference("OPENROUTER_API_KEY", file)} and ${pastedSecretReference("EXAMPLE", "/etc/hosts")}`;
    const segments = splitPromptIntoComposerSegments(prompt);
    expect(segments.filter((segment) => segment.type !== "text")).toEqual([
      {
        type: "secret",
        name: "OPENROUTER_API_KEY",
        source: pastedSecretReference("OPENROUTER_API_KEY", file),
      },
    ]);
    expect(
      segments.map((segment) => (segment.type === "text" ? segment.text : segment.source)).join(""),
    ).toBe(prompt);
  });

  it("does not turn normal web links into file mention segments", () => {
    expect(
      splitPromptIntoComposerSegments("Read [the docs](https://example.com/docs) first"),
    ).toEqual([{ type: "text", text: "Read [the docs](https://example.com/docs) first" }]);
  });

  it("parses citations alongside file mentions, skills, and context references", () => {
    const source = serializeAssistantCitation(citation);
    const reference = formatTerminalContextReference({
      id: "ctx-1",
      terminalLabel: "Terminal 1",
      lineStart: 3,
      lineEnd: 4,
    });

    expect(
      splitPromptIntoComposerSegments(`@AGENTS.md ${source}\n$review ${reference}${source}`),
    ).toEqual([
      { type: "mention", path: "AGENTS.md", source: "@AGENTS.md" },
      { type: "text", text: " " },
      { type: "citation", citation, source },
      { type: "text", text: "\n" },
      { type: "skill", name: "review", source: "$review" },
      { type: "text", text: " " },
      {
        type: "context-reference",
        kind: "terminal",
        contextId: "terminal_ctx-1",
        label: "Terminal 1 lines 3-4",
        source: reference,
      },
      { type: "citation", citation, source },
    ]);
  });

  it("splits skill tokens followed by whitespace into skill segments", () => {
    expect(splitPromptIntoComposerSegments("Use $review-follow-up please")).toEqual([
      { type: "text", text: "Use " },
      { type: "skill", name: "review-follow-up", source: "$review-follow-up" },
      { type: "text", text: " please" },
    ]);
  });

  it.each([
    ["Paid $20 for [a.md](a.md) ($$x$$) ok", ["$$x$$"], ["mention"]],
    ["Use $review on [a.md](a.md) and **$$x$$** now", ["$$x$$"], ["skill", "mention"]],
    ["Use $review on [a.md](a.md) and ($x$) now", ["$x$"], ["skill", "mention"]],
    ["$2 + ($$是$$x$$ and [a.md](a.md) ok", ["$2 + ($", "$是$", "$x$"], ["mention"]],
  ])("keeps wrapped math after an amount or skill: %s", (text, formulas, chips) => {
    expect(composerMathRanges(text, markdownMathRanges).map(({ source }) => source)).toEqual(
      formulas,
    );
    expect(
      splitPromptIntoComposerSegments(text)
        .map((segment) => segment.type)
        .filter((type) => type !== "text"),
    ).toEqual(chips);
  });
});

const repository = (host: string, provider: "gitlab" | "github"): RepositoryIdentity => ({
  canonicalKey: `${host}/acme/shop`,
  locator: {
    source: "git-remote",
    remoteName: "origin",
    remoteUrl: `https://${host}/acme/shop.git`,
  },
  provider: SourceControlProviderKind.make(provider),
  owner: "acme",
  name: "shop",
  displayName: "acme/shop",
});
const gitlab = repository("gitlab.com", "gitlab");
const github = repository("github.com", "github");
const sha = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";

describe("link labels", () => {
  it.each([
    ["https://gitlab.com/acme/shop/-/merge_requests/546", "!546"],
    ["https://gitlab.com/acme/docs/-/merge_requests/546", "docs!546"],
    ["https://github.com/acme/shop/pull/546", "shop#546"],
    [`https://gitlab.com/acme/shop/-/commit/${sha}`, "a1b2c3d"],
    [`https://github.com/acme/shop/commit/${sha}`, "a1b2c3d"],
    ["https://gitlab.com/acme/shop/-/pipelines/31", "Pipeline 31"],
    ["https://acme.slack.com/archives/C0000000001", "#C0000000001"],
  ])("labels a pasted %s and keeps its address in the message", (url, label) => {
    const labelled = `[${label}](${url})`;
    expect(labelPastedLinks(`See ${url}, then reply`, gitlab)).toBe(`See ${labelled}, then reply`);
    expect(splitPromptIntoComposerSegments(`See ${labelled}, then reply`)).toEqual([
      { type: "text", text: "See " },
      expect.objectContaining({ type: "link-label", source: labelled }),
      { type: "text", text: ", then reply" },
    ]);
  });

  it.each([
    "https://github.com/acme/shop/issues/546",
    "https://github.com/acme/shop/pulls",
    "https://example.com/acme/shop/pull/546",
    "`https://gitlab.com/acme/shop/-/merge_requests/546`",
    "[the fix](https://gitlab.com/acme/shop/-/merge_requests/546)",
    "curl 'https://gitlab.com/acme/shop/-/merge_requests/546'",
    "https://example.com/docs",
  ])("leaves a pasted %s alone", (text) => {
    expect(labelPastedLinks(text, gitlab)).toBe(text);
  });

  it("names the repository of a pasted GitHub pull request only when it is another one", () => {
    const own = "https://github.com/acme/shop/pull/546";
    const other = "https://github.com/acme/docs/pull/12";
    expect(labelPastedLinks(`${own} ${other}`, github)).toBe(`[#546](${own}) [docs#12](${other})`);
  });

  it("labels a pull request on the GitHub Enterprise host of the chat's own repository", () => {
    const url = "https://code.acme.test/acme/docs/pull/12";
    expect(labelPastedLinks(url, repository("code.acme.test", "github"))).toBe(`[docs#12](${url})`);
  });

  it("labels a pasted link with parentheses in its address", () => {
    const pull = "https://github.com/acme/docs/pull/12";
    for (const query of ["?path=cart(old)&w=1", "?path=cart(old)", "?path=cart(old!)"]) {
      const encoded = query.replace("(", "%28").replace(")", "%29");
      const labelled = `(see [docs#12](${pull}${encoded})).`;
      expect(labelPastedLinks(`(see ${pull}${query}).`, gitlab)).toBe(labelled);
      expect(splitPromptIntoComposerSegments(labelled)).toContainEqual(
        expect.objectContaining({ type: "link-label" }),
      );
    }
  });

  it("reads a typed merge request number only where the repository is on GitLab", () => {
    expect(typedChangeRequestSource("!546", gitlab)).toBe(
      "[!546](https://gitlab.com/acme/shop/-/merge_requests/546)",
    );
    expect(typedChangeRequestSource("!546", github)).toBeNull();
    expect(typedChangeRequestSource("!546", null)).toBeNull();
    expect(typedChangeRequestSource("x!546", gitlab)).toBeNull();
  });

  it("reads a ticket only when a connected tracker has its project", () => {
    const tracker = {
      provider: "jira",
      host: "atlassian.net",
      workspace: "acme.atlassian.net",
      account: "Ada Park",
      scopes: [{ key: "SHOP", name: "Shop" }],
    };
    const connected = {
      trackers: [tracker],
      bindings: [],
    } as unknown as IssueTrackerConnectionList;
    expect(typedTicketSource("SHOP-1234", connected)).toBe(
      "[SHOP-1234](https://acme.atlassian.net/browse/SHOP-1234)",
    );
    for (const word of ["UTF-8", "SHA-256", "GPT-5"])
      expect(typedTicketSource(word, connected)).toBeNull();
    const signedOut = {
      ...connected,
      trackers: [{ ...tracker, account: null }],
    } as unknown as IssueTrackerConnectionList;
    expect(typedTicketSource("SHOP-1234", signedOut)).toBeNull();
    const sites = (...trackers: ReadonlyArray<unknown>) =>
      ({ ...connected, trackers }) as unknown as IssueTrackerConnectionList;
    expect(typedTicketSource("SHOP-1234", sites(tracker, tracker))).not.toBeNull();
    const second = { ...tracker, workspace: "other.atlassian.net" };
    expect(typedTicketSource("SHOP-1234", sites(tracker, second))).toBeNull();
  });

  it.each([
    ["on devbox", null],
    ["on devbox ", { before: "on devbox", mayContinue: false }],
    ["on devbox, ", { before: "on devbox", mayContinue: false }],
    ["on devbox.", { before: "on devbox", mayContinue: true }],
    ["run `devbox ", null],
  ])("finishes the word in %j", (line, finished) => {
    expect(finishedText(line)).toEqual(finished);
  });

  it("keeps a label written inside code as text", () => {
    const code = "`[!546](https://gitlab.com/acme/shop/-/merge_requests/546)` x";
    expect(splitPromptIntoComposerSegments(code)).toEqual([{ type: "text", text: code }]);
  });

  it("matches the longest computer name spelled exactly as a whole word", () => {
    const names = [{ label: "devbox" }, { label: "old devbox" }];
    expect(endingName("use the old devbox", names)).toEqual({ label: "old devbox" });
    expect(endingName("use mydevbox", names)).toBeNull();
    expect(endingName("use Devbox", names)).toBeNull();
  });
});

describe("selectionTouchesMentionBoundary", () => {
  it("returns true when selection includes the whitespace after a mention", () => {
    expect(
      selectionTouchesMentionBoundary(
        "hi @package.json there",
        "hi @package.json".length,
        "hi @package.json there".length,
      ),
    ).toBe(true);
  });

  it("returns false when selection starts after the mention boundary whitespace", () => {
    expect(
      selectionTouchesMentionBoundary(
        "hi @package.json there",
        "hi @package.json ".length,
        "hi @package.json there".length,
      ),
    ).toBe(false);
  });
});
