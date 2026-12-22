export const nonaRepository = "nona-friends/nona";
export const nonaRepositoryId = 1386264067;

const formerNonaRepository = "40oleg/nona";

export function isNonaRepository(repository) {
  const name = repository.toLowerCase();
  return name === nonaRepository || name === formerNonaRepository;
}

// Keep the target profile and existing Git worktree registrations under their
// original directory key after changing the remote repository name.
export function repositoryStorageKey(repository) {
  return (isNonaRepository(repository) ? formerNonaRepository : repository).replace("/", "__");
}
