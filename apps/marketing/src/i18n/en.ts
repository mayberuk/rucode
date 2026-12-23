// Source strings. Every other locale must provide the same shape (see `Messages`).
// `{name}` placeholders are filled at render time and must survive translation.
export const en = {
  layout: {
<<<<<<< HEAD
    defaultTitle: "RuCode",
    defaultDescription: "RuCode. The open-source control plane for coding agents.",
    socialImageAlt:
      "RuCode: the open-source control plane for coding agents, with Claude Code, Codex, OpenCode, Grok Build, Muse Code and Antigravity.",
    homeLabel: "RuCode home",
=======
    defaultTitle: "RuCode",
    defaultDescription: "RuCode. The best way to manage your agents.",
    socialImageAlt:
      "RuCode: the best way to manage your agents. Claude Code, Codex, OpenCode, Grok Build, Muse Code, Antigravity",
    homeLabel: "RuCode home",
>>>>>>> refs/upstream-sync/pin
    docs: "Docs",
    webApp: "Web app",
    download: "Download",
    starsLabel: "Star RuCode on GitHub, {stars} stars",
    githubStars: "{stars} GitHub stars",
    language: "Language",
    mitLicensed: "MIT licensed",
    iosApp: "iOS app",
    androidApp: "Android app",
    terms: "Terms",
    privacy: "Privacy",
    security: "Security",
  },
  home: {
<<<<<<< HEAD
    title: "RuCode | The open-source control plane for coding agents",
    description: "RuCode. The open-source control plane for coding agents.",
    heroTitle: ["The open-source", "control plane", "for coding agents."],
    heroSub:
      "Orchestrate Claude Code, Codex, Antigravity, OpenCode, Grok Build, and Muse Code from one surface. Bring your own subscription. Fork the whole thing.",
=======
    title: "RuCode | The best way to manage your agents",
    description: "RuCode. The best way to manage your agents.",
    heroTitle: ["The best way to", "manage your", "agents."],
    heroSub: "Built for your computers, your agents, and {subs}. RuCode works with everything.",
    heroSubs: "your subscriptions",
>>>>>>> refs/upstream-sync/pin
    downloadForMac: "Download for macOS",
    downloadForWindows: "Download for Windows",
    downloadForLinux: "Download for Linux",
    downloadForIos: "Download for iOS",
    downloadForAndroid: "Download for Android",
    desktop: "Desktop",
    heroSource: "Steal our code",
    appOfTheYear: "App of the Year",
    sourceLink: "Steal our code (legally)",
<<<<<<< HEAD
    alsoOnPhone: "Also on your phone:",
    screenshotAlt: "RuCode running Claude, Codex, Muse, and Gemini subagents in one thread",
    endorsementsTitle: "Tolerated by over {users} devs",
    endorsementsSub: "Some of them even tweeted about it.",
    endorsementsLabel: "Developer endorsements",
    readPost: "Read {handle}'s post on X",
    harnessTitle: "Bring your own sub",
    harnessBody:
      "RuCode doesn't resell tokens. Plug in Claude Code, Codex, Antigravity, OpenCode, Grok Build, or Muse Code with the credentials you already have. We orchestrate them, you keep your plan.",
    googleSignIn: "Google sign-in",
    harnessPoints: [
      "No keys resold. No quota caps.",
      "Switch models mid-thread.",
      "More harnesses shipping weekly.",
    ],
    gitVisualLabel:
      "Illustration of the RuCode Git workflow: review a diff, commit and push changes, and open a pull request.",
    prReady: "Ready",
    prCommits: "3 commits",
    viewDiff: "View diff",
    openPullRequest: "Open pull request",
    commitPush: "Commit & push",
    gitTitle: "One button to commit, push, and make a PR.",
    gitBody:
      "Every agent thread writes to its own branch. When it's good, one button opens the PR on GitHub with a generated title, body and changelog. No terminal dance required.",
    gitPoints: [
      "Auto-generated PR titles & bodies",
      "Inline diff review before you push",
      "Draft PRs, stack PRs, amend PRs",
      "Works with your existing GitHub auth",
    ],
=======
    screenshotAlt: "RuCode running Claude, Codex, Muse, and Gemini subagents in one thread",
    endorsementsTitle: "Tolerated by over {users} devs",
    harnessTitle: ["Bring your", "own sub."],
    googleSignIn: "Google sign-in",
    browserSignIn: "Browser sign-in",
    phoneAlt: "RuCode on a phone, listing agent threads from three machines",
    phonesTitle: ["Our mobile app wins awards,", "theirs are still loading"],
    phoneCaptions: {
      threads: "Every agent, every machine, one inbox.",
      thread: "Talk to the agent, not the laptop.",
      review: "Read every line before it ships.",
      terminal: "A real terminal, in your pocket.",
    },
    liveActivityAlt: "Lock Screen Live Activity: 3 active agents, 2 need attention",
    relayTitle: ["Use all your agents and", "all your computers together"],
    relayPrompt: "I like your proposal. Have {astra} review it and {neon} build it on {mac}",
    relayMachines: { phone: "Your phone", linux: "Linux box" },
    relaySteps: {
      ask: "Asks Astra for a review",
      review: "Finds a hole in the plan",
      fix: "Fixes it, then sends it to Neon",
      build: "Builds it",
      done: "It's built and ready to try.",
    },
    relayDone: "Done",
>>>>>>> refs/upstream-sync/pin
    openTitle: "If you don't like something, fork it.",
    openLead: "Every line is open source.",
    openPoints: [
      { lead: "Change the UI.", rest: "Restyle every surface to match your taste." },
      { lead: "Add an agent.", rest: "Wire in your own tools, models, and flows." },
      { lead: "Ship your own build.", rest: "Self-host it, or ship it under your own name." },
    ],
<<<<<<< HEAD
    stars: "{stars} stars",
    forkOnGithub: "Fork on GitHub",
    browseSource: "Browse source",
    ctaTitle: "Your agents deserve better than a terminal.",
    ctaSub:
      "RuCode is free, open source and fast. Install it, plug in the harness you already pay for, and let your agents get to work.",
    otherPlatforms: "Other platforms",
=======
    ctaTitle: ["Your agents deserve", "better than a terminal."],
>>>>>>> refs/upstream-sync/pin
  },
  download: {
    title: "Download RuCode for macOS, Windows, and Linux | RuCode",
    description:
      "Download the RuCode desktop app for macOS, Windows, or Linux. t3.codes is the official website of upstream T3 Code.",
    breadcrumb: "Download",
    heading: "Download RuCode",
    channelLabel: "Release channel",
    stable: "Stable",
    nightly: "Nightly",
    intelNote: "On an Intel Mac? {link}.",
    intelLink: "Download the x64 build",
    linuxNote:
      "For in-app updates, install the .deb or run the AppImage directly. Extracted copies cannot update themselves.",
    mobile: "Mobile",
    iphoneIpad: "iPhone & iPad",
    terminal: "Terminal",
    tryOnce: "Or try it once without installing:",
    allBuilds: "All builds are on the {link}",
    releasesPage: "GitHub releases page",
    builtAgo: "Built {age}",
    releasesFallback: "Releases",
  },
};

type Widen<T> = T extends string
  ? string
  : T extends ReadonlyArray<infer Item>
    ? ReadonlyArray<Widen<Item>>
    : { readonly [Key in keyof T]: Widen<T[Key]> };

export type Messages = Widen<typeof en>;
