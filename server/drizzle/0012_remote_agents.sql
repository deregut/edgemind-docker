CREATE TABLE "api_tokens" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"token_hash" text NOT NULL,
	"preview" text NOT NULL,
	"last_used_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "agent_tasks" ADD COLUMN "remote_run_id" text;--> statement-breakpoint
ALTER TABLE "agent_tasks" ADD COLUMN "remote_conversation_id" text;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "remote_url" text;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "remote_token_enc" text;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "remote_token_preview" text;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "remote_project_id" text;--> statement-breakpoint
CREATE UNIQUE INDEX "api_tokens_hash_uq" ON "api_tokens" USING btree ("token_hash");