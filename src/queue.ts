/**
 * Serialises work per key (channel) and caps global concurrency so a busy guild
 * cannot exhaust memory or hammer Discord's REST API.
 */
export class KeyedQueue {
  private readonly tails = new Map<string, Promise<void>>();
  private active = 0;
  private readonly waiting: Array<() => void> = [];

  constructor(
    private readonly concurrency = 3,
    private readonly maxQueue = 200,
  ) {}

  get size(): number {
    return this.tails.size;
  }

  private async acquire(): Promise<void> {
    if (this.active < this.concurrency) {
      this.active += 1;
      return;
    }
    await new Promise<void>((resolve) => {
      if (this.waiting.length >= this.maxQueue) {
        // Shed load rather than growing without bound.
        throw new Error("queue is full");
      }
      this.waiting.push(resolve);
    });
    this.active += 1;
  }

  private release(): void {
    this.active -= 1;
    const next = this.waiting.shift();
    if (next) next();
  }

  /**
   * Runs `task` after all previously queued work for `key` finished.
   * Rejections are isolated: the chain continues with the next task.
   */
  run<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    const result = previous.then(
      async () => {
        await this.acquire();
        try {
          return await task();
        } finally {
          this.release();
        }
      },
      async () => {
        await this.acquire();
        try {
          return await task();
        } finally {
          this.release();
        }
      },
    );

    const settled = result.then(
      () => undefined,
      () => undefined,
    );
    this.tails.set(key, settled);
    void settled.then(() => {
      if (this.tails.get(key) === settled) this.tails.delete(key);
    });
    return result;
  }
}
