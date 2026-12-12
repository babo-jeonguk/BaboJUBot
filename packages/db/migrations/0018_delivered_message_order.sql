ALTER TABLE "messages" ADD COLUMN "delivered_seq" bigint;--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_delivered_check" CHECK ("messages"."delivered_seq" is null or "messages"."author" = 'owner');--> statement-breakpoint
-- 같은 실행 시도가 받은 메시지는 같은 delivered_seq가 되고, 그 안의 순서는 조회(packages/db/src/conversations.ts)의 정렬 키가 정한다.
UPDATE "messages" AS m SET "delivered_seq" = b."position"
FROM (
  SELECT o."id", greatest(
    (SELECT max(p."seq") FROM "messages" p
      JOIN "wakes" pw ON pw."message_id" = p."id"
      JOIN "runs" pr ON pr."id" = pw."run_id"
      WHERE p."agent_id" = o."agent_id" AND p."author" = 'owner' AND pr."seq" <= r."seq"),
    (SELECT max(a."seq") FROM "messages" a
      WHERE a."agent_id" = o."agent_id" AND a."author" = 'agent' AND a."created_at" <= r."started_at")
  ) AS "position"
  FROM "messages" o
  JOIN "wakes" w ON w."message_id" = o."id"
  JOIN "runs" r ON r."id" = w."run_id"
  WHERE o."author" = 'owner'
) AS b
WHERE m."id" = b."id";
