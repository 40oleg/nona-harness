/** Keep the same CI and merge guards under either repository name. */
export function isNonaTarget(repository: string): boolean {
  const name = repository.toLowerCase();
  return name === "40oleg/nona" || name === "nona-friends/nona";
}
