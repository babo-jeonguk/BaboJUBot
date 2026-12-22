declare const vi: {
  mock(target: string, factory: () => unknown): void;
};
export {};

// 나중에 부를 함수 안의 적재도 지금 도는 적재로 센다: 검사기는 지연 여부를 추정하지 않는다.
vi.mock("./target.ts", async () => {
  const later = () => import("./helper.ts");
  return { later };
});
