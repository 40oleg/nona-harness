/** Fetch the entire rollup pinned to one commit. Never infer success from a partial page. */
export async function readChecks(sha: string, fetchPage: (cursor?: string) => Promise<any>, minimum = 100): Promise<any[]> {
  if (!/^[0-9a-f]{40}$/i.test(sha)) throw Error("Invalid check commit");
  let cursor: string | undefined, total: number | undefined;
  const checks: any[] = [];
  const ids = new Set<string>(), cursors = new Set<string>();
  for (;;) {
    const result = await fetchPage(cursor);
    const commit = result?.data?.repository?.object;
    const page = commit?.statusCheckRollup?.contexts;
    if (result?.errors?.length || commit?.oid !== sha || !Array.isArray(page?.nodes) ||
        !Number.isSafeInteger(page.totalCount) || page.totalCount < minimum || page.totalCount > 10000 ||
        (total !== undefined && total !== page.totalCount) || typeof page.pageInfo?.hasNextPage !== "boolean")
      throw Error("Inconsistent check inventory for " + sha);
    total = page.totalCount;
    for (const node of page.nodes) {
      if (!node?.id || ids.has(node.id)) throw Error("Ambiguous check identity");
      ids.add(node.id);
      if (node.__typename === "StatusContext" && node.context && node.state) checks.push(node);
      else if (node.__typename === "CheckRun" && node.name && node.status)
        checks.push({...node, workflowName: node.checkSuite?.workflowRun?.workflow?.name ?? ""});
      else throw Error("Malformed status check");
    }
    if (!page.pageInfo.hasNextPage) {
      if (checks.length !== total) throw Error("Missing status checks");
      return checks;
    }
    cursor = page.pageInfo.endCursor;
    if (!cursor || cursors.has(cursor) || !page.nodes.length || checks.length >= page.totalCount)
      throw Error("Invalid check pagination");
    cursors.add(cursor);
  }
}

export function advanceCapacity(limit: number, free: number, pressure: boolean) {
  return Math.max(0, free - (pressure && limit > 1 ? 1 : 0));
}

/** Only for implementation eligibility. Never used for release, merge or issue closure. */
export function releaseMemo(now = Date.now) {
  let pending: Promise<string | undefined> | undefined;
  let cached: string | undefined, expires = 0;
  return (read: () => Promise<string | undefined>) => {
    if (pending) return pending;
    if (cached && now() < expires) return Promise.resolve(cached);
    cached = undefined;
    pending = read().then(value => {
      cached = value;
      expires = now() + 15000;
      return value;
    }).finally(() => { pending = undefined; });
    return pending;
  };
}

export function metrics() {
  const data = { attempts:0, published:0, failed:0, setupMs:0, agentMs:0, totalMs:0 };
  return {
    finish(total: number, setup: number, agent: number, outcome: "published" | "failed" | "other") {
      data.attempts++;
      if (outcome !== "other") data[outcome]++;
      data.totalMs += total;
      data.setupMs += setup;
      data.agentMs += agent;
    },
    snapshot: () => ({...data}),
  };
}
