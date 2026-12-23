// Polish. Same shape as `en` (see `Messages`). `{name}` placeholders survive translation.
import type { Messages } from "./en";

export const pl: Messages = {
  layout: {
<<<<<<< HEAD
    defaultTitle: "RuCode",
    defaultDescription: "RuCode. Open source'owa płaszczyzna sterowania dla agentów kodujących.",
    socialImageAlt:
      "RuCode: open source'owa płaszczyzna sterowania dla agentów kodujących, z Claude Code, Codex, OpenCode, Grok Build, Muse Code i Antigravity.",
    homeLabel: "Strona główna RuCode",
=======
    defaultTitle: "RuCode",
    defaultDescription: "RuCode. Najlepszy sposób na zarządzanie agentami.",
    socialImageAlt:
      "RuCode: najlepszy sposób na zarządzanie agentami. Claude Code, Codex, OpenCode, Grok Build, Muse Code, Antigravity",
    homeLabel: "Strona główna RuCode",
>>>>>>> refs/upstream-sync/pin
    docs: "Dokumentacja",
    webApp: "Wersja webowa",
    download: "Pobierz",
    starsLabel: "Oznacz RuCode gwiazdką na GitHubie, {stars} gwiazdek",
    githubStars: "{stars} gwiazdek na GitHubie",
    language: "Język",
    mitLicensed: "Licencja MIT",
    iosApp: "Aplikacja na iOS",
    androidApp: "Aplikacja na Androida",
    terms: "Warunki",
    privacy: "Prywatność",
    security: "Bezpieczeństwo",
  },
  home: {
<<<<<<< HEAD
    title: "RuCode | Open source'owa płaszczyzna sterowania dla agentów kodujących",
    description: "RuCode. Open source'owa płaszczyzna sterowania dla agentów kodujących.",
    heroTitle: ["Open source'owa", "płaszczyzna sterowania", "dla agentów kodujących."],
=======
    title: "RuCode | Najlepszy sposób na zarządzanie agentami",
    description: "RuCode. Najlepszy sposób na zarządzanie agentami.",
    heroTitle: ["Najlepszy sposób", "na zarządzanie", "agentami."],
>>>>>>> refs/upstream-sync/pin
    heroSub:
      "Stworzony dla Twoich komputerów, Twoich agentów i {subs}. RuCode działa ze wszystkim.",
    heroSubs: "Twoich subskrypcji",
    downloadForMac: "Pobierz na macOS",
    downloadForWindows: "Pobierz na Windows",
    downloadForLinux: "Pobierz na Linuksa",
    downloadForIos: "Pobierz na iOS",
    downloadForAndroid: "Pobierz na Androida",
    desktop: "Komputer",
    heroSource: "Ukradnij nasz kod",
    appOfTheYear: "Aplikacja roku",
    sourceLink: "Ukradnij nasz kod (legalnie)",
<<<<<<< HEAD
    alsoOnPhone: "Dostępne też na telefonie:",
    screenshotAlt: "RuCode uruchamiający subagenty Claude, Codex, Muse i Gemini w jednym wątku",
    endorsementsTitle: "Tolerowany przez ponad {users} programistów",
    endorsementsSub: "Niektórzy nawet tweetowali o tym.",
    endorsementsLabel: "Opinie programistów",
    readPost: "Przeczytaj post {handle} na X",
    harnessTitle: "Przynieś własną subskrypcję",
    harnessBody:
      "RuCode nie odsprzedaje tokenów. Podłącz Claude Code, Codex, Antigravity, OpenCode, Grok Build lub Muse Code z danymi uwierzytelniającymi, które już masz. My nimi orkiestrujemy, a Ty zachowujesz swój plan.",
    googleSignIn: "Logowanie Google",
    harnessPoints: [
      "Bez odsprzedaży kluczy. Bez limitów.",
      "Zmieniaj modele w trakcie wątku.",
      "Kolejne harnessy wypuszczamy co tydzień.",
    ],
    gitVisualLabel:
      "Ilustracja przepływu Git w RuCode: przegląd diffa, commit i push zmian oraz otwarcie pull requesta.",
    prReady: "Gotowy",
    prCommits: "3 commity",
    viewDiff: "Zobacz diff",
    openPullRequest: "Otwórz pull request",
    commitPush: "Commit i push",
    gitTitle: "Jeden przycisk: commit, push i PR.",
    gitBody:
      "Każdy wątek agenta pisze na własnej gałęzi. Gdy wszystko wygląda dobrze, jeden przycisk otwiera PR na GitHubie z wygenerowanym tytułem, opisem i listą zmian. Bez tańczenia w terminalu.",
    gitPoints: [
      "Automatycznie generowane tytuły i opisy PR",
      "Przegląd diffa przed pushem",
      "Draft PR, stack PR, amend PR",
      "Działa z Twoim istniejącym logowaniem do GitHuba",
    ],
=======
    screenshotAlt: "RuCode uruchamiający subagenty Claude, Codex, Muse i Gemini w jednym wątku",
    endorsementsTitle: "Tolerowany przez ponad {users} programistów",
    harnessTitle: ["Przynieś własną", "subskrypcję."],
    googleSignIn: "Logowanie Google",
    browserSignIn: "Logowanie w przeglądarce",
    phoneAlt: "RuCode na telefonie z wątkami agentów z trzech maszyn",
    phonesTitle: ["Nasza apka zdobywa nagrody,", "ich wciąż się ładują"],
    phoneCaptions: {
      threads: "Wszyscy agenci i maszyny w jednej skrzynce.",
      thread: "Rozmawiaj z agentem, nie z laptopem.",
      review: "Przeczytaj każdą linię, zanim ją wydasz.",
      terminal: "Prawdziwy terminal w kieszeni.",
    },
    liveActivityAlt: "Aktywność na żywo na ekranie blokady: 3 aktywnych agentów, 2 wymaga uwagi",
    relayTitle: ["Używaj wszystkich agentów i", "wszystkich komputerów razem"],
    relayPrompt:
      "Podoba mi się Twoja propozycja. Niech {astra} ją sprawdzi, a {neon} zbuduje na {mac}",
    relayMachines: { phone: "Twój telefon", linux: "PC z Linuksem" },
    relaySteps: {
      ask: "Prosi Astrę o sprawdzenie",
      review: "Znajduje lukę w planie",
      fix: "Poprawia plan i przekazuje go Neon",
      build: "Buduje",
      done: "Możesz wypróbować.",
    },
    relayDone: "Gotowe",
>>>>>>> refs/upstream-sync/pin
    openTitle: "Nie podoba Ci się coś? Sforkuj to.",
    openLead: "Każda linijka jest open source.",
    openPoints: [
      { lead: "Zmień interfejs.", rest: "Przystosuj każdy ekran do własnego gustu." },
      { lead: "Dodaj agenta.", rest: "Podłącz własne narzędzia, modele i przepływy." },
      {
        lead: "Wydaj własną wersję.",
        rest: "Hostuj ją samodzielnie albo wydaj pod własną nazwą.",
      },
    ],
<<<<<<< HEAD
    stars: "{stars} gwiazdek",
    forkOnGithub: "Forkuj na GitHubie",
    browseSource: "Przeglądaj kod źródłowy",
    ctaTitle: "Twoi agenci zasługują na coś lepszego niż terminal.",
    ctaSub:
      "RuCode jest darmowy, open source i szybki. Zainstaluj go, podłącz harness, za który już płacisz, i pozwól agentom zabrać się do pracy.",
    otherPlatforms: "Inne platformy",
=======
    ctaTitle: ["Twoi agenci zasługują na coś", "lepszego niż terminal."],
>>>>>>> refs/upstream-sync/pin
  },
  download: {
    title: "Pobierz RuCode na macOS, Windows i Linux | RuCode",
    description:
      "Pobierz aplikację desktopową RuCode na macOS, Windows lub Linux. t3.codes to oficjalna strona projektu, z którego wywodzi się RuCode, czyli T3.",
    breadcrumb: "Pobierz",
    heading: "Pobierz RuCode",
    channelLabel: "Kanał wydań",
    stable: "Stabilna",
    nightly: "Nightly",
    intelNote: "Masz Maca z Intelem? {link}.",
    intelLink: "Pobierz wersję x64",
    linuxNote:
      "Aby korzystać z aktualizacji w aplikacji, zainstaluj pakiet .deb lub uruchom plik AppImage bezpośrednio. Rozpakowane kopie nie mogą się same aktualizować.",
    mobile: "Mobile",
    iphoneIpad: "iPhone i iPad",
    terminal: "Terminal",
    tryOnce: "Albo wypróbuj bez instalacji:",
    allBuilds: "Wszystkie wersje znajdziesz na: {link}",
    releasesPage: "stronie wydań na GitHubie",
    builtAgo: "Zbudowano {age}",
    releasesFallback: "Wydania",
  },
};
