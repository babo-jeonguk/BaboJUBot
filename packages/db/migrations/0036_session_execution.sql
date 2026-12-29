-- 저장된 AI 세션은 어느 실행 방식이 만들었는지 적혀 있지 않아 모두 한 번 끝낸다. 실행 중으로 남은 실행 시도가 되살리지 않게 받은 세션도 비운다.
DELETE FROM "agent_sessions";--> statement-breakpoint
UPDATE "runs" SET "session_before" = NULL WHERE "session_before" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_sessions" ADD COLUMN "execution" text NOT NULL;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "session_before_execution" text;--> statement-breakpoint
ALTER TABLE "agent_sessions" ADD CONSTRAINT "agent_sessions_execution_check" CHECK ("agent_sessions"."execution" in ('host', 'container'));--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_session_before_check" CHECK ("runs"."session_before_execution" in ('host', 'container')
        and ("runs"."session_before" is null) = ("runs"."session_before_execution" is null));