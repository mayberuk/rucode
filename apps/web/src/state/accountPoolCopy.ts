import type { AccountPoolError } from "@t3tools/contracts/accountPools";
import type { AccountSwitchCause } from "@t3tools/contracts/accountSwitching";
import { msg, part, plural, type Msg } from "gt-react";

const memoryUnavailable = msg("The pool's memory folder could not be used.");

export const accountPoolCopy = {
  page: {
    title: msg("Accounts"),
    view: msg("Show accounts as"),
    map: msg({ context: "view switch: show machines as a diagram" })`Map`,
    list: msg({ context: "view switch: show items as a list" })`List`,
    pools: msg("Pools"),
    lines: msg("Each line runs from a machine to the pool its new threads use."),
    dragCircle: msg("Drag a circle to another pool to change it."),
    startsHere: msg("New threads start here"),
    details: msg("Details"),
    add: msg("Add"),
    account: msg("Account"),
    newAccount: msg("New account"),
    newPool: msg("New pool"),
    allMachines: msg("All machines"),
    zoomOut: msg("Zoom out"),
    zoomIn: msg("Zoom in"),
    fit: msg("Fit"),
    usedBy: (machines: string) => msg`Used by ${{ machines }}`,
    loading: msg("Loading accounts…"),
    empty: msg("No accounts yet"),
    emptyMeans: msg("A pool is a group of accounts that take turns."),
    failed: msg("Could not load accounts."),
    retry: msg("Retry"),
    accountInPool: (account: string, pool: string) => msg`${{ account }} in ${{ pool }}`,
  },
  poolDetails: {
    pool: msg("Pool"),
    editName: msg("Edit name"),
    switchAutomatically: msg("Switch automatically"),
    switchMeans: msg("Moves threads to another account when one runs low."),
    keepAtLeast: msg("Keep at least"),
    less: msg({ context: "button, lowers the amount an account keeps" })`Less`,
    more: msg({ context: "button, raises the amount an account keeps" })`More`,
    backup: msg("Backup"),
    backupInOrder: msg("Backup, in this order"),
    moveUp: msg("Move up"),
    moveDown: msg("Move down"),
    machines: msg("Machines"),
    now: msg("Now"),
    waiting: msg("Waiting"),
    addAccount: msg("Add account"),
    deletePool: msg("Delete pool"),
    replaceFirst: {
      personal: (provider: string) =>
        msg`First make another ${{ provider }} pool with a personal account in it. This pool's threads will move there.`,
      company: (provider: string, account: string) =>
        msg`First make another ${{ provider }} pool with an account from the same company as ${{ account }} in it. This pool's threads will move there.`,
      companyUnnamed: (provider: string) =>
        msg`First make another ${{ provider }} pool with an account from the same company in it. This pool's threads will move there.`,
      empty: (provider: string) =>
        msg`First make another empty ${{ provider }} pool. This pool's threads will move there.`,
    },
    noAccounts: msg("This pool has no accounts yet."),
    noMachine: msg("No machine uses this pool."),
    keeps: (percent: number) => msg`keeps ${{ percent }}%`,
    followPoolKeep: (percent: number) => msg`Use the pool's ${{ percent }}%`,
    keepMeans: msg("Pauses when this much of the 5 hours or the week is left."),
    backupMeans: msg("Runs only when the others can't."),
    order: msg("The account whose week resets soonest runs first. Backup accounts run last."),
    nextAround: (account: string, time: string) => msg`Next is ${{ account }}, about ${{ time }}`,
    nextResetAround: (time: string) => msg`Next is a reset, about ${{ time }}`,
    forTwoDays: (account: string) => msg`${{ account }} for the next two days`,
    forecastFrom: (account: string, time: string) => msg`${{ account }} from ${{ time }}`,
    forecastRange: (account: string, start: string, end: string) =>
      msg`${{ account }}, ${{ start }} to ${{ end }}`,
  },
  accountDetails: {
    fiveHours: msg("5 hours"),
    week: msg("Week"),
    signedIn: msg("Signed in"),
    addToAnother: msg("Add to another pool"),
    signedInOn: msg("Signed in on"),
    signIn: msg("Sign in"),
    signOut: msg("Sign out"),
    removeAccount: msg("Remove account"),
    changeIcon: msg("Change icon"),
    changeColor: msg("Change color"),
    inPool: (pool: string) => msg`In ${{ pool }}`,
    removeFromPool: (pool: string) => msg`Remove from ${{ pool }}`,
    left: (percent: number) => msg`${{ percent }}% left`,
    signInAgain: (machine: string) => msg`Sign in again on ${{ machine }}`,
    signedOut: (account: string) => msg`${{ account }} signed out`,
  },
  machineDetails: {
    accountsHere: msg("Accounts here"),
    allowedHere: msg("Allowed here"),
    anyAccount: msg("Any account"),
    choosePool: (machine: string) => msg`Choose the pool ${{ machine }} uses`,
    dragToPool: msg("Drag to another pool"),
  },
  dialogs: {
    cancel: msg("Cancel"),
    close: msg("Close"),
    save: msg("Save"),
    createPool: msg("Create pool"),
    name: msg("Name"),
    provider: msg("Provider"),
    replacementPool: msg("Replacement pool"),
    addToPool: (account: string, pool: string) => msg`Add ${{ account }} to ${{ pool }}`,
    deletePool: (pool: string) => msg`Delete ${{ pool }}?`,
    deletePoolImpact: (threads: number, projects: number, machines: number) =>
      msg`${plural({ threads }, { one: part`${{ threads }} thread`, other: part`${{ threads }} threads` })}, ${plural({ projects }, { one: part`${{ projects }} project`, other: part`${{ projects }} projects` })}, and ${plural({ machines }, { one: part`${{ machines }} machine`, other: part`${{ machines }} machines` })} will move to the replacement pool.`,
    removeAccount: (account: string) => msg`Remove ${{ account }}?`,
    removeAccountImpact: (threads: number) =>
      msg`${plural({ threads }, { one: part`${{ threads }} thread uses this account.`, other: part`${{ threads }} threads use this account.` })}`,
    removeAccountOffline: msg("An offline machine will keep using this account until it connects."),
    useAccount: (account: string) => msg`Use ${{ account }}`,
    companyToPersonal: (account: string, pool: string) =>
      msg`${{ account }}'s admins may be able to read conversations that move to it, and ${{ pool }}'s project memory. ${{ account }} may also get usage records for that work.`,
    personalToCompany: msg("Conversations in this pool can run on your personal plan."),
    companyInThread: (account: string, pool: string) =>
      msg`${{ account }}'s admins may be able to read this conversation, and ${{ pool }}'s project memory. ${{ account }} may also get usage records for that work.`,
    shortenFirst: msg("Shorten this conversation first?"),
    shortenAndMove: msg("Shorten and move"),
    moveWithoutShortening: msg("Move without shortening"),
  },
  withoutPools: {
    notInPools: msg("Not in pools"),
    openEnvironments: msg("Open Environments"),
  },
  firstOpen: {
    notice: msg("Your accounts are now in pools. Nothing was signed out."),
    undo: msg("Undo"),
    dismiss: msg("Dismiss"),
    converting: msg("Moving your accounts into pools…"),
    convertAgain: msg("Move into pools"),
  },
  menu: {
    automatic: msg("Automatic"),
    pool: msg("Pool"),
    openAccounts: msg("Open Accounts"),
    nextTurn: msg("Runs next"),
    noAccount: msg("No account"),
    unpinAndUse: (account: string) => msg`Unpin and use ${{ account }}`,
    unpin: msg("Unpin"),
    outsidePool: (pool: string) => msg`Outside ${{ pool }}`,
    runsNow: (account: string) => msg`Runs on ${{ account }} now.`,
    pinTo: (account: string) => msg`Pin to ${{ account }}`,
    spendKept: (pool: string | null, percent: number) =>
      pool === null
        ? msg`This uses the ${{ percent }}% left that is kept back.`
        : msg`This uses the ${{ percent }}% left that ${{ pool }} keeps.`,
    pinned: (account: string) => msg`Uses all of ${{ account }}, then waits for it.`,
    backTo: (account: string, time: string) => msg`Back to ${{ account }}, ${{ time }}.`,
    onlySignedIn: (account: string) => msg`Only ${{ account }} is signed in here.`,
    next: (account: string) => msg`Next is ${{ account }}.`,
    nextBack: (account: string, time: string) => msg`Next is ${{ account }}, back ${{ time }}.`,
    waitsAfterThis: (account: string) =>
      msg`When ${{ account }} runs out, this thread waits for it.`,
    orderWithBackup: msg(
      "The account whose week resets soonest runs first. Backup accounts run last.",
    ),
    pickedUntil: (account: string, percent: number) =>
      msg`Stays on ${{ account }} until ${{ percent }}% is left, then Automatic.`,
    runsUntil: (account: string, percent: number, next: string) =>
      msg`Runs on ${{ account }} until ${{ percent }}% is left, then ${{ next }}.`,
    runsThen: (account: string, next: string) => msg`Runs on ${{ account }}, then ${{ next }}.`,
    nextTurnOn: (account: string) => msg`Next turn runs on ${{ account }}`,
    choosePool: msg("This thread will use the accounts in the pool you choose."),
    offline: msg("This machine is offline, so its account can’t be changed now."),
  },
  markers: {
    why: msg("Why this thread moved"),
    moved: (from: string, to: string) => msg`Moved from ${{ from }} to ${{ to }}`,
    downTo: (from: string, percent: number, to: string) =>
      msg`Now on ${{ to }} · ${{ from }} was down to ${{ percent }}%`,
    reachedLimit: (from: string, to: string) =>
      msg`Now on ${{ to }} · ${{ from }} reached its limit`,
    continued: (from: string, to: string) =>
      msg`Continued on ${{ to }} · ${{ from }} ran out mid-turn`,
    companyAccount: (from: string, percent: number, to: string) =>
      msg`Now on ${{ to }}, a company account · ${{ from }} was down to ${{ percent }}%`,
    summary: (from: string, percent: number, to: string) =>
      msg`Now on ${{ to }}, with a summary of this thread · ${{ from }} was down to ${{ percent }}%`,
    movedToCompany: (from: string, to: string) =>
      msg`Moved from ${{ from }} to ${{ to }}, a company account`,
    movedWithSummary: (from: string, to: string) =>
      msg`Moved from ${{ from }} to ${{ to }}, with a summary of this thread`,
    movedWhileIdle: msg(
      "This thread was idle for a while, so it moved to the account that runs first.",
    ),
    leftAndBack: (percent: number, time: string) => msg`${{ percent }}% left, back ${{ time }}`,
    causes: {
      keepReached: msg("The previous account reached the amount you chose to keep."),
      limited: msg("The previous account reached its limit."),
      limitedMidTurn: msg("The previous account ran out mid-turn."),
      signInLost: msg("The previous account's sign-in ended."),
      removedFromPool: msg("The previous account was removed from this pool."),
      modelMissing: msg("The previous account could not use this model."),
      leftBackup: msg("An account ahead of Backup can run again."),
      cacheExpired: msg("The previous account's cache expired."),
      picked: msg("You picked an account for this thread."),
      pinned: msg("You pinned this thread to an account."),
      poolChanged: msg("This thread changed pools."),
      returnedAfterReset: msg("The account is back after its reset."),
      notAllowedHere: msg("The previous account cannot run on this machine."),
      memoryUnavailable,
    } satisfies Record<AccountSwitchCause, string | Msg>,
  },
  banners: {
    chooseAccount: msg("Choose account"),
    useLast: (account: string, percent: number) =>
      msg`Use the ${{ percent }}% left on ${{ account }}`,
    nextTurnOn: (account: string) => msg`The next turn runs on ${{ account }}.`,
    shortenFirst: msg({
      context: "button, shortens a conversation before it moves",
    })`Shorten first`,
    shortenWhy: (account: string) =>
      msg`Moving reloads this long conversation on ${{ account }}. Shortening it first uses less.`,
  },
  addAccount: {
    noneRegistered: msg("No account is registered on the selected machines."),
    addProviderAccount: (provider: string) => msg`Add a ${{ provider }} account`,
    signInOn: msg("Sign in on"),
    offline: msg("Offline"),
    noMachine: msg("No machine is connected."),
    keptName: (account: string) =>
      msg`This account is already saved as ${{ account }}. It keeps that name.`,
    signInTo: (account: string) => msg`Sign in to ${{ account }}`,
    openSignIn: msg("Open sign-in"),
    whenBackOnline: msg("When it’s back online"),
    skipMachine: msg("Skip this machine"),
    continue: msg("Continue"),
    poolAfterSignIn: msg("RuCode picks the pool after you sign in."),
    needsName: msg("Type a name to sign in"),
    needsMachine: msg("Choose a machine that is online"),
  },
  projectSettings: {
    claudePool: msg("Claude pool"),
    codexPool: msg("Codex pool"),
    newThreads: msg("New threads in this project"),
    sameAsMachine: msg("Same as machine"),
    accountsForNewThreads: msg("The accounts new threads in this project can use."),
  },
  threadDetails: {
    account: msg("Account"),
    afterThat: msg("After that"),
    pool: msg("Pool"),
    waitsUntilBack: (account: string) => msg`Waits until ${{ account }} is back.`,
    nextIfBack: (account: string, backup: string) =>
      msg`${{ account }} if it’s back, or ${{ backup }}`,
    machineDefault: (machine: string) => msg`${{ machine }} default`,
    projectDefault: msg("Project default"),
    parentPool: msg("From the parent thread"),
    threadPool: msg("Chosen for this thread"),
    whenDownTo: (account: string, percent: number) =>
      msg`When ${{ account }} is down to ${{ percent }}%`,
  },
  usage: {
    noPool: (provider: string) => msg`${{ provider }}, not in a pool`,
  },
  modelPicker: {
    runsOn: (account: string) => msg`runs on ${{ account }}`,
    pinnedModelMissing: (account: string, model: string) =>
      msg`This thread is pinned to ${{ account }}, which cannot use ${{ model }}.`,
  },
  errors: {
    editFailed: msg("Could not save the account pool change."),
    editOutcomeUnknown: msg("The change may not have been saved."),
    signInFailed: msg("Could not sign in. Try again."),
    unpinFirst: (account: string) => msg`${{ account }} is pinned to this thread. Unpin it first.`,
    updateMachine: (machine: string) => msg`Update ${{ machine }} before moving this thread there.`,
    reasons: {
      crossingNotAccepted: msg("Review the warning and confirm again."),
      poolNotFound: msg("This pool could not be found."),
      accountNotFound: msg("This account could not be found."),
      replacementRequired: msg("Choose a replacement pool before deleting this one."),
      providerMismatch: msg("The account and pool must use the same provider."),
      personRequired: msg("A person needs to make this change."),
      stillSignedIn: msg("Sign out of this account on every machine before removing it."),
      bookReadOnly: msg("Account pool changes cannot be saved on this machine."),
      nothingToUndo: msg("There is no pool conversion to undo."),
    } satisfies Record<AccountPoolError["reason"], string | Msg>,
  },
};
