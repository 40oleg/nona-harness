import { createServer, type Server } from "node:http";
import { readFileSync } from "node:fs";
import type { Activity } from "./log.js";
import { releaseProgress, type ReleaseEvidence, type ReleaseScope } from "./dashboard-progress.js";

export type TaskState = "running" | "queued" | "waiting" | "blocked" | "ready" | "unknown";

export interface InventoryTask {
  number: number;
  kind: "issue" | "pr";
  title: string;
  milestone: string | null;
  labels: string[];
  assignees: string[];
  dependencies?: number[];
}

interface Decision {
  state: TaskState;
  reason: string;
  observedAt: number;
  checks?: PRChecks;
}

export interface PRChecks {
  total: number;
  passed: number;
  pending: number;
  failed: number;
  failedNames: string[];
  issue?: number;
  neutral?: number;
  verified?: boolean;
  draft?: boolean;
}

interface RuntimeState {
  modelRouting?: { difficulty: string; requested: string; effective: string }[];
  throughput?: { attempts: number; published: number; failed: number; totalMs: number; agentMs: number; setupMs: number; lastPollMs: number };
  mode: string;
  maxParallel: number;
  running: number[];
  workers: Activity[];
  done: number;
  failed: number;
  phase: "starting" | "running" | "paused" | "stopping";
  pausedUntil: number;
  nextPollAt: number;
  lastPoll: string;
}

export interface DashboardOptions {
  repo: string;
  label: string;
  claimLabel: string;
  pollIntervalSec: number;
  runtime: () => RuntimeState;
  standalone?: () => Activity[];
  inventory: () => Promise<InventoryTask[]>;
  releaseEvidence?: (scope: ReleaseScope) => Promise<ReleaseEvidence>;
  advanceScopes?: (versions: string[]) => Promise<ReleaseScope[]>;
}

const key = (kind: InventoryTask["kind"], number: number) => kind + ":" + number;

function inventoryRows(tasks: InventoryTask[]): InventoryTask[] {
  const seen = new Set<number>();
  const strings = (values: string[]) => Array.isArray(values) && values.every(v => typeof v === "string");
  const open = new Set(tasks.map(task => task.number));
  return tasks.map(({ number, kind, title, milestone, labels, assignees, dependencies }) => {
    if (!Number.isSafeInteger(number) || number <= 0 || seen.has(number) ||
        !["pr", "issue"].includes(kind) || typeof title !== "string" ||
        (milestone !== null && typeof milestone !== "string") || !strings(labels) || !strings(assignees))
      throw new Error("Invalid dashboard inventory");
    seen.add(number);
    // Do not forward raw GitHub objects (including issue bodies) to the browser.
    const row = { number, kind, title, milestone, labels, assignees };
    if (kind !== "issue" || !Array.isArray(dependencies)) return row;
    const refs = [...new Set(dependencies.filter(n => Number.isSafeInteger(n) && n !== number && open.has(n)))];
    return refs.length ? { ...row, dependencies: refs } : row;
  });
}

/** Observational state only. Scheduling, claims and merge guards stay in the controller. */
export class Dashboard {
  private tasks: InventoryTask[] = [];
  private decisions = new Map<string, Decision>();
  private inventoryAt: number | null = null;
  private inventoryError = false;
  private pollAt: number | null = null;
  private pollError = false;
  private maintenanceError = false;
  private currentVersion: string | null = null;
  private aheadVersions: string[] = [];
  private releaseScope?: ReleaseScope;
  private currentScopeAt: number | null = null;
  private aheadScopes = new Map<string, { scope: ReleaseScope; at: number }>();
  private aheadScopeErrors = new Set<string>();
  private aheadScopeRead?: Promise<void>;
  private evidence?: { version: string; at: number; data: ReleaseEvidence };
  private evidenceError = false;
  private evidenceRead?: Promise<void>;
  private releaseReason: string | null = null;
  private refreshing?: Promise<void>;
  private server?: Server;
  private timer?: NodeJS.Timeout;

  constructor(private readonly options: DashboardOptions) {}

  current(version: string | undefined, reason?: string, scope?: ReleaseScope): void {
    if (this.currentVersion !== (version ?? null)) {
      this.evidence = undefined;
      this.evidenceError = false;
      this.releaseScope = undefined;
      this.currentScopeAt = null;
    }
    this.currentVersion = version ?? null;
    this.releaseReason = reason ?? null;
    if (scope) {
      this.releaseScope = scope;
      this.currentScopeAt = Date.now();
      if (!this.evidence || Date.now() - this.evidence.at >= this.options.pollIntervalSec * 1000)
        void this.refreshReleaseEvidence();
    }
  }

