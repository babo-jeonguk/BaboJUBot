import { randomUUID } from "node:crypto";
import { diagnostic } from "@babojubot/contracts/diagnostic";
import { runDueHeartbeats, type Database } from "@babojubot/db";
import { applyAfterCommit, type AfterCommitDeps } from "./after-commit.ts";
import { RerunLoop } from "./rerun-loop.ts";
import type { ServerWork } from "./server-work.ts";

/** 예정은 DB에 있으므로 서버가 멈췄다 다시 시작해도 이어지며, 그 사이 지난 heartbeat는 한 번으로 합친다. */
export class HeartbeatScheduler {
  readonly #db: Database;
  readonly #hub: AfterCommitDeps["hub"];
  readonly #dispatcher: AfterCommitDeps["dispatcher"];
  readonly #now: () => Date;
  readonly #pollMs: number;
  readonly #work: ServerWork;
  #stopChecking: (() => void) | undefined;
  readonly #loop = new RerunLoop(
    () => this.#work.begin({ kind: "periodic_check", check: "heartbeats" }),
    () => this.#check(),
    (error) =>
      diagnostic(
        "error",
        "heartbeat.check-failed",
        "checking due heartbeats failed",
        { cause: error }
      )
  );

  constructor(options: {
    db: Database;
    /** 저장 뒤 할 일(`applyAfterCommit`)에만 넘긴다. */
    hub: AfterCommitDeps["hub"];
    dispatcher: AfterCommitDeps["dispatcher"];
    now: () => Date;
    pollMs: number;
    work: ServerWork;
  }) {
    this.#db = options.db;
    this.#hub = options.hub;
    this.#dispatcher = options.dispatcher;
    this.#now = options.now;
    this.#pollMs = options.pollMs;
    this.#work = options.work;
  }

  /** 실행 중 실행 시도 복구가 끝난 뒤 부른다. */
  start(): void {
    this.#stopChecking = this.#work.every("heartbeats", this.#pollMs, () =>
      this.#loop.request()
    );
  }

  /** 실패는 기록만 한다. 예정은 DB에 남아 있으므로 다음 확인이 다시 처리한다. */
  async tick(): Promise<void> {
    await this.#loop.runNow();
  }

  async #check(): Promise<void> {
    const after = await runDueHeartbeats(this.#db, {
      newId: randomUUID,
      now: this.#now,
    });
    await applyAfterCommit(
      { hub: this.#hub, dispatcher: this.#dispatcher },
      after
    );
  }

  async close(): Promise<void> {
    this.#stopChecking?.();
    await this.#loop.close();
  }
}
