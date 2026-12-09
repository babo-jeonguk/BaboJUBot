// 감독 실행기의 `unix.rs` `group_member_runs`와 `marked.rs`도 같은 판정을 따로 구현한다.

/** 명령 이름 뒤의 칸들: 0 상태, 1 부모, 2 프로세스 그룹, …, 17 스레드 수, 19 시작 시각(부팅 뒤 clock tick). 명령 이름에 `) `가 들어 있어도 마지막 것 뒤를 읽는다. */
export function statFields(stat: string): string[] {
  return stat.slice(stat.lastIndexOf(") ") + 2).split(" ");
}

/**
 * 여러 스레드 프로그램(Node.js)은 신호로 끝날 때 주 스레드가 먼저 좀비가 되고, 자식은 마지막 스레드가 끝나야 부모를 잃는다.
 * 그래서 스레드가 둘 이상인 좀비와 스레드 수를 읽지 못한 좀비는 도는 것으로 본다.
 */
export function statRuns(fields: readonly string[]): boolean {
  const state = fields[0];
  if (state === "X") return false;
  if (state !== "Z") return true;
  const threads = Number(fields[17]);
  return !Number.isInteger(threads) || threads > 1;
}
