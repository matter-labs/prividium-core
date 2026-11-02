SELECT set_config('app.job_id', 'migration:repair_template_permission_organization_scope', true);
--> statement-breakpoint
-- Historical updates cannot be distinguished from intentional sharing; require explicit re-approval.
UPDATE "contract_template_permissions"
SET "organization_only" = true, "updated_at" = now()
WHERE "organization_only" = false;
--> statement-breakpoint
SELECT set_config('app.job_id', '', true);
