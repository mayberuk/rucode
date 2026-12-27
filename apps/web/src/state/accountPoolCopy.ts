import type { AccountPoolError, AccountRunWait, AccountSwitchCause } from "@t3tools/contracts";
import { msg, part, plural, type Msg } from "gt-react";

const memoryUnavailable = msg("The pool's memory folder could not be used.");

export const accountPoolCopy = {
  page: {
    title: msg("Accounts"),
    view: msg("Show accounts as"),
    map: msg({ context: "view switch: show machines as a diagram" })`Map`,
    list: msg({ context: "view switch: show items as a list" })`List`,
    pools: msg("Pools"),
    inUse: msg("In use"),
    lines: msg("Each line runs from a machine to the pool its new threads use."),
    dragCircle: msg("Drag a circle to another pool to change it."),
    startsHere: msg("New threads start here"),
    signInUnknown: msg("Sign-in not checked"),
    details: msg("Details"),
    add: msg("Add"),
    account: msg("Account"),
    newPool: msg("New pool"),
    allMachines: msg("All machines"),
    zoomOut: msg("Zoom out"),
    zoomIn: msg("Zoom in"),
    fit: msg("Fit"),
    loading: msg("Loading account pools…"),
    loadingShort: msg("Loading…"),
    empty: msg("No pools yet"),
    failed: msg("Could not load account pools."),
    retry: msg("Retry"),
    accountInPool: (account: string, pool: string) => msg`${{ account }} in ${{ pool }}`,
  },
  poolDetails: {
    pool: msg("Pool"),
    editName: msg("Edit name"),
    switchAutomatically: msg("Switch automatically"),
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
      company: (provider: string) =>
        msg`First make another ${{ provider }} pool with an account from the same company in it. This pool's threads will move there.`,
      empty: (provider: string) =>
        msg`First make another empty ${{ provider }} pool. This pool's threads will move there.`,
    },
    noAccounts: msg("No accounts in this pool yet"),
    nothingForTwoDays: msg("No account here can run in the next two days."),
    keeps: (percent: number) => msg`keeps ${{ percent }}%`,
    followPoolKeep: (percent: number) => msg`Use the pool's ${{ percent }}%`,
    keepMeans: msg("Stops here in the 5 hours and in the week"),
    backupMeans: msg("Runs only when the others can't"),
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
    remove: msg("Remove"),
    signedInOn: msg("Signed in on"),
    signIn: msg("Sign in"),
    signOut: msg("Sign out"),
    notSignedIn: msg("Not signed in"),
    removeAccount: msg("Remove account"),
    changeIcon: msg("Change icon"),
    changeColor: msg("Change color"),
    inPool: (pool: string) => msg`In ${{ pool }}`,
    removeFromPool: (pool: string) => msg`Remove from ${{ pool }}`,
    left: (percent: number) => msg`${{ percent }}% left`,
    back: (time: string) => msg`back ${{ time }}`,
    resets: (time: string) => msg`resets ${{ time }}`,
    signInAgain: (machine: string) => msg`Sign in again on ${{ machine }}`,
    signedOut: (account: string) => msg`${{ account }} signed out`,
    otherAccountOn: (machine: string, account: string) =>
      msg`${{ machine }} is signed in to a different account, so threads there can't use ${{ account }}.`,
    otherOrganizationOn: (machine: string, account: string) =>
      msg`${{ machine }} is signed in to a different organization, so threads there can't use ${{ account }}.`,
    blocks: {
      signedOut: msg("This account is signed out on this machine."),
      otherLogin: msg("This machine is signed in to a different account."),
      checking: msg("RuCode is checking this account."),
      notAllowedHere: msg("This account cannot run on this machine."),
      modelMissing: msg("This account cannot use this model."),
      limited: msg("This account is at its limit."),
      keepReached: msg("This account has reached the amount you chose to keep."),
      memoryUnavailable,
      kindUnsupported: msg("This type of account cannot run a turn yet."),
    },
  },
  machineDetails: {
    accountsHere: msg("Accounts here"),
    allowedHere: msg("Allowed here"),
    anyAccount: msg("Any account"),
    choosePool: (machine: string) => msg`Choose the pool ${{ machine }} uses`,
    dragToPool: msg("Drag to another pool"),
    noPool: msg("No pool chosen"),
    nothingRuns: msg("No account can run now"),
    threads: (count: number) =>
      msg`${plural({ count }, { one: part`${{ count }} thread`, other: part`${{ count }} threads` })}`,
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
    undone: (machine: string) =>
      msg`Accounts on ${{ machine }} are not in pools, so they can't be managed here.`,
    waiting: (machine: string) => msg`Accounts on ${{ machine }} have not moved into pools yet.`,
    failed: (machine: string) =>
      msg`Could not move the accounts on ${{ machine }} into pools. Restart RuCode there to try again.`,
    update: (machine: string) =>
      msg`RuCode on ${{ machine }} needs an update before its accounts can be in pools.`,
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
    nextTurn: msg("Runs next"),
    noAccount: msg("No account"),
    unpinAndUse: (account: string) => msg`Unpin and use ${{ account }}`,
    unpin: msg("Unpin"),
    outsidePool: (pool: string) => msg`Outside ${{ pool }}`,
    notOnMachine: (machine: string) => msg`Not on ${{ machine }}`,
    runsNow: (account: string) => msg`Runs on ${{ account }} now`,
    pinTo: (account: string) => msg`Pin to ${{ account }}`,
    picked: (account: string, percent: number) =>
      msg`Stays on ${{ account }} to ${{ percent }}%, then Automatic`,
    spendKept: (account: string, percent: number) =>
      msg`Uses ${{ account }}'s last ${{ percent }}%, then Automatic`,
    pinned: (account: string) => msg`Uses all of ${{ account }}, then waits for it`,
    backTo: (account: string, time: string) => msg`Back to ${{ account }} ${{ time }}`,
    onlySignedIn: (account: string) => msg`Only ${{ account }} is signed in here`,
    next: (account: string) => msg`Next is ${{ account }}`,
    waitsAfterThis: (account: string) =>
      msg`When ${{ account }} runs out, this thread waits for it`,
    order: msg("The account whose week resets soonest runs first."),
    orderWithBackup: msg(
      "The account whose week resets soonest runs first. Backup accounts run last.",
    ),
    switchingOff: msg("This pool does not switch accounts by itself."),
    pickedUntil: (account: string, percent: number) =>
      msg`Stays on ${{ account }} until ${{ percent }}% is left, then Automatic`,
    runsUntil: (account: string, percent: number, next: string) =>
      msg`Runs on ${{ account }} until ${{ percent }}% is left, then ${{ next }}`,
    runsThen: (account: string, next: string) => msg`Runs on ${{ account }}, then ${{ next }}`,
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
    useLast: (account: string, percent: number) => msg`Use ${{ account }}'s last ${{ percent }}%`,
    nextTurnMoves: (from: string, percent: number, to: string) =>
      msg`${{ from }} is down to ${{ percent }}% · next turn runs on ${{ to }}`,
    poolAtLimit: (pool: string) => msg`Every account in ${{ pool }} is at its limit`,
    atLimitMoves: (from: string, to: string) =>
      msg`${{ from }} is at its limit · next turn runs on ${{ to }}`,
    signedOutMoves: (from: string, to: string) =>
      msg`${{ from }} is signed out · next turn runs on ${{ to }}`,
    poolAtKeep: (pool: string) =>
      msg`Every account in ${{ pool }} is at its limit or down to the amount it keeps`,
    needsYes: (account: string) => msg`This thread needs your yes before it can use ${{ account }}`,
    shortenFirst: msg({
      context: "button, shortens a conversation before it moves",
    })`Shorten first`,
    shortenWhy: (account: string) =>
      msg`Moving reloads this long conversation on ${{ account }}. Shortening it first uses less.`,
    pinnedWait: (account: string) => msg`This thread waits for ${{ account }}`,
    noSignIn: (pool: string, machine: string) =>
      msg`No account in ${{ pool }} is signed in on ${{ machine }}`,
  },
  waitingBox: {
    queue: msg("Queue"),
    sendsAfterSignIn: msg("Sends after you sign in"),
    sendsWhenBack: (account: string, time: string) =>
      msg`Sends when ${{ account }} is back, ${{ time }}`,
    sendsWhenAccountBack: (account: string) => msg`Sends when ${{ account }} is back`,
    sendsWhenAnyBack: msg("Sends when an account is back"),
    sendsWhenPoolHasAccount: msg("Sends by itself once the pool has an account"),
    sendsAfterBackgroundWork: msg("Sends by itself when the background work ends"),
    sendsAfterYes: msg("Sends after you say yes"),
    reasons: {
      limit: msg("Every account that can run here is at its limit."),
      pinnedLimit: msg("The pinned account is at its limit."),
      pinnedSignedOut: msg("The pinned account is signed out on this machine."),
      signedOut: msg("No account in this pool is signed in on this machine."),
      emptyPool: msg("This pool has no accounts."),
      removedFromPool: msg("This pool has no accounts."),
      otherLogin: msg("No account in this pool is signed in on this machine."),
      checking: msg("No account in this pool is signed in on this machine."),
      notAllowedHere: msg("No account in this pool is signed in on this machine."),
      kindUnsupported: msg("No account in this pool is signed in on this machine."),
      modelMissing: msg("No account in this pool can use this model."),
      backgroundWork: msg("This thread is waiting for background work to finish."),
      memoryUnavailable,
      crossingNeedsYes: msg(
        "You need to say yes in this thread before it can use that account or pool.",
      ),
      spending: msg("This turn is waiting for spending to be allowed."),
    } satisfies Record<AccountRunWait["reason"], string | Msg>,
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
    pasteCodeOrAddress: msg("Paste the code or the address"),
    codeOrAddress: msg("Code or address"),
    whenBackOnline: msg("When it’s back online"),
    finishLater: msg("Finish later"),
    continue: msg("Continue"),
    claudeSetup: msg(
      "On each machine, the account uses the Claude plugins, rules and settings already there.",
    ),
    poolAfterSignIn: msg("Chosen when you sign in"),
    needsName: msg("Type a name to sign in"),
    needsMachine: msg("Choose a machine that is online"),
  },
  projectSettings: {
    claudePool: msg("Claude pool"),
    codexPool: msg("Codex pool"),
    newThreads: msg("New threads in this project"),
    sameAsMachine: msg("Same as machine"),
    accountsForNewThreads: msg("The accounts new threads in this project can use."),
    usesMachinePool: (pool: string) =>
      msg`New threads in this project use the machine’s pool, ${{ pool }}.`,
    noMachinePool: msg(
      "The machine has no pool chosen, so each new thread uses the pool of its account.",
    ),
  },
  threadDetails: {
    account: msg("Account"),
    afterThat: msg("After that"),
    pool: msg("Pool"),
    waitsUntilBack: msg("Waits until it’s back"),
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
    order: msg(
      "In each pool, the account whose week resets soonest runs first. Backup accounts run last.",
    ),
  },
  sidebar: {
    waiting: msg("Waiting"),
    waitsFor: (account: string) => msg`Waits for ${{ account }}`,
    waitsUntil: (account: string, time: string) => msg`Waits for ${{ account }}, ${{ time }}`,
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
