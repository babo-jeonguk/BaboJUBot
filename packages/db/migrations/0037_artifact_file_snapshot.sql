-- 0024 already created this constraint without declaring it in the schema.
ALTER TABLE "artifacts"
  DROP CONSTRAINT IF EXISTS "artifacts_file_snapshot_check",
  ADD CONSTRAINT "artifacts_file_snapshot_check" CHECK (("artifacts"."file" is null) = ("artifacts"."file_bytes" is null));
