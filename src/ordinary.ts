import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { setTimeout as pause } from "node:timers/promises";
import { claimHistory, positiveId, type ClaimEvent } from "./claim-history.js";
import { config, labels } from "./config.js";
import { getIssue, maintenanceAPI as api, type Approval, type Issue } from "./github.js";

const fail = (why: string): never => { throw new Error(`ordinary issue held: ${why}`); };
type Guard = () => Promise<void>;
type Result = "done" | "failed" | "released";
function workRevision(issue: Issue): string {
  const relevant = ["bug", "enhancement", "documentation", "complex", "full-ci", "gc-stress", labels.release];
  const names = issue.labels?.map(l => l.name).filter(name => relevant.includes(name)).sort();
  return JSON.stringify([issue.title, issue.body, issue.author?.login?.toLowerCase(), names]);
}
export interface VerifiedHead { verifiedHead: string; base: string }

/** One freshly created comment and an exact event history identify this ordinary attempt.
 * GitHub supplies no atomic issue lock; recheck before and after each mutation. */
export class OrdinaryClaim {
  private readonly provenance = { nonce: randomUUID(), host: hostname(), pid: process.pid, startedAt: new Date().toISOString() };
  private readonly taken = [labels.wip, ...(config.claimLabel ? [config.claimLabel] : [])];
  private readonly watched = [...this.taken, labels.done, labels.failed];
  private readonly path: string;
  private readonly revision: string;
  private actor = "";
  private id?: number;
  private body = "";
  private events: ClaimEvent[] = [];
  private closedAt?: string;
  private milestone: number;
  private terminal = false;
  private released = false;
  private hold?: Error;
  private queue: Promise<unknown> = Promise.resolve();
  private signal?: AbortSignal;

  private readonly selected: Issue;
  private readonly current: () => Promise<string | undefined>;
  private readonly approval?: Approval;
  private readonly onQuotaWait?: (until: number) => void;
  constructor(selected: Issue, current: () => Promise<string | undefined>, approval?: Approval,
    onQuotaWait?: (until: number) => void) {
    this.onQuotaWait = onQuotaWait;
    this.approval = approval;
    this.selected = selected;
    this.revision = workRevision(selected);
    this.milestone = selected.milestone?.number ?? 0;
    this.current = current;
    this.path = `repos/${config.repo}/issues/${selected.number}`;
  }

