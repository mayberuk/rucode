import type { Messages } from "./en";

export const fr: Messages = {
  layout: {
<<<<<<< HEAD
    defaultTitle: "RuCode",
    defaultDescription: "RuCode. Le poste de pilotage open source pour agents de codage.",
    socialImageAlt:
      "RuCode : le poste de pilotage open source pour agents de codage, avec Claude Code, Codex, OpenCode, Grok Build, Muse Code et Antigravity.",
    homeLabel: "Accueil RuCode",
=======
    defaultTitle: "RuCode",
    defaultDescription: "RuCode. La meilleure façon de gérer vos agents.",
    socialImageAlt:
      "RuCode : la meilleure façon de gérer vos agents. Claude Code, Codex, OpenCode, Grok Build, Muse Code, Antigravity",
    homeLabel: "Accueil RuCode",
>>>>>>> refs/upstream-sync/pin
    docs: "Docs",
    webApp: "Appli web",
    download: "Télécharger",
    starsLabel: "Mettre une étoile à RuCode sur GitHub, {stars} étoiles",
    githubStars: "{stars} étoiles sur GitHub",
    language: "Langue",
    mitLicensed: "Licence MIT",
    iosApp: "App iOS",
    androidApp: "App Android",
    terms: "Conditions",
    privacy: "Confidentialité",
    security: "Sécurité",
  },
  home: {
<<<<<<< HEAD
    title: "RuCode | Le poste de pilotage open source pour agents de codage",
    description: "RuCode. Le poste de pilotage open source pour agents de codage.",
    heroTitle: ["Le poste de pilotage", "open source", "pour agents de codage."],
    heroSub:
      "Orchestrez Claude Code, Codex, Antigravity, OpenCode, Grok Build et Muse Code depuis une seule interface. Utilisez votre propre abonnement. Forkez tout le projet.",
=======
    title: "RuCode | La meilleure façon de gérer vos agents",
    description: "RuCode. La meilleure façon de gérer vos agents.",
    heroTitle: ["La meilleure façon", "de gérer", "vos agents."],
    heroSub: "Conçu pour vos ordinateurs, vos agents et {subs}. RuCode fonctionne avec tout.",
    heroSubs: "vos abonnements",
>>>>>>> refs/upstream-sync/pin
    downloadForMac: "Télécharger pour macOS",
    downloadForWindows: "Télécharger pour Windows",
    downloadForLinux: "Télécharger pour Linux",
    downloadForIos: "Télécharger pour iOS",
    downloadForAndroid: "Télécharger pour Android",
    desktop: "Ordinateur",
    heroSource: "Volez notre code",
    appOfTheYear: "App de l'année",
    sourceLink: "Volez notre code (légalement)",
    screenshotAlt:
      "RuCode exécutant des sous-agents Claude, Codex, Muse et Gemini dans un même fil",
    endorsementsTitle: "Toléré par plus de {users} devs",
<<<<<<< HEAD
    endorsementsSub: "Certains en ont même dit du bien sur X.",
    endorsementsLabel: "Avis de développeurs",
    readPost: "Lire le post de {handle} sur X",
    harnessTitle: "Apportez votre abonnement",
    harnessBody:
      "RuCode ne revend pas de tokens. Branchez Claude Code, Codex, Antigravity, OpenCode, Grok Build ou Muse Code avec les identifiants que vous avez déjà. Nous les orchestrons, vous gardez votre abonnement.",
    googleSignIn: "Connexion Google",
    harnessPoints: [
      "Aucune clé revendue. Aucun quota imposé.",
      "Changez de modèle en cours de fil.",
      "De nouveaux agents chaque semaine.",
    ],
    gitVisualLabel:
      "Illustration du flux Git de RuCode : relire un diff, commiter et pousser les modifications, puis ouvrir une pull request.",
    prReady: "Prête",
    prCommits: "3 commits",
    viewDiff: "Voir le diff",
    openPullRequest: "Ouvrir la pull request",
    commitPush: "Commit et push",
    gitTitle: "Un bouton pour commiter, pousser et ouvrir une PR.",
    gitBody:
      "Chaque fil d'agent écrit dans sa propre branche. Quand c'est bon, un bouton ouvre la PR sur GitHub avec un titre, une description et un changelog générés. Plus besoin de jongler dans le terminal.",
    gitPoints: [
      "Titres et descriptions de PR générés automatiquement",
      "Revue du diff intégrée avant de pousser",
      "PR en brouillon, empilées ou amendées",
      "Fonctionne avec votre authentification GitHub actuelle",
    ],
=======
    harnessTitle: ["Apportez votre", "abonnement."],
    googleSignIn: "Connexion Google",
    browserSignIn: "Connexion dans le navigateur",
    phoneAlt: "RuCode sur un téléphone, avec les fils d'agents de trois machines",
    phonesTitle: ["Notre app gagne des prix,", "les leurs chargent encore"],
    phoneCaptions: {
      threads: "Tous les agents, toutes les machines, une seule boîte.",
      thread: "Parlez à l'agent, pas à l'ordinateur.",
      review: "Relisez chaque ligne avant qu'elle parte.",
      terminal: "Un vrai terminal, dans votre poche.",
    },
    liveActivityAlt:
      "Activité en direct sur l'écran verrouillé : 3 agents actifs, 2 demandent votre attention",
    relayTitle: ["Utilisez tous vos agents et", "tous vos ordinateurs ensemble"],
    relayPrompt:
      "J'aime ta proposition. Demande à {astra} de la relire et à {neon} de la coder sur {mac}",
    relayMachines: { phone: "Votre téléphone", linux: "PC Linux" },
    relaySteps: {
      ask: "Demande une relecture à Astra",
      review: "Trouve une faille dans le plan",
      fix: "La corrige et passe le plan à Neon",
      build: "Construit le tout",
      done: "C'est prêt à essayer.",
    },
    relayDone: "Terminé",
>>>>>>> refs/upstream-sync/pin
    openTitle: "Si quelque chose ne vous plaît pas, forkez-le.",
    openLead: "Chaque ligne est open source.",
    openPoints: [
      { lead: "Changez l'interface.", rest: "Personnalisez chaque écran à votre goût." },
      { lead: "Ajoutez un agent.", rest: "Branchez vos propres outils, modèles et workflows." },
      {
        lead: "Publiez votre propre version.",
        rest: "Hébergez-la vous-même ou distribuez-la sous votre nom.",
      },
    ],
<<<<<<< HEAD
    stars: "{stars} étoiles",
    forkOnGithub: "Forker sur GitHub",
    browseSource: "Parcourir le code",
    ctaTitle: "Vos agents méritent mieux qu'un terminal.",
    ctaSub:
      "RuCode est gratuit, open source et rapide. Installez-le, branchez l'outil auquel vous êtes déjà abonné et laissez vos agents se mettre au travail.",
    otherPlatforms: "Autres plateformes",
=======
    ctaTitle: ["Vos agents méritent", "mieux qu'un terminal."],
>>>>>>> refs/upstream-sync/pin
  },
  download: {
    title: "Télécharger RuCode pour macOS, Windows et Linux | RuCode",
    description:
      "Téléchargez l'app de bureau RuCode pour macOS, Windows ou Linux. t3.codes est le site officiel du projet d'origine, T3.",
    breadcrumb: "Télécharger",
    heading: "Télécharger RuCode",
    channelLabel: "Canal de publication",
    stable: "Stable",
    nightly: "Nightly",
    intelNote: "Sur un Mac Intel ? {link}.",
    intelLink: "Téléchargez la version x64",
    linuxNote:
      "Pour les mises à jour intégrées, installez le paquet .deb ou lancez directement l’AppImage. Les copies extraites ne peuvent pas se mettre à jour seules.",
    mobile: "Mobile",
    iphoneIpad: "iPhone et iPad",
    terminal: "Terminal",
    tryOnce: "Ou essayez-le sans rien installer :",
    allBuilds: "Toutes les versions sont sur la {link}",
    releasesPage: "page des releases GitHub",
    builtAgo: "Compilé {age}",
    releasesFallback: "Versions",
  },
};
