ALTER TABLE "employee_supervisors" RENAME TO "employee_superiors";--> statement-breakpoint
ALTER TABLE "employee_superiors" RENAME COLUMN "supervisor_id" TO "superior_id";--> statement-breakpoint
ALTER TABLE "employee_superiors" DROP CONSTRAINT "employee_supervisors_employee_id_employees_id_fk";
--> statement-breakpoint
ALTER TABLE "employee_superiors" DROP CONSTRAINT "employee_supervisors_supervisor_id_employees_id_fk";
--> statement-breakpoint
DROP INDEX "emp_sup_supervisor_idx";--> statement-breakpoint
DROP INDEX "emp_sup_pair_uniq";--> statement-breakpoint
ALTER TABLE "employee_superiors" ADD CONSTRAINT "employee_superiors_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "employee_superiors" ADD CONSTRAINT "employee_superiors_superior_id_employees_id_fk" FOREIGN KEY ("superior_id") REFERENCES "public"."employees"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "emp_sup_superior_idx" ON "employee_superiors" USING btree ("superior_id");--> statement-breakpoint
CREATE UNIQUE INDEX "emp_sup_pair_uniq" ON "employee_superiors" USING btree ("employee_id","superior_id");