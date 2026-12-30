/** `owner/name` shows as `name`, unless two repositories in the list end the same way. */
export function repositoryLabels(repositories: ReadonlyArray<string>): ReadonlyMap<string, string> {
  const short = (repository: string) =>
    repository.slice(repository.lastIndexOf("/") + 1) || repository;
  const uses = new Map<string, number>();
  for (const repository of repositories) {
    uses.set(short(repository), (uses.get(short(repository)) ?? 0) + 1);
  }
  return new Map(
    repositories.map((repository) => [
      repository,
      uses.get(short(repository)) === 1 ? short(repository) : repository,
    ]),
  );
}
