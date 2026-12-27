// `vi.mock("pg")` factory가 불러오므로 그 모듈은 형으로만 불러온다.
import type { TieredOwner } from "@babojubot/process/test-cleanup";
import type pg from "pg";
import type { DatabaseHandle } from "./client.ts";

/** 대역이 만든 풀마다 닫기(`end`)가 시작될 때 부를 것. */
const closings = new WeakMap<object, (() => void)[]>();

/** 받은 DB의 연결 풀이 대역이 만든 것이 아니라 닫기를 알리지 않는다. */
export class PoolNotWatched extends Error {
  override readonly name = "PoolNotWatched";
  readonly code = "POOL_NOT_WATCHED";
  constructor() {
    super("the database's connection pool does not report its close");
  }
}

/**
 * 풀은 그대로 두고, 닫기를 시작하는 것만 `connectionsClosing`에 알린다. 시험 파일에서:
 * `vi.mock("pg", async (original) => (await import("./pool-closing-support.ts")).reportingPoolClose(await original()))`.
 */
export function reportingPoolClose({ default: real }: { default: typeof pg }) {
  class Pool extends real.Pool {
    constructor(config?: pg.PoolConfig) {
      super(config);
      closings.set(this, []);
    }
    override end(): Promise<void>;
    override end(callback: () => void): void;
    override end(callback?: () => void): Promise<void> | void {
      for (const entered of closings.get(this) ?? []) entered();
      return callback ? super.end(callback) : super.end();
    }
  }
  return { ...real, Pool, default: { ...real, Pool } };
}

/**
 * 닫기가 연결 정리에 들어선 것을 알리는 신호. 그 단계는 풀의 `end`를 부르며 시작하고, 빌린 연결이 모두 돌아올 때까지 머문다.
 * 닫기를 시작하기 전에 부른다.
 */
export function connectionsClosing(
  owner: Pick<TieredOwner, "signal">,
  { db }: Pick<DatabaseHandle, "db">
) {
  const pool: unknown = Reflect.get(db, "$client");
  const listening =
    typeof pool === "object" && pool !== null ? closings.get(pool) : undefined;
  if (!listening) throw new PoolNotWatched();
  const entered = owner.signal();
  listening.push(entered.fire);
  return entered.arrived;
}
