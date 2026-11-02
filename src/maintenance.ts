import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { setTimeout as pause } from "node:timers/promises";
import { config, labels } from "./config.js";
import { getIssue, maintenanceAPI as api, updateBranch, type Issue, type PrInfo } from "./github.js";

const MARK = "<!-- nona-maintenance ";
const sha = (s: unknown): s is string => typeof s === "string" && /^[a-f\d]{40}$/i.test(s);
const id = (n: unknown): n is number => Number.isSafeInteger(n) && Number(n) > 0;
const fail = (why: string): never => { throw new Error(`PR maintenance held: ${why}`); };
type Comment = { id: number; body: string; user: { login: string } };
type Event = { id: number; event: string; label: { name: string }; actor: { login: string }; created_at: string };

/** Ordinary eligibility never recognizes an owned claim. Unknown metadata is a hold. */
export function unclaimedMaintenanceIssue(issue: Issue, current: string | undefined): boolean {
  return !!current && issue.milestone?.title === current && typeof issue.state === "string" && issue.state.toUpperCase() === "OPEN" &&
    Array.isArray(issue.assignees) && issue.assignees.length === 0 &&
    Array.isArray(issue.labels) && issue.labels.every(l => typeof l?.name === "string") &&
    !issue.labels.some(l => l.name === labels.wip || (!!config.claimLabel && l.name === config.claimLabel));
}

/** One job attempt, one NEW comment. Label REST APIs are not an atomic cross-controller lock. */
export class MaintenanceClaim {
  readonly provenance = { nonce: randomUUID(), host: hostname(), pid: process.pid, startedAt: new Date().toISOString() };
  private commentId?: number;
  private body = "";
  private actor = "";
  private events: Event[] = [];
  private head = "";
  private liveBaseSha = "";
  private version = "";
  private milestone = 0;
  private closed = false;
  private released = false;
  private ownershipError?: Error;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(readonly issue: number, private pr: PrInfo, private base: string,
    private current: () => Promise<string | undefined>, private remote: (branch: string) => Promise<string>) { this.pr = { ...pr }; }

