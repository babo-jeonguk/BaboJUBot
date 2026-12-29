import { z } from "zod";
import { addedLater } from "./added-later.ts";
import { sessionMaintenanceSchema } from "./run.ts";
import { orgToolNameSchema } from "./tools.ts";

/** 세션과 함께 저장한 압축 예약. `tools`는 그 실행 시도가 실제로 받은 도구 목록이다. */
export const recordedSessionMaintenanceSchema = sessionMaintenanceSchema.extend(
  { tools: addedLater(z.array(orgToolNameSchema)) }
);
