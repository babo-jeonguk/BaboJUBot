// 가짜 프로그램이 끝나는 두 길: 외부 프로그램의 끝을 연기하거나(`endActed`), 가짜 자신이 고장 났음을 드러낸다(`breakFake`).
import { afterOutput } from "../../../scripts/exit-after-output.ts";
import { markActed } from "./fake-record.ts";

/** 출력을 모두 내보내고 그 코드로 끝난다. 내보내지 못했으면 연기한 끝이 아니므로 표시하지 않고, 0 대신 1로 끝난다. */
export async function endActed(code: number): Promise<never> {
  const written = (await afterOutput(0)) === 0;
  if (written) markActed(code);
  process.exit(written || code !== 0 ? code : 1);
}

/** 기다리는 쪽이 없는 비동기 일의 실패를 처리하지 않은 예외로 던져 가짜를 끝낸다. */
export function breakFake(error: unknown): void {
  setImmediate(() => {
    throw error;
  });
}
