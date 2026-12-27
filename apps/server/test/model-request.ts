import { z } from "zod";

// 가짜 모델이 OpenCode의 요청에서 읽는 모양.

export const modelRequestBodySchema = z.looseObject({
  messages: z
    .array(z.looseObject({ role: z.string(), content: z.unknown().optional() }))
    .optional(),
  tools: z
    .array(
      z.looseObject({
        function: z.looseObject({
          name: z.string(),
          parameters: z.record(z.string(), z.unknown()),
        }),
      })
    )
    .optional(),
  stream: z.boolean().optional(),
});

/** 여러 조각으로 온 메시지의 한 조각. */
export const textPartSchema = z.looseObject({ text: z.string().optional() });

/** 제품이 보내는 실행 맥락에서 깨우기의 본문. */
export const wakeContextSchema = z.looseObject({
  wakeReasons: z
    .array(z.looseObject({ body: z.unknown().optional() }))
    .optional(),
});
