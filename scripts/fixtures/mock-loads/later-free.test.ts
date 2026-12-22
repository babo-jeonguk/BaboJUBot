declare const vi: {
  mock(target: string, factory: () => unknown): void;
};
export {};

// 함수 안의 적재가 대상에 닿지 않으면 고리가 아니다.
vi.mock("./target.ts", async () => {
  const later = () => import("./free.ts");
  return { later };
});
