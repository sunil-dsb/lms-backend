CREATE TABLE "training_course_assignment_rules" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"course_id" uuid NOT NULL,
	"scope" text DEFAULT 'everyone' NOT NULL,
	"location_id" uuid,
	"supervisor_id" uuid,
	"job_ids" uuid[] DEFAULT '{}' NOT NULL,
	"station_ids" uuid[] DEFAULT '{}' NOT NULL,
	"is_required" boolean DEFAULT false NOT NULL,
	"days_to_complete" integer DEFAULT 7 NOT NULL,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "training_course_assignment_rules" ADD CONSTRAINT "training_course_assignment_rules_course_id_training_courses_id_fk" FOREIGN KEY ("course_id") REFERENCES "public"."training_courses"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "tcar_course_id_idx" ON "training_course_assignment_rules" USING btree ("course_id");--> statement-breakpoint
CREATE INDEX "tcar_location_id_idx" ON "training_course_assignment_rules" USING btree ("location_id");--> statement-breakpoint
CREATE INDEX "tcar_supervisor_id_idx" ON "training_course_assignment_rules" USING btree ("supervisor_id");