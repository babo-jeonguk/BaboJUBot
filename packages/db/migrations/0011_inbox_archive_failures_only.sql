UPDATE "inbox_states" SET "archived" = false WHERE "archived" AND "kind" <> 'run_failure';--> statement-breakpoint
ALTER TABLE "inbox_states" ADD CONSTRAINT "inbox_states_archive_check" CHECK ("inbox_states"."archived" = false or "inbox_states"."kind" = 'run_failure');
