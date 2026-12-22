declare const vi: {
  mock(target: string, factory: () => unknown): void;
};
export {};

vi.mock("./target.ts", async () => {
  const specifier = "./helper.ts";
  return await import(specifier);
});
