import type { ReviewJob } from "@diffy/core";

export type QueuedJob = ReviewJob & { headSha: string };

/** In-process queue: one entry per PR head SHA at a time; a failing job never stops the queue. */
export class JobQueue {
  private readonly waiting: QueuedJob[] = [];
  private readonly keys = new Set<string>();
  private active = 0;

  constructor(
    private readonly concurrency: number,
    private readonly run: (job: QueuedJob) => Promise<void>,
  ) {}

  private key(j: QueuedJob) {
    return `${j.projectId}#${j.prNumber}#${j.headSha}`;
  }

  enqueue(job: QueuedJob): boolean {
    const k = this.key(job);
    if (this.keys.has(k)) return false;
    this.keys.add(k);
    this.waiting.push(job);
    this.pump();
    return true;
  }

  get size() {
    return { waiting: this.waiting.length, active: this.active };
  }

  private pump() {
    while (this.active < this.concurrency && this.waiting.length) {
      const job = this.waiting.shift()!;
      this.active++;
      this.run(job)
        .catch((e) => console.error(`[diffy] review ${job.projectId}#${job.prNumber} failed: ${(e as Error).message}`))
        .finally(() => {
          this.active--;
          this.keys.delete(this.key(job));
          this.pump();
        });
    }
  }
}