  workAhead(versions: string[]): void {
    const changed = JSON.stringify(versions) !== JSON.stringify(this.aheadVersions);
    this.aheadVersions = [...versions];
    for (const version of this.aheadScopes.keys()) if (!versions.includes(version)) this.aheadScopes.delete(version);
    for (const version of this.aheadScopeErrors) if (!versions.includes(version)) this.aheadScopeErrors.delete(version);
    if (changed || versions.some(version => !this.aheadScopes.has(version))) void this.refreshAdvanceScopes();
  }

  private refreshAdvanceScopes(): Promise<void> {
    if (!this.aheadVersions.length || !this.options.advanceScopes) return Promise.resolve();
    if (this.aheadScopeRead) return this.aheadScopeRead;
    const requested = [...this.aheadVersions];
    this.aheadScopeRead = Promise.resolve().then(() => this.options.advanceScopes!(requested)).then(scopes => {
      const at = Date.now();
      for (const version of requested.filter(version => this.aheadVersions.includes(version))) {
        const scope = scopes.find(s => s.version === version);
        if (scope) {
          this.aheadScopes.set(version, { scope, at });
          this.aheadScopeErrors.delete(version);
        } else this.aheadScopeErrors.add(version);
      }
    }).catch(() => {
      for (const version of requested.filter(version => this.aheadVersions.includes(version))) this.aheadScopeErrors.add(version);
    }).finally(() => {
      this.aheadScopeRead = undefined;
      if (this.aheadVersions.some(version => !requested.includes(version))) void this.refreshAdvanceScopes();
    });
    return this.aheadScopeRead;
  }

  pollFinished(ok: boolean): void {
    this.pollAt = Date.now();
    this.pollError = !ok;
  }

  maintenanceFinished(ok: boolean): void {
    this.maintenanceError = !ok;
  }

  observe(kind: InventoryTask["kind"], number: number, state: TaskState, reason: string, checks?: PRChecks): void {
    this.decisions.set(key(kind, number), { state, reason, observedAt: Date.now(), checks: kind === "pr" ? checks : undefined });
  }

  /** Share one in-flight read across refresh ticks. Browser requests never call GitHub. */
  refresh(): Promise<void> {
    if (this.refreshing) return this.refreshing;
    const before = new Map(this.decisions);
    this.refreshing = Promise.resolve().then(this.options.inventory).then(inventoryRows).then(tasks => {
      const open = new Set(tasks.map(task => key(task.kind, task.number)));
      // The inventory may have started before a new PR was observed.
      for (const [id, decision] of before)
        if (!open.has(id) && this.decisions.get(id) === decision) this.decisions.delete(id);
      this.tasks = tasks;
      this.inventoryAt = Date.now();
      this.inventoryError = false;
      void this.refreshReleaseEvidence();
      return this.refreshAdvanceScopes();
    }).catch(() => {
      // Preserve the last successful inventory and mark it unavailable/stale.
      this.inventoryError = true;
    }).finally(() => { this.refreshing = undefined; });
    return this.refreshing;
  }

  private refreshReleaseEvidence(): Promise<void> {
    if (!this.releaseScope || !this.options.releaseEvidence) return Promise.resolve();
    if (this.evidenceRead) return this.evidenceRead;
    const scope = this.releaseScope;
    this.evidenceRead = Promise.resolve().then(() => this.options.releaseEvidence!(scope)).then(data => {
      if (scope.version !== this.currentVersion) return;
      this.evidence = { version: scope.version, at: Date.now(), data };
      this.evidenceError = false;
    }).catch(() => {
      if (scope.version === this.currentVersion) this.evidenceError = true;
    }).finally(() => {
      this.evidenceRead = undefined;
      if (this.currentVersion !== scope.version) void this.refreshReleaseEvidence();
    });
    return this.evidenceRead;
  }

  private infer(task: InventoryTask, runtime: RuntimeState, observed?: Decision): Decision {
    const number = task.kind === "pr" ? observed?.checks?.issue : task.number;
    const decision = (state: TaskState, reason: string): Decision => ({
      state, reason, observedAt: this.inventoryAt ?? Date.now(),
    });
    if (number !== undefined && runtime.running.includes(number)) return decision("running", "Local worker owns this task");
    if (task.kind === "pr" && observed && observed.state !== "running" &&
        task.milestone && this.aheadVersions.includes(task.milestone)) return observed;
    if (task.milestone && this.currentVersion && task.milestone !== this.currentVersion &&
      (task.kind === "pr" || !this.aheadVersions.includes(task.milestone)))
      return decision("waiting", (task.kind === "pr" ? "Merge waits for current release " : "Waiting for current release ") + this.currentVersion);
    const { label, claimLabel } = this.options;
    if (task.kind === "issue") {
      if (observed?.state === "blocked") return observed;
      if (task.assignees.length) return decision("blocked", "Assigned to " + task.assignees.join(", "));
      if ((claimLabel && task.labels.includes(claimLabel)) || task.labels.includes(label + ":wip"))
        return decision("blocked", "Existing worker claim; ownership must be verified");
      const refs = task.dependencies?.map(n => "#" + n).join(", ");
      const wait = refs ? "Open dependencies · " + refs : "";
      if (task.labels.includes(label + ":failed"))
        return decision("blocked", "Previous worker attempt failed" + (wait ? " · " + wait : ""));
      if (task.labels.includes(label + ":done")) return decision("waiting", "Implementation reported done; awaiting PR or issue closure");
      if (!task.labels.includes(label)) return decision("waiting", wait || "Outside the harness queue");
      if (observed && observed.state !== "running") return observed;
      return decision("unknown", "Waiting for the controller to evaluate eligibility");
    }
    if (observed && observed.state !== "running") return observed;
    return decision("unknown", "Open PR; maintenance has not evaluated it");
  }

