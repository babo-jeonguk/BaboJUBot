// 이 폴더에서는 vitest를 가져올 수 없어(저장소 뿌리는 vitest에 기대지 않는다) 시험이 쓰는 이름의 모양만 적는다.
declare module "vitest" {
  export const vi: { mock(target: string, factory: () => unknown): void };
  export function it(name: string, test: () => void): void;
  export function expect(value: unknown): { toBe(expected: unknown): void };
}
