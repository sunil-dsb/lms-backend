ALTER TABLE "procedures"
  ADD COLUMN "content_revision" integer NOT NULL DEFAULT 1;
--> statement-breakpoint

CREATE TABLE "procedure_reviews" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "employee_id" uuid NOT NULL REFERENCES "employees"("id") ON DELETE CASCADE,
  "procedure_id" uuid NOT NULL REFERENCES "procedures"("id") ON DELETE CASCADE,
  "reviewed_revision" integer NOT NULL,
  "reviewed_at" timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint

CREATE UNIQUE INDEX "procedure_reviews_employee_procedure_uniq"
  ON "procedure_reviews" USING btree ("employee_id", "procedure_id");
--> statement-breakpoint

CREATE INDEX "procedure_reviews_procedure_idx"
  ON "procedure_reviews" USING btree ("procedure_id");
--> statement-breakpoint

CREATE TABLE "procedure_revision_history" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "procedure_id" uuid NOT NULL REFERENCES "procedures"("id") ON DELETE CASCADE,
  "revision" integer NOT NULL,
  "previous_blocks_en" jsonb,
  "previous_blocks_es" jsonb,
  "created_at" timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint

CREATE UNIQUE INDEX "procedure_revision_history_procedure_revision_uniq"
  ON "procedure_revision_history" USING btree ("procedure_id", "revision");
