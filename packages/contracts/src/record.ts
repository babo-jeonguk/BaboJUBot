/** 배열이 아닌 객체라는 것만 말한다. 칸의 모양은 쓰는 쪽이 확인한다. */
export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
