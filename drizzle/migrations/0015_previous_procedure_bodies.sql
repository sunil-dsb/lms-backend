ALTER TABLE "procedures"
  ADD COLUMN "previous_blocks_en" jsonb,
  ADD COLUMN "previous_blocks_es" jsonb;--> statement-breakpoint

ALTER TABLE "training_chapters"
  ADD COLUMN "previous_blocks" jsonb;
