import { z } from "zod";

/** 서버의 일반 API가 요청을 받지 않은 답. 에이전트 도구의 실패는 `orgToolErrorSchema`다. */
export const apiFailureSchema = z.object({
  error: z.object({
    code: z.string(),
    /** `invalid_input`일 때 입력의 어디가 틀렸는지. `path` 밖의 칸은 입력을 검사한 도구가 정한다. */
    issues: z
      .array(
        z.looseObject({ path: z.array(z.union([z.string(), z.number()])) })
      )
      .optional(),
  }),
});

export const healthSchema = z.object({ ok: z.literal(true) });
export type Health = z.infer<typeof healthSchema>;
