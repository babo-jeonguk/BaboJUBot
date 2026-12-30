// 서버 crash 재현용 자식 프로세스. 주어진 DB에 서버를 띄우고, Lead는 가짜 프로바이더의 기본 시나리오에서 `<멈출 쓰기>`
// (조직 도구 이름)를 마친 다음 단계에서 멈춰 실행 시도를 끝내지 않는다. 멈추는 그때 stdout에 한 줄을 알린다.
// 부모 테스트가 SIGKILL로 이 프로세스를 끝내 실행 중 실행 시도가 DB에 남은 상태를 만든다.
import { createLateWork, realClock } from "@babojubot/process";
import http from "node:http";
import { orgToolNameSchema } from "@babojubot/contracts";
import { openDatabase } from "@babojubot/db";
import { FakeFault } from "@babojubot/process/fake-end";
import {
  createScriptedRuntime,
  defaultScriptSelector,
} from "@babojubot/runtime";
import { holdAfter, writes } from "@babojubot/runtime/testing";
import { createServerWork, startServer } from "../../src/index.ts";

const [url, given = "send_message"] = process.argv.slice(2);
const { data: stopAfter } = orgToolNameSchema.safeParse(given);
if (!url || !stopAfter)
  throw new FakeFault({
    code: "BAD_USAGE",
    usage: "crash-server.ts <database url> [<멈출 쓰기>]",
  });
const handle = await openDatabase({ url });
const server = await startServer({
  db: handle.db,
  work: createServerWork({ clock: realClock }),
  lateWork: createLateWork({ clock: realClock }),
  server: http.createServer(),
  port: 0,
  runtime: createScriptedRuntime({
    select: (request) =>
      holdAfter(defaultScriptSelector(request), writes(stopAfter), () => {
        process.stdout.write(`${JSON.stringify({ held: stopAfter })}\n`);
        return new Promise<void>(() => {});
      }),
  }),
  clock: realClock,
});
process.stdout.write(`${JSON.stringify({ url: server.url })}\n`);
