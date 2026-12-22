declare const vi: {
  mock<T>(target: string, factory: () => T): void;
};
export {};

// 형 인수가 이름과 여는 괄호 사이에 끼어, 이름에 괄호를 붙인 글자로는 찾지 못하는 부름이다.
vi.mock<unknown>("./target.ts", async () => ({
  ...(await import("./helper.ts")),
}));
