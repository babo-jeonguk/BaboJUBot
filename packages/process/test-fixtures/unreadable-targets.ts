// 시험이 띄우는 프로세스의 preload(`node --import`): 감독 실행기의 빌드 목록(`targets.json`)이 깨진 채로 읽힌다.
// 이 뒤에 `node:fs`를 가져오는 모듈이 이 모듈을 받는다.
import * as real from "node:fs";
import { registerHooks } from "node:module";

export * from "node:fs";

export const readFileSync = new Proxy(real.readFileSync, {
  apply: (read, self, args: unknown[]): unknown =>
    String(args[0]).endsWith("/targets.json")
      ? "{"
      : Reflect.apply(read, self, args),
});

registerHooks({
  resolve(specifier, context, nextResolve) {
    return specifier === "node:fs" && context.parentURL !== import.meta.url
      ? { url: import.meta.url, shortCircuit: true }
      : nextResolve(specifier, context);
  },
});
