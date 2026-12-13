/** Owns tabs for a single application scope. Callers supply stable conversation IDs. */
export class ConversationTabs<T extends { close(): Promise<void> }> {
  private readonly tabs = new Map<string, T>();
  private readonly operations = new Map<string, Promise<unknown>>();
  private shutdownTask?: Promise<void>;

  constructor(private readonly open: () => Promise<T>) {}

  run<R>(id: string, operation: (tab: T) => Promise<R>): Promise<R> {
    if (!id.trim()) return Promise.reject(new Error("A conversation ID is required."));
    return this.enqueue(id, async () => {
      let tab = this.tabs.get(id);
      if (!tab) {
        tab = await this.open();
        this.tabs.set(id, tab);
      }
      return operation(tab);
    });
  }

  close(id: string): Promise<void> {
    return this.enqueue(id, () => this.closeTab(id));
  }

  shutdown(): Promise<void> {
    return this.shutdownTask ??= this.drain();
  }

  private async drain(): Promise<void> {
    await Promise.allSettled(this.operations.values());
    const failures = (await Promise.allSettled(
      [...this.tabs.keys()].map((id) => this.closeTab(id)),
    )).filter((result) => result.status === "rejected");
    if (failures.length) throw new AggregateError(failures.map((result) => result.reason));
  }

  private async closeTab(id: string): Promise<void> {
    const tab = this.tabs.get(id);
    if (!tab) return;
    await tab.close();
    this.tabs.delete(id);
  }

  private async enqueue<R>(id: string, operation: () => Promise<R>): Promise<R> {
    if (this.shutdownTask) throw new Error("Conversation tabs are shutting down.");
    const pending = (this.operations.get(id) ?? Promise.resolve()).catch(() => {}).then(operation);
    this.operations.set(id, pending);
    try {
      return await pending;
    } finally {
      if (this.operations.get(id) === pending) this.operations.delete(id);
    }
  }
}