  snapshot() {
    const controller = this.options.runtime();
    const peers = new Map<number, Activity>();
    // A standalone PR review or fix occupies a local slot without claiming
    // its underlying issue. Keep it out of scheduling and release evidence.
    const prPeers = new Map<number, Activity>();
    for (const worker of this.options.standalone?.() ?? []) {
      const { issue } = worker;
      if (controller.running.includes(issue)) continue;
      const task = this.tasks.find(t => t.number === issue);
      if (!task) continue;
      if (task.kind === "issue" && !task.labels.includes(this.options.claimLabel)) continue;
      if (task.kind === "pr" && worker.phase !== "review" && worker.phase !== "fix") continue;
      const target = task.kind === "pr" ? prPeers : peers;
      if ((target.get(issue)?.lastEventAt ?? 0) < worker.lastEventAt) target.set(issue, worker);
    }
    const runtime = { ...controller, running: [...controller.running, ...peers.keys()] };
    const now = Date.now();
    // Expose structured phase/timing only. Agent event text can contain private command arguments.
    const workerCard = (issue: number, kind: InventoryTask["kind"]) => {
      const peer = kind === "pr" ? prPeers.get(issue) : peers.get(issue);
      const a = peer ?? controller.workers.find(worker => worker.issue === issue);
      const task = this.tasks.find(task => task.kind === kind && task.number === issue);
      const eventKind = a?.lastEvent?.split(": ").at(-1) ?? "";
      const knownActivities: Record<string, string> = {
        command_execution: "Command",
        file_change: "File change",
        agent_message: "Response",
        reasoning: "Reasoning",
        "turn.started": "Turn started",
        "turn.completed": "Turn finished",
      };
      const activityKind = Object.hasOwn(knownActivities, eventKind) ? knownActivities[eventKind] : "—";
      return {
        issue, title: task?.title ?? "Issue #" + issue, milestone: task?.milestone ?? null,
        kind, standalone: !!peer,
        phase: a?.phase ?? "starting", model: a?.model ?? "-", activityKind,
        startedAt: a?.startedAt ?? null, phaseStartedAt: a?.phaseStartedAt ?? null, lastEventAt: a?.lastEventAt ?? null,
      };
    };
    const workers = runtime.running.map(issue => workerCard(issue, "issue"));
    const prWorkers = [...prPeers.keys()].map(number => workerCard(number, "pr"));
    const scopeStale = (at: number | null) => at === null || now - at > Math.max(120_000, this.options.pollIntervalSec * 3_000);
    const tasks = this.tasks.map(task => {
      const decision = this.decisions.get(key(task.kind, task.number));
      const recent = decision && !scopeStale(decision.observedAt) ? decision : undefined;
      const inferred = this.infer(task, runtime, recent);
      const expired = task.kind === "pr" && !recent ? decision : undefined;
      if (expired && inferred.state === "unknown") {
        inferred.observedAt = expired.observedAt;
        inferred.reason = runtime.phase === "paused"
          ? "PR maintenance is paused. The last scan is stale."
          : "The last PR scan is stale. Waiting for a fresh scan.";
      }
      // The head, draft flag and ownership may have changed. Keep historical
      // counts separate from the live checks used to calculate release progress.
      const staleChecks = expired?.checks ? {
        observedAt: expired.observedAt, total: expired.checks.total, passed: expired.checks.passed,
        failed: expired.checks.failed, pending: expired.checks.pending, failedNames: expired.checks.failedNames,
      } : null;
      return { ...task, ...inferred, checks: recent?.checks ?? null, staleChecks };
    });
    const evidence = this.evidence?.version === this.currentVersion ? this.evidence : undefined;
    const checks = tasks.flatMap(task => task.checks ? [task.checks] : []);
    // Independent reviews have no authority over the controller's release estimate.
    const activeWorkers = controller.workers.filter(a => controller.running.includes(a.issue));
    const readiness = this.releaseScope ? releaseProgress(this.releaseScope, checks, activeWorkers, this.options.label, evidence?.data) : null;
    const releases = [
      ...(this.currentVersion ? [{ version: this.currentVersion, current: true, readiness,
        scopeAt: this.currentScopeAt, scopeStale: scopeStale(this.currentScopeAt), scopeError: false,
        releaseEvidenceAt: evidence?.at ?? null, releaseEvidenceError: this.evidenceError,
        workerCount: this.releaseScope?.members.filter(m => runtime.running.includes(m.number)).length ?? 0 }] : []),
      ...this.aheadVersions.filter(version => version !== this.currentVersion).map(version => {
        const observed = this.aheadScopes.get(version);
        return { version, current: false, readiness: observed ? releaseProgress(observed.scope, checks, activeWorkers, this.options.label) : null,
          scopeAt: observed?.at ?? null, scopeStale: this.aheadScopeErrors.has(version) || scopeStale(observed?.at ?? null),
          scopeError: this.aheadScopeErrors.has(version), releaseEvidenceAt: null, releaseEvidenceError: false,
          workerCount: observed?.scope.members.filter(m => runtime.running.includes(m.number)).length ?? 0 };
      }),
    ];
    return {
      now, repo: this.options.repo, currentVersion: this.currentVersion, releaseReason: this.releaseReason,
      aheadVersions: this.aheadVersions,
      releases, readiness, releaseEvidenceAt: evidence?.at ?? null, releaseEvidenceError: this.evidenceError,
      releaseEvidenceStale: this.evidenceError || (!!evidence && scopeStale(evidence.at)),
      inventoryAt: this.inventoryAt, inventoryError: this.inventoryError,
      inventoryStale: this.inventoryAt === null || this.inventoryError ||
        now - this.inventoryAt > Math.max(120_000, this.options.pollIntervalSec * 2_000),
      pollAt: this.pollAt, pollError: this.pollError, maintenanceError: this.maintenanceError,
      mode: runtime.mode, phase: runtime.phase, maxParallel: runtime.maxParallel,
      running: runtime.running.length, controllerRunning: controller.running.length, done: runtime.done, failed: runtime.failed,
      pausedUntil: runtime.pausedUntil, nextPollAt: runtime.nextPollAt, lastPoll: runtime.lastPoll,
      workers, prWorkers, activeSlots: workers.length + prWorkers.length,
      tasks, throughput: runtime.throughput, modelRouting: runtime.modelRouting ?? [],
    };
  }

