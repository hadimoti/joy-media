import { randomBytes } from 'node:crypto';

type State = 'running' | 'ready' | 'failed' | 'cancelled';
interface Job {
  projectId: string;
  revision: string;
  controller: AbortController;
  state: State;
  data?: Uint8Array;
  settled: boolean;
  done: Promise<void>;
}

/** Worker-local, finite job registry. Terminal records can be explicitly released after their work settles. */
export class FolderProxyJobs {
  private readonly jobs = new Map<string, Job>();
  private closed = false;
  constructor(
    private readonly concurrentLimit = 2,
    private readonly totalLimit = 8,
  ) {}

  capacity(preparing = 0): 'closed' | 'full' | 'busy' | undefined {
    if (this.closed) return 'closed';
    if (this.jobs.size + preparing >= this.totalLimit) return 'full';
    if (
      [...this.jobs.values()].filter((job) => !job.settled).length + preparing >=
      this.concurrentLimit
    )
      return 'busy';
    return undefined;
  }

  start(
    projectId: string,
    revision: string,
    work: (signal: AbortSignal) => Promise<Uint8Array>,
  ): { kind: 'started'; jobId: string } | { kind: 'busy' | 'full' | 'closed'; jobId?: undefined } {
    const unavailable = this.capacity();
    if (unavailable) return { kind: unavailable };
    const jobId = randomBytes(16).toString('hex');
    const job: Job = {
      projectId,
      revision,
      controller: new AbortController(),
      state: 'running',
      settled: false,
      done: Promise.resolve(),
    };
    this.jobs.set(jobId, job);
    try {
      job.done = work(job.controller.signal)
        .then(
          (data) => {
            if (job.state === 'running') {
              job.state = 'ready';
              job.data = data;
            }
          },
          () => {
            if (job.state === 'running') job.state = 'failed';
          },
        )
        .finally(() => {
          job.settled = true;
        });
    } catch {
      job.state = 'failed';
      job.settled = true;
    }
    return { kind: 'started', jobId };
  }

  status(projectId: string, revision: string, jobId: string) {
    const job = this.jobs.get(jobId);
    if (!job || job.projectId !== projectId || job.revision !== revision)
      return { kind: 'unavailable' as const };
    return job.state === 'ready'
      ? { kind: 'ready' as const, data: job.data! }
      : { kind: job.state };
  }

  cancel(projectId: string, revision: string, jobId: string) {
    const job = this.jobs.get(jobId);
    if (!job || job.projectId !== projectId || job.revision !== revision)
      return { kind: 'unavailable' as const };
    if (job.state === 'running') {
      job.state = 'cancelled';
      job.controller.abort();
    }
    return { kind: job.state };
  }

  release(projectId: string, revision: string, jobId: string) {
    const job = this.jobs.get(jobId);
    if (!job || job.projectId !== projectId || job.revision !== revision)
      return { kind: 'unavailable' as const };
    if (!job.settled) return { kind: 'running' as const };
    this.jobs.delete(jobId);
    return { kind: 'released' as const };
  }

  async dispose(projectId: string, revision: string, jobId: string) {
    const job = this.jobs.get(jobId);
    if (!job || job.projectId !== projectId || job.revision !== revision)
      return { kind: 'unavailable' as const };
    if (job.state === 'running') job.controller.abort();
    job.state = 'cancelled';
    delete job.data;
    await job.done;
    this.jobs.delete(jobId);
    return { kind: 'released' as const };
  }

  async drainProject(projectId: string): Promise<void> {
    const jobs = [...this.jobs.values()].filter((job) => job.projectId === projectId);
    for (const job of jobs) {
      if (job.state === 'running') job.controller.abort();
      if (job.state === 'running' || job.state === 'ready') {
        job.state = 'cancelled';
        delete job.data;
      }
    }
    await Promise.all(jobs.map((job) => job.done));
  }

  async shutdown(): Promise<void> {
    this.closed = true;
    await Promise.all(
      [...new Set([...this.jobs.values()].map((job) => job.projectId))].map((id) =>
        this.drainProject(id),
      ),
    );
  }
}
