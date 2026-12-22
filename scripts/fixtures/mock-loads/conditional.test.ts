declare const vi: {
  mock(target: string, factory: () => unknown): void;
};
declare const choose: boolean;
export {};

// 부르는 모양(조건식)과 상관없이 고른 함수 안의 적재를 센다.
vi.mock("./target.ts", async () => {
  const load = async () => import("./helper.ts");
  return (choose ? load : load)();
});
