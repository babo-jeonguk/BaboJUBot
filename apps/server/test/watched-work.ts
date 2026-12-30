import type { Clock } from "@babojubot/process";
import { listAgentsWithPendingWakes, type Database } from "@babojubot/db";
import {
  createServerWork,
  type PeriodicCheck,
  type ServerWork,
  type WorkName,
} from "../src/server-work.ts";

type WatchedWorkDetail =
  /** 서버가 스스로 깨우지 않은 에이전트가 남았다(제품이 깨우기를 빠뜨렸거나, 이 서버가 모르는 실행이 그 에이전트를 쥐고 있다). */
  | { code: "WAKES_LEFT"; agentIds: string[] }
  | { code: "SERVER_NOT_RUNNING" }
  /** 지켜보기 시작한 뒤로 이 에이전트의 처리가 시작한 적이 없다. */
  | { code: "NOT_HANDLED"; agentId: string }
  | { code: "CHECK_NOT_INSTALLED"; check: PeriodicCheck };

function watchedWorkMessage(detail: WatchedWorkDetail) {
  switch (detail.code) {
    case "WAKES_LEFT":
      return `agents still have unhandled wakes: ${detail.agentIds.join(", ")}`;
    case "SERVER_NOT_RUNNING":
      return "the test server is not running";
    case "NOT_HANDLED":
      return `the server started no handling of agent ${detail.agentId} since the watch began`;
    case "CHECK_NOT_INSTALLED":
      return `the server installed no periodic ${detail.check} check`;
  }
}

/** 시험 서버의 일을 기다리던 도움이 기다리던 것을 볼 수 없다. */
export class WatchedWorkFailure extends Error {
  override readonly name = "WatchedWorkFailure";
  readonly code: WatchedWorkDetail["code"];
  readonly detail: WatchedWorkDetail;
  constructor(detail: WatchedWorkDetail) {
    super(watchedWorkMessage(detail));
    this.code = detail.code;
    this.detail = detail;
  }
}

/** 그 정기 확인과 확인이 벌인 일. */
const checkWork = (check: PeriodicCheck) => (name: WorkName) =>
  (name.kind === "periodic_check" && name.check === check) ||
  (check === "compactions" &&
    (name.kind === "compaction" || name.kind === "lease_check"));

/** 에이전트의 처리와 그것이 남기는 것. */
const handling = ({ kind }: WorkName) =>
  kind === "agent" || kind === "wake_lookup" || kind === "run_activity";

/** 깨우기를 저장한 뒤 촉진하기까지 사이가 있는 일. 이것이 도는 동안 남은 깨우기는 아직 빠뜨린 것이 아니다. */
const wakeSaving = ({ kind }: WorkName) =>
  kind === "request" || kind === "periodic_check" || kind === "compaction";

/**
 * 시험 서버에 넣는 장부. 제품 구현을 감싸 시작과 끝의 수, 에이전트마다 처리를 시작한 수, 서버가 건 정기 확인만 더 적는다.
 * 세고 기다리는 일은 제품 구현이 그대로 한다.
 */
export function watchedWork(clock: Clock) {
  const inner = createServerWork({ clock });
  let changes = 0;
  const handlings = new Map<string, number>();
  const checks = new Map<PeriodicCheck, () => void>();
  const work: ServerWork = {
    ...inner,
    begin(name) {
      changes++;
      if (name.kind === "agent")
        handlings.set(name.agentId, (handlings.get(name.agentId) ?? 0) + 1);
      const end = inner.begin(name);
      return () => {
        changes++;
        end();
      };
    },
    every(check, ms, run) {
      const stop = inner.every(check, ms, run);
      checks.set(check, run);
      return () => {
        checks.delete(check);
        stop();
      };
    },
  };

  /**
   * 서버가 스스로 깨운 처리가 모두 끝날 때까지 기다린다. 깨우지는 않는다: 처리가 비었는데 깨우기가 남았으면 그 에이전트를 밝히고 실패한다.
   * 읽은 뒤 한 자리에서 `await` 없이 판정한다: `idle`이 풀린 때부터 읽기가 끝날 때까지 시작한 처리가 있으면 읽은 것을 버리고 다시 본다.
   */
  async function drain(db: Database, running: () => boolean): Promise<void> {
    const stillRunning = () => {
      if (!running())
        throw new WatchedWorkFailure({ code: "SERVER_NOT_RUNNING" });
    };
    for (;;) {
      stillRunning();
      await work.idle(handling);
      const before = changes;
      const agentIds = await listAgentsWithPendingWakes(db);
      stillRunning();
      if (changes !== before || work.pending().some(handling)) continue;
      if (agentIds.length === 0) return;
      if (!work.pending().some(wakeSaving))
        throw new WatchedWorkFailure({ code: "WAKES_LEFT", agentIds });
      await work.idle(wakeSaving);
    }
  }

  /**
   * 앞 처리가 끝나기를 기다린 뒤 이 에이전트의 처리가 시작하는지 본다: 앞 처리가 도는 동안의 촉진은 거기에 합쳐져 시작으로 세지 않는다.
   * 요청의 촉진은 응답 전에 시작하므로, 요청을 보내기 전에 부른다.
   */
  async function watchAgent(agentId: string) {
    const own = (name: WorkName) =>
      name.kind === "agent" && name.agentId === agentId;
    while (work.pending().some(own)) await work.idle(own);
    const before = handlings.get(agentId) ?? 0;
    return {
      /** 그 뒤 시작한 처리(시작했다면 실행 시도 포함)가 끝날 때까지. 시작한 처리가 없으면 실패한다. */
      async handled(): Promise<void> {
        if ((handlings.get(agentId) ?? 0) === before)
          throw new WatchedWorkFailure({ code: "NOT_HANDLED", agentId });
        await work.idle(own);
      },
    };
  }

  /** 서버가 건 정기 확인을 지금 한 번 돌리고, 그 확인이 벌인 일까지 끝나기를 기다린다. */
  async function runCheck(check: PeriodicCheck): Promise<void> {
    const run = checks.get(check);
    if (!run)
      throw new WatchedWorkFailure({ code: "CHECK_NOT_INSTALLED", check });
    run();
    await work.idle(checkWork(check));
  }

  return { work, drain, watchAgent, runCheck };
}
