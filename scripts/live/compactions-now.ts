import {
  createServerWork,
  type ServerWork,
  type WorkName,
} from "@babojubot/server";
import type { Clock } from "@babojubot/process";
import { LiveCheckFailure } from "./live-check-failure.ts";

/** 압축 확인과 그 확인이 벌인 압축. */
const compacting = (name: WorkName) =>
  (name.kind === "periodic_check" && name.check === "compactions") ||
  name.kind === "compaction" ||
  name.kind === "lease_check";

/** 서버에 넣을 장부(`work`)와, 서버가 거기에 건 압축 확인을 지금 돌려 그 압축이 끝날 때까지 기다리는 `compactNow`. */
export function workWithCompactions(clock: Clock): {
  work: ServerWork;
  compactNow: () => Promise<void>;
} {
  const inner = createServerWork({ clock });
  let check: (() => void) | undefined;
  const work: ServerWork = {
    ...inner,
    every(name, ms, run) {
      if (name === "compactions") check = run;
      return inner.every(name, ms, run);
    },
  };
  return {
    work,
    async compactNow() {
      if (!check) throw new LiveCheckFailure({ code: "NO_COMPACTION_CHECK" });
      check();
      await work.idle(compacting);
    },
  };
}
