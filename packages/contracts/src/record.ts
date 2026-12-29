/** 배열이 아닌 객체라는 것만 말한다. 칸의 모양은 쓰는 쪽이 확인한다. */
export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** 프로그램이 준 값에서 이름으로 칸을 찾기만 할 때 쓴다. 객체가 아니면 칸이 없는 것이다. 꼭 있어야 하는 값은 계약으로 읽는다. */
export const fieldsOf = (value: unknown): Record<string, unknown> =>
  isRecord(value) ? value : {};
