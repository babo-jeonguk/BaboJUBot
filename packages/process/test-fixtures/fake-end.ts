// 가짜 프로그램이 끝나는 두 길: 외부 프로그램의 끝을 연기하거나(`endActed`), 가짜 자신이 고장 났음을 드러낸다(던지기, `breakFake`).
import { afterOutput } from "../src/after-output.ts";
import { FakeFault } from "./fake-fault.ts";
import { markActed, markBroken } from "./fake-record.ts";

export { FakeFault, type FakeFaultDetail } from "./fake-fault.ts";

/** 아무것도 출력하지 않았으면 읽는 쪽이 먼저 닫혔어도 잃은 출력이 없다. */
const silent = () =>
  process.stdout.bytesWritten === 0 && process.stderr.bytesWritten === 0;

/** 출력을 모두 내보내고 그 코드로 끝난다. 내보내지 못한 출력이 있으면 연기한 끝이 아니므로 표시하지 않고, 0 대신 1로 끝난다. */
export async function endActed(code: number): Promise<never> {
  const nothingToLose = silent();
  process.exit(
    await afterOutput(({ stdout, stderr }) => {
      const delivered = (stdout && stderr) || nothingToLose;
      if (delivered) markActed(code);
      return delivered || code !== 0 ? code : 1;
    })
  );
}

/** 가짜가 연기하는 서브명령인지 본다. `args`는 가짜 자신의 인수를 뺀, 외부 프로그램이 받을 인수다. */
export function expectSubcommand(
  args: readonly string[],
  subcommand: string
): void {
  if (args[0] !== subcommand)
    throw new FakeFault({
      code: "UNEXPECTED_REQUEST",
      request: `the subcommand ${args[0]} instead of ${subcommand}`,
    });
}

/** 기다리는 쪽이 없는 비동기 일의 실패를 가짜의 고장으로 바로 남기고, 처리하지 않은 예외로 던져 가짜를 끝낸다. */
export function breakFake(error: unknown): void {
  markBroken("breakFake", error);
  setImmediate(() => {
    throw error;
  });
}
