type KeydownWatcher = (event: KeyboardEvent) => void;

const watchers = new Set<KeydownWatcher>();

/** Sees every keydown before a shortcut can stop it. Watchers never consume the event. */
export function watchKeydowns(watcher: KeydownWatcher): () => void {
  watchers.add(watcher);
  return () => watchers.delete(watcher);
}

export function announceKeydown(event: KeyboardEvent) {
  for (const watcher of watchers) watcher(event);
}
