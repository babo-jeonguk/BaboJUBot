// 내장 Postgres 소유 입구(`acquireEmbeddedCluster`·`acquireEmbeddedDatabase`)의 판정 계약(#270 PR 5b). 제품 시작은 실패 뒤 자기 정지의
// 실패를 로그로만 남기고 원래 오류로 거절하므로, 거절만으로는 켠 Postgres가 끝났는지 모른다. 입구는 거절된 시작의 끝을 다른 길(제품의
// `isRunning`: 그 폴더의 `pg_ctl status`)로 확인하고, 그 폴더에 Postgres가 돌면 정리가 실패하고 폴더를 남긴다(fail closed). 정리를
// 시험이 부르고(`drivenTestFolders`), 같은 폴더에서 Postgres를 돌리는 앞 시작은 파일 소유자가 맡는다. 파일 소유자는 앞 시작만 맡고
// 시험 소유자의 정리 뒤 남은 폴더를 넘겨받으므로, 러너가 두 정리를 어느 차례로 불러도 폴더 지우기는 끝 확인 뒤다.
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { drivenTestFolders, testFolders } from "@babojubot/process/testing";
import { expect, it } from "vitest";
import {
  acquireClusterFolder,
  acquireEmbeddedCluster,
  acquireEmbeddedDatabase,
  embeddedTestTimeoutMs,
} from "./testing.ts";

/** 앞 시작(같은 폴더에서 도는 Postgres)만 맡는 파일 소유자. 시험 소유자의 정리 뒤 넘겨받은 폴더를 지운다(그 전에는 지우지 않는다). */
const outer = testFolders();

it(
  "keeps the folder and reports a refused start while Postgres still runs in it",
  async () => {
    const test = drivenTestFolders();
    // 폴더는 시험 소유자가 얻는다. 앞 시작(같은 폴더에서 도는 Postgres)은 파일 소유자가 맡되 멈추기만 한다(지우지 않는다).
    const dataDir = await acquireClusterFolder(test);
    await acquireEmbeddedCluster(outer, { dataDir, persistent: true });
    // 같은 폴더의 둘째 시작은 앞 시작이 도는 동안 거절된다. 그 폴더에는 Postgres가 돌아 거절된 시작의 끝을 확인하지 못한다.
    const refused = await acquireEmbeddedCluster(test, {
      dataDir,
      persistent: true,
    }).then(
      () => new Error("the second start was not refused"),
      (error: unknown) => error
    );
    expect(refused).toMatchObject({ code: "EMBEDDED_IN_USE" });
    await expect(test.cleanup()).rejects.toMatchObject({
      message:
        "an embedded cluster did not confirm its end after its start failed",
      cause: {
        errors: [refused, new Error(`a Postgres still runs in ${dataDir}`)],
      },
    });
    // 시험 소유자가 남긴 폴더는 그 정리 결과를 받은 뒤에야 파일 소유자가 넘겨받는다: 파일 소유자는 앞 시작을 멈춘 것을 확인한 뒤 지운다.
    outer.adopt(dataDir);
    outer.adopt(`${dataDir}.owner`);
  },
  embeddedTestTimeoutMs
);

it(
  "keeps the folder and reports a refused database open while Postgres still runs in it",
  async () => {
    const test = drivenTestFolders();
    // 폴더는 시험 소유자가 얻는다. 앞 시작(같은 폴더에서 도는 Postgres)은 파일 소유자가 맡되 멈추기만 한다(지우지 않는다).
    const dataDir = await acquireClusterFolder(test);
    await acquireEmbeddedCluster(outer, { dataDir, persistent: true });
    const refused = await acquireEmbeddedDatabase(test, {
      dataDir,
      persistent: true,
    }).then(
      () => new Error("the second open was not refused"),
      (error: unknown) => error
    );
    expect(refused).toMatchObject({ code: "EMBEDDED_IN_USE" });
    await expect(test.cleanup()).rejects.toMatchObject({
      message:
        "an embedded database did not confirm its end after its start failed",
      cause: {
        errors: [refused, new Error(`a Postgres still runs in ${dataDir}`)],
      },
    });
    // 시험 소유자가 남긴 폴더는 그 정리 결과를 받은 뒤에야 파일 소유자가 넘겨받는다: 파일 소유자는 앞 시작을 멈춘 것을 확인한 뒤 지운다.
    outer.adopt(dataDir);
    outer.adopt(`${dataDir}.owner`);
  },
  embeddedTestTimeoutMs
);

it(
  "removes the folder of a refused start after confirming no Postgres runs in it",
  async () => {
    const test = drivenTestFolders();
    const dataDir = await acquireClusterFolder(test);
    // PG_VERSION이 있어 initdb를 건너뛰지만 cluster가 아니므로 Postgres가 준비 전에 끝난다.
    await fsp.writeFile(path.join(dataDir, "PG_VERSION"), "0\n");
    await expect(
      acquireEmbeddedCluster(test, { dataDir, persistent: true })
    ).rejects.toThrow("embedded Postgres exited before it was ready");
    await test.cleanup();
    expect(fs.existsSync(dataDir)).toBe(false);
  },
  embeddedTestTimeoutMs
);

// 내장 cluster 입구가 돌려주는 값은 정지를 뺀 새 값이다: 정지는 소유자의 놓기(시험 중간이면 `owner.end(cluster)`)만 한다(#315 외부 리뷰
// 1회차 STD-1과 같은 종류).
it("hands back the cluster without its stop, so only its owner stops it", async () => {
  const test = drivenTestFolders();
  const stopped: string[] = [];
  // 가짜 시작: Postgres를 띄우지 않고 cluster 모양만 돌려준다(입구가 돌려주는 값과 놓기만 본다).
  const cluster = await acquireEmbeddedCluster(
    test,
    { dataDir: "an unused folder", persistent: true },
    {
      start: async () => ({
        port: 1,
        stop: async () => {
          stopped.push("stopped");
        },
        stopping: () => "stopping",
      }),
      what: "a fake cluster",
    }
  );
  // @ts-expect-error -- 정지는 소유자만 한다. 시험 중간에 멈추려면 소유자의 `end`를 부른다.
  expect(cluster.stop).toBeUndefined();
  expect(cluster.port).toBe(1);
  await test.end(cluster);
  expect(stopped).toEqual(["stopped"]);
  await test.cleanup();
  expect(stopped).toEqual(["stopped"]);
});
