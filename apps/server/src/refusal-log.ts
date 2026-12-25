import { diagnostic } from "@babojubot/contracts/diagnostic";

/**
 * 실행 시도가 끝나면 그 상태를 버려 서버 메모리가 실행 이력에 비례해 늘지 않는다.
 * 키는 저장 전에 먼저 차지하고, 저장이 실패하면 놓아 같은 거부를 다시 남길 수 있게 한다.
 */
export class RefusalLog {
  readonly #write: (runId: string, text: string) => Promise<boolean>;
  readonly #running: (runId: string) => boolean;
  readonly #limit: number;
  readonly #runs = new Map<string, Set<string>>();

  constructor(options: {
    /** 실행 시도가 이미 끝나 남지 않았으면 false. */
    write: (runId: string, text: string) => Promise<boolean>;
    running: (runId: string) => boolean;
    limit?: number;
  }) {
    this.#write = options.write;
    this.#running = options.running;
    this.#limit = options.limit ?? 50;
  }

  async record(runId: string, key: string, text: string): Promise<void> {
    if (!this.#running(runId)) return;
    let seen = this.#runs.get(runId);
    if (!seen) {
      seen = new Set();
      this.#runs.set(runId, seen);
    }
    if (seen.has(key) || seen.size >= this.#limit) return;
    seen.add(key);
    try {
      if (!(await this.#write(runId, text))) this.#runs.delete(runId);
    } catch (error) {
      this.#runs.get(runId)?.delete(key);
      diagnostic(
        "warn",
        "isolation.refusal-log-failed",
        "a relay refusal could not be written to its run",
        { fields: { runId }, cause: error }
      );
    }
  }

  finished(runId: string): void {
    this.#runs.delete(runId);
  }

  get trackedRuns(): number {
    return this.#runs.size;
  }
}
