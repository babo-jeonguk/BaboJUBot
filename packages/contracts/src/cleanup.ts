import { z } from "zod";

const noticeId = z.string().min(1);

/** 실행 환경에 남아 사람이 할 일이 있는 것. 대상만 담고, 무엇을 할지는 화면이 `kind`로 가른다. */
export const cleanupNoticeSchema = z.discriminatedUnion("kind", [
  /** 끝난 실행이 띄운 프로그램이 아직 돈다. `programs`는 그 앞쪽 몇 개이고 전체 수는 `total`이다. */
  z.object({
    kind: z.literal("programs"),
    id: noticeId,
    total: z.number().int().positive(),
    programs: z.array(
      z.object({
        pid: z.number().int().positive(),
        /** 실행 파일 이름. 읽지 못했으면 없다. */
        name: z.string().min(1).optional(),
      })
    ),
  }),
  /** 감독 실행기를 쓸 수 없어 실행을 시작하지 않는다. */
  z.object({
    kind: z.literal("supervisor"),
    id: noticeId,
    problem: z.enum(["not_built", "unsupported", "not_working"]),
  }),
  /** 지난 실행의 기록이나 그 폴더로 무엇이 남았는지 확인할 수 없다. */
  z.object({
    kind: z.literal("record"),
    id: noticeId,
    path: z.string().min(1),
    problem: z.enum(["inaccessible", "invalid"]),
  }),
  /** 지난 실행의 컨테이너를 지우지 못했다. */
  z.object({
    kind: z.literal("container"),
    id: noticeId,
    container: z.string().min(1),
  }),
]);
export type CleanupNotice = z.infer<typeof cleanupNoticeSchema>;