  private ordered<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(async () => {
      if (this.hold) throw this.hold;
      try { return await fn(); } catch (error) {
        this.hold = error instanceof Error ? error : new Error(String(error));
        throw this.hold;
      }
    });
    this.queue = next.catch(() => {});
    return next;
  }

  // Only an already identified attempt may wait. Repeat the remote guard and
  // the entire snapshot once, never any of the writes surrounding the read.
  private async snapshot(guard?: Guard) {
    await guard?.();
    try { return await this.readSnapshot(); }
    catch (error) {
      const until = Number((error as { githubResetAt?: number })?.githubResetAt);
      const delay = until - Date.now();
      if (!this.id || !this.signal || !(delay > 0 && delay <= 3_601_000)) throw error;
      this.onQuotaWait?.(until);
      await pause(delay, undefined, { signal: this.signal });
      this.signal.throwIfAborted();
      await guard?.();
      return this.readSnapshot();
    }
  }

  private async readSnapshot() {
    if ((await api("user"))?.login !== this.actor) fail("authenticated worker identity changed");
    const current = await this.current();
    const issue = await getIssue(this.selected.number);
    if (!current || issue.number !== this.selected.number || !positiveId(issue.milestone?.number) ||
        (this.milestone && issue.milestone?.number !== this.milestone) || issue.milestone?.title !== current ||
        current !== this.selected.milestone?.title || issue.state?.toUpperCase() !== (this.closedAt ? "CLOSED" : "OPEN") ||
        !Array.isArray(issue.assignees) || issue.assignees.length || !Array.isArray(issue.labels) ||
        !issue.labels.every(l => typeof l?.name === "string") || !issue.labels.some(l => l.name === config.label))
      fail("issue, queue, version, assignee or state changed/unknown");
    if (workRevision(issue) !== this.revision) fail("implementation or review requirements changed");
    if (this.closedAt) {
      const closed = await api(this.path);
      if (closed.number !== issue.number || closed.state !== "closed" || closed.state_reason !== "completed" ||
          closed.closed_at !== this.closedAt) fail("verified issue closure changed or unavailable");
    }
    const { comments, events } = await claimHistory(issue.number, this.watched, this.id, fail);
    const approval = this.approval;
    if (approval && !comments.some(c => c.id === approval.id && c.user.login === approval.login && c.body === approval.body))
      fail("maintainer approval changed or disappeared");
    if (this.id !== undefined) {
      const own = comments.find(c => c.id === this.id);
      if (!own || own.body !== this.body || own.user.login !== this.actor) fail("owned comment identity or content changed");
      if (comments.some(c => c.id > this.id! && /<!-- nona-(?:status|maintenance)\b/.test(c.body)))
        fail("a later claim comment superseded this attempt");
    }
    for (const label of this.watched) {
      const last = events.filter(e => e.label.name === label).at(-1);
      if ((last?.event === "labeled") !== issue.labels!.some(l => l.name === label)) fail("label/event revision inconsistent");
    }
    return { issue, events, comments };
  }

  private async check(guard?: Guard) {
    const s = await this.snapshot(guard);
    if (JSON.stringify(s.events) !== JSON.stringify(this.events)) fail("claim label history changed or handed off");
    return s;
  }

  private async beforeMutation(guard?: Guard) {
    await this.check(guard); // a handoff during the publication check must still stop this write
    if (guard) this.signal?.throwIfAborted();
  }

  /** A label mutation is accepted only with precisely the expected new revisions by the authenticated actor. */
  private async transition(kind: "labeled" | "unlabeled", names: string[], guard?: Guard) {
    await this.beforeMutation(guard);
    if (kind === "labeled") await api("-X", "POST", this.path + "/labels", ...names.flatMap(name => ["-f", "labels[]=" + name]));
    else await api("-X", "DELETE", this.path + "/labels/" + encodeURIComponent(names[0]));
    const s = await this.snapshot();
    const added = s.events.slice(this.events.length);
    const start = Math.floor(Date.parse(this.provenance.startedAt) / 1000) * 1000;
    if (JSON.stringify(s.events.slice(0, this.events.length)) !== JSON.stringify(this.events) ||
        added.length !== names.length || !names.every(name => added.some(e => e.event === kind &&
          e.label.name === name && e.actor.login === this.actor && Date.parse(e.created_at) >= start)))
      fail("label delivery, event revision or actor unverified");
    this.events = s.events;
  }

  private render(state: "working" | Result, phase: string, note = "", verified?: VerifiedHead) {
    const data = { ...this.provenance, repo: config.repo, issue: this.selected.number, milestone: this.milestone, closedAt: this.closedAt,
      version: this.selected.milestone!.title, state, phase, ts: new Date().toISOString(), ...verified };
    const detail = state === "working" ? "Recovery requires explicit operator ownership verification." : note;
    return `**nona status: ${state}**\n\n${phase}\n\n${detail.slice(0, 50_000).replaceAll("<!--", "&lt;!--")}\n\n<!-- nona-status ${JSON.stringify(data)} -->`;
  }

  acquire(signal: AbortSignal): Promise<Issue> {
    return this.ordered(async () => {
      if (config.claimLabel && [config.label, labels.wip, labels.done, labels.failed, labels.release].includes(config.claimLabel))
        fail("configured claim label must be distinct");
      this.signal = signal;
      this.actor = (await api("user"))?.login;
      if (typeof this.actor !== "string" || !this.actor) fail("authenticated worker identity unavailable");
      const before = await this.snapshot();
      if (before.issue.labels!.some(l => this.watched.includes(l.name))) fail("issue already claimed or terminal");
      this.milestone = before.issue.milestone!.number;
      this.events = before.events;
      this.body = this.render("working", "starting");
      signal.throwIfAborted();
      const created = await api("-X", "POST", this.path + "/comments", "-f", "body=" + this.body);
      if (!positiveId(created?.id) || before.comments.some(c => c.id === created.id) ||
          created.body !== this.body || created.user?.login !== this.actor) fail("new attempt comment delivery unverified");
      this.id = created.id;
      await this.transition("labeled", this.taken, async () => signal.throwIfAborted());
      return (await this.check()).issue;
    });
  }

  assertOwned(): Promise<void> {
    return this.ordered(async () => {
      if (this.terminal || !this.id) fail("attempt is no longer active");
      await this.check();
    });
  }

  private async write(body: string, guard?: Guard) {
    await this.beforeMutation(guard);
    await api("-X", "PATCH", `repos/${config.repo}/issues/comments/${this.id}`, "-f", "body=" + body);
    this.body = body;
    await this.check();
  }

  heartbeat(phase: string): Promise<void> {
    return this.ordered(async () => {
      if (!this.terminal) await this.write(this.render("working", phase));
    });
  }

  finish(state: Result, note: string, guard?: Guard, verified?: VerifiedHead): Promise<void> {
    return this.ordered(async () => {
      if (this.terminal || !this.id) fail("attempt is no longer active");
      this.terminal = true;
      if (verified) {
        if (state !== "done" || !guard || !/^[a-f\d]{40}$/i.test(verified.verifiedHead)) fail("invalid verified closure");
        await this.beforeMutation(guard);
        const closed = await api("-X", "PATCH", this.path, "-f", "state=closed", "-f", "state_reason=completed");
        if (closed?.number !== this.selected.number || closed.state !== "closed" || closed.state_reason !== "completed" ||
            typeof closed.closed_at !== "string" || !Number.isFinite(Date.parse(closed.closed_at))) fail("verified close delivery unconfirmed");
        this.closedAt = closed.closed_at;
        await this.check(); // a failed close readback cannot issue a verified receipt
      }
      if (state !== "released") await this.transition("labeled", [state === "done" ? labels.done : labels.failed], guard);
      const phase = verified ? "verified — no changes needed" : state === "released" ? "claim released, check retained workspace before retry" : "finished";
      await this.write(this.render(state, phase, note, verified), guard);
      for (const label of this.taken) await this.transition("unlabeled", [label], guard);
      this.released = true;
    });
  }

  assertReleased(): Promise<void> {
    return this.ordered(async () => {
      if (!this.released) fail("terminal delivery and claim removal unverified");
      await this.check();
    });
  }
}
