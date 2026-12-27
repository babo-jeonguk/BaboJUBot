// 이 뒤에 불러오는 모듈이 파일 작업의 대역을 받게 한다. 대역이 가져오는 진짜 모듈은 그대로 찾는다.
import { registerHooks } from "node:module";

const doubles = new Map([
  ["node:fs/promises", new URL("./fs-promises.ts", import.meta.url).href],
  ["node:process", new URL("./node-process.ts", import.meta.url).href],
]);
const here = new URL(".", import.meta.url).href;

registerHooks({
  resolve(specifier, context, nextResolve) {
    const url = doubles.get(specifier);
    return url === undefined || context.parentURL?.startsWith(here)
      ? nextResolve(specifier, context)
      : { url, shortCircuit: true };
  },
});
