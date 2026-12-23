import type { Messages } from "./en";

export const ja: Messages = {
  layout: {
<<<<<<< HEAD
    defaultTitle: "RuCode",
    defaultDescription: "RuCode。オープンソースのコーディングエージェント制御プレーン。",
    socialImageAlt:
      "RuCode：オープンソースのコーディングエージェント制御プレーン。Claude Code、Codex、OpenCode、Grok Build、Muse Code、Antigravity に対応。",
    homeLabel: "RuCode ホーム",
=======
    defaultTitle: "RuCode",
    defaultDescription: "RuCode。エージェントの管理なら、これが一番。",
    socialImageAlt:
      "RuCode：エージェントの管理なら、これが一番。Claude Code, Codex, OpenCode, Grok Build, Muse Code, Antigravity",
    homeLabel: "RuCode ホーム",
>>>>>>> refs/upstream-sync/pin
    docs: "ドキュメント",
    webApp: "Webアプリ",
    download: "ダウンロード",
    starsLabel: "GitHub で RuCode にスターを付ける（{stars} スター）",
    githubStars: "GitHub スター {stars}",
    language: "言語",
    mitLicensed: "MIT ライセンス",
    iosApp: "iOS アプリ",
    androidApp: "Android アプリ",
    terms: "利用規約",
    privacy: "プライバシー",
    security: "セキュリティ",
  },
  home: {
<<<<<<< HEAD
    title: "RuCode | オープンソースのコーディングエージェント制御プレーン",
    description: "RuCode。オープンソースのコーディングエージェント制御プレーン。",
    heroTitle: ["オープンソースの", "コーディングエージェント", "制御プレーン。"],
    heroSub:
      "Claude Code、Codex、Antigravity、OpenCode、Grok Build、Muse Code をひとつの画面からオーケストレーション。サブスクリプションは手持ちのものをそのまま。まるごとフォークも自由です。",
=======
    title: "RuCode | エージェントの管理なら、これが一番",
    description: "RuCode。エージェントの管理なら、これが一番。",
    heroTitle: ["エージェントの", "管理なら、", "これが一番。"],
    heroSub: "あなたのマシン、エージェント、そして{subs}のために。RuCode は何とでもつながります。",
    heroSubs: "サブスク",
>>>>>>> refs/upstream-sync/pin
    downloadForMac: "macOS 版をダウンロード",
    downloadForWindows: "Windows 版をダウンロード",
    downloadForLinux: "Linux 版をダウンロード",
    downloadForIos: "iOS 版をダウンロード",
    downloadForAndroid: "Android 版をダウンロード",
    desktop: "デスクトップ",
    heroSource: "コードを盗もう",
    appOfTheYear: "今年のベストアプリ",
    sourceLink: "コードを盗もう（合法的に）",
    screenshotAlt:
      "ひとつのスレッドで Claude、Codex、Muse、Gemini のサブエージェントを動かす RuCode",
    endorsementsTitle: "{users}人以上の開発者たちが「悪くない」と言っています",
<<<<<<< HEAD
    endorsementsSub: "温かいツイートまでいただいています。",
    endorsementsLabel: "開発者の声",
    readPost: "X で {handle} の投稿を読む",
    harnessTitle: "サブスクは持ち込みで",
    harnessBody:
      "RuCode はトークンの上乗せ販売を行いません。すでにお持ちの認証情報で、Claude Code、Codex、Antigravity、OpenCode、Grok Build、Muse Code をつなぐだけ。RuCode は制御プレーンのみを提供。プランは今のままで。",
    googleSignIn: "Google でサインイン",
    harnessPoints: [
      "キーの再販なし。使用量の上限なし。",
      "スレッドの途中でモデルを切り替え。",
      "対応エージェントは毎週追加。",
    ],
    gitVisualLabel:
      "RuCode の Git ワークフローの図：diff を確認し、変更をコミットしてプッシュし、プルリクエストを作成する。",
    prReady: "準備完了",
    prCommits: "3 コミット",
    viewDiff: "diff を表示",
    openPullRequest: "プルリクエストを作成",
    commitPush: "コミット＆プッシュ",
    gitTitle: "ボタンひとつでコミット、プッシュ、PR 作成。",
    gitBody:
      "エージェントのスレッドはそれぞれ専用のブランチに書き込みます。仕上がったら、ボタンひとつで GitHub に PR を作成。タイトル、本文、変更履歴も自動で生成されます。ターミナルでの面倒な操作は不要です。",
    gitPoints: [
      "PR のタイトルと本文を自動生成",
      "プッシュ前にインラインで diff をレビュー",
      "ドラフト PR、スタック PR、PR の修正",
      "既存の GitHub 認証をそのまま利用",
    ],
=======
    harnessTitle: ["サブスクは", "持ち込みで"],
    googleSignIn: "Google でサインイン",
    browserSignIn: "ブラウザでサインイン",
    phoneAlt: "3 台のマシンのエージェントスレッドを一覧表示するスマホ版 RuCode",
    phonesTitle: ["うちのアプリは賞を獲得。", "よそのはまだ読み込み中"],
    phoneCaptions: {
      threads: "すべてのエージェントとマシンを、ひとつの受信箱に。",
      thread: "話す相手はノート PC ではなくエージェント。",
      review: "出荷前に、すべての行を確認。",
      terminal: "本物のターミナルをポケットに。",
    },
    liveActivityAlt: "ロック画面のライブアクティビティ：稼働中のエージェント 3 件、要対応 2 件",
    relayTitle: ["すべてのエージェントと", "すべてのマシンを一緒に"],
    relayPrompt: "その案でいこう。{astra} にレビューさせて、{neon} に {mac} で作らせて",
    relayMachines: { phone: "スマホ", linux: "Linux マシン" },
    relaySteps: {
      ask: "Astra にレビューを依頼",
      review: "案の穴を発見",
      fix: "直して Neon に渡す",
      build: "実装する",
      done: "もう試せます。",
    },
    relayDone: "完了",
>>>>>>> refs/upstream-sync/pin
    openTitle: "気に入らなければ、フォークすればいい。",
    openLead: "コードはすべてオープンソース。",
    openPoints: [
      { lead: "UI を変える。", rest: "あらゆる画面を好みのスタイルに。" },
      { lead: "エージェントを追加する。", rest: "独自のツール、モデル、フローを組み込めます。" },
      {
        lead: "自分のビルドを出す。",
        rest: "セルフホストも、自分の名前での公開も自由です。",
      },
    ],
<<<<<<< HEAD
    stars: "{stars} スター",
    forkOnGithub: "GitHub でフォーク",
    browseSource: "ソースを見る",
    ctaTitle: "あなたのエージェントに、ターミナルよりふさわしい場所を。",
    ctaSub:
      "RuCode は無料、オープンソースで、高速です。インストールしたら、お使いのハーネスをつなぐだけ。すぐに仕事に取り掛かれます。",
    otherPlatforms: "ほかのプラットフォーム",
=======
    ctaTitle: ["あなたのエージェントに、", "ターミナルよりふさわしい場所を。"],
>>>>>>> refs/upstream-sync/pin
  },
  download: {
    title: "RuCode をダウンロード（macOS、Windows、Linux）| RuCode",
    description:
      "RuCode デスクトップアプリ（macOS、Windows、Linux）をダウンロードできます。t3.codes は、元のプロジェクトである T3 の公式サイトです。",
    breadcrumb: "ダウンロード",
    heading: "RuCode をダウンロード",
    channelLabel: "リリースチャンネル",
    stable: "安定版",
    nightly: "Nightly",
    intelNote: "Intel Mac をお使いですか？　{link}。",
    intelLink: "x64 版をダウンロード",
    linuxNote:
      "アプリ内で更新するには、.deb をインストールするか、AppImage を直接実行してください。展開したコピーはアプリ内で更新できません。",
    mobile: "モバイル",
    iphoneIpad: "iPhone と iPad",
    terminal: "ターミナル",
    tryOnce: "インストールせずに試すなら：",
    allBuilds: "すべてのビルド：{link}",
    releasesPage: "GitHub のリリースページ",
    builtAgo: "{age}にビルド",
    releasesFallback: "リリース",
  },
};
