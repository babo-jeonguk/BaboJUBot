declare const vi: {
  mock(target: string, factory: () => unknown): void;
};
export {};

vi.mock("./target.ts", async () => {
  const { start } = await import("./helper.ts");
  return { start };
});
