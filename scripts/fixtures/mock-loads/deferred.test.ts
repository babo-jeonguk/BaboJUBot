declare const vi: {
  mock(target: string, factory: () => unknown): void;
};
export {};

vi.mock("./target.ts", async () => {
  const later = () => import("./helper.ts");
  return { later };
});
