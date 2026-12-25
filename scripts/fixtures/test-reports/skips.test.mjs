// 시험이 모두 건너뛰어져도 node:test는 0으로 끝난다.
import { test } from "node:test";
import { needs } from "@babojubot/process/owned-test";

// 두 구현은 한 OS에 하나만 있어, 어느 OS에서 돌려도 건너뛴다.
test(
  "never runs",
  needs(process.platform === "win32" ? "posix-tree-cleanup" : "windows-job"),
  () => {}
);
