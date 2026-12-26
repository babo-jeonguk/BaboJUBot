import { spawn } from "node:child_process";
import {
  acquireLifelines,
  type TieredLifelineWatch,
} from "@babojubot/process/lifelines";
import type { TieredOwner } from "@babojubot/process/test-cleanup";

/** 잠금 파일에 번호가 적힐 무관한 프로그램. `answers`는 그것이 아직 도는지 묻는다. */
export async function unrelatedProgram(
  owner: Parameters<typeof acquireLifelines>[0] & Pick<TieredOwner, "ownChild">
): Promise<{ pid: number; answers: () => Promise<void> }> {
  const lifelines: TieredLifelineWatch = await acquireLifelines(owner);
  const code = lifelines.hold("unrelated");
  const child = owner.ownChild(() =>
    spawn(process.execPath, ["-e", code], { stdio: "ignore" })
  );
  await lifelines.connected("unrelated");
  return { pid: child.pid!, answers: () => lifelines.answers("unrelated") };
}