  private ordered<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn);
    this.queue = next.catch(() => {});
    return next;
  }

  private async list(path: string): Promise<any[]> {
    const pages = await api("--paginate", "--slurp", path + "?per_page=100");
    if (!Array.isArray(pages) || !pages.length || !pages.every(Array.isArray)) fail("unavailable paginated ownership metadata");
    return pages.flat();
  }

  private async snapshot(expectedHead = this.head || this.pr.headRefOid) {
    const version = await this.current();
    const pr = await api(`repos/${config.repo}/pulls/${this.pr.number}`);
    // The PR base SHA is a comparison snapshot, not the live target branch tip.
    // Pin the live target independently, including terminal delivery/removal and cleanup.
    const refs = await Promise.all([this.remote(this.pr.headRefName), this.remote(this.base)]);
    const issue = await getIssue(this.issue);
    const comments = await this.list(`repos/${config.repo}/issues/${this.issue}/comments`) as Comment[];
    const allEvents = await this.list(`repos/${config.repo}/issues/${this.issue}/events`);
    if (!allEvents.every(e => id(e?.id) && typeof e.event === "string")) fail("unknown issue event metadata");
    const events = allEvents.filter(e => ["labeled", "unlabeled"].includes(e.event)).filter(e => {
      if (typeof e.label?.name !== "string") fail("unknown label event metadata");
      return [labels.wip, config.claimLabel].includes(e.label.name);
    }) as Event[];
    if (!events.every(e => typeof e.actor?.login === "string" && Number.isFinite(Date.parse(e.created_at))) ||
      new Set(events.map(e => e.id)).size !== events.length) fail("ambiguous claim event identity");
    events.sort((a, b) => a.id - b.id);
    if (!comments.every(c => id(c?.id) && typeof c.body === "string" && typeof c.user?.login === "string") ||
      new Set(comments.map(c => c.id)).size !== comments.length) fail("unknown claim comment metadata");
    if (!version || issue.number !== this.issue || issue.milestone?.title !== version || !id(issue.milestone.number) ||
      (this.milestone && this.milestone !== issue.milestone.number) || (this.version && this.version !== version) ||
      typeof issue.state !== "string" || issue.state.toUpperCase() !== "OPEN" || !Array.isArray(issue.assignees) || issue.assignees.length ||
      !Array.isArray(issue.labels) || !issue.labels.every(l => typeof l?.name === "string") ||
      issue.labels.some(l => l.name === labels.wip)) fail("version, open state, assignee or labels changed/unknown");
    if (pr.number !== this.pr.number || pr.state !== "open" || pr.draft !== false ||
      pr.head?.ref !== this.pr.headRefName || pr.base?.ref !== this.base ||
      pr.head?.repo?.full_name?.toLowerCase() !== config.repo.toLowerCase() ||
      pr.base?.repo?.full_name?.toLowerCase() !== config.repo.toLowerCase() ||
      !sha(pr.head?.sha) || !sha(pr.base?.sha) ||
      pr.head.sha !== expectedHead || !sha(refs[1]) ||
      refs[0] !== pr.head.sha || (this.liveBaseSha && refs[1] !== this.liveBaseSha))
      fail("PR head/base changed or unavailable");
    for (const label of [labels.wip, config.claimLabel]) {
      const last = events.filter(e => e.label.name === label).at(-1);
      const present = issue.labels!.some(l => l.name === label);
      if ((last?.event === "labeled") !== present) fail("label/event revision is unavailable or inconsistent");
    }
    for (const c of comments) {
      if (c.id === this.commentId) continue;
      for (const marker of [MARK, "<!-- nona-status "]) {
        if (!c.body.includes(marker.trim())) continue;
        const tail = c.body.slice(c.body.indexOf(marker) + marker.length);
        let state: unknown;
        try { state = JSON.parse(tail.slice(0, tail.indexOf(" -->"))).state; } catch { fail("unknown foreign claim comment"); }
        if (!["done", "failed", "released"].includes(String(state))) fail("active or unknown foreign claim comment");
      }
    }
    return { issue, version, pr, comments, events, liveBaseSha: refs[1] };
  }

  private verifyComment(comments: Comment[]) {
    const own = comments.find(c => c.id === this.commentId);
    if (!own || own.body !== this.body || own.user.login !== this.actor) fail("claim nonce/comment/provenance changed or missing");
  }

  private async check() {
    if (this.ownershipError) throw this.ownershipError;
    try {
      return await this.checkOwnership();
    } catch (error) { this.hold(error); }
  }

  private hold(error: unknown): never {
    this.ownershipError ??= error instanceof Error ? error : new Error(String(error));
    throw this.ownershipError;
  }

  private async checkOwnership(expectedHead?: string) {
    const s = await this.snapshot(expectedHead);
    this.verifyComment(s.comments);
    if (!s.issue.labels!.some(l => l.name === config.claimLabel) || JSON.stringify(s.events) !== JSON.stringify(this.events))
      fail("claim label event changed, removed/re-added or handed off");
    return s.issue;
  }

  private render(state: string, phase: string, note?: string) {
    return `nona PR maintenance: ${state}\n\n${phase}${note ? "\n\n" + note : ""}\n\n${MARK}${JSON.stringify({
      ...this.provenance, repo: config.repo, issue: this.issue, pr: this.pr.number,
      state, phase, ts: new Date().toISOString(),
    })} -->`;
  }

  async acquire(): Promise<Issue> {
    if (!config.claimLabel || [config.label, labels.wip, labels.done, labels.failed, labels.release].includes(config.claimLabel))
      fail("a distinct configured blocked claim label is required");
    this.actor = (await api("user"))?.login;
    if (typeof this.actor !== "string" || !this.actor) fail("authenticated worker identity unavailable");
    const before = await this.snapshot();
    if (!unclaimedMaintenanceIssue(before.issue, before.version)) fail("issue already claimed");
    this.version = before.version!;
    this.milestone = before.issue.milestone!.number;
    this.head = before.pr.head.sha;
    this.liveBaseSha = before.liveBaseSha;
    this.body = this.render("working", "acquiring claim");
    const created = await api("-X", "POST", `repos/${config.repo}/issues/${this.issue}/comments`, "-f", `body=${this.body}`);
    if (!id(created?.id) || before.comments.some(c => c.id === created.id) || created.body !== this.body || created.user?.login !== this.actor)
      fail("new claim comment delivery unverified");
    this.commentId = created.id;
    const pending = await this.snapshot();
    this.verifyComment(pending.comments);
    if (!unclaimedMaintenanceIssue(pending.issue, pending.version) || JSON.stringify(pending.events) !== JSON.stringify(before.events))
      fail("claim changed during acquisition");
    await api("-X", "POST", `repos/${config.repo}/issues/${this.issue}/labels`, "-f", `labels[]=${config.claimLabel}`);
    const acquired = await this.snapshot();
    this.verifyComment(acquired.comments);
    const added = acquired.events.slice(before.events.length);
    if (JSON.stringify(acquired.events.slice(0, before.events.length)) !== JSON.stringify(before.events) || added.length !== 1 ||
      added[0].event !== "labeled" || added[0].label.name !== config.claimLabel || added[0].actor.login !== this.actor ||
      Date.parse(added[0].created_at) < Math.floor(Date.parse(this.provenance.startedAt) / 1000) * 1000 ||
      !acquired.issue.labels!.some(l => l.name === config.claimLabel)) fail("claim acquisition event unverified/ambiguous");
    this.events = acquired.events;
    return this.check();
  }

  assertOwned(): Promise<Issue> { return this.ordered(() => this.check()); }

  assertReleased(): Promise<void> {
    return this.ordered(async () => {
      if (!this.released) fail("cleanup requires verified terminal delivery and claim removal");
      const s = await this.snapshot();
      this.verifyComment(s.comments);
      if (s.issue.labels!.some(l => l.name === config.claimLabel) || JSON.stringify(s.events) !== JSON.stringify(this.events))
        fail("ownership changed before workspace cleanup");
    });
  }

  heartbeat(phase: string): Promise<void> {
    return this.ordered(async () => {
      if (this.closed || !this.events.length) return;
      try {
        await this.check();
        await this.write("working", phase);
      } catch (error) { this.hold(error); }
    });
  }

  private async write(state: string, phase: string, note?: string) {
    const body = this.render(state, phase, note);
    await api("-X", "PATCH", `repos/${config.repo}/issues/comments/${this.commentId}`, "-f", `body=${body}`);
    const delivered = await api(`repos/${config.repo}/issues/comments/${this.commentId}`);
    if (delivered?.id !== this.commentId || delivered.body !== body || delivered.user?.login !== this.actor)
      fail("owned status delivery unverified");
    this.body = body;
  }

  /** Publication is followed by checks against the exact head this attempt pushed. */
  published(head: string) {
    if (!sha(head)) fail("published head unavailable");
    this.head = head;
  }

  /** One owned API transition. Heartbeats share this queue, never observe an unpinned own merge.
   * GitHub guards the expected head only; issue ownership and the live base are not an atomic lock.
   */
  updateBranch(signal: AbortSignal): Promise<{ head: string; updated: boolean }> {
    return this.ordered(async () => {
      try {
        if (this.ownershipError) throw this.ownershipError;
        if (this.closed || !this.events.length) fail("API update requires an active owned claim");
        signal.throwIfAborted();
        await this.check(); // private check: queuing assertOwned here would deadlock
        const oldHead = this.head, base = this.liveBaseSha;
        const comparison = await api(`repos/${config.repo}/compare/${base}...${oldHead}`);
        signal.throwIfAborted();
        if (comparison?.base_commit?.sha !== base || !sha(comparison?.merge_base_commit?.sha) ||
          !["ahead", "behind", "identical", "diverged"].includes(comparison?.status) ||
          !Number.isSafeInteger(comparison?.ahead_by) || comparison.ahead_by < 0 ||
          !Number.isSafeInteger(comparison?.behind_by) || comparison.behind_by < 0)
          fail("base comparison unavailable/unknown");
        if (comparison.behind_by === 0) {
          const identical = comparison.status === "identical" && oldHead === base && comparison.ahead_by === 0;
          const ahead = comparison.status === "ahead" && oldHead !== base && comparison.ahead_by > 0;
          if ((!identical && !ahead) || comparison.merge_base_commit.sha !== base)
            fail("current history is not proven up to date");
          const commit = await api(`repos/${config.repo}/commits/${oldHead}`);
          if (commit?.sha !== oldHead) fail("current commit identity unavailable");
          await this.check();
          signal.throwIfAborted();
          return { head: oldHead, updated: false };
        }
        if (!["behind", "diverged"].includes(comparison.status)) fail("inconsistent behind comparison");
        // Last owned current-release/head/live-base check immediately precedes the sole write.
        await this.check();
        signal.throwIfAborted();
        await updateBranch(this.pr.number, oldHead);
        // A 202 is not publication. Any error after dispatch (including timeout) latches a hold.
        const deadline = Date.now() + 30_000;
        const pendingGuard = () => {
          signal.throwIfAborted();
          if (Date.now() >= deadline) fail("API update observation timed out; request outcome uncertain");
        };
        for (let attempt = 0; attempt < 30; attempt++) {
          pendingGuard();
          const pr = await api(`repos/${config.repo}/pulls/${this.pr.number}`);
          const candidate = pr?.head?.sha;
          if (!sha(candidate)) fail("API result head unavailable");
          await this.checkOwnership(candidate); // all ordinary guards except the old head pin
          pendingGuard();
          if (candidate !== oldHead) {
            const commit = await api(`repos/${config.repo}/commits/${candidate}`);
            if (commit?.sha !== candidate || !Array.isArray(commit.parents) || commit.parents.length !== 2 ||
              commit.parents[0]?.sha !== oldHead || commit.parents[1]?.sha !== base)
              fail("API result is not the expected old-head/live-base merge");
            await this.checkOwnership(candidate); // exact PR/remote/commit identity, ownership and B0 again
            pendingGuard();
            this.head = candidate; // only the proven result can become the normal guard's head
            return { head: candidate, updated: true };
          }
          if (attempt < 29) await pause(1000, undefined, { signal });
        }
        return fail("API update observation timed out; request outcome uncertain");
      } catch (error) { return this.hold(error); }
    });
  }

  finish(state: "done" | "failed" | "released", note: string, signal?: AbortSignal): Promise<void> {
    return this.ordered(async () => {
      this.closed = true; // queued heartbeats must never revive a terminal comment
      try {
        signal?.throwIfAborted();
        await this.check();
        signal?.throwIfAborted();
        await this.write(state, "finished", note);
        await this.check(); // terminal read-back and ownership precede any label removal
        signal?.throwIfAborted();
        await api("-X", "DELETE", `repos/${config.repo}/issues/${this.issue}/labels/${encodeURIComponent(config.claimLabel)}`);
        const after = await this.snapshot();
        this.verifyComment(after.comments);
        const removed = after.events.slice(this.events.length);
        if (after.issue.labels!.some(l => l.name === config.claimLabel) ||
          JSON.stringify(after.events.slice(0, this.events.length)) !== JSON.stringify(this.events) || removed.length !== 1 ||
          removed[0].event !== "unlabeled" || removed[0].actor.login !== this.actor || removed[0].label.name !== config.claimLabel)
          fail("claim removal read-back unverified");
        this.events = after.events;
        this.released = true;
      } catch (error) { this.hold(error); }
    });
  }
}
