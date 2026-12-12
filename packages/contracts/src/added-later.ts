import type { z } from "zod";

/** 이 칸이 생기기 전에 저장한 기록에는 없다. */
export const addedLater = <T extends z.ZodType>(field: T) => field.optional();
