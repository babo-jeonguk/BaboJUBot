// 파이프로 이어진 표준 출력·오류의 쓰기는 POSIX에서 비동기라, 출력한 뒤 바로 process.exit()하면 아직 쓰지 못한 출력이
// 버려진다(Node 문서 process `A note on process I/O`·`process.exit()`). 끝내는 모양은 `process.exit(await afterOutput(…))` 하나다.
import { isDisconnect } from "@babojubot/contracts/failure";
import type { Timers } from "./within.ts";

/** 출력마다 쓴 것이 모두 건너갔는지. */
export type Sent = { stdout: boolean; stderr: boolean };

/**
 * 비상 종료가 두 출력에 함께 주는 시간. 아무도 읽지 않는 파이프면 출력이 영영 닿지 않는다.
 * Windows의 파이프 쓰기는 읽는 쪽을 기다리며 멈추므로, 이 시간은 앞서 멈춘 쓰기를 풀지 못한다.
 */
const urgentMs = 100;

/**
 * 빈 쓰기의 콜백은 앞선 쓰기가 끝난 뒤에 온다. 읽는 쪽이 닫혀 난 오류(EPIPE 등)를 받지 않으면 처리되지 않은 오류가
 * 프로세스를 먼저 끝내 부른 쪽이 정한 종료 코드를 잃는다.
 */
function drained(stream: NodeJS.WriteStream) {
  return new Promise<boolean>((resolve) => {
    // 떼지 않는다: 빈 쓰기의 콜백이 앞선 쓰기의 오류 이벤트보다 먼저 올 수 있고, 이 도움 뒤에는 끝내기만 남는다.
    stream.on("error", (error) => {
      if (!isDisconnect(error)) throw error;
      resolve(false);
    });
    stream.write("", (error) => resolve(!error));
  });
}

/** `hurried`가 있으면 그 시계로 `urgentMs`까지만 기다린다. */
function sentBefore(hurried: Timers | undefined): Promise<Sent> {
  const sent: Sent = { stdout: false, stderr: false };
  return new Promise((resolve, reject) => {
    const limit = hurried?.setTimeout(() => resolve({ ...sent }), urgentMs);
    Promise.all([
      drained(process.stdout).then((all) => (sent.stdout = all)),
      drained(process.stderr).then((all) => (sent.stderr = all)),
    ]).then(() => {
      hurried?.clearTimeout(limit);
      resolve(sent);
    }, reject);
  });
}

type Code = number | ((sent: Sent) => number);
const codeOf = (code: Code, sent: Sent) => {
  if (typeof code !== "number") return code(sent);
  return (sent.stdout && sent.stderr) || code !== 0 ? code : 1;
};

let urgent: Promise<number> | undefined;

/**
 * 출력이 건너간 뒤의 종료 코드. 숫자를 주면 못 보낸 출력이 있을 때 0 대신 1이다. `urgent`는 그 시계로 정해진 시간만 기다리고,
 * 한 번 정해지면 이 프로세스의 끝이다: 다시 부르거나 정상 종료가 뒤늦게 끝나도 그 코드를 돌려준다.
 */
export async function afterOutput(
  code: Code,
  hurry?: { urgent: Timers }
): Promise<number> {
  if (hurry) {
    urgent ??= (async () => codeOf(code, await sentBefore(hurry.urgent)))();
    return urgent;
  }
  const sent = await sentBefore(undefined);
  return urgent ?? codeOf(code, sent);
}
