DO $$
DECLARE
  duplicate record;
  n integer;
  candidate text;
BEGIN
  FOR duplicate IN
    SELECT id, organization_id, name
    FROM (
      SELECT id, organization_id, name, created_at,
        row_number() OVER (
          PARTITION BY organization_id, lower(name) ORDER BY created_at, id
        ) AS position
      FROM agents
    ) ranked
    WHERE position > 1
    ORDER BY organization_id, created_at, id
  LOOP
    n := 2;
    LOOP
      candidate := duplicate.name || ' ' || n;
      EXIT WHEN NOT EXISTS (
        SELECT 1 FROM agents
        WHERE organization_id = duplicate.organization_id
          AND lower(name) = lower(candidate)
      );
      n := n + 1;
    END LOOP;
    UPDATE agents SET name = candidate WHERE id = duplicate.id;
  END LOOP;
END $$;--> statement-breakpoint
CREATE UNIQUE INDEX "agents_organization_name_unique" ON "agents" USING btree ("organization_id",lower("name"));
