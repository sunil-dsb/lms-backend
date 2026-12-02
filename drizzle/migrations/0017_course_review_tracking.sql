ALTER TABLE "training_courses"
  ADD COLUMN "content_revision" integer NOT NULL DEFAULT 1;
--> statement-breakpoint

ALTER TABLE "training_course_assignments"
  ADD COLUMN "reviewed_revision" integer NOT NULL DEFAULT 1;
--> statement-breakpoint

ALTER TABLE "training_chapters"
  ADD COLUMN "content_revision" integer NOT NULL DEFAULT 1;
--> statement-breakpoint

CREATE TABLE "training_course_revision_history" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "course_id" uuid NOT NULL REFERENCES "training_courses"("id") ON DELETE CASCADE,
  "revision" integer NOT NULL,
  "previous_chapters" jsonb NOT NULL,
  "created_at" timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint

CREATE UNIQUE INDEX "training_course_revision_history_course_revision_uniq"
  ON "training_course_revision_history" USING btree ("course_id", "revision");
