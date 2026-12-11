ALTER TABLE "messages" ADD COLUMN "delivered_at" timestamp with time zone;--> statement-breakpoint
UPDATE "messages" AS m SET "delivered_at" = coalesce(
  (SELECT r."started_at" FROM "wakes" w JOIN "runs" r ON r."id" = w."run_id" WHERE w."message_id" = m."id" LIMIT 1),
  m."created_at"
)
WHERE m."delivered_seq" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_delivered_at_check" CHECK (("messages"."delivered_seq" is null) = ("messages"."delivered_at" is null));
