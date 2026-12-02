ALTER TABLE "approvals" DROP CONSTRAINT "approvals_decided_check";--> statement-breakpoint
ALTER TABLE "research_nodes" DROP CONSTRAINT "research_nodes_status_check";--> statement-breakpoint
ALTER TABLE "result_submissions" DROP CONSTRAINT "result_submissions_decided_check";--> statement-breakpoint
DROP INDEX "approvals_one_pending_initial_per_organization";--> statement-breakpoint
DROP INDEX "result_submissions_one_pending_per_organization";--> statement-breakpoint
CREATE UNIQUE INDEX "approvals_one_pending_initial_per_organization" ON "approvals" USING btree ("organization_id") WHERE "approvals"."status" in ('pending') and "approvals"."kind" = 'initial_research';--> statement-breakpoint
CREATE UNIQUE INDEX "result_submissions_one_pending_per_organization" ON "result_submissions" USING btree ("organization_id") WHERE "result_submissions"."status" in ('pending');--> statement-breakpoint
ALTER TABLE "approvals" ADD CONSTRAINT "approvals_decided_check" CHECK (("approvals"."status" in ('pending')) = ("approvals"."decided_at" is null));--> statement-breakpoint
ALTER TABLE "research_nodes" ADD CONSTRAINT "research_nodes_status_check" CHECK ("research_nodes"."status" in ('proposed', 'in_progress', 'done', 'rejected', 'discarded')
        and ("research_nodes"."status_before_discard" is null or "research_nodes"."status_before_discard" in ('proposed', 'in_progress', 'done', 'rejected'))
        and ("research_nodes"."status" in ('discarded')) = ("research_nodes"."status_before_discard" is not null));--> statement-breakpoint
ALTER TABLE "result_submissions" ADD CONSTRAINT "result_submissions_decided_check" CHECK (("result_submissions"."status" in ('pending')) = ("result_submissions"."decided_at" is null));