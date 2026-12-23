import type { Messages } from "./en";

export const de: Messages = {
  layout: {
<<<<<<< HEAD
    defaultTitle: "RuCode",
    defaultDescription: "RuCode. Die Open-Source-Steuerzentrale für Coding-Agenten.",
    socialImageAlt:
      "RuCode: die Open-Source-Steuerzentrale für Coding-Agenten, mit Claude Code, Codex, OpenCode, Grok Build, Muse Code und Antigravity.",
    homeLabel: "Startseite von RuCode",
=======
    defaultTitle: "RuCode",
    defaultDescription: "RuCode. Die beste Art, deine Agenten zu steuern.",
    socialImageAlt:
      "RuCode: Die beste Art, deine Agenten zu steuern. Claude Code, Codex, OpenCode, Grok Build, Muse Code, Antigravity",
    homeLabel: "Startseite von RuCode",
>>>>>>> refs/upstream-sync/pin
    docs: "Doku",
    webApp: "Web-App",
    download: "Download",
    starsLabel: "RuCode auf GitHub einen Stern geben, {stars} Sterne",
    githubStars: "{stars} GitHub-Sterne",
    language: "Sprache",
    mitLicensed: "MIT-lizenziert",
    iosApp: "iOS-App",
    androidApp: "Android-App",
    terms: "Nutzungsbedingungen",
    privacy: "Datenschutz",
    security: "Sicherheit",
  },
  home: {
<<<<<<< HEAD
    title: "RuCode | Die Open-Source-Steuerzentrale für Coding-Agenten",
    description: "RuCode. Die Open-Source-Steuerzentrale für Coding-Agenten.",
    heroTitle: ["Die Open-Source-", "Steuerzentrale", "für Coding-Agenten."],
    heroSub:
      "Steuere Claude Code, Codex, Antigravity, OpenCode, Grok Build und Muse Code von einer Oberfläche aus. Nutze dein eigenes Abo. Forke das ganze Ding.",
=======
    title: "RuCode | Die beste Art, deine Agenten zu steuern",
    description: "RuCode. Die beste Art, deine Agenten zu steuern.",
    heroTitle: ["Die beste Art,", "deine Agenten", "zu steuern."],
    heroSub: "Gemacht für deine Rechner, deine Agenten und {subs}. RuCode funktioniert mit allem.",
    heroSubs: "deine Abos",
>>>>>>> refs/upstream-sync/pin
    downloadForMac: "Für macOS herunterladen",
    downloadForWindows: "Für Windows herunterladen",
    downloadForLinux: "Für Linux herunterladen",
    downloadForIos: "Für iOS herunterladen",
    downloadForAndroid: "Für Android herunterladen",
    desktop: "Desktop",
    heroSource: "Klau unseren Code",
    appOfTheYear: "App des Jahres",
    sourceLink: "Klau unseren Code (legal)",
<<<<<<< HEAD
    alsoOnPhone: "Auch auf deinem Handy:",
    screenshotAlt: "RuCode führt Subagenten von Claude, Codex, Muse und Gemini in einem Thread aus",
    endorsementsTitle: "Toleriert von über {users} Devs",
    endorsementsSub: "Ein paar haben sogar Nettes getwittert.",
    endorsementsLabel: "Stimmen von Entwicklern",
    readPost: "Beitrag von {handle} auf X lesen",
    harnessTitle: "Bring dein eigenes Abo mit",
    harnessBody:
      "RuCode verkauft keine Tokens weiter. Verbinde Claude Code, Codex, Antigravity, OpenCode, Grok Build oder Muse Code mit den Zugangsdaten, die du schon hast. Wir orchestrieren sie, du behältst dein Abo.",
    googleSignIn: "Google-Anmeldung",
    harnessPoints: [
      "Keine weiterverkauften Keys. Keine Kontingentgrenzen.",
      "Modell mitten im Thread wechseln.",
      "Jede Woche neue Agenten.",
    ],
    gitVisualLabel:
      "Illustration des Git-Workflows in RuCode: Diff prüfen, Änderungen committen und pushen, Pull Request öffnen.",
    prReady: "Bereit",
    prCommits: "3 Commits",
    viewDiff: "Diff ansehen",
    openPullRequest: "Pull Request öffnen",
    commitPush: "Commit & Push",
    gitTitle: "Ein Klick für Commit, Push und PR.",
    gitBody:
      "Jeder Agenten-Thread schreibt in seinen eigenen Branch. Wenn alles passt, öffnet ein Klick den PR auf GitHub, mit generiertem Titel, Beschreibung und Changelog. Kein Terminal-Gefrickel nötig.",
    gitPoints: [
      "Automatisch generierte PR-Titel und -Beschreibungen",
      "Inline-Diff-Review vor dem Push",
      "Draft-PRs, gestapelte PRs, PRs nachbessern",
      "Funktioniert mit deinem bestehenden GitHub-Login",
    ],
=======
    screenshotAlt:
      "RuCode führt Subagenten von Claude, Codex, Muse und Gemini in einem Thread aus",
    endorsementsTitle: "Toleriert von über {users} Devs",
    harnessTitle: ["Eigenes Abo", "mitbringen."],
    googleSignIn: "Google-Anmeldung",
    browserSignIn: "Anmeldung im Browser",
    phoneAlt: "RuCode auf einem Handy mit Agenten-Threads von drei Rechnern",
    phonesTitle: ["Unsere App gewinnt Preise,", "ihre laden noch"],
    phoneCaptions: {
      threads: "Alle Agenten, alle Rechner, ein Posteingang.",
      thread: "Sprich mit dem Agenten, nicht mit dem Laptop.",
      review: "Lies jede Zeile, bevor sie rausgeht.",
      terminal: "Ein echtes Terminal für die Hosentasche.",
    },
    liveActivityAlt: "Live-Aktivität auf dem Sperrbildschirm: 3 aktive Agenten, 2 brauchen dich",
    relayTitle: ["Nutze alle deine Agenten und", "alle deine Rechner zusammen"],
    relayPrompt:
      "Dein Vorschlag gefällt mir. Lass {astra} ihn prüfen und {neon} ihn auf {mac} bauen",
    relayMachines: { phone: "Dein Handy", linux: "Linux-Rechner" },
    relaySteps: {
      ask: "Bittet Astra um ein Review",
      review: "Findet eine Lücke im Plan",
      fix: "Behebt sie und gibt an Neon ab",
      build: "Baut es",
      done: "Gebaut und bereit zum Testen.",
    },
    relayDone: "Fertig",
>>>>>>> refs/upstream-sync/pin
    openTitle: "Wenn dir etwas nicht gefällt, forke es.",
    openLead: "Jede Zeile ist Open Source.",
    openPoints: [
      { lead: "Ändere die UI.", rest: "Gestalte jede Oberfläche nach deinem Geschmack." },
      { lead: "Füge einen Agenten hinzu.", rest: "Binde eigene Tools, Modelle und Abläufe ein." },
      {
        lead: "Veröffentliche deinen eigenen Build.",
        rest: "Hoste ihn selbst oder veröffentliche ihn unter deinem eigenen Namen.",
      },
    ],
<<<<<<< HEAD
    stars: "{stars} Sterne",
    forkOnGithub: "Auf GitHub forken",
    browseSource: "Quellcode ansehen",
    ctaTitle: "Deine Agenten verdienen Besseres als ein Terminal.",
    ctaSub:
      "RuCode ist kostenlos, Open Source und schnell. Installier es, verbinde die Agenten, für die du schon zahlst, und lass sie direkt loslegen.",
    otherPlatforms: "Andere Plattformen",
=======
    ctaTitle: ["Deine Agenten verdienen", "Besseres als ein Terminal."],
>>>>>>> refs/upstream-sync/pin
  },
  download: {
    title: "RuCode für macOS, Windows und Linux herunterladen | RuCode",
    description:
      "Lade die RuCode-Desktop-App für macOS, Windows oder Linux herunter. t3.codes ist die offizielle Website des ursprünglichen Projekts T3.",
    breadcrumb: "Download",
    heading: "RuCode herunterladen",
    channelLabel: "Release-Kanal",
    stable: "Stable",
    nightly: "Nightly",
    intelNote: "Mac mit Intel-Chip? {link}.",
    intelLink: "Lade den x64-Build herunter",
    linuxNote:
      "Für Updates in der App installiere das .deb-Paket oder starte die AppImage-Datei direkt. Entpackte Kopien können sich nicht selbst aktualisieren.",
    mobile: "Mobil",
    iphoneIpad: "iPhone & iPad",
    terminal: "Terminal",
    tryOnce: "Oder einmal ohne Installation ausprobieren:",
    allBuilds: "Alle Builds findest du auf der {link}",
    releasesPage: "GitHub-Releases-Seite",
    builtAgo: "Erstellt {age}",
    releasesFallback: "Releases",
  },
};
