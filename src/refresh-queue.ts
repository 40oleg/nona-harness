export interface RefreshCandidate {
  number: number;
  baseRefOid?: string;
  headRefOid: string;
  pending: boolean;
}

/**
 * An API branch update starts a new round of hosted CI. The next merge
 * invalidates every sibling's integration result. Pace just these updates.
 * Reservations are controller-local scheduling hints, never ownership or
 * evidence that a branch is safe to update or merge.
 */
export class RefreshQueue {
  private active = false;
  private lastAttempt = new Map<number, number>();
  private sequence = 0;
  private waiting?: { issue: number; base: string; head: string; until: number };

  constructor(private now: () => number = Date.now) {}

  async run(issue: number, update: () => Promise<void>): Promise<void> {
    if (this.active) throw Error("Another Nona branch update is in progress");
    this.active = true;
    this.lastAttempt.set(issue, ++this.sequence);
    try { await update(); } finally { this.active = false; }
  }

  published(issue: number, base: string | undefined, head: string): void {
    if (base) this.waiting = { issue, base, head, until: this.now() + 3 * 60 * 60 * 1000 };
  }

  select<T extends { issue: number; kind: string }>(
    jobs: T[], eligible: Map<number, RefreshCandidate>, merged = false,
  ): T[] {
    const repairs = jobs.filter(j => j.kind !== "update-branch");
    if (this.active || merged) return repairs;
    const w = this.waiting;
    if (w) {
      const pr = eligible.get(w.issue);
      if (pr?.pending && pr.baseRefOid === w.base && pr.headRefOid === w.head && this.now() < w.until)
        return repairs;
      this.waiting = undefined;
    }
    const candidates = jobs.filter(j => j.kind === "update-branch" && eligible.has(j.issue));
    candidates.sort((a, b) =>
      (this.lastAttempt.get(a.issue) ?? 0) - (this.lastAttempt.get(b.issue) ?? 0) ||
      eligible.get(a.issue)!.number - eligible.get(b.issue)!.number);
    return jobs.filter(j => j.kind !== "update-branch" || j === candidates[0]);
  }
}
