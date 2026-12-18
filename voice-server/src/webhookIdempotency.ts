type IdempotencyEntry<T> = {
  status: "running" | "completed";
  promise?: Promise<T>;
  value?: T;
};

export class ApplicationWebhookIdempotency {
  private readonly entries = new Map<string, IdempotencyEntry<unknown>>();

  async runOnce<T>(key: string, operation: () => Promise<T>): Promise<{ executed: boolean; value: T | undefined }> {
    const existing = this.entries.get(key) as IdempotencyEntry<T> | undefined;
    if (existing?.status === "completed") {
      return { executed: false, value: existing.value };
    }
    if (existing?.status === "running" && existing.promise) {
      const value = await existing.promise;
      return { executed: false, value };
    }

    let resolvePromise: Promise<T>;
    resolvePromise = operation();
    this.entries.set(key, { status: "running", promise: resolvePromise });
    try {
      const value = await resolvePromise;
      this.entries.set(key, { status: "completed", value });
      return { executed: true, value };
    } catch (error) {
      this.entries.delete(key);
      throw error;
    }
  }

  clear() {
    this.entries.clear();
  }
}
