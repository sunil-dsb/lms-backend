ALTER TABLE "procedures" ADD COLUMN "version" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "procedures" ADD COLUMN "root_procedure_id" uuid;--> statement-breakpoint
ALTER TABLE "procedures" ADD COLUMN "show_in_listing" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "procedures" ADD COLUMN "change_summary_en" text;--> statement-breakpoint
ALTER TABLE "procedures" ADD COLUMN "change_summary_es" text;--> statement-breakpoint
ALTER TABLE "training_courses" ADD COLUMN "version" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "training_courses" ADD COLUMN "root_course_id" uuid;--> statement-breakpoint
ALTER TABLE "training_courses" ADD COLUMN "change_summary_en" text;--> statement-breakpoint
ALTER TABLE "training_courses" ADD COLUMN "change_summary_es" text;--> statement-breakpoint
ALTER TABLE "training_course_assignments" ADD COLUMN "completed_version" integer;--> statement-breakpoint
ALTER TABLE "training_course_assignments" ADD COLUMN "needs_retake" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "training_course_assignments" ADD COLUMN "reassigned_at" timestamp with time zone;