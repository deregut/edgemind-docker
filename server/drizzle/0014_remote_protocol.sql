ALTER TABLE "agents" ADD COLUMN "remote_protocol" text;--> statement-breakpoint
-- remote agents saved before this column: the ones with an A2A interface use A2A, every other one was created against the EdgeMind Agent API
UPDATE "agents" SET "remote_protocol" = CASE WHEN "a2a_interface" IS NOT NULL THEN 'a2a' ELSE 'edgemind' END WHERE "kind" = 'remote' AND "remote_protocol" IS NULL;