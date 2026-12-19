// A single compact diagnostic line in the existing deploy log. Timings are
// inclusive: e.g. tree traversal contains identity checks/copies. Never add them.
export class DesktopStageTrace {
  private readonly times = new Map<string, { calls: number; ms: number }>();
  private readonly volumes = new Map<string, { files: number; bytes: number }>();
  private readonly started = performance.now();

  private elapsed(name: string, start: number) {
    const item = this.times.get(name) ?? { calls: 0, ms: 0 };
    item.calls++;
    item.ms += performance.now() - start;
    this.times.set(name, item);
  }

  time<T>(name: string, run: () => T): T {
    const start = performance.now();
    try { return run(); } finally { this.elapsed(name, start); }
  }

  async timeAsync<T>(name: string, run: () => Promise<T>): Promise<T> {
    const start = performance.now();
    try { return await run(); } finally { this.elapsed(name, start); }
  }

  volume(name: string, files: number, bytes: number) {
    const item = this.volumes.get(name) ?? { files: 0, bytes: 0 };
    item.files += files;
    item.bytes += bytes;
    this.volumes.set(name, item);
  }

  // Completed actual byte reads for incremental file identities, excluding
  // cache hits. Not a claim about OS page-cache misses or all disk traffic.
  readonly localDigestRead = (bytes: number) => this.volume('incrementalDigestReads', 1, bytes);

  report(status: 'ok' | 'failed', profile: string) {
    return { version: 1, status, buildProfile: profile, elapsedMs: Math.round(performance.now() - this.started),
      inclusiveTimings: Object.fromEntries([...this.times].map(([name, { calls, ms }]) => [name, { calls, ms: +ms.toFixed(2) }])),
      logicalVolumes: Object.fromEntries(this.volumes) };
  }
}