  async start(port: number): Promise<string> {
    const server = createServer((request, response) => {
      // Loopback + strict Host validation prevents DNS rebinding; no cross-origin API.
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : null;
      const host = request.headers.host;
      const local = port && ["127.0.0.1", "localhost"].some(name =>
        host === name + ":" + port || (port === 80 && host === name));
      response.setHeader("Cache-Control", "no-store");
      response.setHeader("X-Content-Type-Options", "nosniff");
      response.setHeader("Cross-Origin-Resource-Policy", "same-origin");
      response.setHeader("Referrer-Policy", "no-referrer");
      response.setHeader("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'");
      const site = request.headers["sec-fetch-site"];
      if (!local || request.headers.origin && request.headers.origin !== "http://" + host ||
          request.url === "/api/status" && site && site !== "same-origin" && site !== "none") {
        response.writeHead(403).end("Forbidden");
      } else if (request.method !== "GET") {
        response.writeHead(405, { Allow: "GET" }).end("Method not allowed");
      } else if (request.url === "/") {
        try {
          const html = readFileSync(new URL("./dashboard.html", import.meta.url));
          response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(html);
        } catch {
          response.writeHead(500).end("Dashboard page unavailable");
        }
      } else if (request.url === "/api/status") {
        // A transient snapshot failure must never take down the scheduling process.
        try {
          const body = JSON.stringify(this.snapshot());
          response.writeHead(200, { "Content-Type": "application/json; charset=utf-8" }).end(body);
        } catch {
          response.writeHead(503).end("Dashboard status unavailable");
        }
      } else response.writeHead(404).end("Not found");
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", () => { server.removeListener("error", reject); resolve(); });
    });
    this.server = server;
    this.timer = setInterval(() => void this.refresh(), Math.max(30, this.options.pollIntervalSec) * 1_000);
    this.timer.unref();
    void this.refresh();
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Dashboard port unavailable");
    return "http://127.0.0.1:" + address.port;
  }

  async close(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    if (this.server) {
      const server = this.server;
      this.server = undefined;
      await new Promise<void>(resolve => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    }
  }
}
