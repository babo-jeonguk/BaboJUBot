import type { ClusterUse } from "@babojubot/db/admin";
import { z } from "zod";

// 안쪽 실행이 바깥 시험(../shared-server.spec.ts)에 넘기는 상태 파일의 모양.

/** 안쪽 실행이 일부러 내는 실패: 본문의 실패, 공용 서버를 띄운 뒤 setup의 실패. */
const sharedRunFailureCodeSchema = z.enum(["BODY_FAILED", "SETUP_FAILED"]);
export type SharedRunFailureCode = z.infer<typeof sharedRunFailureCodeSchema>;

/** 공용 서버 정리의 결과. 실패했으면 그 실패 나무의 노드마다 종류(class 이름)와 code(있으면)를 나무 차례대로 적는다. */
const sharedCleanupSchema = z.discriminatedUnion("ended", [
  z.strictObject({ ended: z.literal(true) }),
  z.strictObject({
    ended: z.literal(false),
    failures: z.array(
      z.strictObject({ kind: z.string(), code: z.string().optional() })
    ),
  }),
]);
export type SharedCleanup = z.infer<typeof sharedCleanupSchema>;

const postgresUses = [
  "released",
  "never-initialised",
  "held",
  "no-evidence",
  "unreadable",
] as const satisfies readonly ClusterUse["state"][];

/** 정리가 끝난 뒤 본 서버의 종료 코드와 그 Postgres가 폴더를 놓았는지. */
const sharedServerAfterSchema = z.strictObject({
  serverExit: z.number().nullable(),
  postgres: z.enum(postgresUses),
});
export type SharedServerAfter = z.infer<typeof sharedServerAfterSchema>;

/** setup이 띄운 공용 서버, 안쪽 실행이 일부러 낸 실패(낸 차례대로), 정리가 끝나면 그 결과와 남은 것. */
export const sharedRunStateSchema = z.strictObject({
  url: z.string(),
  folder: z.string(),
  failures: z.array(z.strictObject({ code: sharedRunFailureCodeSchema })),
  cleanup: sharedCleanupSchema.optional(),
  after: sharedServerAfterSchema.optional(),
});
export type SharedRunState = z.infer<typeof sharedRunStateSchema>;
