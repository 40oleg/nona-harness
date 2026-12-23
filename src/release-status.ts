import { config } from "./config.js";
import * as gh from "./github.js";

export interface ReleaseStatus {
  complete: boolean;
  reason: string;
  publishedAt?: number;
}

// Share one read between dispatch/maintenance/finalization in a poll. Neither success nor failure
// persists beyond 15 seconds, and the map is bounded even for repositories with many releases.
const cache = new Map<string, { at: number; status: Promise<ReleaseStatus> }>();

export function readReleaseStatus(tag: string): Promise<ReleaseStatus> {
  const key = JSON.stringify([config.repo, tag, config.releaseWorkflow, config.releaseRequiredAssets]);
  const previous = cache.get(key);
  if (previous && Date.now() - previous.at < 15_000) return previous.status;
  cache.delete(key);
  while (cache.size >= 64) cache.delete(cache.keys().next().value!);
  const entry = { at: Date.now(), status: inspectRelease(tag) };
  cache.set(key, entry);
  return entry.status;
}

/** Evaluate the supplied observation without populating the controller's cache. */
export function releaseMetadata(tag: string, release: gh.ReleaseMetadata | null, templates: string[]) {
  const published = !!release && release.tag_name === tag && release.draft === false &&
    !!release.published_at && Number.isFinite(Date.parse(release.published_at));
  const expected = templates.map(name => name.replaceAll("{tag}", tag).replaceAll("{version}", tag.replace(/^v/, "")));
  const assets = Array.isArray(release?.assets) ? release.assets : [];
  const missing = expected.filter(name => !assets.some(asset =>
    asset.name === name && asset.state === "uploaded" && Number.isFinite(asset.size) && asset.size > 0));
  const error = !release ? "GitHub release is missing"
    : !published ? "GitHub release is draft, unpublished or has invalid metadata"
    : !Array.isArray(release.assets) ? "release asset metadata is unavailable"
    : missing.length ? `required uploaded asset is missing or empty: ${missing[0]}` : undefined;
  return { published, assets: { uploaded: expected.length - missing.length, required: expected.length }, error };
}

export function latestTagPush(tag: string, sha: string, runs: gh.ReleaseWorkflowRun[]) {
  if (runs.some((run) => !Number.isSafeInteger(run.id) || run.id <= 0 ||
    !Number.isSafeInteger(run.run_attempt) || run.run_attempt <= 0 ||
    typeof run.run_started_at !== "string" || !Number.isFinite(Date.parse(run.run_started_at))))
    throw new Error("release workflow ordering metadata is unavailable");
  return runs
    .filter((run) => run.head_sha === sha && run.head_branch === tag && run.event === "push")
    .sort((a, b) => Date.parse(b.run_started_at) - Date.parse(a.run_started_at) || b.id - a.id || b.run_attempt - a.run_attempt)[0];
}

async function inspectRelease(tag: string): Promise<ReleaseStatus> {
  const incomplete = (reason: string): ReleaseStatus => ({ complete: false, reason });
  try {
    const sha = await gh.tagCommit(tag);
    if (!sha) return incomplete("tag commit is missing");
    const release = await gh.releaseForTag(tag);
    const { error } = releaseMetadata(tag, release, config.releaseRequiredAssets);
    if (error || !release?.published_at) return incomplete(error ?? "GitHub release is missing");
    const latest = latestTagPush(tag, sha, await gh.releaseWorkflowRuns(sha, tag));
    if (!latest || latest.status !== "completed" || latest.conclusion !== "success")
      return incomplete(`${config.releaseWorkflow} has no successful completed tag-push run on ${sha}`);
    return { complete: true, reason: "published release, exact tag workflow and required uploads verified", publishedAt: Date.parse(release.published_at) };
  } catch (e: any) {
    return incomplete(`release evidence is unavailable: ${e.message}`);
  }
}
