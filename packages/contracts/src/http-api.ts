import { z } from "zod";

/** 서버의 일반 API가 요청을 받지 않은 답. 에이전트 도구의 실패는 `orgToolErrorSchema`다. */
export const apiFailureSchema = z.object({
  error: z.object({ code: z.string() }),
});

export const healthSchema = z.object({ ok: z.literal(true) });
export type Health = z.infer<typeof healthSchema>;
