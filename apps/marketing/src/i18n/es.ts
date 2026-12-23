import type { Messages } from "./en";

export const es: Messages = {
  layout: {
<<<<<<< HEAD
    defaultTitle: "RuCode",
    defaultDescription:
      "RuCode. El panel de control de código abierto para agentes de programación.",
    socialImageAlt:
      "RuCode: el panel de control de código abierto para agentes de programación, con Claude Code, Codex, OpenCode, Grok Build, Muse Code y Antigravity.",
    homeLabel: "Inicio de RuCode",
=======
    defaultTitle: "RuCode",
    defaultDescription: "RuCode. La mejor forma de gestionar tus agentes.",
    socialImageAlt:
      "RuCode: la mejor forma de gestionar tus agentes. Claude Code, Codex, OpenCode, Grok Build, Muse Code, Antigravity",
    homeLabel: "Inicio de RuCode",
>>>>>>> refs/upstream-sync/pin
    docs: "Docs",
    webApp: "App web",
    download: "Descargar",
    starsLabel: "Dale una estrella a RuCode en GitHub, {stars} estrellas",
    githubStars: "{stars} estrellas en GitHub",
    language: "Idioma",
    mitLicensed: "Licencia MIT",
    iosApp: "App para iOS",
    androidApp: "App para Android",
    terms: "Términos",
    privacy: "Privacidad",
    security: "Seguridad",
  },
  home: {
<<<<<<< HEAD
    title: "RuCode | El panel de control de código abierto para agentes de programación",
    description: "RuCode. El panel de control de código abierto para agentes de programación.",
    heroTitle: ["El panel de control", "de código abierto", "para agentes de código."],
    heroSub:
      "Orquesta Claude Code, Codex, Antigravity, OpenCode, Grok Build y Muse Code desde un solo lugar. Usa tu propia suscripción. Haz un fork del proyecto entero.",
=======
    title: "RuCode | La mejor forma de gestionar tus agentes",
    description: "RuCode. La mejor forma de gestionar tus agentes.",
    heroTitle: ["La mejor forma", "de gestionar", "tus agentes."],
    heroSub: "Hecho para tus equipos, tus agentes y {subs}. RuCode funciona con todo.",
    heroSubs: "tus suscripciones",
>>>>>>> refs/upstream-sync/pin
    downloadForMac: "Descargar para macOS",
    downloadForWindows: "Descargar para Windows",
    downloadForLinux: "Descargar para Linux",
    downloadForIos: "Descargar para iOS",
    downloadForAndroid: "Descargar para Android",
    desktop: "Escritorio",
    heroSource: "Roba nuestro código",
    appOfTheYear: "App del año",
    sourceLink: "Roba nuestro código (legalmente)",
<<<<<<< HEAD
    alsoOnPhone: "También en tu teléfono:",
    screenshotAlt: "RuCode ejecutando subagentes de Claude, Codex, Muse y Gemini en un mismo hilo",
    endorsementsTitle: "Tolerado por más de {users} desarrolladores",
    endorsementsSub: "Algunos hasta tuitearon cosas buenas.",
    endorsementsLabel: "Opiniones de desarrolladores",
    readPost: "Leer la publicación de {handle} en X",
    harnessTitle: "Trae tu propia suscripción",
    harnessBody:
      "RuCode no revende tokens. Conecta Claude Code, Codex, Antigravity, OpenCode, Grok Build o Muse Code con las credenciales que ya tienes. Nosotros los orquestamos, tú conservas tu plan.",
    googleSignIn: "Inicio de sesión con Google",
    harnessPoints: [
      "Sin venta de claves. Sin límites de cuota.",
      "Cambia de modelo a mitad del hilo.",
      "Nuevas integraciones cada semana.",
    ],
    gitVisualLabel:
      "Ilustración del flujo de Git en RuCode: revisar un diff, hacer commit y push de los cambios y abrir un pull request.",
    prReady: "Listo",
    prCommits: "3 commits",
    viewDiff: "Ver diff",
    openPullRequest: "Abrir pull request",
    commitPush: "Commit y push",
    gitTitle: "Un botón para hacer commit, push y abrir un PR.",
    gitBody:
      "Cada hilo de agente escribe en su propia rama. Cuando está listo, un botón abre el PR en GitHub con título, descripción y changelog generados. Sin malabares en la terminal.",
    gitPoints: [
      "Títulos y descripciones de PR generados automáticamente",
      "Revisa el diff en la app antes de hacer push",
      "Crea PRs en borrador, apílalos o modifícalos",
      "Funciona con tu autenticación de GitHub actual",
    ],
=======
    screenshotAlt: "RuCode ejecutando subagentes de Claude, Codex, Muse y Gemini en un mismo hilo",
    endorsementsTitle: "Tolerado por más de {users} desarrolladores",
    harnessTitle: ["Trae tu propia", "suscripción."],
    googleSignIn: "Inicio de sesión con Google",
    browserSignIn: "Inicio de sesión en el navegador",
    phoneAlt: "RuCode en un teléfono con hilos de agentes de tres máquinas",
    phonesTitle: ["Nuestra app gana premios,", "las suyas siguen cargando"],
    phoneCaptions: {
      threads: "Todos los agentes y máquinas en una sola bandeja.",
      thread: "Habla con el agente, no con el portátil.",
      review: "Lee cada línea antes de publicarla.",
      terminal: "Una terminal de verdad en tu bolsillo.",
    },
    liveActivityAlt:
      "Actividad en vivo en la pantalla de bloqueo: 3 agentes activos, 2 necesitan atención",
    relayTitle: ["Usa todos tus agentes y", "todos tus equipos juntos"],
    relayPrompt: "Me gusta tu propuesta. Que {astra} la revise y {neon} la construya en {mac}",
    relayMachines: { phone: "Tu teléfono", linux: "Equipo Linux" },
    relaySteps: {
      ask: "Le pide una revisión a Astra",
      review: "Encuentra un fallo en el plan",
      fix: "Lo corrige y se lo pasa a Neon",
      build: "Lo construye",
      done: "Ya puedes probarlo.",
    },
    relayDone: "Listo",
>>>>>>> refs/upstream-sync/pin
    openTitle: "Si algo no te gusta, haz un fork.",
    openLead: "Cada línea es de código abierto.",
    openPoints: [
      { lead: "Cambia la interfaz.", rest: "Rediseña cada pantalla a tu gusto." },
      { lead: "Añade un agente.", rest: "Integra tus propias herramientas, modelos y flujos." },
      {
        lead: "Publica tu propia versión.",
        rest: "Alójala tú mismo o publícala con tu propio nombre.",
      },
    ],
<<<<<<< HEAD
    stars: "{stars} estrellas",
    forkOnGithub: "Hacer fork en GitHub",
    browseSource: "Ver el código",
    ctaTitle: "Tus agentes merecen algo mejor que una terminal.",
    ctaSub:
      "RuCode es gratis, de código abierto y rápido. Instálalo, conecta la herramienta que ya pagas y deja que tus agentes se pongan a trabajar.",
    otherPlatforms: "Otras plataformas",
=======
    ctaTitle: ["Tus agentes merecen algo", "mejor que una terminal."],
>>>>>>> refs/upstream-sync/pin
  },
  download: {
    title: "Descarga RuCode para macOS, Windows y Linux | RuCode",
    description:
      "Descarga la app de escritorio de RuCode para macOS, Windows o Linux. t3.codes es el sitio oficial del proyecto original, T3.",
    breadcrumb: "Descargar",
    heading: "Descargar RuCode",
    channelLabel: "Canal de versiones",
    stable: "Estable",
    nightly: "Nightly",
    intelNote: "¿Tienes un Mac con Intel? {link}.",
    intelLink: "Descarga la versión x64",
    linuxNote:
      "Para actualizar desde la aplicación, instala el paquete .deb o ejecuta la AppImage directamente. Las copias extraídas no pueden actualizarse solas.",
    mobile: "Móvil",
    iphoneIpad: "iPhone y iPad",
    terminal: "Terminal",
    tryOnce: "O pruébalo sin instalar nada:",
    allBuilds: "Todas las compilaciones están en la {link}",
    releasesPage: "página de versiones de GitHub",
    builtAgo: "Compilada {age}",
    releasesFallback: "Versiones",
  },
};
