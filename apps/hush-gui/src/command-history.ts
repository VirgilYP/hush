const HISTORY_KEY = "hush.manual-command-history.v1";
const HISTORY_LIMIT = 1000;

type HistoryStorage = Pick<Storage, "getItem" | "setItem">;

export class CommandHistory {
  private entries: string[] = [];
  private position: number | null = null;
  private draft = "";
  private storage: HistoryStorage | undefined;

  constructor(storage?: HistoryStorage) {
    try {
      this.storage = storage ?? window.localStorage;
      const saved: unknown = JSON.parse(this.storage.getItem(HISTORY_KEY) ?? "[]");
      if (Array.isArray(saved)) {
        this.entries = saved
          .filter((entry): entry is string => typeof entry === "string" && !!entry.trim())
          .slice(-HISTORY_LIMIT);
      }
    } catch {
      // History still works in memory if storage is unavailable or corrupt.
    }
  }

  record(command: string): void {
    this.position = null;
    this.draft = "";
    if (!command.trim()) return;
    this.entries.push(command);
    this.entries = this.entries.slice(-HISTORY_LIMIT);
    try {
      this.storage?.setItem(HISTORY_KEY, JSON.stringify(this.entries));
    } catch {
      // A full or unavailable store must not turn a successful send into an error.
    }
  }

  navigate(direction: "previous" | "next", current: string): string | null {
    if (direction === "previous") {
      if (!this.entries.length) return null;
      if (this.position === null) {
        this.draft = current;
        this.position = this.entries.length - 1;
      } else {
        this.position = Math.max(0, this.position - 1);
      }
      return this.entries[this.position];
    }
    if (this.position === null) return null;
    if (this.position + 1 < this.entries.length) {
      this.position += 1;
      return this.entries[this.position];
    }
    this.position = null;
    const draft = this.draft;
    this.draft = "";
    return draft;
  }
}
