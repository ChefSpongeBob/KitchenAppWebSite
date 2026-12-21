# Crimini DB And Route Inventory

Updated: 2026-12-21 (schema fixture and migration references through 0123; explicit route rows cover all 92 current non-temperature server modules, including the Creator attachment-target search endpoint; no schema change)

This file is the working map for DB table names, column names, and the code paths that reference them. It is intentionally schema-first so future DB calls use actual column names instead of guessed names.

## Migration 0123 Document Media Cleanup Retry Supplement

- `document_media_cleanup_retries` holds only a tenant ID, private R2 object key, enqueue/due times, attempt count and generation. It is keyed by `(business_id, object_key)` and has a due-time index. The key is operationally sensitive and is not shown to restaurant users or written to logs.
- `src/lib/server/documentMediaCleanup.ts` records only failed or hold-deferred document/HR/branding cleanup candidates, then rechecks current tenant references and workspace holds before a bounded retry. The existing scheduled dispatcher uses its current D1 and private R2 bindings; it does not list or sweep the bucket. No existing R2 object or restaurant row is changed by the migration.
- D1 and R2 deletion are not atomic. The aggregate counts below are updated against the isolated migrated fixture through 0123; they are not a fresh production-schema inspection. The private completion checklist tracks release and controlled acceptance.

## Migration 0122 Account Business Closure Supplement

- `account_business_closures` records an explicit owner-requested closure per restaurant, links it to the verified account-deletion request and records the Staff handoff attestation. The partial unique index permits one requested/closed closure per restaurant; indexed paths cover business/status, request, and owner/status/business lookups.
- `migrations/0122_account_business_closures.sql` also blocks reactivation of a closed restaurant and its trial entitlement. `src/lib/server/deletionRequests.ts`, `src/lib/server/accountLifecycle.ts`, and `src/lib/server/ownershipTransfers.ts` create, withdraw and authorize closure records; `src/lib/server/storeBilling.ts` and `src/lib/server/trial.ts` preserve the closed state across store/trial refresh. `src/routes/api/internal/schema-readiness/+server.ts` validates the table and columns.
- Closure preserves restaurant and employer records and does not cancel store billing. These schema observations do not establish retention policy, successful record handoff, legal acceptance or production closure.

## Migration 0121 I-9 Evidence Supplement

- Migration 0121 adds nullable TEXT columns `employee_sensitive_record_audit.i9_evidence_json` and `employee_compliance_documents.i9_upload_audit_id`. It adds no table or foreign-key constraint.
- `src/lib/server/admin.ts` writes the direct-upload document and corresponding encrypted evidence; `src/lib/server/hrFileWrites.ts` and the activity/inspection helpers also write protected audit evidence. `src/lib/server/i9AuditEvidence.ts` prepares and verifies the protected evidence.
- `src/routes/api/documents/media/[...key]/+server.ts` reads the document/audit association with matching business and user scope; `src/lib/server/i9Inspection.ts` and `src/lib/server/i9Activity.ts` read the relevant records for the employee activity view and `/admin/users/[id]/i9-records.zip`. The schema-readiness route explicitly checks both columns.
- These observations do not establish complete route coverage, immutable audit logs, retention compliance or a live migration state. The existing completion checklist tracks that work.

## Platform Staff Extension

- Migration `0107_platform_staff_console.sql` adds `platform_staff_members`, `platform_staff_audit`, and `iot_device_reservations` as explicitly classified platform/system tables, not restaurant-managed records.
- `/staff` and every child load/action require active platform membership after normal session validation, independently of tenant role/subscription. `/login?staff=1` uses the same login verification and a separate staff destination.
- `/staff/businesses` reads a bounded business directory; `/staff/businesses/[id]` reads selected business contact/status, membership/equipment counts, and subscription status fields only. No HR records, credentials, or store tokens.
- `/staff/equipment` reads factory inventory without credential fields; equipment-authorized actions reserve or release unused equipment with transactional platform audit. Gateway claiming reads reservations and database triggers reject another tenant's claim.
- `/staff/activity` is owner-only. No platform grant is available through tenant signup, manager permissions, or a public API. Initial-owner bootstrap is an explicit operator command for an existing active account.
- `/staff/health?business=<id>` reads only the selected business's active gateway contact timestamps and, for owner/support, safe queued-notification status metadata. All lists are paginated and manually refreshed. Equipment-only staff never query notification history. Delivery attempts must match both event ID and business ID; no message/recipient/payload/provider-error fields are selected. Migration 0108 adds `idx_operational_events_staff_queue` and `idx_operational_attempts_staff_recent`; no new table or telemetry writes.
- Migrations 0109 and 0110 provide session-bound password confirmation, membership revisions, audit targets, and database last-owner guards. `/staff/security` verifies the existing password and rotates the current session token without changing expiry or restaurant membership; staff reads require confirmation within eight hours and mutations within 15 minutes. `/staff/team` is owner-only, grants existing active identities, and audits changes transactionally. Role/access/password changes invalidate confirmation. Migration 0110 removes the rejected passkey credential/challenge tables and proof column; no replacement factor is introduced. Tenant cleanup excludes platform records and retains active/revoked platform identities. These controls affect platform staff only, not restaurant logins.
- Migration 0112 adds the subsequently approved password-plus-email-code flow. `platform_staff_members.otp_email` is a staff-only override (NULL uses the account email); restaurant login/profile email is not changed. `platform_staff_step_up.email_verified_at` must equal `verified_at` for reads and SQL-authorized writes. Codes are HMAC-hashed with the existing private password pepper, expire after ten minutes, permit five attempts, are session/revision/token/destination-bound and consumed atomically with session rotation, proof, and audit. `platform_staff_email_challenges` has one row per primary session; expiry cleanup is indexed and bounded on requests, not polled. In-app address changes require recent existing-factor verification, password confirmation and a code to the new mailbox. Address updates invalidate all other staff proofs/challenges and are audited by a DB trigger, including explicitly approved operator changes through this workspace. No platform self-enrollment, restaurant role change, HR access, or authentication bypass.

## Tenant Content Namespaces (Migration 0111)

- `checklist_sections`: unique `(business_id, slug)`, not global `slug`.
- `list_sections`: unique `(business_id, domain, slug)`, not global `(domain, slug)`.
- `documents`: unique `(business_id, slug)`, not global `slug`. The legacy index name `idx_documents_business_slug_active` is retained; its key is business and slug, not active status.
- The creator and document routes already check names within the active business. The old global constraints contradicted those queries and blocked different restaurants from using the same titles; this is not a routing or authorization change.
- Rebuild preserves every existing column, ID, timestamp, child item, and file reference. Only `checklist_items` and `list_items` have cascade dependencies on these parent tables; migration staging restores those rows within the transaction. No final new table, tenant, redirect, or seeded content.
- `test:schema-namespaces` executes rollback, preservation, cross-tenant/same-tenant uniqueness, every tenant table's unique-index review, and actual schema-readiness checks. Globally unique invite codes, factory device/node serials, and global shift-reference keys remain intentional; tenant names and content are not shared.
- `scripts/fixtures/current-schema.sql` is schema-only through 0110; `scripts/helpers/test-d1.mjs` applies migrations 0111 through 0123 to the fixture. It contains no exported account/business/HR rows. Isolated test results alone do not prove live migration status; deployment and live readiness evidence stay in the local `PROJECT_HANDOFF.md`.

## Verified Account Lifecycle (Migration 0120)

- `idx_sessions_device_id` indexes the device-to-session foreign-key lookup so account/device cleanup does not scan unrelated restaurants' sessions.

- `users.deleted_at` and the retired-identity trigger prevent credential/identity restoration after approved account erasure; the opaque reference remains for retained employer/business/audit FKs.
- `account_deletion_requests` separates original supplied/signed-in context, purpose-bound single-use email/password verification, Staff review, actual fulfillment receipt and provider acceptance. `closed` is not `fulfilled`.
- `privacy_record_holds` is platform-owned with explicit user OR workspace scope; it is not tenant-backfilled. Holds require fresh platform-owner OTP, target/revision guards and an audit receipt. Active workspace holds pause automatic restaurant history/report expiration; release resumes existing periods. No expiry period is inferred. Live temperature rotation stays bounded after successful CSV archiving; temporary authentication/replay records still expire normally.
- `business_ownership_transfers` is tenant-scoped. Current-owner password confirmation plus accepting-member email-link/password proof bind both live memberships and credentials. Transfer changes only those two roles in that restaurant; store purchase/customer evidence is unchanged.
- `/account-deletion` and `/ownership-transfer` are isolated account-rights surfaces, usable without paid operational access. Their actions use fresh DB/session/target authority, not supplied workspace names or cached tenant roles. No operational billing bypass, restaurant purge, HR-file deletion or automatic retention rule is added.

## Summary

- Tables inventoried: 124, including D1 bookkeeping and migrations through 0123
- Tables with `business_id`: 105
- Tables with approved alternate tenant columns: 2
- Approved global/system/root classifications: 23 (includes optional-context tables also counted under `business_id`; these are not disjoint totals)
- Tables with `user_id`: 47

**Applied extension, 2026-11-08:** Migration `0116_checklist_completed_runs.sql` is applied locally/remotely. Both restored pre-migration backups had 117 tables and passed value-preservation, rollback and foreign-key rehearsal. Post-migration governance classifies 119 tables and production readiness reports no missing tables/indexes/columns or tenant issues. New completion fields and the two tenant-scoped snapshot tables are catalogued below. Index `idx_schedule_availability_requests_business_updated` supports the existing requests report's tenant/time predicate. Temperature history keeps using `temps`; private archives use `temperature-reports/v1/YYYY-MM-DD/{encoded-business-id}.csv` in `DOC_MEDIA`, with no temperature aggregate table. Task status remains only in `PROJECT_HANDOFF.md`.

## Inventory Caveats

- Static scans can mark table names mentioned in UI copy or validation files as `reference`; always inspect the listed file before editing logic.
- The authoritative table/column list is from the current migrated local D1 schema, which should match remote after migrations are applied.
- Cloudflare internal local metadata tables such as `_cf_METADATA` are intentionally excluded.

## Recorded Schema Corrections

This is a schema reference, not a separate repair queue. Remaining schema/routing work belongs only to `PROJECT_HANDOFF.md`, item 2; the namespace correction below is already implemented.

- Migration 0111 corrects the three global content-namespace constraints listed above. No guessed column names or application workflow rewrite is part of that correction.

## Tenant Scope Anchors

Use these column names exactly when scoping business data:

- `account_audit_logs.business_id`
- `admin_reminders.business_id`
- `announcement_editors.business_id`
- `announcements.business_id`
- `app_feature_flags_business.business_id`
- `business_invites.business_id`
- `business_position_permissions.business_id`
- `business_positions.business_id`
- `business_hr_settings.business_id`
- `business_lifecycle_snapshots.business_id`
- `business_store_entitlements.business_id`
- `business_trials.business_id`
- `business_users.business_id`
- `checklist_items.business_id`
- `checklist_sections.business_id`
- `creator_category_registry.business_id`
- `daily_specials.business_id`
- `daily_specials_editors.business_id`
- `documents.business_id`
- `employee_certifications.business_id`
- `employee_compliance_documents.business_id`
- `employee_compliance_requirements.business_id`
- `employee_document_access_audit.business_id`
- `employee_employment_records.business_id`
- `employee_i9_document_copies.business_id`
- `employee_i9_verifications.business_id`
- `employee_onboarding_invite_requirements.business_id`
- `employee_onboarding_items.business_id`
- `employee_onboarding_packages.business_id`
- `employee_onboarding_sensitive_snapshots.business_id`
- `employee_onboarding_template_items.business_id`
- `employee_pos_permissions.business_id`
- `employee_profile_edit_requests.business_id`
- `employee_profiles.business_id`
- `employee_role_permissions.business_id`
- `employee_sensitive_record_audit.business_id`
- `employee_sensitive_record_vault.business_id`
- `employee_spotlight.business_id`
- `employee_verification_checks.business_id`
- `iot_devices.business_id`
- `item_attachments.business_id`
- `legal_agreements.business_id`
- `list_item_activity_events.business_id`
- `list_items.business_id`
- `list_sections.business_id`
- `list_submission_batches.business_id`
- `list_submission_items.business_id`
- `operational_event_delivery_attempts.business_id`
- `operational_events.business_id`
- `push_notification_devices.business_id`
- `recipes.business_id`
- `schedule_departments.business_id`
- `schedule_draft_open_shifts.business_id`
- `schedule_draft_shifts.business_id`
- `schedule_draft_week_team.business_id`
- `schedule_labor_targets.business_id`
- `schedule_open_shift_requests.business_id`
- `schedule_open_shifts.business_id`
- `schedule_preferences.business_id`
- `schedule_publish_history.business_id`
- `schedule_role_definitions.business_id`
- `schedule_shift_history.business_id`
- `schedule_shift_offers.business_id`
- `schedule_shifts.business_id`
- `schedule_template_shifts.business_id`
- `schedule_templates.business_id`
- `schedule_week_team.business_id`
- `schedule_weeks.business_id`
- `sensor_nodes.business_id`
- `store_billing_placeholders.business_id`
- `store_purchase_events.business_id`
- `temperature_alert_events.business_id`
- `temperature_sensor_nodes.business_id`
- `temperature_sensor_settings.business_id`
- `temps.business_id`
- `todo_assignments.business_id`
- `todo_completion_log.business_id`
- `todos.business_id`
- `trial_identity_claims.business_id`
- `user_schedule_availability.business_id`
- `user_schedule_departments.business_id`
- `user_schedule_role_settings.business_id`
- `user_schedule_roles.business_id`
- `user_schedule_time_off_requests.business_id`
- `vendor_resources.business_id`
- `waste_logs.business_id`
- `whiteboard_posts.business_id`
- `whiteboard_review.business_id`
- `whiteboard_votes.business_id`

Tables that are user-linked but not necessarily business-scoped:

- `devices.user_id`
- `password_resets.user_id`
- `sessions.user_id`
- `user_preferences.user_id`

Known nonstandard tenant columns:

- `account_deletion_requests.requester_business_id`
- `iot_device_inventory.claimed_business_id`

## Table Tenancy Classification

Validated by `npm.cmd run test:db-governance`.

- `tenant_data`: 97 tables with direct `business_id`, all listed in `src/lib/server/tenant.ts`.
- `alternate_tenant_column`: `account_deletion_requests.requester_business_id`, `iot_device_inventory.claimed_business_id`.
- `approved_global_system`: `app_feature_flags`, `businesses`, `communication_consent_events`, `d1_migrations`, `devices`, `iot_ingest_guard`, `password_resets`, `security_rate_limits`, `sessions`, `store_products`, `store_webhook_events`, `trial_denials`, `user_invites`, `user_preferences`, `users`.

Notes:

- `businesses` is the root tenant registry.
- `users` is global identity only; tenant authority must resolve through `business_users`.
- `user_invites` is legacy compatibility only; active restaurant onboarding/invite creation must use `business_invites`.

## Route Capability Gates

Defined in `src/lib/auth/routeCapabilities.ts` and enforced in `src/hooks.server.ts`.

- `/admin/users` -> `view_people`
- `/admin/onboarding` -> `review_onboarding`
- `/admin/schedule` -> `manage_schedule`
- `/admin/sensors` -> `manage_devices`
- `/admin/vendors` -> `manage_vendors`
- `/admin/app-editor` -> `manage_workspace`
- `/admin/business-registry` -> `manage_workspace`
- `/admin/feature-matrix` -> `manage_workspace`
- `/admin/creator` -> `manage_content`
- `/reports` -> `view_reports`
- `/vendors` -> `view_vendors`
- `/billing` -> `manage_billing`
- `/admin` fallback -> `admin_access`

## Route To Table Usage

- `/` -> `src/routes/+layout.server.ts` -> `businesses` (reference), `user_preferences` (select)
- `/+layout.svelte` -> `src/routes/+layout.svelte` -> `announcements` (reference), `businesses` (reference), `recipes` (reference), `users` (reference)
- `/+page.svelte` -> `src/routes/+page.svelte` -> `announcements` (reference), `documents` (reference), `recipes` (reference)
- `/account-deletion` -> `src/routes/account-deletion/+page.server.ts` -> `account_deletion_requests` (insert)
- `/account-deletion/+page.svelte` -> `src/routes/account-deletion/+page.svelte` -> `users` (reference)
- `/admin` -> `src/routes/admin/+page.server.ts` -> `announcement_history` (delete, select), `announcements` (reference), `business_users` (select), `employee_spotlight` (reference), `schedule_shifts` (select), `temperature_alert_events` (select), `temps` (select), `todos` (select), `user_schedule_availability_requests` (select, update), `user_schedule_time_off_requests` (select, update), `users` (select)
- `/admin/+page.svelte` -> `src/routes/admin/+page.svelte` -> `announcements` (reference), `employee_spotlight` (reference), `recipes` (reference), `temps` (reference), `todos` (reference), `users` (reference)
- `/admin/app-editor` -> `src/routes/admin/app-editor/+page.server.ts` -> `businesses` (select/update branding)
- `/admin/business-registry` -> `src/routes/admin/business-registry/+page.server.ts` -> `businesses` (select/update registry)
- `/admin/feature-matrix` -> `src/routes/admin/feature-matrix/+page.server.ts`, `src/lib/server/appFeatures.ts` -> `app_feature_flags`, `app_feature_flags_business` (global feature definitions and tenant overrides; read/write)
- `/admin/creator` -> `src/routes/admin/creator/+page.server.ts` -> `documents` (reference), `recipes` (reference)
- `/admin/creator/attachment-targets` -> `src/routes/admin/creator/attachment-targets/+server.ts`, `src/lib/server/admin.ts` -> `documents` (select id/title, non-menu only), `recipes` (select id/title); admin, active-business and feature gates apply
- `/admin/creator/+page.svelte` -> `src/routes/admin/creator/+page.svelte` -> `documents` (reference), `recipes` (reference)
- `/admin/onboarding` -> `src/routes/admin/onboarding/+page.server.ts`, `src/lib/server/admin.ts`, `src/lib/server/business.ts`, `src/lib/server/hrFileWrites.ts` -> `business_invites`, `business_position_permissions`, `business_positions`, `business_users`, `users`, `schedule_departments`, `employee_role_permissions`, `employee_profiles`, `employee_employment_records`, `employee_onboarding_packages`, `employee_onboarding_items`, `employee_onboarding_template_items`, `employee_onboarding_sensitive_snapshots`, `employee_compliance_requirements`, `employee_compliance_documents`, `employee_sensitive_record_vault`, `employee_sensitive_record_audit`, `employee_i9_verifications`, `employee_i9_document_copies`, `employee_onboarding_revisions`, `employee_document_access_audit`, `account_audit_logs`, `documents`, `privacy_record_holds`, `document_media_cleanup_retries`, `operational_events` (conditional by view/action; tenant-bound)
- `/admin/onboarding/+page.svelte` -> `src/routes/admin/onboarding/+page.svelte` -> `schedule_departments` (reference), `users` (reference)
- `/admin/schedule` -> `src/routes/admin/schedule/+page.server.ts` -> `users` (reference)
- `/admin/schedule/+page.svelte` -> `src/routes/admin/schedule/+page.svelte` -> `users` (reference)
- `/admin/users` -> `src/routes/admin/users/+page.server.ts` -> `users` (reference)
- `/admin/users/:id` -> `src/routes/admin/users/[id]/+page.server.ts` -> `users` (reference)
- `/admin/users/+page.svelte` -> `src/routes/admin/users/+page.svelte` -> `users` (reference)
- `/api/billing/app-store-notifications` -> `src/routes/api/billing/app-store-notifications/+server.ts` -> `store_webhook_events` (insert/update)
- `/api/billing/google-play-notifications` -> `src/routes/api/billing/google-play-notifications/+server.ts` -> `store_webhook_events` (insert/update)
- `/api/documents/media/*key` -> `src/routes/api/documents/media/[...key]/+server.ts` -> `businesses` (select), `documents` (select), `employee_onboarding_items` (select), `employee_onboarding_template_items` (select)
- `/api/internal/schema-readiness` -> `src/routes/api/internal/schema-readiness/+server.ts` -> `account_audit_logs` (reference), `account_deletion_requests` (reference), `business_invites` (reference), `business_lifecycle_snapshots` (reference), `business_users` (reference), `businesses` (reference), `devices` (reference), `employee_certifications` (reference), `employee_compliance_documents` (reference), `employee_compliance_requirements` (reference), `employee_document_access_audit` (reference), `employee_employment_records` (reference), `employee_onboarding_invite_requirements` (reference), `employee_onboarding_items` (reference), `employee_onboarding_packages` (reference), `employee_onboarding_sensitive_snapshots` (reference), `employee_onboarding_template_items` (reference), `employee_pos_permissions` (reference), `employee_role_permissions` (reference), `employee_sensitive_record_audit` (reference), `employee_sensitive_record_vault` (reference), `employee_verification_checks` (reference), `iot_device_inventory` (reference), `operational_event_delivery_attempts` (reference), `operational_events` (reference), `password_resets` (reference), `push_notification_devices` (reference), `security_rate_limits` (reference), `sessions` (reference), `store_products` (reference), `store_webhook_events` (reference), `temperature_alert_events` (reference), `temperature_sensor_nodes` (reference), `temperature_sensor_settings` (reference), `trial_identity_claims` (reference), `user_preferences` (reference), `users` (reference), `waste_logs` (reference)
- `/api/internal/temperature-monitoring/process` -> `src/routes/api/internal/temperature-monitoring/process/+server.ts` -> `temperature_alert_events` (insert/update), `temperature_sensor_nodes` (select), `temperature_sensor_settings` (select), `temps` (select)
- `/api/temps` -> `src/routes/api/temps/+server.ts` -> `temps` (insert/select)
- `/api/whiteboard` -> `src/routes/api/whiteboard/+server.ts` -> `users` (reference), `whiteboard_posts` (insert/select/update), `whiteboard_review` (insert/select), `whiteboard_votes` (insert/select)
- `/app` -> `src/routes/app/+page.server.ts` -> `announcements` (reference), `daily_specials` (reference), `documents` (select), `employee_spotlight` (reference), `temperature_sensor_nodes` (select), `temps` (select), `todo_assignments` (select), `todos` (select), `users` (select), `whiteboard_posts` (select), `whiteboard_review` (select)
- `/app/+page.svelte` -> `src/routes/app/+page.svelte` -> `announcements` (reference), `daily_specials` (reference), `employee_spotlight` (reference), `temps` (reference), `todos` (reference)
- `/app/about` -> `src/routes/app/about/+page.server.ts` -> `documents` (select)
- `/billing` -> `src/routes/billing/+page.server.ts` -> `businesses` (select), `users` (select)
- `/docs` -> `src/routes/docs/+page.server.ts` -> `documents` (select)
- `/docs/:slug` -> `src/routes/docs/[slug]/+page.server.ts` -> `documents` (select)
- `/docs/:slug/+page.svelte` -> `src/routes/docs/[slug]/+page.svelte` -> `documents` (reference)
- `/docs/+page.svelte` -> `src/routes/docs/+page.svelte` -> `documents` (reference)
- `/features/+page.svelte` -> `src/routes/features/+page.svelte` -> `announcements` (reference), `documents` (reference), `recipes` (reference), `users` (reference)
- `/how-it-works/+page.svelte` -> `src/routes/how-it-works/+page.svelte` -> `announcements` (reference), `documents` (reference), `recipes` (reference), `users` (reference)
- `/lists/checklists` -> `src/routes/lists/checklists/+page.server.ts` -> `checklist_sections` (select)
- `/lists/inventory` -> `src/routes/lists/inventory/+page.server.ts` -> `list_sections` (select)
- `/lists/orders` -> `src/routes/lists/orders/+page.server.ts` -> `list_sections` (select)
- `/lists/preplists` -> `src/routes/lists/preplists/+page.server.ts` -> `list_sections` (select)
- `/login` -> `src/routes/login/+page.server.ts` -> `business_users` (select), `devices` (insert/select/update), `sessions` (insert/update), `users` (select/update)
- `/logout` -> `src/routes/logout/+page.server.ts` -> `sessions` (update)
- `/menu` -> `src/routes/menu/+page.server.ts` -> `documents` (select)
- `/pricing/+page.svelte` -> `src/routes/pricing/+page.svelte` -> `announcements` (reference), `recipes` (reference), `users` (reference)
- `/privacy/+page.svelte` -> `src/routes/privacy/+page.svelte` -> `sessions` (reference), `users` (reference)
- `/recipes` -> `src/routes/recipes/+page.server.ts` -> `recipes` (select)
- `/recipes/:category` -> `src/routes/recipes/[category]/+page.server.ts` -> `recipes` (select)
- `/recipes/:category/+page.svelte` -> `src/routes/recipes/[category]/+page.svelte` -> `recipes` (reference)
- `/recipes/+page.svelte` -> `src/routes/recipes/+page.svelte` -> `recipes` (reference)
- `/register` -> `src/routes/register/+page.server.ts` -> `business_invites` (select/update), `business_users` (insert/select), `businesses` (insert/select), `devices` (insert), `employee_employment_records` (insert), `employee_profiles` (insert), `sessions` (insert), `user_invites` (select/update), `user_preferences` (insert), `user_schedule_departments` (insert), `users` (insert/select)
- `/register/+page.svelte` -> `src/routes/register/+page.svelte` -> `recipes` (reference), `users` (reference)
- `/reset-password/:token` -> `src/routes/reset-password/[token]/+page.server.ts` -> `password_resets` (update), `users` (update)
- `/settings` -> `src/routes/settings/+page.server.ts` -> `employee_profile_edit_requests` (insert/update), `employee_profiles` (insert), `sessions` (reference), `user_preferences` (insert/select), `users` (select/update)
- `/settings/+page.svelte` -> `src/routes/settings/+page.svelte` -> `sessions` (reference)
- `/specials` -> `src/routes/specials/+page.server.ts` -> `daily_specials` (insert)
- `/temper` -> `src/routes/temper/+page.server.ts` -> `temperature_sensor_nodes` (select)
- `/temper/+page.svelte` -> `src/routes/temper/+page.svelte` -> `temps` (reference)
- `/terms/+page.svelte` -> `src/routes/terms/+page.svelte` -> `businesses` (reference), `documents` (reference), `users` (reference)
- `/todo` -> `src/routes/todo/+page.server.ts` -> `todo_assignments` (select), `todo_completion_log` (insert), `todos` (delete/select/update), `users` (select)
- `/todo/log` -> `src/routes/todo/log/+page.server.ts` -> `todo_completion_log` (delete/select), `users` (select)
- `/tools/waste` -> `src/routes/tools/waste/+page.server.ts` -> `users` (select), `waste_logs` (insert/select)

### Additional Server-Route Reconciliation (2026-12-20)

The three dynamic list-detail routes below share `createListPage`, but each fixes a distinct domain (`inventory`, `orders`, or `preplists`). `setListItemCompletion` therefore targets `list_items` for these routes (not checklist tables). Their shared attachment query joins only same-business recipe/document targets and applies the business feature-mode rows. Submission snapshots and item-completion events are conditional on the corresponding action. Schema-introspection and schema-ensure helpers reached by these modules are development-only; production schema state is migration-managed.

The following canonical server routes were absent from, or previously grouped in, the earlier route table. Entries include route-called helpers where applicable; they describe source-level D1 access and do not assert that external provider credentials, store products, or live services are configured.

- `/admin/announcements` -> `src/routes/admin/announcements/+page.server.ts` -> `announcements`, `announcement_history` (read/write; tenant-bound)

- `/admin/users/:id/i9-records.zip` -> `src/routes/admin/users/[id]/i9-records.zip/+server.ts`, `src/lib/server/i9Inspection.ts`, `src/lib/server/i9Activity.ts` -> `business_users`, `employee_compliance_documents`, `employee_i9_document_copies`, `employee_i9_verifications`, `employee_sensitive_record_audit`, `account_audit_logs`, `users` (authorized employee-scoped read; audit writes)
- `/admin/users/:id/packet.csv` -> `src/routes/admin/users/[id]/packet.csv/+server.ts`, `src/lib/server/hrPacketRecords.ts` -> `employee_onboarding_packages`, `employee_onboarding_items`, `employee_i9_verifications`, `employee_i9_document_copies`, `employee_onboarding_revisions`, `employee_sensitive_record_vault`, `employee_onboarding_sensitive_snapshots`, `employee_sensitive_record_audit`, `account_audit_logs`, `users` (authorized employee/package-scoped read)
- `/admin/vendors` -> `src/routes/admin/vendors/+page.server.ts`, `src/lib/server/vendors.ts` -> `vendor_resources` (tenant-bound CRUD)
- `/api/billing/native-purchase` -> `src/routes/api/billing/native-purchase/+server.ts`, `src/lib/server/storeBilling.ts` -> `store_products`, `business_store_entitlements`, `store_purchase_events`, `store_billing_placeholders`, `businesses`, `business_trials`, `operational_events` (conditional on request and verification result)
- `/api/billing/products` -> `src/routes/api/billing/products/+server.ts`, `src/lib/server/storeBilling.ts` -> `store_products` (read; catalog/provider availability is configuration-dependent)
- `/api/billing/status` -> `src/routes/api/billing/status/+server.ts`, `src/lib/server/trial.ts`, `src/lib/server/storeBilling.ts` -> `business_trials`, `business_store_entitlements`, `store_products`, `businesses` (read)
- `/api/internal/operational-events/process` -> `src/routes/api/internal/operational-events/process/+server.ts`, `src/lib/server/operationalEvents.ts` -> `operational_events`, `operational_event_delivery_attempts`, `business_users`, `users`, `user_preferences`, `employee_role_permissions`, `business_position_permissions`, `user_schedule_departments`, `schedule_shifts`, `app_feature_flags_business` (internal-token-gated queue processing)
- `/api/push/register` -> `src/routes/api/push/register/+server.ts`, `src/lib/server/pushNotifications.ts` -> `push_notification_devices`, `user_preferences`, `business_users`, `users` (registration path is currently disabled by `PUSH_REGISTRATION_ENABLED`; listed for conditional source access only)
- `/api/push/revoke` -> `src/routes/api/push/revoke/+server.ts`, `src/lib/server/pushNotifications.ts` -> `push_notification_devices` (tenant/user-bound revoke)
- `/forgot-password` -> `src/routes/forgot-password/+page.server.ts`, `src/lib/server/passwordReset.ts`, `src/lib/server/security.ts` -> `users`, `password_resets`, `security_rate_limits`, `account_audit_logs`, `sessions`, `devices` (rate-limited request and reset)
- `/lists/checklists/:section` -> `src/routes/lists/checklists/[section]/+page.server.ts`, `src/lib/server/checklists.ts`, `src/lib/server/history.ts`, `src/lib/server/itemAttachments.ts` -> `checklist_sections`, `checklist_items`, `checklist_completed_runs`, `checklist_completed_run_items`, `list_item_activity_events`, `item_attachments`, `operational_events` (tenant-bound load/actions; attachments are reference reads)
- `/lists/inventory/:section` -> `src/routes/lists/inventory/[section]/+page.server.ts`, `src/lib/server/preplist.ts`, `src/lib/server/history.ts`, `src/lib/server/itemAttachments.ts` -> reads `list_sections`, `list_items`, `item_attachments`, `recipes`, `documents`, `app_feature_flags_business`, and (when submitting) `users`; writes/updates `list_items`, `list_submission_batches`, `list_submission_items`, `list_item_activity_events`, and best-effort `operational_events` (tenant scoping uses the active `businessId`; user labels are resolved by the authenticated user ID)
- `/lists/orders/:section` -> `src/routes/lists/orders/[section]/+page.server.ts`, `src/lib/server/preplist.ts`, `src/lib/server/history.ts`, `src/lib/server/itemAttachments.ts` -> reads `list_sections`, `list_items`, `item_attachments`, `recipes`, `documents`, `app_feature_flags_business`, and (when submitting) `users`; writes/updates `list_items`, `list_submission_batches`, `list_submission_items`, `list_item_activity_events`, and best-effort `operational_events` (tenant scoping uses the active `businessId`; user labels are resolved by the authenticated user ID)
- `/lists/preplists/:section` -> `src/routes/lists/preplists/[section]/+page.server.ts`, `src/lib/server/preplist.ts`, `src/lib/server/history.ts`, `src/lib/server/itemAttachments.ts` -> reads `list_sections`, `list_items`, `item_attachments`, `recipes`, `documents`, `app_feature_flags_business`, and (when submitting) `users`; writes/updates `list_items`, `list_submission_batches`, `list_submission_items`, `list_item_activity_events`, and best-effort `operational_events` (tenant scoping uses the active `businessId`; user labels are resolved by the authenticated user ID)
- `/login/security-check` -> `src/routes/login/security-check/+server.ts` -> no D1 access (renders a no-store Turnstile frame from runtime configuration)
- `/my-schedule` -> `src/routes/my-schedule/+page.server.ts`, `src/lib/server/schedules.ts` -> `users`, `business_users`, `schedule_weeks`, `schedule_shifts`, `schedule_open_shifts`, `schedule_open_shift_requests`, `schedule_shift_offers`, `schedule_departments`, `schedule_role_definitions`, `user_schedule_roles`, `user_schedule_role_settings`, `user_schedule_departments`, `user_schedule_availability`, `user_schedule_availability_requests`, `user_schedule_time_off_requests` (tenant-bound employee/manager reads and actions)
- `/register/welcome` -> `src/routes/register/welcome/+page.server.ts` -> `users` (current-account read; download URLs come from runtime configuration)
- `/reports/lists` -> `src/routes/reports/lists/+page.server.ts`, `src/lib/server/history.ts` -> `checklist_completed_runs`, `checklist_completed_run_items`, `list_submission_batches`, `list_submission_items`, `users` (tenant-bound report read)
- `/reports/lists.csv` -> `src/routes/reports/lists.csv/+server.ts`, `src/lib/server/history.ts` -> `checklist_completed_runs`, `checklist_completed_run_items`, `list_submission_batches`, `list_submission_items`, `users` (same tenant-bound report query; CSV serialization only)
- `/reports/onboarding` -> `src/routes/reports/onboarding/+page.server.ts`, `src/lib/server/reports.ts` -> `employee_onboarding_packages`, `employee_onboarding_items`, `users` (tenant-bound report read)
- `/reports/onboarding.csv` -> `src/routes/reports/onboarding.csv/+server.ts`, `src/lib/server/reports.ts` -> `employee_onboarding_packages`, `employee_onboarding_items`, `users` (same tenant-bound report query; CSV serialization only)
- `/reports/requests` -> `src/routes/reports/requests/+page.server.ts`, `src/lib/server/reports.ts` -> `user_schedule_time_off_requests`, `schedule_open_shift_requests`, `schedule_open_shifts`, `schedule_shift_offers`, `schedule_shifts`, `user_schedule_availability_requests`, `users` (tenant-bound report read)
- `/reports/requests.csv` -> `src/routes/reports/requests.csv/+server.ts`, `src/lib/server/reports.ts` -> `user_schedule_time_off_requests`, `schedule_open_shift_requests`, `schedule_open_shifts`, `schedule_shift_offers`, `schedule_shifts`, `user_schedule_availability_requests`, `users` (same tenant-bound report query; CSV serialization only)
- `/reports/schedule` -> `src/routes/reports/schedule/+page.server.ts`, `src/lib/server/history.ts` -> `schedule_shift_history`, `schedule_publish_history`, `users` (tenant-bound report read)
- `/reports/schedule.csv` -> `src/routes/reports/schedule.csv/+server.ts`, `src/lib/server/history.ts` -> `schedule_shift_history`, `schedule_publish_history`, `users` (same tenant-bound report query; CSV serialization only)
- `/reports/waste` -> `src/routes/reports/waste/+page.server.ts`, `src/lib/server/reports.ts` -> `waste_logs`, `users` (tenant-bound report read)
- `/reports/waste.csv` -> `src/routes/reports/waste.csv/+server.ts`, `src/lib/server/reports.ts` -> `waste_logs`, `users` (same tenant-bound report query; CSV serialization only)
- `/staff/businesses/:id` -> `src/routes/staff/businesses/[id]/+page.server.ts`, `src/lib/server/platformStaff.ts`, `src/lib/server/platformStaffDashboard.ts`, `src/lib/server/platformSupport.ts` -> `platform_staff_members`, `sessions`, `devices`, `businesses`, `business_users`, `iot_devices`, `business_store_entitlements`, `platform_diagnostic_issues`, `platform_request_metrics`, `platform_staff_audit`, `account_audit_logs`, `announcement_history`, `platform_support_requests` (platform-staff-gated selected-business overview; equipment count is read-only and unchanged)
- `/staff/support/:id` -> `src/routes/staff/support/[id]/+page.server.ts`, `src/lib/server/platformStaff.ts`, `src/lib/server/platformSupport.ts`, `src/lib/server/security.ts` -> `platform_staff_members`, `platform_staff_step_up`, `platform_support_requests`, `platform_support_messages`, `platform_staff_audit`, `businesses`, `users`, `sessions`, `devices`, `security_rate_limits` (platform-staff-gated support access/update)
- `/welcome` -> `src/routes/welcome/+page.server.ts` -> no direct D1 read/write (authenticated role-based redirect)
- `/welcome/admin` -> `src/routes/welcome/admin/+page.server.ts`, `src/lib/server/userPreferences.ts` -> `user_preferences` (tour completion state)
- `/welcome/user` -> `src/routes/welcome/user/+page.server.ts`, `src/lib/server/userPreferences.ts` -> `user_preferences` (tour completion state)
- `/workspace` -> `src/routes/workspace/+page.server.ts`, `src/lib/server/business.ts` -> `business_users`, `businesses`, `business_positions` (active memberships only)
- `/workspace/switch` -> `src/routes/workspace/switch/+server.ts`, `src/lib/server/business.ts`, `src/lib/server/activeBusiness.ts` -> `business_users`, `businesses`, `business_positions`, `employee_role_permissions`, `business_position_permissions`, `employee_onboarding_packages` (membership validation and landing choice; active-restaurant selection itself is an HTTP-only cookie, not a D1 write)
- `/lists` -> `src/routes/lists/+page.server.ts` -> no D1 access (authenticated shell; list data is loaded by the child list routes)
- `/onboarding` -> `src/routes/onboarding/+page.server.ts`, `src/lib/server/admin.ts`, `src/lib/server/hrFileWrites.ts` -> `users`, `business_users`, `employee_profiles`, `employee_employment_records`, `employee_onboarding_packages`, `employee_onboarding_items`, `employee_onboarding_template_items`, `employee_onboarding_sensitive_snapshots`, `employee_onboarding_revisions`, `employee_compliance_requirements`, `employee_compliance_documents`, `employee_sensitive_record_vault`, `employee_sensitive_record_audit`, `employee_i9_verifications`, `employee_i9_document_copies`, `employee_document_access_audit`, `account_audit_logs`, `documents`, `privacy_record_holds`, `document_media_cleanup_retries`, `operational_events` (conditional by packet item/action; employee/business-scoped)
- `/ownership-transfer` -> `src/routes/ownership-transfer/+page.server.ts`, `src/lib/server/ownershipTransfers.ts`, `src/lib/server/accountLifecycle.ts` -> `business_ownership_transfers`, `businesses`, `business_users`, `account_business_closures`, `account_audit_logs`, `security_rate_limits`, `users` (conditional transfer lifecycle actions; active owner/member checks)
- `/reports` -> `src/routes/reports/+page.server.ts` -> no D1 access (report access/feature state comes from request locals; report data is loaded by child routes)
- `/schedule` -> `src/routes/schedule/+page.server.ts`, `src/lib/server/schedules.ts` -> `schedule_weeks`, `schedule_shifts`, `business_users`, `users`, `schedule_departments`, `user_schedule_departments`, `user_schedule_roles`, `user_schedule_role_settings` (tenant-scoped schedule and department view)
- `/staff` -> `src/routes/staff/+page.server.ts`, `src/lib/server/platformStaff.ts`, `src/lib/server/platformStaffOverview.ts` -> `platform_staff_members`, `platform_staff_step_up`, `sessions`, `devices`, `users`, `businesses`, `platform_diagnostic_issues`, `platform_request_metrics`, `operational_events`, `platform_support_requests` (platform-staff-gated overview; equipment/gateway detail remains outside this route-table subpass)
- `/staff/activity` -> `src/routes/staff/activity/+page.server.ts`, `src/lib/server/platformStaff.ts` -> `platform_staff_audit`, `platform_staff_members`, `platform_staff_step_up`, `sessions`, `devices`, `users` (platform-staff-gated, paginated activity read)
- `/staff/businesses` -> `src/routes/staff/businesses/+page.server.ts`, `src/lib/server/platformStaff.ts` -> `businesses`, `platform_staff_members`, `platform_staff_step_up`, `sessions`, `devices`, `users` (platform-staff-gated business directory)
- `/staff/deletion-requests` -> `src/routes/staff/deletion-requests/+page.server.ts`, `src/lib/server/deletionRequests.ts`, `src/lib/server/accountLifecycle.ts`, `src/lib/server/platformStaff.ts` -> `account_deletion_requests`, `account_business_closures`, `privacy_record_holds`, `businesses`, `business_users`, `business_invites`, `business_trials`, `user_invites`, `users`, `platform_staff_members`, `platform_staff_step_up`, `platform_staff_audit`, `sessions`, `devices`, `security_rate_limits`, `account_audit_logs` (conditional by request/action; platform-owner step-up required for mutations)
- `/staff/equipment` -> `src/routes/staff/equipment/+page.server.ts`, `src/lib/server/platformStaff.ts` -> platform staff authority plus factory inventory/reservation records (equipment actions are staff-gated; device-protocol and temperature internals remain deferred)
- `/staff/health` -> `src/routes/staff/health/+page.server.ts`, `src/lib/server/platformHealth.ts`, `src/lib/server/platformStaffDashboard.ts`, `src/lib/server/platformStaffOverview.ts` -> `businesses`, `platform_staff_members`, `platform_staff_step_up`, `sessions`, `devices`, `users`, `operational_events`, `operational_event_delivery_attempts`, `platform_diagnostic_issues`, `platform_request_metrics` (view/role/business-dependent; gateway/equipment data remains deferred)
- `/staff/security` -> `src/routes/staff/security/+page.server.ts`, `src/lib/server/platformStaff.ts`, `src/lib/server/platformStaffEmail.ts`, `src/lib/server/security.ts` -> `platform_staff_members`, `platform_staff_step_up`, `platform_staff_email_challenges`, `platform_staff_audit`, `sessions`, `devices`, `users`, `security_rate_limits` (platform-staff session-bound email verification and step-up)
- `/staff/support` -> `src/routes/staff/support/+page.server.ts`, `src/lib/server/platformSupport.ts`, `src/lib/server/platformStaff.ts`, `src/lib/server/security.ts` -> `platform_support_requests`, `platform_support_messages`, `platform_staff_members`, `platform_staff_step_up`, `platform_staff_audit`, `businesses`, `users`, `sessions`, `devices`, `security_rate_limits` (staff support queue and conditional create action)
- `/staff/team` -> `src/routes/staff/team/+page.server.ts`, `src/lib/server/platformStaffAdministration.ts`, `src/lib/server/platformStaff.ts`, `src/lib/server/security.ts` -> `platform_staff_members`, `platform_staff_step_up`, `platform_staff_audit`, `users`, `sessions`, `devices`, `security_rate_limits` (owner-only staff membership administration)
- `/support` -> `src/routes/support/+page.server.ts`, `src/lib/server/platformSupport.ts`, `src/lib/server/security.ts` -> `platform_support_requests`, `platform_support_messages`, `businesses`, `business_users`, `users`, `security_rate_limits` (requester-scoped reads/writes within the selected restaurant)
- `/terms` -> `src/routes/terms/+page.server.ts`, `src/lib/server/legal.ts` -> `legal_agreements`, `business_users`, `users`, `sessions` (current-account agreement read/acceptance; existing agreement rows are version-keyed)
- `/vendors` -> `src/routes/vendors/+page.server.ts`, `src/lib/server/vendors.ts` -> `vendor_resources` (business-scoped list read; admin writes are in `/admin/vendors`)
- `/whiteboard` -> `src/routes/whiteboard/+page.server.ts` -> no direct D1 access (authenticated shell; data/actions go through the separately listed `/api/whiteboard` endpoint)

## Dynamic Or Runtime Schema SQL Watchlist

These files use dynamic SQL, PRAGMA, ALTER, CREATE INDEX/TABLE, or schema repair logic. They should be handled carefully before production changes.

- `scripts/ensure-tenant-columns.mjs`
- `scripts/iot-device-auth-check.mjs`
- `scripts/native-push-check.mjs`
- `scripts/normalize-d1-migrations.mjs`
- `scripts/operational-events-check.mjs`
- `scripts/temperature-monitoring-check.mjs`
- `src/lib/server/admin.ts`
- `src/lib/server/announcements.ts`
- `src/lib/server/appFeatures.ts`
- `src/lib/server/business.ts`
- `src/lib/server/dailySpecials.ts`
- `src/lib/server/dbSchema.ts`
- `src/lib/server/employeeSpotlight.ts`
- `src/lib/server/history.ts`
- `src/lib/server/iotIngest.ts`
- `src/lib/server/itemAttachments.ts`
- `src/lib/server/legal.ts`
- `src/lib/server/operationalEvents.ts`
- `src/lib/server/passwordReset.ts`
- `src/lib/server/preplist.ts`
- `src/lib/server/pushNotifications.ts`
- `src/lib/server/schedules.ts`
- `src/lib/server/security.ts`
- `src/lib/server/storeBilling.ts`
- `src/lib/server/temperatureDeviceProvisioning.ts`
- `src/lib/server/temperatureMonitoring.ts`
- `src/lib/server/tenant.ts`
- `src/lib/server/trial.ts`
- `src/lib/server/userPreferences.ts`
- `src/lib/server/vendors.ts`

## Tables With No Direct Source References

These may be migration-only, webhook-only, future feature tables, or referenced dynamically. Do not delete without tracing first.

- None found

## Unknown Table Name References Found In Source

- None found from static SQL scan

## Full Table Catalog

### account_business_closures

**Columns**
  - `id` TEXT (PK)
  - `request_id` TEXT (NOT NULL)
  - `business_id` TEXT (NOT NULL)
  - `owner_user_id` TEXT (NOT NULL)
  - `business_name` TEXT (NOT NULL)
  - `status` TEXT (NOT NULL)
  - `requested_at` INTEGER (NOT NULL)
  - `updated_at` INTEGER (NOT NULL)
  - `records_confirmed_at` INTEGER
  - `closed_at` INTEGER
  - `closed_by` TEXT

**Code Usage**
  - `src/lib/server/accountLifecycle.ts` [owner confirmation, audited Staff closure, account-deletion guard]
  - `src/lib/server/storeBilling.ts` [prevent closed restaurant reactivation]
  - `migrations/0122_account_business_closures.sql` [schema, indexes and reactivation guards]

### account_audit_logs

**Columns**
  - `id` TEXT (PK)
  - `business_id` TEXT
  - `actor_user_id` TEXT
  - `target_user_id` TEXT
  - `action` TEXT (NOT NULL)
  - `email_hash` TEXT
  - `ip_hash` TEXT
  - `user_agent_hash` TEXT
  - `metadata_json` TEXT (NOT NULL, DEFAULT '{}')
  - `created_at` INTEGER (NOT NULL)

**Code Usage**
  - `/api/internal/schema-readiness` `src/routes/api/internal/schema-readiness/+server.ts` [reference]
  - `scripts/auth-abuse-check.mjs` [reference]
  - `src/lib/server/security.ts` [ddl, insert]
  - `src/lib/server/trial.ts` [reference]

### account_deletion_requests

**Columns**
  - `id` TEXT (PK)
  - `email` TEXT (NOT NULL)
  - `workspace_name` TEXT
  - `request_scope` TEXT (NOT NULL, DEFAULT 'user')
  - `details` TEXT
  - `status` TEXT (NOT NULL, DEFAULT 'pending')
  - `requester_user_id` TEXT
  - `requester_business_id` TEXT
  - `ip_hash` TEXT
  - `user_agent_hash` TEXT
  - `created_at` INTEGER (NOT NULL)
  - `updated_at` INTEGER (NOT NULL)
  - `reviewed_at` INTEGER
  - `reviewed_by` TEXT
  - `review_revision` INTEGER (NOT NULL, DEFAULT 1)
  - `verification_token_hash` TEXT
  - `requested_business_id` TEXT
  - `verification_expires_at` INTEGER
  - `verification_sent_at` INTEGER
  - `verified_user_id` TEXT
  - `verified_business_id` TEXT
  - `verified_account_proof` TEXT
  - `identity_verified_at` INTEGER
  - `fulfilled_at` INTEGER
  - `fulfilled_by` TEXT
  - `fulfillment_receipt` TEXT
  - `notice_status` TEXT (NOT NULL, DEFAULT 'not_sent')

**Code Usage**
  - `/account-deletion` `src/routes/account-deletion/+page.server.ts` [insert]
  - `/staff/deletion-requests` `src/lib/server/deletionRequests.ts` [platform-owner-only bounded review, request verification state, scoped holds and guarded account fulfillment; no restaurant purge]
  - `migrations/0118_staff_deletion_review.sql` [review revision; status/created/id and created/id pagination indexes; no customer-data purge]
  - `/api/internal/schema-readiness` `src/routes/api/internal/schema-readiness/+server.ts` [reference]
  - `scripts/auth-abuse-check.mjs` [reference]
  - `scripts/cloudflare-readiness-check.mjs` [reference]
  - `scripts/legal-readiness-check.mjs` [reference]

### admin_reminders

**Columns**
  - `id` TEXT (PK)
  - `business_id` TEXT (NOT NULL)
  - `content` TEXT (NOT NULL)
  - `created_by` TEXT
  - `updated_by` TEXT
  - `created_at` INTEGER (NOT NULL)
  - `updated_at` INTEGER (NOT NULL)

**Code Usage**
  - `scripts/ensure-tenant-columns.mjs` [reference]
  - `src/lib/server/admin.ts` [delete, insert, select, update]
  - `src/lib/server/tenant.ts` [reference]

### announcement_editors

**Columns**
  - `business_id` TEXT (NOT NULL)
  - `user_id` TEXT (NOT NULL)
  - `granted_by` TEXT
  - `updated_at` INTEGER (NOT NULL)

**Code Usage**
  - `src/lib/server/admin.ts` [delete, insert, select]
  - `src/lib/server/announcements.ts` [ddl, select]

### announcement_history

**Columns**
  - `id` TEXT (PK)
  - `business_id` TEXT (NOT NULL)
  - `content` TEXT (NOT NULL)
  - `created_by` TEXT
  - `created_at` INTEGER (NOT NULL)

**Code Usage**
  - `/admin` `src/routes/admin/+page.server.ts` [delete, select]
  - `src/lib/server/admin.ts` [delete, select]
  - `src/lib/server/announcements.ts` [ddl, delete, insert, select]
  - `src/lib/server/tenant.ts` [reference]

### announcements

**Columns**
  - `id` TEXT (PK)
  - `content` TEXT (NOT NULL, DEFAULT '')
  - `updated_by` TEXT
  - `updated_at` INTEGER (NOT NULL, DEFAULT 0)
  - `business_id` TEXT

**Code Usage**
  - `/+layout.svelte` `src/routes/+layout.svelte` [reference]
  - `/+page.svelte` `src/routes/+page.svelte` [reference]
  - `/admin/+page.svelte` `src/routes/admin/+page.svelte` [reference]
  - `/admin` `src/routes/admin/+page.server.ts` [reference]
  - `/app/+page.svelte` `src/routes/app/+page.svelte` [reference]
  - `/app` `src/routes/app/+page.server.ts` [reference]
  - `/features/+page.svelte` `src/routes/features/+page.svelte` [reference]
  - `/how-it-works/+page.svelte` `src/routes/how-it-works/+page.svelte` [reference]
  - `/pricing/+page.svelte` `src/routes/pricing/+page.svelte` [reference]
  - `scripts/core-feature-actions-check.mjs` [reference]
  - `scripts/ensure-tenant-columns.mjs` [reference]
  - `scripts/tenant-isolation-check.mjs` [reference]
  - `src/lib/auth/roles.ts` [reference]
  - `src/lib/components/ui/Layout.svelte` [reference]
  - `src/lib/features/appFeatures.ts` [reference]
  - `src/lib/server/admin.ts` [reference]
  - `src/lib/server/announcements.ts` [ddl, insert, select]
  - `src/lib/server/tenant.ts` [reference]

### app_feature_flags

**Columns**
  - `feature_key` TEXT (PK)
  - `mode` TEXT (NOT NULL, DEFAULT 'all')
  - `updated_at` INTEGER (NOT NULL)
  - `updated_by` TEXT

**Code Usage**
  - `src/lib/server/appFeatures.ts` [ddl, insert, select]

### app_feature_flags_business

**Columns**
  - `business_id` TEXT (NOT NULL)
  - `feature_key` TEXT (NOT NULL)
  - `mode` TEXT (NOT NULL, DEFAULT 'all')
  - `updated_at` INTEGER (NOT NULL)
  - `updated_by` TEXT

**Code Usage**
  - `scripts/ensure-tenant-columns.mjs` [reference]
  - `src/lib/server/appFeatures.ts` [ddl, insert, select]
  - `src/lib/server/tenant.ts` [reference]

### business_hr_settings

**Columns**
  - `business_id` TEXT (PK)
  - `retain_i9_document_copies` INTEGER (NOT NULL, DEFAULT 0)
  - `everify_participant` INTEGER (NOT NULL, DEFAULT 0)
  - `updated_at` INTEGER (NOT NULL)
  - `updated_by` TEXT

**Code Usage**
  - `/admin/onboarding` `src/routes/admin/onboarding/+page.server.ts` [select, update]
  - `/api/internal/schema-readiness` `src/routes/api/internal/schema-readiness/+server.ts` [reference]
  - `src/lib/server/admin.ts` [ddl, insert, select, update]
  - `src/lib/server/tenant.ts` [reference]

### business_invites

**Columns**
  - `id` TEXT (PK)
  - `business_id` TEXT (NOT NULL)
  - `email` TEXT (NOT NULL)
  - `email_normalized` TEXT (NOT NULL)
  - `invite_code` TEXT (NOT NULL)
  - `role` TEXT (NOT NULL, DEFAULT 'staff')
  - `invited_by` TEXT
  - `created_at` INTEGER (NOT NULL)
  - `expires_at` INTEGER
  - `used_at` INTEGER
  - `used_by_user_id` TEXT
  - `revoked_at` INTEGER
  - `employment_type` TEXT (NOT NULL, DEFAULT 'employee')
  - `job_title` TEXT (NOT NULL, DEFAULT '')
  - `department` TEXT (NOT NULL, DEFAULT '')
  - `primary_schedule_department` TEXT (NOT NULL, DEFAULT '')
  - `start_date` TEXT (NOT NULL, DEFAULT '')
  - `pay_type` TEXT (NOT NULL, DEFAULT '')
  - `manager_user_id` TEXT
  - `onboarding_required` INTEGER (NOT NULL, DEFAULT 1)
  - `permission_template` TEXT (NOT NULL, DEFAULT 'staff')
  - `schedule_departments_json` TEXT (NOT NULL, DEFAULT '[]')
  - `position_id` TEXT

**Code Usage**
  - `/api/internal/schema-readiness` `src/routes/api/internal/schema-readiness/+server.ts` [reference]
  - `/register` `src/routes/register/+page.server.ts` [select, update]
  - `src/lib/server/admin.ts` [insert, select, update]
  - `src/lib/server/business.ts` [ddl]

### business_position_permissions

**Columns**
  - `business_id` TEXT (NOT NULL)
  - `position_id` TEXT (NOT NULL)
  - `permission_key` TEXT (NOT NULL)
  - `is_enabled` INTEGER (NOT NULL, DEFAULT 0)
  - `updated_by` TEXT
  - `updated_at` INTEGER (NOT NULL)

**Code Usage**
  - `/api/internal/schema-readiness` `src/routes/api/internal/schema-readiness/+server.ts` [reference]
  - `src/lib/server/admin.ts` [delete, insert, select]
  - `src/lib/server/business.ts` [ddl, select]
  - `src/lib/server/tenant.ts` [reference]

### business_positions

**Columns**
  - `id` TEXT (PK)
  - `business_id` TEXT (NOT NULL)
  - `name` TEXT (NOT NULL)
  - `description` TEXT (NOT NULL, DEFAULT '')
  - `account_type` TEXT (NOT NULL)
  - `base_template` TEXT (NOT NULL, DEFAULT 'staff')
  - `is_active` INTEGER (NOT NULL, DEFAULT 1)
  - `sort_order` INTEGER (NOT NULL, DEFAULT 0)
  - `created_by` TEXT
  - `created_at` INTEGER (NOT NULL)
  - `updated_at` INTEGER (NOT NULL)

**Code Usage**
  - `/admin/onboarding` `src/routes/admin/onboarding/+page.server.ts` [select]
  - `/admin/users` `src/routes/admin/users/+page.server.ts` [select]
  - `/api/internal/schema-readiness` `src/routes/api/internal/schema-readiness/+server.ts` [reference]
  - `src/lib/server/admin.ts` [insert, select, update]
  - `src/lib/server/business.ts` [ddl, insert, select]
  - `src/lib/server/tenant.ts` [reference]

### business_lifecycle_snapshots

**Columns**
  - `id` TEXT (PK)
  - `business_id` TEXT
  - `requested_by_user_id` TEXT
  - `reason` TEXT (NOT NULL)
  - `status` TEXT (NOT NULL, DEFAULT 'completed')
  - `table_counts_json` TEXT (NOT NULL)
  - `business_json` TEXT
  - `trial_json` TEXT
  - `billing_json` TEXT
  - `created_at` INTEGER (NOT NULL)
  - `completed_at` INTEGER
  - `notes` TEXT

**Code Usage**
  - `/api/internal/schema-readiness` `src/routes/api/internal/schema-readiness/+server.ts` [reference]
  - `scripts/billing-lifecycle-check.mjs` [reference]
  - `src/lib/server/trial.ts` [ddl, insert]

### business_store_entitlements

**Columns**
  - `id` TEXT (PK)
  - `business_id` TEXT (NOT NULL)
  - `owner_user_id` TEXT (NOT NULL)
  - `store` TEXT (NOT NULL)
  - `product_id` TEXT (NOT NULL)
  - `entitlement_key` TEXT (NOT NULL)
  - `plan_tier` TEXT
  - `addon_temp_monitoring` INTEGER (NOT NULL, DEFAULT 0)
  - `addon_camera_monitoring` INTEGER (NOT NULL, DEFAULT 0)
  - `purchase_token_hash` TEXT
  - `original_transaction_id` TEXT
  - `latest_transaction_id` TEXT
  - `status` TEXT (NOT NULL, DEFAULT 'pending_verification')
  - `current_period_start` INTEGER
  - `current_period_end` INTEGER
  - `auto_renewing` INTEGER (NOT NULL, DEFAULT 0)
  - `verified_at` INTEGER
  - `expires_at` INTEGER
  - `raw_payload_json` TEXT
  - `created_at` INTEGER (NOT NULL)
  - `updated_at` INTEGER (NOT NULL)

**Code Usage**
  - `scripts/billing-lifecycle-check.mjs` [reference]
  - `src/lib/server/storeBilling.ts` [insert, select, update]
  - `src/lib/server/tenant.ts` [reference]

### business_trials

**Columns**
  - `business_id` TEXT (PK)
  - `owner_user_id` TEXT
  - `status` TEXT (NOT NULL, DEFAULT 'trialing')
  - `trial_started_at` INTEGER (NOT NULL)
  - `trial_ends_at` INTEGER (NOT NULL)
  - `converted_at` INTEGER
  - `canceled_at` INTEGER
  - `denial_reason` TEXT
  - `cancellation_reason` TEXT
  - `created_at` INTEGER (NOT NULL)
  - `updated_at` INTEGER (NOT NULL)

**Code Usage**
  - `scripts/ensure-tenant-columns.mjs` [reference]
  - `src/lib/server/storeBilling.ts` [update]
  - `src/lib/server/tenant.ts` [reference]
  - `src/lib/server/trial.ts` [ddl, insert, select, update]

### business_users

**Columns**
  - `business_id` TEXT (NOT NULL)
  - `user_id` TEXT (NOT NULL)
  - `role` TEXT (NOT NULL, DEFAULT 'staff')
  - `is_active` INTEGER (NOT NULL, DEFAULT 1)
  - `created_at` INTEGER (NOT NULL)
  - `updated_at` INTEGER (NOT NULL)
  - `permission_template` TEXT (NOT NULL, DEFAULT 'staff')
  - `position_id` TEXT

**Code Usage**
  - `/admin` `src/routes/admin/+page.server.ts` [select]
  - `/api/internal/schema-readiness` `src/routes/api/internal/schema-readiness/+server.ts` [reference]
  - `/login` `src/routes/login/+page.server.ts` [select]
  - `/register` `src/routes/register/+page.server.ts` [insert, select]
  - `src/lib/server/admin.ts` [delete, select, update]
  - `src/lib/server/business.ts` [ddl, insert, select]
  - `src/lib/server/operationalEvents.ts` [select]
  - `src/lib/server/schedules.ts` [select]
  - `src/lib/server/trial.ts` [select]

### businesses

**Columns**
  - `id` TEXT (PK)
  - `name` TEXT (NOT NULL)
  - `slug` TEXT (NOT NULL)
  - `plan_tier` TEXT (NOT NULL, DEFAULT 'starter')
  - `status` TEXT (NOT NULL, DEFAULT 'active')
  - `created_at` INTEGER (NOT NULL)
  - `updated_at` INTEGER (NOT NULL)
  - `onboarding_completed_at` INTEGER
  - `onboarding_schedule_template` TEXT
  - `sidebar_logo_url` TEXT
  - `legal_business_name` TEXT
  - `registry_id` TEXT
  - `contact_email` TEXT
  - `contact_phone` TEXT
  - `website_url` TEXT
  - `address_line_1` TEXT
  - `address_line_2` TEXT
  - `address_city` TEXT
  - `address_state` TEXT
  - `address_postal_code` TEXT
  - `address_country` TEXT
  - `addon_temp_monitoring` INTEGER (NOT NULL, DEFAULT 0)
  - `addon_camera_monitoring` INTEGER (NOT NULL, DEFAULT 0)

**Code Usage**
  - `/+layout.svelte` `src/routes/+layout.svelte` [reference]
  - `/` `src/routes/+layout.server.ts` [reference]
  - `/admin/app-editor` `src/routes/admin/app-editor/+page.server.ts` [select, update]
  - `/admin/business-registry` `src/routes/admin/business-registry/+page.server.ts` [select, update]
  - `/api/documents/media/*key` `src/routes/api/documents/media/[...key]/+server.ts` [select]
  - `/api/internal/schema-readiness` `src/routes/api/internal/schema-readiness/+server.ts` [reference]
  - `/billing` `src/routes/billing/+page.server.ts` [select]
  - `/register` `src/routes/register/+page.server.ts` [insert, select]
  - `/terms/+page.svelte` `src/routes/terms/+page.svelte` [reference]
  - `scripts/media-access-check.mjs` [reference]
  - `scripts/tenant-isolation-check.mjs` [reference]
  - `src/lib/server/admin.ts` [select]
  - `src/lib/server/announcements.ts` [reference]
  - `src/lib/server/appFeatures.ts` [reference]
  - `src/lib/server/business.ts` [ddl, insert, select]
  - `src/lib/server/dailySpecials.ts` [reference]
  - `src/lib/server/iotIngest.ts` [reference]
  - `src/lib/server/itemAttachments.ts` [reference]
  - `src/lib/server/storeBilling.ts` [update]
  - `src/lib/server/temperatureDeviceProvisioning.ts` [reference]
  - `src/lib/server/tenant.ts` [select]
  - `src/lib/server/trial.ts` [delete, select, update]
  - `src/lib/server/vendors.ts` [reference]

### checklist_items

**Columns**
  - `id` TEXT (PK)
  - `section_id` TEXT (NOT NULL)
  - `content` TEXT (NOT NULL)
  - `sort_order` INTEGER (NOT NULL, DEFAULT 0)
  - `is_checked` INTEGER (NOT NULL, DEFAULT 0)
  - `created_at` INTEGER (NOT NULL)
  - `updated_at` INTEGER (NOT NULL)
  - `business_id` TEXT

**Code Usage**
  - `scripts/ensure-tenant-columns.mjs` [reference]
  - `src/lib/server/admin.ts` [delete, insert, select, update]
  - `src/lib/server/checklists.ts` [delete, insert, select, update]
  - `src/lib/server/history.ts` [reference]
  - `src/lib/server/itemAttachments.ts` [reference]
  - `src/lib/server/tenant.ts` [reference]

- `completed_by` Added by migration 0116; immutable history attribution/current completion metadata.

- `completed_at` Added by migration 0116; immutable history attribution/current completion metadata.

### checklist_sections

**Columns**
  - `id` TEXT (PK)
  - `slug` TEXT (NOT NULL)
  - `title` TEXT (NOT NULL)
  - `description` TEXT
  - `created_at` INTEGER (NOT NULL)
  - `updated_at` INTEGER (NOT NULL)
  - `business_id` TEXT

**Code Usage**
  - `/lists/checklists` `src/routes/lists/checklists/+page.server.ts` [select]
  - `scripts/ensure-tenant-columns.mjs` [reference]
  - `src/lib/server/admin.ts` [delete, insert, select, update]
  - `src/lib/server/checklists.ts` [select]
  - `src/lib/server/history.ts` [select]
  - `src/lib/server/tenant.ts` [reference]

- `last_completed_run_id` Added by migration 0116; immutable history attribution/current completion metadata.

### creator_category_registry

**Columns**
  - `id` TEXT (PK)
  - `business_id` TEXT
  - `editor_type` TEXT (NOT NULL)
  - `category` TEXT (NOT NULL)
  - `created_at` INTEGER (NOT NULL)

**Code Usage**
  - `scripts/ensure-tenant-columns.mjs` [reference]
  - `src/lib/server/admin.ts` [ddl, delete, insert, select]
  - `src/lib/server/tenant.ts` [reference]

### d1_migrations

**Columns**
  - `id` INTEGER (PK)
  - `name` TEXT UNIQUE
  - `applied_at` TIMESTAMP (NOT NULL, DEFAULT CURRENT_TIMESTAMP)

**Code Usage**
  - `scripts/normalize-d1-migrations.mjs` [insert, select]

### daily_specials

**Columns**
  - `category` TEXT (PK)
  - `content` TEXT (NOT NULL, DEFAULT '')
  - `updated_by` TEXT
  - `updated_at` INTEGER (NOT NULL, DEFAULT 0)
  - `business_id` TEXT

**Code Usage**
  - `/app/+page.svelte` `src/routes/app/+page.svelte` [reference]
  - `/app` `src/routes/app/+page.server.ts` [reference]
  - `/specials` `src/routes/specials/+page.server.ts` [insert]
  - `scripts/ensure-tenant-columns.mjs` [reference]
  - `src/lib/features/appFeatures.ts` [reference]
  - `src/lib/server/dailySpecials.ts` [ddl, select]
  - `src/lib/server/tenant.ts` [reference]

### daily_specials_editors

**Columns**
  - `business_id` TEXT (NOT NULL)
  - `user_id` TEXT (NOT NULL)
  - `granted_by` TEXT
  - `updated_at` INTEGER (NOT NULL)

**Code Usage**
  - `scripts/ensure-tenant-columns.mjs` [reference]
  - `src/lib/server/admin.ts` [delete, insert, select]
  - `src/lib/server/dailySpecials.ts` [ddl, select]
  - `src/lib/server/tenant.ts` [reference]

### devices

**Columns**
  - `id` TEXT (PK)
  - `user_id` TEXT (NOT NULL)
  - `pin_hash` TEXT (NOT NULL, DEFAULT '')
  - `name` TEXT
  - `platform` TEXT
  - `user_agent` TEXT
  - `last_ip` TEXT
  - `last_seen_at` INTEGER
  - `revoked_at` INTEGER
  - `created_at` INTEGER (NOT NULL)
  - `updated_at` INTEGER (NOT NULL)

**Code Usage**
  - `/api/internal/schema-readiness` `src/routes/api/internal/schema-readiness/+server.ts` [reference]
  - `/login` `src/routes/login/+page.server.ts` [insert, select, update]
  - `/register` `src/routes/register/+page.server.ts` [insert]
  - `scripts/auth-abuse-check.mjs` [reference]
  - `scripts/malicious-user-hardening-check.mjs` [reference]
  - `scripts/native-push-check.mjs` [reference]
  - `src/hooks.server.ts` [select]
  - `src/lib/server/security.ts` [select, update]

### documents

**Columns**
  - `id` TEXT (PK)
  - `slug` TEXT (NOT NULL)
  - `title` TEXT (NOT NULL)
  - `section` TEXT (NOT NULL)
  - `category` TEXT (NOT NULL)
  - `content` TEXT
  - `file_url` TEXT
  - `is_active` INTEGER (NOT NULL, DEFAULT 1)
  - `created_at` INTEGER (NOT NULL)
  - `updated_at` INTEGER (NOT NULL)
  - `business_id` TEXT

**Code Usage**
  - `/+page.svelte` `src/routes/+page.svelte` [reference]
  - `/admin/creator/+page.svelte` `src/routes/admin/creator/+page.svelte` [reference]
  - `/admin/creator` `src/routes/admin/creator/+page.server.ts` [reference]
  - `/api/documents/media/*key` `src/routes/api/documents/media/[...key]/+server.ts` [select]
  - `/app/about` `src/routes/app/about/+page.server.ts` [select]
  - `/app` `src/routes/app/+page.server.ts` [select]
  - `/docs/+page.svelte` `src/routes/docs/+page.svelte` [reference]
  - `/docs/:slug/+page.svelte` `src/routes/docs/[slug]/+page.svelte` [reference]
  - `/docs/:slug` `src/routes/docs/[slug]/+page.server.ts` [select]
  - `/docs` `src/routes/docs/+page.server.ts` [select]
  - `/features/+page.svelte` `src/routes/features/+page.svelte` [reference]
  - `/how-it-works/+page.svelte` `src/routes/how-it-works/+page.svelte` [reference]
  - `/menu` `src/routes/menu/+page.server.ts` [select]
  - `/terms/+page.svelte` `src/routes/terms/+page.svelte` [reference]
  - `scripts/admin-consolidation-check.mjs` [reference]
  - `scripts/core-feature-actions-check.mjs` [reference]
  - `scripts/ensure-tenant-columns.mjs` [reference]
  - `scripts/hr-onboarding-check.mjs` [reference]
  - `scripts/local-smoke-check.mjs` [reference]
  - `scripts/media-access-check.mjs` [reference]
  - `scripts/observability-check.mjs` [reference]
  - `scripts/prod-smoke-check.mjs` [reference]
  - `scripts/scale-performance-check.mjs` [reference]
  - `src/lib/assets/navigation.ts` [reference]
  - `src/lib/auth/routeCapabilities.ts` [reference]
  - `src/lib/features/appFeatures.ts` [reference]
  - `src/lib/server/admin.ts` [delete, insert, select, update]
  - `src/lib/server/itemAttachments.ts` [select]
  - `src/lib/server/tenant.ts` [reference]

### document_media_cleanup_retries

**Columns**
  - `business_id` TEXT (NOT NULL, PK part; references `businesses`)
  - `object_key` TEXT (NOT NULL, PK part; scoped to this business)
  - `queued_at` INTEGER (NOT NULL)
  - `next_attempt_at` INTEGER (NOT NULL)
  - `attempt_count` INTEGER (NOT NULL, DEFAULT 0)
  - `generation` INTEGER (NOT NULL, DEFAULT 1)

**Code Usage**
  - `src/lib/server/documentMediaCleanup.ts` [insert, select, update, delete]
  - `workers/operational-email-dispatcher/index.js` [scheduled retry]
  - `src/lib/server/tenant.ts` [tenant classification]
  - `scripts/document-media-cleanup-retry-check.mjs` [isolated failure/recovery]

### employee_certifications

**Columns**
  - `id` TEXT (PK)
  - `business_id` TEXT (NOT NULL)
  - `user_id` TEXT (NOT NULL)
  - `certification_type` TEXT (NOT NULL, DEFAULT 'general')
  - `title` TEXT (NOT NULL)
  - `issuer` TEXT (NOT NULL, DEFAULT '')
  - `certificate_number` TEXT (NOT NULL, DEFAULT '')
  - `file_url` TEXT (NOT NULL, DEFAULT '')
  - `file_name` TEXT (NOT NULL, DEFAULT '')
  - `issued_at` INTEGER
  - `expires_at` INTEGER
  - `status` TEXT (NOT NULL, DEFAULT 'pending')
  - `reviewed_at` INTEGER
  - `reviewed_by` TEXT
  - `created_at` INTEGER (NOT NULL)
  - `updated_at` INTEGER (NOT NULL)

**Code Usage**
  - `/api/internal/schema-readiness` `src/routes/api/internal/schema-readiness/+server.ts` [reference]
  - `src/lib/server/admin.ts` [delete, insert, select]

### employee_compliance_documents

**Columns**
  - `id` TEXT (PK)
  - `business_id` TEXT (NOT NULL)
  - `user_id` TEXT (NOT NULL)
  - `requirement_id` TEXT
  - `onboarding_item_id` TEXT
  - `document_type` TEXT (NOT NULL, DEFAULT 'general')
  - `status` TEXT (NOT NULL, DEFAULT 'pending')
  - `file_url` TEXT (NOT NULL, DEFAULT '')
  - `file_name` TEXT (NOT NULL, DEFAULT '')
  - `signed_name` TEXT (NOT NULL, DEFAULT '')
  - `submitted_at` INTEGER
  - `reviewed_at` INTEGER
  - `reviewed_by` TEXT
  - `expires_at` INTEGER
  - `retention_until` INTEGER
  - `locked_at` INTEGER
  - `notes` TEXT (NOT NULL, DEFAULT '')
  - `created_at` INTEGER (NOT NULL)
  - `updated_at` INTEGER (NOT NULL)
  - `i9_upload_audit_id` TEXT (migration 0121; application-level link to the associated audit event)

**Code Usage**
  - `/api/internal/schema-readiness` `src/routes/api/internal/schema-readiness/+server.ts` [reference]
  - `scripts/cloudflare-readiness-check.mjs` [reference]
  - `src/lib/server/admin.ts` [insert]

### employee_compliance_requirements

**Columns**
  - `id` TEXT (PK)
  - `business_id` TEXT (NOT NULL)
  - `requirement_key` TEXT (NOT NULL)
  - `title` TEXT (NOT NULL)
  - `category` TEXT (NOT NULL, DEFAULT 'general')
  - `applies_to_type` TEXT (NOT NULL, DEFAULT 'employee')
  - `is_required` INTEGER (NOT NULL, DEFAULT 1)
  - `requires_document` INTEGER (NOT NULL, DEFAULT 0)
  - `requires_signature` INTEGER (NOT NULL, DEFAULT 0)
  - `default_due_days` INTEGER
  - `renewal_interval_days` INTEGER
  - `retention_years` INTEGER
  - `is_active` INTEGER (NOT NULL, DEFAULT 1)
  - `created_at` INTEGER (NOT NULL)
  - `updated_at` INTEGER (NOT NULL)
  - `updated_by` TEXT

**Code Usage**
  - `/api/internal/schema-readiness` `src/routes/api/internal/schema-readiness/+server.ts` [reference]
  - `src/lib/server/admin.ts` [insert, select]

### employee_document_access_audit

**Columns**
  - `id` TEXT (PK)
  - `business_id` TEXT (NOT NULL)
  - `user_id` TEXT (NOT NULL)
  - `document_id` TEXT
  - `actor_user_id` TEXT
  - `action` TEXT (NOT NULL)
  - `ip_hash` TEXT
  - `user_agent_hash` TEXT
  - `metadata_json` TEXT (NOT NULL, DEFAULT '{}')
  - `created_at` INTEGER (NOT NULL)

**Code Usage**
  - `/api/internal/schema-readiness` `src/routes/api/internal/schema-readiness/+server.ts` [reference]
  - `src/lib/server/admin.ts` [select]

### employee_employment_records

**Columns**
  - `business_id` TEXT (NOT NULL)
  - `user_id` TEXT (NOT NULL)
  - `employment_status` TEXT (NOT NULL, DEFAULT 'onboarding')
  - `employment_type` TEXT (NOT NULL, DEFAULT 'employee')
  - `job_title` TEXT (NOT NULL, DEFAULT '')
  - `department` TEXT (NOT NULL, DEFAULT '')
  - `primary_schedule_department` TEXT (NOT NULL, DEFAULT '')
  - `hire_date` TEXT (NOT NULL, DEFAULT '')
  - `start_date` TEXT (NOT NULL, DEFAULT '')
  - `termination_date` TEXT (NOT NULL, DEFAULT '')
  - `pay_type` TEXT (NOT NULL, DEFAULT '')
  - `manager_user_id` TEXT
  - `onboarding_package_id` TEXT
  - `created_at` INTEGER (NOT NULL)
  - `updated_at` INTEGER (NOT NULL)
  - `updated_by` TEXT

**Code Usage**
  - `/api/internal/schema-readiness` `src/routes/api/internal/schema-readiness/+server.ts` [reference]
  - `/register` `src/routes/register/+page.server.ts` [insert]
  - `scripts/hr-onboarding-check.mjs` [insert]
  - `src/lib/server/admin.ts` [insert, select, update]

### employee_i9_document_copies

**Columns**
  - `id` TEXT (PK)
  - `business_id` TEXT (NOT NULL)
  - `user_id` TEXT (NOT NULL)
  - `verification_id` TEXT (NOT NULL)
  - `file_url` TEXT (NOT NULL)
  - `file_name` TEXT (NOT NULL)
  - `uploaded_at` INTEGER (NOT NULL)
  - `uploaded_by` TEXT

**Code Usage**
  - `/admin/users/[id]` `src/routes/admin/users/[id]/+page.server.ts` [insert, select]
  - `/api/documents/media/*key` `src/routes/api/documents/media/[...key]/+server.ts` [select]
  - `/api/internal/schema-readiness` `src/routes/api/internal/schema-readiness/+server.ts` [reference]
  - `src/lib/server/admin.ts` [ddl, insert, select]
  - `src/lib/server/tenant.ts` [reference]

### employee_i9_verifications

**Columns**
  - `id` TEXT (PK)
  - `business_id` TEXT (NOT NULL)
  - `user_id` TEXT (NOT NULL)
  - `package_id` TEXT (NOT NULL)
  - `status` TEXT (NOT NULL, DEFAULT 'pending')
  - `examination_method` TEXT (NOT NULL, DEFAULT 'physical')
  - `document_selection` TEXT (NOT NULL, DEFAULT '')
  - `photo_matching_document_present` INTEGER (NOT NULL, DEFAULT 0)
  - `employee_first_day` TEXT (NOT NULL, DEFAULT '')
  - `examined_at` TEXT (NOT NULL, DEFAULT '')
  - `verifier_user_id` TEXT
  - `verifier_name` TEXT (NOT NULL, DEFAULT '')
  - `verifier_title` TEXT (NOT NULL, DEFAULT '')
  - `attested_at` INTEGER
  - `completed_i9_file_url` TEXT (NOT NULL, DEFAULT '')
  - `completed_i9_file_name` TEXT (NOT NULL, DEFAULT '')
  - `created_at` INTEGER (NOT NULL)
  - `updated_at` INTEGER (NOT NULL)

**Code Usage**
  - `/admin/users/[id]` `src/routes/admin/users/[id]/+page.server.ts` [insert, select, update]
  - `/api/documents/media/*key` `src/routes/api/documents/media/[...key]/+server.ts` [select]
  - `/api/internal/schema-readiness` `src/routes/api/internal/schema-readiness/+server.ts` [reference]
  - `src/lib/server/admin.ts` [ddl, insert, select, update]
  - `src/lib/server/tenant.ts` [reference]

### employee_onboarding_invite_requirements

**Columns**
  - `business_id` TEXT (NOT NULL)
  - `invite_id` TEXT (NOT NULL)
  - `requirement_id` TEXT (NOT NULL)
  - `created_at` INTEGER (NOT NULL)

**Code Usage**
  - `/api/internal/schema-readiness` `src/routes/api/internal/schema-readiness/+server.ts` [reference]
  - `src/lib/server/admin.ts` [insert]

### employee_onboarding_items

**Columns**
  - `id` TEXT (PK)
  - `package_id` TEXT (NOT NULL)
  - `business_id` TEXT (NOT NULL, DEFAULT '')
  - `user_id` TEXT (NOT NULL)
  - `item_type` TEXT (NOT NULL, DEFAULT 'acknowledgement')
  - `title` TEXT (NOT NULL)
  - `description` TEXT (NOT NULL, DEFAULT '')
  - `status` TEXT (NOT NULL, DEFAULT 'pending')
  - `file_url` TEXT (NOT NULL, DEFAULT '')
  - `file_name` TEXT (NOT NULL, DEFAULT '')
  - `signed_name` TEXT (NOT NULL, DEFAULT '')
  - `manager_note` TEXT (NOT NULL, DEFAULT '')
  - `sort_order` INTEGER (NOT NULL, DEFAULT 0)
  - `created_at` INTEGER (NOT NULL)
  - `submitted_at` INTEGER
  - `reviewed_at` INTEGER
  - `reviewed_by` TEXT
  - `source_file_url` TEXT (NOT NULL, DEFAULT '')
  - `source_file_name` TEXT (NOT NULL, DEFAULT '')
  - `form_key` TEXT (NOT NULL, DEFAULT '')
  - `form_payload` TEXT (NOT NULL, DEFAULT '')

**Code Usage**
  - `/api/documents/media/*key` `src/routes/api/documents/media/[...key]/+server.ts` [select]
  - `/api/internal/schema-readiness` `src/routes/api/internal/schema-readiness/+server.ts` [reference]
  - `/onboarding` `src/routes/onboarding/+page.server.ts` [select, update]
  - `scripts/ensure-tenant-columns.mjs` [reference]
  - `scripts/hr-onboarding-check.mjs` [reference]
  - `src/lib/server/admin.ts` [ddl, insert, select, update]
  - `src/lib/server/reports.ts` [select]
  - `src/lib/server/tenant.ts` [reference]

### employee_onboarding_packages

**Columns**
  - `id` TEXT (PK)
  - `business_id` TEXT (NOT NULL, DEFAULT '')
  - `user_id` TEXT (NOT NULL)
  - `status` TEXT (NOT NULL, DEFAULT 'sent')
  - `payroll_classification` TEXT (NOT NULL, DEFAULT 'employee')
  - `sent_at` INTEGER (NOT NULL)
  - `completed_at` INTEGER
  - `approved_at` INTEGER
  - `approved_by` TEXT
  - `created_by` TEXT
  - `updated_at` INTEGER (NOT NULL)
  - `manager_note` TEXT (NOT NULL, DEFAULT '')
  - `submitted_at` INTEGER
  - `returned_at` INTEGER
  - `returned_by` TEXT
  - `locked_at` INTEGER
  - `version` INTEGER (NOT NULL, DEFAULT 1)
  - `supersedes_package_id` TEXT

**Code Usage**
  - `/api/internal/schema-readiness` `src/routes/api/internal/schema-readiness/+server.ts` [reference]
  - `/onboarding` `src/routes/onboarding/+page.server.ts` [select, update]
  - `scripts/ensure-tenant-columns.mjs` [reference]
  - `scripts/hr-onboarding-check.mjs` [reference]
  - `src/lib/server/admin.ts` [ddl, insert, select, update]
  - `src/lib/server/reports.ts` [select]
  - `src/lib/server/tenant.ts` [reference]

### employee_onboarding_sensitive_snapshots

**Columns**
  - `id` TEXT (PK)
  - `business_id` TEXT (NOT NULL)
  - `user_id` TEXT (NOT NULL)
  - `package_id` TEXT (NOT NULL)
  - `onboarding_item_id` TEXT (NOT NULL)
  - `source_vault_id` TEXT
  - `record_scope` TEXT (NOT NULL)
  - `record_type` TEXT (NOT NULL)
  - `encrypted_payload` TEXT (NOT NULL)
  - `payload_iv` TEXT (NOT NULL)
  - `payload_tag` TEXT (NOT NULL, DEFAULT '')
  - `key_version` TEXT (NOT NULL)
  - `encryption_algorithm` TEXT (NOT NULL)
  - `display_last_four` TEXT (NOT NULL, DEFAULT '')
  - `accepted_at` INTEGER (NOT NULL)
  - `accepted_by` TEXT
  - `locked_at` INTEGER (NOT NULL)

**Code Usage**
  - `/api/internal/schema-readiness` `src/routes/api/internal/schema-readiness/+server.ts` [reference]
  - `scripts/hr-onboarding-check.mjs` [reference]
  - `src/lib/server/admin.ts` [ddl, insert, select]
  - `src/lib/server/tenant.ts` [reference]

### employee_onboarding_revisions

**Columns**
  - `id` TEXT (PK)
  - `business_id` TEXT (NOT NULL)
  - `user_id` TEXT (NOT NULL)
  - `package_id` TEXT (NOT NULL)
  - `source_id` TEXT (NOT NULL)
  - `record_kind` TEXT (NOT NULL, item or i9)
  - `file_url` TEXT (NOT NULL, DEFAULT '')
  - `source_file_url` TEXT (NOT NULL, DEFAULT '')
  - `encrypted_payload` TEXT (NOT NULL)
  - `payload_iv` TEXT (NOT NULL)
  - `payload_tag` TEXT (NOT NULL, DEFAULT '')
  - `key_version` TEXT (NOT NULL)
  - `encryption_algorithm` TEXT (NOT NULL)
  - `corrected_at` INTEGER (NOT NULL)
  - `corrected_by` TEXT (NOT NULL)
  - `audit_id` TEXT (NOT NULL)

**Code Usage**
  - Migration `0119_employee_hr_correction_history.sql`; composite packet/tenant/person FK, source-identity guard, update prohibition and indexed file references.
  - `src/lib/server/hrRecordHistory.ts` [encrypted insert, bounded list, authorized-caller retrieval]
  - `src/lib/server/admin.ts` [atomic submitted-item and employer-verification correction snapshots, reference-safe cleanup]
  - `src/lib/server/hrPacketRecords.ts` [current-authority/audited read, packet consistency guard]
  - Indexes `idx_account_audit_logs_hr_employee` and `idx_sensitive_audit_hr_employee` support bounded per-person/packet activity retrieval; legacy reads without a packet ID are explicitly employee-scoped, never attributed to a guessed packet. No audit message bodies/IP hashes are exposed.
  - `/admin/users/[id]?section=documents` [read-only packets/corrections]
  - `/admin/users/[id]/packet.csv` [HR-only bounded record index, not original-form/signature certification]
  - `/api/documents/media/[...key]` [existing sensitive-data authorization for historical files]
  - `src/lib/server/tenant.ts`, `/api/internal/schema-readiness` [schema expectations]
  - No expiry, automatic deletion, paid-access bypass or general Reports payload extension.

### employee_onboarding_template_items

**Columns**
  - `id` TEXT (PK)
  - `business_id` TEXT (NOT NULL, DEFAULT '')
  - `item_type` TEXT (NOT NULL, DEFAULT 'acknowledgement')
  - `title` TEXT (NOT NULL)
  - `description` TEXT (NOT NULL, DEFAULT '')
  - `source_file_url` TEXT (NOT NULL, DEFAULT '')
  - `source_file_name` TEXT (NOT NULL, DEFAULT '')
  - `sort_order` INTEGER (NOT NULL, DEFAULT 0)
  - `is_active` INTEGER (NOT NULL, DEFAULT 1)
  - `created_at` INTEGER (NOT NULL)
  - `updated_at` INTEGER (NOT NULL)
  - `created_by` TEXT
  - `form_key` TEXT (NOT NULL, DEFAULT '')

**Code Usage**
  - `/api/documents/media/*key` `src/routes/api/documents/media/[...key]/+server.ts` [select]
  - `/api/internal/schema-readiness` `src/routes/api/internal/schema-readiness/+server.ts` [reference]
  - `scripts/ensure-tenant-columns.mjs` [reference]
  - `scripts/hr-onboarding-check.mjs` [reference]
  - `src/lib/server/admin.ts` [ddl, delete, insert, select, update]
  - `src/lib/server/tenant.ts` [reference]

### employee_pos_permissions

**Columns**
  - `business_id` TEXT (NOT NULL)
  - `user_id` TEXT (NOT NULL)
  - `pos_external_id` TEXT (NOT NULL, DEFAULT '')
  - `can_clock_in` INTEGER (NOT NULL, DEFAULT 1)
  - `can_use_pos` INTEGER (NOT NULL, DEFAULT 0)
  - `can_open_cash_drawer` INTEGER (NOT NULL, DEFAULT 0)
  - `can_refund` INTEGER (NOT NULL, DEFAULT 0)
  - `can_void` INTEGER (NOT NULL, DEFAULT 0)
  - `can_manager_override` INTEGER (NOT NULL, DEFAULT 0)
  - `updated_at` INTEGER (NOT NULL)
  - `updated_by` TEXT

**Code Usage**
  - `/api/internal/schema-readiness` `src/routes/api/internal/schema-readiness/+server.ts` [reference]
  - `src/lib/server/admin.ts` [insert, select]

### employee_profile_edit_requests

**Columns**
  - `id` TEXT (PK)
  - `business_id` TEXT (NOT NULL, DEFAULT '')
  - `user_id` TEXT (NOT NULL)
  - `requested_real_name` TEXT (NOT NULL, DEFAULT '')
  - `requested_birthday` TEXT (NOT NULL, DEFAULT '')
  - `status` TEXT (NOT NULL, DEFAULT 'pending')
  - `manager_note` TEXT (NOT NULL, DEFAULT '')
  - `requested_at` INTEGER (NOT NULL)
  - `resolved_at` INTEGER
  - `resolved_by` TEXT

**Code Usage**
  - `/settings` `src/routes/settings/+page.server.ts` [insert, update]
  - `scripts/ensure-tenant-columns.mjs` [reference]
  - `src/lib/server/admin.ts` [ddl, select]
  - `src/lib/server/tenant.ts` [reference]

### employee_profiles

**Columns**
  - `business_id` TEXT (NOT NULL, DEFAULT '')
  - `user_id` TEXT (NOT NULL)
  - `real_name` TEXT (NOT NULL, DEFAULT '')
  - `phone` TEXT (NOT NULL, DEFAULT '')
  - `birthday` TEXT (NOT NULL, DEFAULT '')
  - `address_line_1` TEXT (NOT NULL, DEFAULT '')
  - `address_line_2` TEXT (NOT NULL, DEFAULT '')
  - `city` TEXT (NOT NULL, DEFAULT '')
  - `state` TEXT (NOT NULL, DEFAULT '')
  - `postal_code` TEXT (NOT NULL, DEFAULT '')
  - `emergency_contact_name` TEXT (NOT NULL, DEFAULT '')
  - `emergency_contact_phone` TEXT (NOT NULL, DEFAULT '')
  - `emergency_contact_relationship` TEXT (NOT NULL, DEFAULT '')
  - `updated_at` INTEGER (NOT NULL)
  - `updated_by` TEXT

**Code Usage**
  - `/register` `src/routes/register/+page.server.ts` [insert]
  - `/settings` `src/routes/settings/+page.server.ts` [insert]
  - `scripts/ensure-tenant-columns.mjs` [reference]
  - `src/lib/server/admin.ts` [ddl, insert, select]
  - `src/lib/server/tenant.ts` [reference]

### employee_role_permissions

**Columns**
  - `business_id` TEXT (NOT NULL)
  - `user_id` TEXT (NOT NULL)
  - `permission_key` TEXT (NOT NULL)
  - `is_enabled` INTEGER (NOT NULL, DEFAULT 0)
  - `granted_by` TEXT
  - `updated_at` INTEGER (NOT NULL)

**Code Usage**
  - `/api/internal/schema-readiness` `src/routes/api/internal/schema-readiness/+server.ts` [reference]
  - `src/lib/server/admin.ts` [delete, insert, select]
  - `src/lib/server/business.ts` [select]
  - `src/lib/server/operationalEvents.ts` [select]
  - `src/lib/server/sensitive.ts` [select]

### employee_sensitive_record_audit

**Columns**
  - `id` TEXT (PK)
  - `business_id` TEXT (NOT NULL)
  - `user_id` TEXT (NOT NULL)
  - `vault_record_id` TEXT
  - `actor_user_id` TEXT
  - `action` TEXT (NOT NULL)
  - `ip_hash` TEXT
  - `user_agent_hash` TEXT
  - `metadata_json` TEXT (NOT NULL, DEFAULT '{}')
  - `created_at` INTEGER (NOT NULL)
  - `i9_evidence_json` TEXT (migration 0121; encrypted I-9 evidence where recorded)

**Code Usage**
  - `/api/internal/schema-readiness` `src/routes/api/internal/schema-readiness/+server.ts` [reference]
  - `scripts/hr-onboarding-check.mjs` [reference]
  - `src/lib/server/sensitive.ts` [insert]

### employee_sensitive_record_vault

**Columns**
  - `id` TEXT (PK)
  - `business_id` TEXT (NOT NULL)
  - `user_id` TEXT (NOT NULL)
  - `record_scope` TEXT (NOT NULL)
  - `record_type` TEXT (NOT NULL)
  - `status` TEXT (NOT NULL, DEFAULT 'empty')
  - `encrypted_payload` TEXT (NOT NULL, DEFAULT '')
  - `payload_iv` TEXT (NOT NULL, DEFAULT '')
  - `payload_tag` TEXT (NOT NULL, DEFAULT '')
  - `key_version` TEXT (NOT NULL, DEFAULT '')
  - `encryption_algorithm` TEXT (NOT NULL, DEFAULT '')
  - `provider_reference` TEXT (NOT NULL, DEFAULT '')
  - `display_last_four` TEXT (NOT NULL, DEFAULT '')
  - `expires_at` INTEGER
  - `retention_until` INTEGER
  - `locked_at` INTEGER
  - `created_at` INTEGER (NOT NULL)
  - `updated_at` INTEGER (NOT NULL)
  - `updated_by` TEXT

**Code Usage**
  - `/api/internal/schema-readiness` `src/routes/api/internal/schema-readiness/+server.ts` [reference]
  - `scripts/cloudflare-readiness-check.mjs` [reference]
  - `scripts/hr-onboarding-check.mjs` [reference]
  - `src/lib/server/admin.ts` [insert, select, update]

### employee_spotlight

**Columns**
  - `id` TEXT (PK)
  - `employee_name` TEXT (NOT NULL, DEFAULT '')
  - `shoutout` TEXT (NOT NULL, DEFAULT '')
  - `updated_by` TEXT
  - `updated_at` INTEGER (NOT NULL, DEFAULT 0)
  - `business_id` TEXT

**Code Usage**
  - `/admin/+page.svelte` `src/routes/admin/+page.svelte` [reference]
  - `/admin` `src/routes/admin/+page.server.ts` [reference]
  - `/app/+page.svelte` `src/routes/app/+page.svelte` [reference]
  - `/app` `src/routes/app/+page.server.ts` [reference]
  - `scripts/ensure-tenant-columns.mjs` [reference]
  - `src/lib/features/appFeatures.ts` [reference]
  - `src/lib/server/admin.ts` [insert]
  - `src/lib/server/employeeSpotlight.ts` [ddl, select]
  - `src/lib/server/tenant.ts` [reference]

### employee_verification_checks

**Columns**
  - `id` TEXT (PK)
  - `business_id` TEXT (NOT NULL)
  - `user_id` TEXT (NOT NULL)
  - `check_type` TEXT (NOT NULL)
  - `status` TEXT (NOT NULL, DEFAULT 'pending')
  - `provider_reference` TEXT (NOT NULL, DEFAULT '')
  - `result_summary` TEXT (NOT NULL, DEFAULT '')
  - `requested_at` INTEGER
  - `completed_at` INTEGER
  - `reviewed_at` INTEGER
  - `reviewed_by` TEXT
  - `created_at` INTEGER (NOT NULL)
  - `updated_at` INTEGER (NOT NULL)

**Code Usage**
  - `/api/internal/schema-readiness` `src/routes/api/internal/schema-readiness/+server.ts` [reference]
  - `src/lib/server/admin.ts` [insert, select, update]

### iot_device_inventory

**Columns**
  - `serial` TEXT (PK)
  - `device_type` TEXT (NOT NULL)
  - `hardware_model` TEXT
  - `firmware_version` TEXT
  - `key_hash` TEXT
  - `key_prefix` TEXT
  - `claim_status` TEXT (NOT NULL, DEFAULT 'available')
  - `claimed_business_id` TEXT
  - `claimed_iot_device_id` TEXT
  - `claimed_at` INTEGER
  - `created_at` INTEGER (NOT NULL)
  - `updated_at` INTEGER (NOT NULL)

**Code Usage**
  - `/api/internal/schema-readiness` `src/routes/api/internal/schema-readiness/+server.ts` [reference]
  - `scripts/iot-device-auth-check.mjs` [ddl]
  - `scripts/temperature-monitoring-check.mjs` [ddl]
  - `src/lib/server/temperatureDeviceProvisioning.ts` [ddl, select, update]

### iot_devices

**Columns**
  - `id` TEXT (PK)
  - `business_id` TEXT (NOT NULL)
  - `device_type` TEXT (NOT NULL)
  - `external_device_id` TEXT (NOT NULL)
  - `display_name` TEXT (NOT NULL)
  - `key_hash` TEXT (NOT NULL)
  - `key_prefix` TEXT (NOT NULL)
  - `is_active` INTEGER (NOT NULL, DEFAULT 1)
  - `last_seen_at` INTEGER
  - `revoked_at` INTEGER
  - `created_by` TEXT
  - `created_at` INTEGER (NOT NULL)
  - `updated_at` INTEGER (NOT NULL)

**Code Usage**
  - `scripts/iot-device-auth-check.mjs` [ddl]
  - `src/lib/server/iotIngest.ts` [ddl, insert, select, update]
  - `src/lib/server/temperatureDeviceProvisioning.ts` [insert, select, update]
  - `src/lib/server/tenant.ts` [reference]

### iot_ingest_guard

**Columns**
  - `guard_key` TEXT (PK)
  - `last_seen_at` INTEGER (NOT NULL)
  - `expires_at` INTEGER (NOT NULL)

**Code Usage**
  - `src/lib/server/iotIngest.ts` [ddl, delete, insert, select]

### item_attachments

**Columns**
  - `id` TEXT (PK)
  - `business_id` TEXT (NOT NULL)
  - `source_type` TEXT (NOT NULL)
  - `source_item_id` TEXT (NOT NULL)
  - `target_type` TEXT (NOT NULL)
  - `target_id` TEXT (NOT NULL)
  - `created_at` INTEGER (NOT NULL)
  - `created_by` TEXT

**Code Usage**
  - `src/lib/server/itemAttachments.ts` [ddl, delete, insert, select]
  - `src/lib/server/tenant.ts` [reference]

### legal_agreements

**Columns**
  - `id` TEXT (PK)
  - `business_id` TEXT (NOT NULL)
  - `user_id` TEXT (NOT NULL)
  - `agreement_key` TEXT (NOT NULL)
  - `agreement_version` TEXT (NOT NULL)
  - `accepted_at` INTEGER (NOT NULL)
  - `acceptance_source` TEXT (NOT NULL, DEFAULT 'register')
  - `ip_address` TEXT
  - `user_agent` TEXT
  - `created_at` INTEGER (NOT NULL)

**Code Usage**
  - `scripts/ensure-tenant-columns.mjs` [reference]
  - `src/lib/server/legal.ts` [ddl, insert]
  - `src/lib/server/tenant.ts` [reference]

### list_item_activity_events

**Columns**
  - `id` TEXT (PK)
  - `business_id` TEXT (NOT NULL)
  - `domain` TEXT (NOT NULL)
  - `section_id` TEXT (NOT NULL)
  - `item_id` TEXT (NOT NULL)
  - `item_name_snapshot` TEXT (NOT NULL)
  - `event_type` TEXT (NOT NULL)
  - `actor_user_id` TEXT
  - `occurred_at` INTEGER (NOT NULL)
  - `value_snapshot` TEXT

**Code Usage**
  - `scripts/scale-performance-check.mjs` [reference]
  - `src/lib/server/history.ts` [ddl, insert, select]
  - `src/lib/server/tenant.ts` [reference]

### list_items

**Columns**
  - `id` TEXT (PK)
  - `section_id` TEXT (NOT NULL)
  - `content` TEXT (NOT NULL)
  - `sort_order` INTEGER (NOT NULL, DEFAULT 0)
  - `is_checked` INTEGER (NOT NULL, DEFAULT 0)
  - `amount` REAL (NOT NULL, DEFAULT 0)
  - `par_count` REAL (NOT NULL, DEFAULT 0)
  - `created_at` INTEGER (NOT NULL)
  - `updated_at` INTEGER (NOT NULL)
  - `amount_text` TEXT (NOT NULL, DEFAULT '')
  - `details` TEXT (NOT NULL, DEFAULT '')
  - `business_id` TEXT

**Code Usage**
  - `scripts/ensure-tenant-columns.mjs` [reference]
  - `src/lib/server/admin.ts` [delete, insert, select, update]
  - `src/lib/server/history.ts` [select]
  - `src/lib/server/itemAttachments.ts` [reference]
  - `src/lib/server/preplist.ts` [insert, select, update]
  - `src/lib/server/tenant.ts` [reference]

- `completed_by` Added by migration 0116; immutable history attribution/current completion metadata.

- `completed_at` Added by migration 0116; immutable history attribution/current completion metadata.

### list_sections

**Columns**
  - `id` TEXT (PK)
  - `domain` TEXT (NOT NULL)
  - `slug` TEXT (NOT NULL)
  - `title` TEXT (NOT NULL)
  - `description` TEXT
  - `created_at` INTEGER (NOT NULL)
  - `updated_at` INTEGER (NOT NULL)
  - `business_id` TEXT

**Code Usage**
  - `/lists/inventory` `src/routes/lists/inventory/+page.server.ts` [select]
  - `/lists/orders` `src/routes/lists/orders/+page.server.ts` [select]
  - `/lists/preplists` `src/routes/lists/preplists/+page.server.ts` [select]
  - `scripts/ensure-tenant-columns.mjs` [reference]
  - `src/lib/server/admin.ts` [delete, insert, select, update]
  - `src/lib/server/history.ts` [select]
  - `src/lib/server/preplist.ts` [select]
  - `src/lib/server/tenant.ts` [reference]

### list_submission_batches

**Columns**
  - `id` TEXT (PK)
  - `business_id` TEXT (NOT NULL)
  - `domain` TEXT (NOT NULL)
  - `section_id` TEXT (NOT NULL)
  - `section_title_snapshot` TEXT (NOT NULL)
  - `submitted_by` TEXT
  - `submitted_at` INTEGER (NOT NULL)
  - `business_day` TEXT (NOT NULL)
  - `notes` TEXT

**Code Usage**
  - `src/lib/server/history.ts` [ddl, insert, select]
  - `src/lib/server/tenant.ts` [reference]

- `submitted_by_name_snapshot` Added by migration 0116; immutable history attribution/current completion metadata.

### list_submission_items

**Columns**
  - `id` TEXT (PK)
  - `batch_id` TEXT (NOT NULL)
  - `business_id` TEXT (NOT NULL)
  - `item_id` TEXT (NOT NULL)
  - `item_name_snapshot` TEXT (NOT NULL)
  - `details_snapshot` TEXT
  - `submitted_value` TEXT (NOT NULL, DEFAULT '')
  - `par_count_snapshot` REAL (NOT NULL, DEFAULT 0)
  - `is_checked_snapshot` INTEGER (NOT NULL, DEFAULT 0)

**Code Usage**
  - `src/lib/server/history.ts` [ddl, insert, select]
  - `src/lib/server/tenant.ts` [reference]

- `completed_by_name_snapshot` Added by migration 0116; immutable history attribution/current completion metadata.

- `completed_at` Added by migration 0116; immutable history attribution/current completion metadata.

### operational_event_delivery_attempts

**Columns**
  - `id` TEXT (PK)
  - `event_id` TEXT (NOT NULL)
  - `business_id` TEXT (NOT NULL)
  - `channel` TEXT (NOT NULL)
  - `status` TEXT (NOT NULL)
  - `provider_message_id` TEXT
  - `error_message` TEXT
  - `attempted_at` INTEGER (NOT NULL)

**Code Usage**
  - `/api/internal/schema-readiness` `src/routes/api/internal/schema-readiness/+server.ts` [reference]
  - `scripts/operational-events-check.mjs` [ddl]
  - `src/lib/server/operationalEvents.ts` [ddl, insert]
  - `src/lib/server/tenant.ts` [reference]

### operational_events

**Columns**
  - `id` TEXT (PK)
  - `business_id` TEXT (NOT NULL)
  - `event_type` TEXT (NOT NULL)
  - `category` TEXT (NOT NULL)
  - `severity` TEXT (NOT NULL, DEFAULT 'info')
  - `actor_user_id` TEXT
  - `target_user_id` TEXT
  - `subject_type` TEXT (NOT NULL, DEFAULT '')
  - `subject_id` TEXT (NOT NULL, DEFAULT '')
  - `title` TEXT (NOT NULL, DEFAULT '')
  - `body` TEXT (NOT NULL, DEFAULT '')
  - `payload_json` TEXT (NOT NULL, DEFAULT '{}')
  - `metadata_json` TEXT (NOT NULL, DEFAULT '{}')
  - `dedupe_key` TEXT
  - `delivery_status` TEXT (NOT NULL, DEFAULT 'pending')
  - `delivery_attempts` INTEGER (NOT NULL, DEFAULT 0)
  - `next_attempt_at` INTEGER
  - `last_attempt_at` INTEGER
  - `delivered_at` INTEGER
  - `failed_at` INTEGER
  - `expires_at` INTEGER
  - `created_at` INTEGER (NOT NULL)
  - `updated_at` INTEGER (NOT NULL)

**Code Usage**
  - `/api/internal/schema-readiness` `src/routes/api/internal/schema-readiness/+server.ts` [reference]
  - `scripts/operational-events-check.mjs` [ddl]
  - `src/lib/server/operationalEvents.ts` [ddl, delete, insert, select, update]
  - `src/lib/server/tenant.ts` [reference]

### password_resets

**Columns**
  - `id` TEXT (PK)
  - `user_id` TEXT (NOT NULL)
  - `email` TEXT (NOT NULL)
  - `token_hash` TEXT (NOT NULL)
  - `created_at` INTEGER (NOT NULL)
  - `expires_at` INTEGER (NOT NULL)
  - `used_at` INTEGER
  - `requested_ip` TEXT

**Code Usage**
  - `/api/internal/schema-readiness` `src/routes/api/internal/schema-readiness/+server.ts` [reference]
  - `/reset-password/:token` `src/routes/reset-password/[token]/+page.server.ts` [update]
  - `src/lib/server/passwordReset.ts` [ddl, delete, insert, select, update]

### push_notification_devices

**Columns**
  - `id` TEXT (PK)
  - `business_id` TEXT (NOT NULL)
  - `user_id` TEXT (NOT NULL)
  - `platform` TEXT (NOT NULL, DEFAULT 'unknown')
  - `device_token` TEXT (NOT NULL)
  - `token_hash` TEXT (NOT NULL)
  - `device_id` TEXT
  - `user_agent` TEXT (NOT NULL, DEFAULT '')
  - `app_version` TEXT (NOT NULL, DEFAULT '')
  - `is_active` INTEGER (NOT NULL, DEFAULT 1)
  - `created_at` INTEGER (NOT NULL)
  - `updated_at` INTEGER (NOT NULL)
  - `last_seen_at` INTEGER
  - `revoked_at` INTEGER

**Code Usage**
  - `/api/internal/schema-readiness` `src/routes/api/internal/schema-readiness/+server.ts` [reference]
  - `scripts/native-push-check.mjs` [ddl]
  - `src/lib/server/pushNotifications.ts` [ddl, insert, select, update]
  - `src/lib/server/tenant.ts` [reference]

### recipes

**Columns**
  - `id` INTEGER (PK)
  - `title` TEXT (NOT NULL)
  - `category` TEXT (NOT NULL)
  - `ingredients` TEXT (NOT NULL)
  - `instructions` TEXT (NOT NULL)
  - `created_at` TEXT (NOT NULL, DEFAULT (datetime('now')))
  - `business_id` TEXT

**Code Usage**
  - `/+layout.svelte` `src/routes/+layout.svelte` [reference]
  - `/+page.svelte` `src/routes/+page.svelte` [reference]
  - `/admin/+page.svelte` `src/routes/admin/+page.svelte` [reference]
  - `/admin/creator/+page.svelte` `src/routes/admin/creator/+page.svelte` [reference]
  - `/admin/creator` `src/routes/admin/creator/+page.server.ts` [reference]
  - `/features/+page.svelte` `src/routes/features/+page.svelte` [reference]
  - `/how-it-works/+page.svelte` `src/routes/how-it-works/+page.svelte` [reference]
  - `/pricing/+page.svelte` `src/routes/pricing/+page.svelte` [reference]
  - `/recipes/+page.svelte` `src/routes/recipes/+page.svelte` [reference]
  - `/recipes/:category/+page.svelte` `src/routes/recipes/[category]/+page.svelte` [reference]
  - `/recipes/:category` `src/routes/recipes/[category]/+page.server.ts` [select]
  - `/recipes` `src/routes/recipes/+page.server.ts` [select]
  - `/register/+page.svelte` `src/routes/register/+page.svelte` [reference]
  - `scripts/admin-consolidation-check.mjs` [reference]
  - `scripts/core-feature-actions-check.mjs` [reference]
  - `scripts/ensure-tenant-columns.mjs` [reference]
  - `scripts/local-smoke-check.mjs` [reference]
  - `scripts/prod-smoke-check.mjs` [reference]
  - `src/lib/assets/navigation.ts` [reference]
  - `src/lib/auth/roles.ts` [reference]
  - `src/lib/auth/routeCapabilities.ts` [reference]
  - `src/lib/components/ui/Layout.svelte` [reference]
  - `src/lib/features/appFeatures.ts` [reference]
  - `src/lib/server/admin.ts` [delete, insert, select, update]
  - `src/lib/server/email.ts` [reference]
  - `src/lib/server/itemAttachments.ts` [select]
  - `src/lib/server/tenant.ts` [reference]

### schedule_departments

**Columns**
  - `id` TEXT (PK)
  - `name` TEXT (NOT NULL)
  - `sort_order` INTEGER (NOT NULL, DEFAULT 0)
  - `is_active` INTEGER (NOT NULL, DEFAULT 1)
  - `created_at` INTEGER (NOT NULL)
  - `updated_at` INTEGER (NOT NULL)
  - `business_id` TEXT (NOT NULL, DEFAULT '')

**Code Usage**
  - `/admin/onboarding/+page.svelte` `src/routes/admin/onboarding/+page.svelte` [reference]
  - `scripts/ensure-tenant-columns.mjs` [reference]
  - `src/lib/server/admin.ts` [reference]
  - `src/lib/server/schedules.ts` [ddl, insert, select, update]
  - `src/lib/server/tenant.ts` [reference]

### schedule_draft_open_shifts

**Columns**
  - `id` TEXT (PK)
  - `week_id` TEXT (NOT NULL)
  - `shift_date` TEXT (NOT NULL)
  - `department` TEXT (NOT NULL)
  - `role` TEXT (NOT NULL)
  - `detail` TEXT (NOT NULL, DEFAULT '')
  - `start_time` TEXT (NOT NULL)
  - `end_label` TEXT (NOT NULL, DEFAULT '')
  - `break_minutes` INTEGER (NOT NULL, DEFAULT 0)
  - `notes` TEXT (NOT NULL, DEFAULT '')
  - `sort_order` INTEGER (NOT NULL, DEFAULT 0)
  - `created_at` INTEGER (NOT NULL)
  - `updated_at` INTEGER (NOT NULL)
  - `business_id` TEXT (NOT NULL)

**Code Usage**
  - `scripts/ensure-tenant-columns.mjs` [reference]
  - `src/lib/server/schedules.ts` [ddl, delete, insert, select]
  - `src/lib/server/tenant.ts` [reference]

### schedule_draft_shifts

**Columns**
  - `id` TEXT (PK)
  - `week_id` TEXT (NOT NULL)
  - `shift_date` TEXT (NOT NULL)
  - `user_id` TEXT (NOT NULL)
  - `department` TEXT (NOT NULL)
  - `role` TEXT (NOT NULL)
  - `detail` TEXT (NOT NULL, DEFAULT '')
  - `start_time` TEXT (NOT NULL)
  - `end_label` TEXT (NOT NULL, DEFAULT '')
  - `break_minutes` INTEGER (NOT NULL, DEFAULT 0)
  - `notes` TEXT (NOT NULL, DEFAULT '')
  - `sort_order` INTEGER (NOT NULL, DEFAULT 0)
  - `created_at` INTEGER (NOT NULL)
  - `updated_at` INTEGER (NOT NULL)
  - `business_id` TEXT (NOT NULL)

**Code Usage**
  - `scripts/ensure-tenant-columns.mjs` [reference]
  - `src/lib/server/schedules.ts` [ddl, delete, insert, select]
  - `src/lib/server/tenant.ts` [reference]

### schedule_draft_week_team

**Columns**
  - `week_id` TEXT (NOT NULL)
  - `user_id` TEXT (NOT NULL)
  - `sort_order` INTEGER (NOT NULL, DEFAULT 0)
  - `created_at` INTEGER (NOT NULL)
  - `updated_at` INTEGER (NOT NULL)
  - `business_id` TEXT (NOT NULL)

**Code Usage**
  - `scripts/ensure-tenant-columns.mjs` [reference]
  - `src/lib/server/schedules.ts` [ddl, delete, insert, select]
  - `src/lib/server/tenant.ts` [reference]

### schedule_labor_targets

**Columns**
  - `business_id` TEXT (NOT NULL)
  - `day_date` TEXT (NOT NULL)
  - `week_start` TEXT (NOT NULL)
  - `projected_sales` REAL (NOT NULL, DEFAULT 0)
  - `target_labor_percent` REAL (NOT NULL, DEFAULT 0)
  - `average_hourly_rate` REAL (NOT NULL, DEFAULT 0)
  - `updated_at` INTEGER (NOT NULL)
  - `updated_by` TEXT

**Code Usage**
  - `scripts/ensure-tenant-columns.mjs` [reference]
  - `src/lib/server/schedules.ts` [ddl, insert, select]
  - `src/lib/server/tenant.ts` [reference]

### schedule_open_shift_requests

**Columns**
  - `id` TEXT (PK)
  - `open_shift_id` TEXT (NOT NULL)
  - `requested_by_user_id` TEXT (NOT NULL)
  - `status` TEXT (NOT NULL, DEFAULT 'pending')
  - `manager_note` TEXT (NOT NULL, DEFAULT '')
  - `created_at` INTEGER (NOT NULL)
  - `updated_at` INTEGER (NOT NULL)
  - `resolved_at` INTEGER
  - `resolved_by_user_id` TEXT
  - `business_id` TEXT (NOT NULL, DEFAULT '')

**Code Usage**
  - `scripts/ensure-tenant-columns.mjs` [reference]
  - `src/lib/server/reports.ts` [select]
  - `src/lib/server/schedules.ts` [ddl, delete, insert, select, update]
  - `src/lib/server/tenant.ts` [reference]

### schedule_open_shifts

**Columns**
  - `id` TEXT (PK)
  - `week_id` TEXT (NOT NULL)
  - `shift_date` TEXT (NOT NULL)
  - `department` TEXT (NOT NULL)
  - `role` TEXT (NOT NULL)
  - `detail` TEXT (NOT NULL, DEFAULT '')
  - `start_time` TEXT (NOT NULL)
  - `end_label` TEXT (NOT NULL, DEFAULT '')
  - `break_minutes` INTEGER (NOT NULL, DEFAULT 0)
  - `notes` TEXT (NOT NULL, DEFAULT '')
  - `sort_order` INTEGER (NOT NULL, DEFAULT 0)
  - `created_at` INTEGER (NOT NULL)
  - `updated_at` INTEGER (NOT NULL)
  - `business_id` TEXT (NOT NULL, DEFAULT '')

**Code Usage**
  - `scripts/ensure-tenant-columns.mjs` [reference]
  - `src/lib/server/reports.ts` [select]
  - `src/lib/server/schedules.ts` [ddl, delete, insert, select]
  - `src/lib/server/tenant.ts` [reference]

### schedule_preferences

**Columns**
  - `id` TEXT (PK)
  - `autofill_new_weeks` INTEGER (NOT NULL, DEFAULT 0)
  - `updated_at` INTEGER (NOT NULL)
  - `updated_by` TEXT
  - `business_id` TEXT

**Code Usage**
  - `scripts/ensure-tenant-columns.mjs` [reference]
  - `src/lib/server/schedules.ts` [ddl, insert, select]
  - `src/lib/server/tenant.ts` [reference]

### schedule_publish_history

**Columns**
  - `id` TEXT (PK)
  - `business_id` TEXT (NOT NULL)
  - `schedule_week_id` TEXT (NOT NULL)
  - `week_start` TEXT (NOT NULL)
  - `published_by` TEXT
  - `published_at` INTEGER (NOT NULL)
  - `version_number` INTEGER (NOT NULL)
  - `notes` TEXT

**Code Usage**
  - `src/lib/server/history.ts` [ddl, insert, select]
  - `src/lib/server/tenant.ts` [reference]

### schedule_role_definitions

**Columns**
  - `id` TEXT (PK)
  - `department` TEXT (NOT NULL)
  - `role_name` TEXT (NOT NULL)
  - `sort_order` INTEGER (NOT NULL, DEFAULT 0)
  - `is_active` INTEGER (NOT NULL, DEFAULT 1)
  - `created_at` INTEGER (NOT NULL)
  - `updated_at` INTEGER (NOT NULL)
  - `business_id` TEXT (NOT NULL, DEFAULT '')

**Code Usage**
  - `scripts/ensure-tenant-columns.mjs` [reference]
  - `src/lib/server/schedules.ts` [ddl, delete, insert, select]
  - `src/lib/server/tenant.ts` [reference]

### schedule_shift_history

**Columns**
  - `id` TEXT (PK)
  - `publish_history_id` TEXT (NOT NULL)
  - `business_id` TEXT (NOT NULL)
  - `shift_id_snapshot` TEXT (NOT NULL)
  - `shift_date` TEXT (NOT NULL)
  - `user_id` TEXT
  - `employee_name_snapshot` TEXT (NOT NULL)
  - `department` TEXT (NOT NULL)
  - `role_name` TEXT (NOT NULL)
  - `detail` TEXT
  - `start_time` TEXT (NOT NULL)
  - `end_label` TEXT
  - `break_minutes` INTEGER (NOT NULL, DEFAULT 0)
  - `notes` TEXT
  - `sort_order` INTEGER (NOT NULL, DEFAULT 0)

**Code Usage**
  - `src/lib/server/history.ts` [ddl, insert, select]
  - `src/lib/server/tenant.ts` [reference]

### schedule_shift_offers

**Columns**
  - `id` TEXT (PK)
  - `shift_id` TEXT (NOT NULL)
  - `offered_by_user_id` TEXT (NOT NULL)
  - `target_user_id` TEXT
  - `requested_by_user_id` TEXT
  - `manager_note` TEXT (NOT NULL, DEFAULT '')
  - `created_at` INTEGER (NOT NULL)
  - `updated_at` INTEGER (NOT NULL)
  - `business_id` TEXT

**Code Usage**
  - `scripts/ensure-tenant-columns.mjs` [reference]
  - `src/lib/server/reports.ts` [select]
  - `src/lib/server/schedules.ts` [ddl, delete, insert, select, update]
  - `src/lib/server/tenant.ts` [reference]

### schedule_shifts

**Columns**
  - `id` TEXT (PK)
  - `week_id` TEXT (NOT NULL)
  - `shift_date` TEXT (NOT NULL)
  - `user_id` TEXT (NOT NULL)
  - `department` TEXT (NOT NULL)
  - `role` TEXT (NOT NULL)
  - `detail` TEXT (NOT NULL, DEFAULT '')
  - `start_time` TEXT (NOT NULL)
  - `end_label` TEXT (NOT NULL, DEFAULT '')
  - `notes` TEXT (NOT NULL, DEFAULT '')
  - `sort_order` INTEGER (NOT NULL, DEFAULT 0)
  - `created_at` INTEGER (NOT NULL)
  - `updated_at` INTEGER (NOT NULL)
  - `break_minutes` INTEGER (NOT NULL, DEFAULT 0)
  - `business_id` TEXT

**Code Usage**
  - `/admin` `src/routes/admin/+page.server.ts` [select]
  - `scripts/ensure-tenant-columns.mjs` [reference]
  - `src/lib/server/history.ts` [select]
  - `src/lib/server/reports.ts` [select]
  - `src/lib/server/schedules.ts` [ddl, delete, insert, select, update]
  - `src/lib/server/tenant.ts` [reference]

### schedule_template_shifts

**Columns**
  - `id` TEXT (PK)
  - `template_id` TEXT (NOT NULL)
  - `weekday` INTEGER (NOT NULL)
  - `user_id` TEXT
  - `is_open` INTEGER (NOT NULL, DEFAULT 0)
  - `department` TEXT (NOT NULL)
  - `role` TEXT (NOT NULL)
  - `detail` TEXT (NOT NULL, DEFAULT '')
  - `start_time` TEXT (NOT NULL)
  - `end_label` TEXT (NOT NULL, DEFAULT '')
  - `break_minutes` INTEGER (NOT NULL, DEFAULT 0)
  - `notes` TEXT (NOT NULL, DEFAULT '')
  - `sort_order` INTEGER (NOT NULL, DEFAULT 0)
  - `business_id` TEXT (NOT NULL, DEFAULT '')

**Code Usage**
  - `scripts/ensure-tenant-columns.mjs` [reference]
  - `src/lib/server/schedules.ts` [ddl, delete, insert, select]
  - `src/lib/server/tenant.ts` [reference]

### schedule_templates

**Columns**
  - `id` TEXT (PK)
  - `name` TEXT (NOT NULL)
  - `department` TEXT (NOT NULL, DEFAULT '')
  - `labor_target_percent` REAL (NOT NULL, DEFAULT 0)
  - `projected_sales` REAL (NOT NULL, DEFAULT 0)
  - `average_hourly_rate` REAL (NOT NULL, DEFAULT 0)
  - `created_at` INTEGER (NOT NULL)
  - `updated_at` INTEGER (NOT NULL)
  - `created_by` TEXT
  - `business_id` TEXT (NOT NULL, DEFAULT '')

**Code Usage**
  - `scripts/ensure-tenant-columns.mjs` [reference]
  - `src/lib/server/schedules.ts` [ddl, insert, select, update]
  - `src/lib/server/tenant.ts` [reference]

### schedule_week_team

**Columns**
  - `week_id` TEXT (NOT NULL)
  - `user_id` TEXT (NOT NULL)
  - `sort_order` INTEGER (NOT NULL, DEFAULT 0)
  - `created_at` INTEGER (NOT NULL)
  - `updated_at` INTEGER (NOT NULL)
  - `business_id` TEXT

**Code Usage**
  - `scripts/ensure-tenant-columns.mjs` [reference]
  - `src/lib/server/schedules.ts` [ddl, delete, insert, select]
  - `src/lib/server/tenant.ts` [reference]

### schedule_weeks

**Columns**
  - `id` TEXT (PK)
  - `week_start` TEXT (NOT NULL)
  - `status` TEXT (NOT NULL, DEFAULT 'draft')
  - `published_at` INTEGER
  - `updated_at` INTEGER (NOT NULL)
  - `updated_by` TEXT
  - `business_id` TEXT (NOT NULL, DEFAULT '')
  - `draft_initialized` INTEGER (NOT NULL, DEFAULT 0)
  - `draft_version` INTEGER (NOT NULL, DEFAULT 0)
  - `published_version` INTEGER (NOT NULL, DEFAULT 0)
  - `has_unpublished_changes` INTEGER (NOT NULL, DEFAULT 0)
  - `draft_updated_at` INTEGER
  - `draft_updated_by` TEXT
  - `draft_write_token` TEXT

**Code Usage**
  - `scripts/ensure-tenant-columns.mjs` [reference]
  - `src/lib/server/schedules.ts` [ddl, insert, select, update]
  - `src/lib/server/tenant.ts` [reference]

### security_rate_limits

**Columns**
  - `key_hash` TEXT (PK)
  - `action` TEXT (NOT NULL)
  - `window_start` INTEGER (NOT NULL)
  - `count` INTEGER (NOT NULL)
  - `blocked_until` INTEGER
  - `last_seen_at` INTEGER (NOT NULL)

**Code Usage**
  - `/api/internal/schema-readiness` `src/routes/api/internal/schema-readiness/+server.ts` [reference]
  - `scripts/auth-abuse-check.mjs` [reference]
  - `src/lib/server/security.ts` [ddl, delete, insert, select, update]

### sensor_nodes

**Columns**
  - `sensor_id` INTEGER (PK)
  - `name` TEXT (NOT NULL)
  - `updated_at` INTEGER (NOT NULL)
  - `business_id` TEXT

**Code Usage**
  - Legacy label table retained for migration compatibility; current live views and reports use `temperature_sensor_nodes`.
  - `scripts/ensure-tenant-columns.mjs` [reference]
  - `src/lib/server/tenant.ts` [reference]

### sessions

**Columns**
  - `id` TEXT (PK)
  - `user_id` TEXT (NOT NULL)
  - `device_id` TEXT
  - `session_token_hash` TEXT (NOT NULL)
  - `created_at` INTEGER (NOT NULL)
  - `last_seen_at` INTEGER (NOT NULL)
  - `expires_at` INTEGER (NOT NULL)
  - `revoked_at` INTEGER
  - `ip_address` TEXT
  - `user_agent` TEXT

**Code Usage**
  - `/api/internal/schema-readiness` `src/routes/api/internal/schema-readiness/+server.ts` [reference]
  - `/login` `src/routes/login/+page.server.ts` [insert, update]
  - `/logout` `src/routes/logout/+page.server.ts` [update]
  - `/privacy/+page.svelte` `src/routes/privacy/+page.svelte` [reference]
  - `/register` `src/routes/register/+page.server.ts` [insert]
  - `/settings/+page.svelte` `src/routes/settings/+page.svelte` [reference]
  - `/settings` `src/routes/settings/+page.server.ts` [reference]
  - `scripts/auth-abuse-check.mjs` [update]
  - `scripts/malicious-user-hardening-check.mjs` [insert]
  - `src/hooks.server.ts` [select, update]
  - `src/lib/server/admin.ts` [reference]
  - `src/lib/server/security.ts` [select, update]

### store_billing_placeholders

**Columns**
  - `business_id` TEXT (PK)
  - `owner_user_id` TEXT (NOT NULL)
  - `preferred_store` TEXT (NOT NULL, DEFAULT 'both')
  - `plan_tier` TEXT (NOT NULL)
  - `addon_temp_monitoring` INTEGER (NOT NULL, DEFAULT 0)
  - `addon_camera_monitoring` INTEGER (NOT NULL, DEFAULT 0)
  - `status` TEXT (NOT NULL, DEFAULT 'pending_setup')
  - `created_at` INTEGER (NOT NULL)
  - `updated_at` INTEGER (NOT NULL)

**Code Usage**
  - `scripts/ensure-tenant-columns.mjs` [reference]
  - `src/lib/server/storeBilling.ts` [ddl, insert, select]
  - `src/lib/server/tenant.ts` [reference]
  - `src/lib/server/trial.ts` [select]

### store_products

**Columns**
  - `id` TEXT (PK)
  - `store` TEXT (NOT NULL)
  - `product_id` TEXT (NOT NULL)
  - `display_name` TEXT (NOT NULL)
  - `entitlement_key` TEXT (NOT NULL)
  - `plan_tier` TEXT
  - `billing_period` TEXT (NOT NULL, DEFAULT 'monthly')
  - `price_cents` INTEGER (NOT NULL)
  - `currency` TEXT (NOT NULL, DEFAULT 'USD')
  - `addon_temp_monitoring` INTEGER (NOT NULL, DEFAULT 0)
  - `addon_camera_monitoring` INTEGER (NOT NULL, DEFAULT 0)
  - `active` INTEGER (NOT NULL, DEFAULT 1)
  - `created_at` INTEGER (NOT NULL)
  - `updated_at` INTEGER (NOT NULL)

**Code Usage**
  - `/api/internal/schema-readiness` `src/routes/api/internal/schema-readiness/+server.ts` [reference]
  - `scripts/billing-lifecycle-check.mjs` [reference]
  - `scripts/cloudflare-readiness-check.mjs` [reference]
  - `src/lib/server/storeBilling.ts` [select]

### store_purchase_events

**Columns**
  - `id` TEXT (PK)
  - `business_id` TEXT (NOT NULL)
  - `user_id` TEXT (NOT NULL)
  - `store` TEXT (NOT NULL)
  - `product_id` TEXT (NOT NULL)
  - `purchase_token_hash` TEXT
  - `original_transaction_id` TEXT
  - `transaction_id` TEXT
  - `event_type` TEXT (NOT NULL)
  - `verification_status` TEXT (NOT NULL)
  - `raw_payload_json` TEXT
  - `created_at` INTEGER (NOT NULL)

**Code Usage**
  - `scripts/billing-lifecycle-check.mjs` [reference]
  - `src/lib/server/storeBilling.ts` [insert]
  - `src/lib/server/tenant.ts` [reference]

### store_webhook_events

**Columns**
  - `id` TEXT (PK)
  - `store` TEXT (NOT NULL)
  - `event_id` TEXT (NOT NULL)
  - `event_type` TEXT (NOT NULL)
  - `processed_status` TEXT (NOT NULL, DEFAULT 'pending')
  - `raw_payload_json` TEXT
  - `created_at` INTEGER (NOT NULL)
  - `processed_at` INTEGER

**Code Usage**
  - `/api/billing/app-store-notifications` `src/routes/api/billing/app-store-notifications/+server.ts` [insert, update]
  - `/api/billing/google-play-notifications` `src/routes/api/billing/google-play-notifications/+server.ts` [insert, update]
  - `/api/internal/schema-readiness` `src/routes/api/internal/schema-readiness/+server.ts` [reference]
  - `scripts/billing-lifecycle-check.mjs` [reference]

### temperature_alert_events

**Columns**
  - `id` TEXT (PK)
  - `business_id` TEXT (NOT NULL)
  - `sensor_id` INTEGER (NOT NULL)
  - `event_type` TEXT (NOT NULL)
  - `status` TEXT (NOT NULL, DEFAULT 'active')
  - `temperature` REAL
  - `threshold` REAL
  - `reading_ts` INTEGER
  - `first_seen_at` INTEGER (NOT NULL)
  - `last_seen_at` INTEGER (NOT NULL)
  - `recovered_at` INTEGER
  - `notification_ready_at` INTEGER
  - `dedupe_key` TEXT (NOT NULL)
  - `metadata_json` TEXT (NOT NULL, DEFAULT '{}')

**Code Usage**
  - `/api/internal/schema-readiness` `src/routes/api/internal/schema-readiness/+server.ts` [reference]
  - `scripts/temperature-monitoring-check.mjs` [ddl]
  - `src/lib/server/reports.ts` [select]
  - `src/lib/server/temperatureMonitoring.ts` [ddl, insert, select, update]
  - `src/lib/server/tenant.ts` [reference]

### temperature_sensor_nodes

**Columns**
  - `id` TEXT (PK)
  - `business_id` TEXT (NOT NULL)
  - `gateway_device_id` TEXT (NOT NULL)
  - `node_serial` TEXT (NOT NULL)
  - `sensor_id` INTEGER (NOT NULL)
  - `display_name` TEXT (NOT NULL)
  - `hardware_model` TEXT
  - `firmware_version` TEXT
  - `is_active` INTEGER (NOT NULL, DEFAULT 1)
  - `last_seen_at` INTEGER
  - `battery_mv` INTEGER
  - `humidity_pct` REAL
  - `rssi` INTEGER
  - `packet_sequence` INTEGER
  - `wake_nonce` TEXT
  - `lqi` INTEGER
  - `revoked_at` INTEGER
  - `created_by` TEXT
  - `created_at` INTEGER (NOT NULL)
  - `updated_at` INTEGER (NOT NULL)

**Code Usage**
  - `/api/internal/schema-readiness` `src/routes/api/internal/schema-readiness/+server.ts` [reference]
  - `scripts/iot-device-auth-check.mjs` [ddl]
  - `scripts/temperature-monitoring-check.mjs` [ddl]
  - `src/lib/server/temperatureDeviceProvisioning.ts` [ddl, insert, select, update]
  - `src/lib/server/tenant.ts` [reference]

### temperature_sensor_settings

**Columns**
  - `id` TEXT (PK)
  - `business_id` TEXT (NOT NULL)
  - `sensor_id` INTEGER (NOT NULL)
  - `high_threshold` REAL (NOT NULL, DEFAULT 42)
  - `low_threshold` REAL (NOT NULL, DEFAULT 32)
  - `stale_after_minutes` INTEGER (NOT NULL, DEFAULT 15)
  - `offline_after_minutes` INTEGER (NOT NULL, DEFAULT 45)
  - `alert_cooldown_minutes` INTEGER (NOT NULL, DEFAULT 60)
  - `is_alerting_enabled` INTEGER (NOT NULL, DEFAULT 1)
  - `created_at` INTEGER (NOT NULL)
  - `updated_at` INTEGER (NOT NULL)
  - `updated_by` TEXT

**Code Usage**
  - `/api/internal/schema-readiness` `src/routes/api/internal/schema-readiness/+server.ts` [reference]
  - `scripts/temperature-monitoring-check.mjs` [ddl]
  - `src/lib/server/temperatureMonitoring.ts` [ddl, insert, select]
  - `src/lib/server/tenant.ts` [reference]

### temps

**Columns**
  - `id` INTEGER (PK)
  - `sensor_id` INTEGER (NOT NULL)
  - `temperature` REAL (NOT NULL)
  - `humidity_pct` REAL
  - `packet_sequence` INTEGER
  - `wake_nonce` TEXT
  - `lqi` INTEGER
  - `ts` INTEGER (NOT NULL)
  - `business_id` TEXT

**Code Usage**
  - `/admin/+page.svelte` `src/routes/admin/+page.svelte` [reference]
  - `/admin` `src/routes/admin/+page.server.ts` [select]
  - `/api/temps` `src/routes/api/temps/+server.ts` [insert, select]
  - `/app/+page.svelte` `src/routes/app/+page.svelte` [reference]
  - `/app` `src/routes/app/+page.server.ts` [select]
  - `/temper/+page.svelte` `src/routes/temper/+page.svelte` [reference]
  - `scripts/auth-abuse-check.mjs` [reference]
  - `scripts/billing-lifecycle-check.mjs` [reference]
  - `scripts/ensure-tenant-columns.mjs` [reference]
  - `scripts/iot-device-auth-check.mjs` [reference]
  - `scripts/malicious-user-hardening-check.mjs` [reference]
  - `scripts/operational-events-check.mjs` [reference]
  - `scripts/scale-performance-check.mjs` [delete, select]
  - `scripts/temperature-monitoring-check.mjs` [reference]
  - `scripts/tenant-isolation-check.mjs` [reference]
  - `src/hooks.server.ts` [reference]
  - `src/lib/assets/navigation.ts` [reference]
  - `src/lib/features/appFeatures.ts` [reference]
  - `src/lib/server/reports.ts` [select]
  - `src/lib/server/retention.ts` [delete, select]
  - `src/lib/server/temperatureMonitoring.ts` [select]
  - `src/lib/server/tenant.ts` [reference]

### todo_assignments

**Columns**
  - `todo_id` TEXT (PK)
  - `user_id` TEXT (NOT NULL)
  - `assigned_at` INTEGER (NOT NULL)
  - `business_id` TEXT

**Code Usage**
  - `/app` `src/routes/app/+page.server.ts` [select]
  - `/todo` `src/routes/todo/+page.server.ts` [select]
  - `scripts/ensure-tenant-columns.mjs` [reference]
  - `src/lib/server/admin.ts` [delete, insert, select]
  - `src/lib/server/tenant.ts` [reference]

### todo_completion_log

**Columns**
  - `id` TEXT (PK)
  - `todo_id` TEXT (NOT NULL)
  - `title` TEXT (NOT NULL)
  - `completed_by` TEXT
  - `completed_at` INTEGER (NOT NULL)
  - `business_id` TEXT

**Code Usage**
  - `/todo/log` `src/routes/todo/log/+page.server.ts` [delete, select]
  - `/todo` `src/routes/todo/+page.server.ts` [insert]
  - `scripts/core-feature-actions-check.mjs` [reference]
  - `scripts/ensure-tenant-columns.mjs` [reference]
  - `src/lib/server/admin.ts` [delete, select]
  - `src/lib/server/tenant.ts` [reference]

### todos

**Columns**
  - `id` TEXT (PK)
  - `title` TEXT (NOT NULL)
  - `description` TEXT
  - `created_by` TEXT
  - `completed_by` TEXT
  - `completed_at` INTEGER
  - `created_at` INTEGER (NOT NULL)
  - `updated_at` INTEGER (NOT NULL)
  - `business_id` TEXT

**Code Usage**
  - `/admin/+page.svelte` `src/routes/admin/+page.svelte` [reference]
  - `/admin` `src/routes/admin/+page.server.ts` [select]
  - `/app/+page.svelte` `src/routes/app/+page.svelte` [reference]
  - `/app` `src/routes/app/+page.server.ts` [select]
  - `/todo` `src/routes/todo/+page.server.ts` [delete, select, update]
  - `scripts/ensure-tenant-columns.mjs` [reference]
  - `src/lib/server/admin.ts` [delete, insert, select]
  - `src/lib/server/tenant.ts` [reference]

### trial_denials

**Columns**
  - `id` TEXT (PK)
  - `email_normalized` TEXT
  - `business_name_normalized` TEXT
  - `client_fingerprint_hash` TEXT
  - `ip_hash` TEXT
  - `user_agent_hash` TEXT
  - `source` TEXT (NOT NULL)
  - `created_at` INTEGER (NOT NULL)
  - `last_seen_at` INTEGER (NOT NULL)
  - `notes` TEXT

**Code Usage**
  - `src/lib/server/trial.ts` [ddl, insert, select]

### trial_identity_claims

**Columns**
  - `identity_key` TEXT (PK)
  - `identity_type` TEXT (NOT NULL)
  - `identity_hash` TEXT (NOT NULL)
  - `business_id` TEXT
  - `user_id` TEXT
  - `source` TEXT (NOT NULL, DEFAULT 'trial_granted')
  - `status` TEXT (NOT NULL, DEFAULT 'active')
  - `first_seen_at` INTEGER (NOT NULL)
  - `last_seen_at` INTEGER (NOT NULL)

**Code Usage**
  - `/api/internal/schema-readiness` `src/routes/api/internal/schema-readiness/+server.ts` [reference]
  - `scripts/billing-lifecycle-check.mjs` [select]
  - `scripts/malicious-user-hardening-check.mjs` [reference]
  - `src/lib/server/trial.ts` [ddl, insert, select]

### user_invites

**Columns**
  - `id` TEXT (PK)
  - `email` TEXT (NOT NULL)
  - `email_normalized` TEXT (NOT NULL)
  - `invite_code` TEXT (NOT NULL)
  - `invited_by` TEXT
  - `created_at` INTEGER (NOT NULL)
  - `expires_at` INTEGER
  - `used_at` INTEGER
  - `used_by_user_id` TEXT
  - `revoked_at` INTEGER

**Code Usage**
  - `/register` `src/routes/register/+page.server.ts` [select, update]
  - `src/lib/server/admin.ts` [ddl]

### user_preferences

**Columns**
  - `user_id` TEXT (PK)
  - `email_updates` INTEGER (NOT NULL, DEFAULT 1)
  - `sms_updates` INTEGER (NOT NULL, DEFAULT 0)
  - `dark_mode` INTEGER (NOT NULL, DEFAULT 0)
  - `language` TEXT (NOT NULL, DEFAULT 'en')
  - `welcome_tour_completed_at` INTEGER
  - `welcome_tour_variant` TEXT
  - `user_home_tour_completed_at` INTEGER
  - `admin_tour_completed_at` INTEGER
  - `updated_at` INTEGER (NOT NULL)
  - `push_updates` INTEGER (NOT NULL, DEFAULT 0)

**Code Usage**
  - `/` `src/routes/+layout.server.ts` [select]
  - `/api/internal/schema-readiness` `src/routes/api/internal/schema-readiness/+server.ts` [reference]
  - `/register` `src/routes/register/+page.server.ts` [insert]
  - `/settings` `src/routes/settings/+page.server.ts` [insert, select]
  - `scripts/native-push-check.mjs` [ddl]
  - `src/lib/server/dbSchema.ts` [reference]
  - `src/lib/server/operationalEvents.ts` [select]
  - `src/lib/server/pushNotifications.ts` [insert]
  - `src/lib/server/userPreferences.ts` [ddl, insert, select]

### user_schedule_availability

**Columns**
  - `business_id` TEXT (NOT NULL, DEFAULT '')
  - `user_id` TEXT (NOT NULL)
  - `weekday` INTEGER (NOT NULL)
  - `is_available` INTEGER (NOT NULL, DEFAULT 0)
  - `start_time` TEXT (NOT NULL, DEFAULT '')
  - `end_time` TEXT (NOT NULL, DEFAULT '')
  - `updated_at` INTEGER (NOT NULL)

**Code Usage**
  - `scripts/ensure-tenant-columns.mjs` [reference]
  - `src/lib/server/schedules.ts` [ddl, delete, insert, select]
  - `src/lib/server/tenant.ts` [reference]

### user_schedule_availability_requests

**Columns**
  - `id` TEXT (PK)
  - `business_id` TEXT (NOT NULL)
  - `user_id` TEXT (NOT NULL)
  - `availability_json` TEXT (NOT NULL)
  - `status` TEXT (NOT NULL, DEFAULT 'pending')
  - `manager_note` TEXT (NOT NULL, DEFAULT '')
  - `created_at` INTEGER (NOT NULL)
  - `updated_at` INTEGER (NOT NULL)
  - `resolved_at` INTEGER
  - `resolved_by_user_id` TEXT

**Code Usage**
  - `/admin` `src/routes/admin/+page.server.ts` [select, update]
  - `/settings` `src/routes/settings/+page.server.ts` [select, update]
  - `src/lib/server/schedules.ts` [ddl, insert, select, update]
  - `src/lib/server/tenant.ts` [reference]

### user_schedule_departments

**Columns**
  - `business_id` TEXT (NOT NULL, DEFAULT '')
  - `user_id` TEXT (NOT NULL)
  - `department` TEXT (NOT NULL)
  - `updated_at` INTEGER (NOT NULL)

**Code Usage**
  - `/register` `src/routes/register/+page.server.ts` [insert]
  - `scripts/ensure-tenant-columns.mjs` [reference]
  - `scripts/operational-events-check.mjs` [reference]
  - `src/lib/server/admin.ts` [delete, insert, select]
  - `src/lib/server/operationalEvents.ts` [select]
  - `src/lib/server/schedules.ts` [ddl, delete, select]
  - `src/lib/server/tenant.ts` [reference]

### user_schedule_role_settings

**Columns**
  - `business_id` TEXT (PK, NOT NULL)
  - `user_id` TEXT (PK, NOT NULL)
  - `restrict_to_selected` INTEGER (NOT NULL, DEFAULT 0)
  - `updated_at` INTEGER (NOT NULL)
  - `updated_by` TEXT

**Code Usage**
  - `scripts/ensure-tenant-columns.mjs` [reference]
  - `src/lib/server/schedules.ts` [ddl, insert, select, update]
  - `src/lib/server/tenant.ts` [reference]

### user_schedule_roles

**Columns**
  - `business_id` TEXT (PK, NOT NULL)
  - `user_id` TEXT (PK, NOT NULL)
  - `role_definition_id` TEXT (PK, NOT NULL)
  - `updated_at` INTEGER (NOT NULL)

**Code Usage**
  - `scripts/ensure-tenant-columns.mjs` [reference]
  - `src/lib/server/admin.ts` [delete]
  - `src/lib/server/schedules.ts` [ddl, delete, insert, select]
  - `src/lib/server/tenant.ts` [reference]

### user_schedule_time_off_requests

**Columns**
  - `id` TEXT (PK)
  - `user_id` TEXT (NOT NULL)
  - `start_date` TEXT (NOT NULL)
  - `end_date` TEXT (NOT NULL)
  - `note` TEXT (NOT NULL, DEFAULT '')
  - `status` TEXT (NOT NULL, DEFAULT 'pending')
  - `manager_note` TEXT (NOT NULL, DEFAULT '')
  - `created_at` INTEGER (NOT NULL)
  - `updated_at` INTEGER (NOT NULL)
  - `resolved_at` INTEGER
  - `resolved_by_user_id` TEXT
  - `business_id` TEXT

**Code Usage**
  - `scripts/ensure-tenant-columns.mjs` [reference]
  - `src/lib/server/reports.ts` [select]
  - `src/lib/server/schedules.ts` [ddl, delete, insert, select, update]
  - `src/lib/server/tenant.ts` [reference]

### users

**Columns**
  - `id` TEXT (PK)
  - `email` TEXT (NOT NULL)
  - `email_normalized` TEXT (NOT NULL)
  - `password_hash` TEXT
  - `display_name` TEXT
  - `is_active` INTEGER (NOT NULL, DEFAULT 1)
  - `email_verified_at` INTEGER
  - `created_at` INTEGER (NOT NULL)
  - `updated_at` INTEGER (NOT NULL)
  - `role` TEXT (DEFAULT 'user')
  - `deleted_at` INTEGER

**Code Usage**
  - `/+layout.svelte` `src/routes/+layout.svelte` [reference]
  - `/account-deletion/+page.svelte` `src/routes/account-deletion/+page.svelte` [reference]
  - `/admin/+page.svelte` `src/routes/admin/+page.svelte` [reference]
  - `/admin/onboarding/+page.svelte` `src/routes/admin/onboarding/+page.svelte` [reference]
  - `/admin/onboarding` `src/routes/admin/onboarding/+page.server.ts` [reference]
  - `/admin/schedule/+page.svelte` `src/routes/admin/schedule/+page.svelte` [reference]
  - `/admin/schedule` `src/routes/admin/schedule/+page.server.ts` [reference]
  - `/admin/users/+page.svelte` `src/routes/admin/users/+page.svelte` [reference]
  - `/admin/users/:id` `src/routes/admin/users/[id]/+page.server.ts` [reference]
  - `/admin/users` `src/routes/admin/users/+page.server.ts` [reference]
  - `/admin` `src/routes/admin/+page.server.ts` [select]
  - `/api/internal/schema-readiness` `src/routes/api/internal/schema-readiness/+server.ts` [reference]
  - `/api/whiteboard` `src/routes/api/whiteboard/+server.ts` [reference]
  - `/app` `src/routes/app/+page.server.ts` [select]
  - `/billing` `src/routes/billing/+page.server.ts` [select]
  - `/features/+page.svelte` `src/routes/features/+page.svelte` [reference]
  - `/how-it-works/+page.svelte` `src/routes/how-it-works/+page.svelte` [reference]
  - `/login` `src/routes/login/+page.server.ts` [select, update]
  - `/pricing/+page.svelte` `src/routes/pricing/+page.svelte` [reference]
  - `/privacy/+page.svelte` `src/routes/privacy/+page.svelte` [reference]
  - `/register/+page.svelte` `src/routes/register/+page.svelte` [reference]
  - `/register` `src/routes/register/+page.server.ts` [insert, select]
  - `/reset-password/:token` `src/routes/reset-password/[token]/+page.server.ts` [update]
  - `/settings` `src/routes/settings/+page.server.ts` [select, update]
  - `/terms/+page.svelte` `src/routes/terms/+page.svelte` [reference]
  - `/todo/log` `src/routes/todo/log/+page.server.ts` [select]
  - `/todo` `src/routes/todo/+page.server.ts` [select]
  - `/tools/waste` `src/routes/tools/waste/+page.server.ts` [select]
  - `scripts/auth-abuse-check.mjs` [reference]
  - `scripts/authorization-capability-check.mjs` [reference]
  - `scripts/hr-onboarding-check.mjs` [reference]
  - `scripts/local-smoke-check.mjs` [reference]
  - `scripts/malicious-user-hardening-check.mjs` [update]
  - `scripts/prod-smoke-check.mjs` [reference]
  - `scripts/tenant-authority-check.mjs` [reference]
  - `src/hooks.server.ts` [select]
  - `src/lib/auth/routeCapabilities.ts` [reference]
  - `src/lib/components/ui/AdminEditorMenu.svelte` [reference]
  - `src/lib/server/admin.ts` [delete, select, update]
  - `src/lib/server/announcements.ts` [reference]
  - `src/lib/server/appFeatures.ts` [reference]
  - `src/lib/server/business.ts` [reference]
  - `src/lib/server/dailySpecials.ts` [reference]
  - `src/lib/server/dbSchema.ts` [reference]
  - `src/lib/server/employeeSpotlight.ts` [reference]
  - `src/lib/server/history.ts` [select]
  - `src/lib/server/iotIngest.ts` [reference]
  - `src/lib/server/itemAttachments.ts` [reference]
  - `src/lib/server/operationalEvents.ts` [select]
  - `src/lib/server/passwordReset.ts` [select]
  - `src/lib/server/reports.ts` [select]
  - `src/lib/server/schedules.ts` [select]
  - `src/lib/server/temperatureDeviceProvisioning.ts` [reference]
  - `src/lib/server/trial.ts` [delete, select]
  - `src/lib/server/userPreferences.ts` [reference]
  - `src/lib/server/vendors.ts` [reference]

### vendor_resources

**Columns**
  - `id` TEXT (PK)
  - `business_id` TEXT (NOT NULL)
  - `name` TEXT (NOT NULL)
  - `website_url` TEXT
  - `phone` TEXT
  - `contact_name` TEXT
  - `notes` TEXT
  - `is_active` INTEGER (NOT NULL, DEFAULT 1)
  - `created_at` INTEGER (NOT NULL)
  - `updated_at` INTEGER (NOT NULL)
  - `created_by` TEXT
  - `updated_by` TEXT

**Code Usage**
  - `src/lib/server/tenant.ts` [reference]
  - `src/lib/server/vendors.ts` [ddl, delete, insert, select, update]

### waste_logs

**Columns**
  - `id` TEXT (PK)
  - `business_id` TEXT (NOT NULL)
  - `submitted_by_user_id` TEXT (NOT NULL)
  - `product` TEXT (NOT NULL)
  - `amount` REAL
  - `unit` TEXT (NOT NULL, DEFAULT '')
  - `reason` TEXT (NOT NULL)
  - `notes` TEXT (NOT NULL, DEFAULT '')
  - `created_at` INTEGER (NOT NULL)

**Code Usage**
  - `/api/internal/schema-readiness` `src/routes/api/internal/schema-readiness/+server.ts` [reference]
  - `/tools/waste` `src/routes/tools/waste/+page.server.ts` [insert, select]
  - `scripts/core-feature-actions-check.mjs` [insert]
  - `src/lib/server/reports.ts` [select]

### whiteboard_posts

**Columns**
  - `id` TEXT (PK)
  - `content` TEXT (NOT NULL)
  - `votes` INTEGER (NOT NULL, DEFAULT 0)
  - `created_by` TEXT
  - `created_at` INTEGER (NOT NULL)
  - `updated_at` INTEGER (NOT NULL)
  - `business_id` TEXT

**Code Usage**
  - `/api/whiteboard` `src/routes/api/whiteboard/+server.ts` [insert, select, update]
  - `/app` `src/routes/app/+page.server.ts` [select]
  - `scripts/core-feature-actions-check.mjs` [reference]
  - `scripts/ensure-tenant-columns.mjs` [reference]
  - `src/lib/server/admin.ts` [delete, select]
  - `src/lib/server/tenant.ts` [reference]

### whiteboard_review

**Columns**
  - `post_id` TEXT (PK)
  - `status` TEXT (NOT NULL, DEFAULT 'approved')
  - `reviewed_by` TEXT
  - `reviewed_at` INTEGER
  - `business_id` TEXT

**Code Usage**
  - `/api/whiteboard` `src/routes/api/whiteboard/+server.ts` [insert, select]
  - `/app` `src/routes/app/+page.server.ts` [select]
  - `scripts/ensure-tenant-columns.mjs` [reference]
  - `src/lib/server/admin.ts` [delete, insert, select]
  - `src/lib/server/tenant.ts` [reference]

### whiteboard_votes

**Columns**
  - `post_id` TEXT (NOT NULL)
  - `user_id` TEXT (NOT NULL)
  - `created_at` INTEGER (NOT NULL)
  - `business_id` TEXT

**Code Usage**
  - `/api/whiteboard` `src/routes/api/whiteboard/+server.ts` [insert, select]
  - `scripts/core-feature-actions-check.mjs` [reference]
  - `scripts/ensure-tenant-columns.mjs` [reference]
  - `src/lib/server/tenant.ts` [reference]

### platform_staff_members

**Columns**
  - `user_id` TEXT (PRIMARY KEY; users.id, ON DELETE CASCADE)
  - `staff_role` TEXT (owner/support/equipment)
  - `revision` INTEGER (NOT NULL, DEFAULT 1; incremented on access changes)
  - `otp_email` TEXT (0112; nullable staff-only verification destination, defaults to users.email)
  - `is_active` INTEGER (0/1)
  - `granted_by` TEXT (users.id, ON DELETE SET NULL)
  - `created_at` INTEGER
  - `updated_at` INTEGER

**Code Usage**
  - `src/lib/server/platformStaff.ts` [select, platform authorization]
  - `scripts/bootstrap-platform-owner.mjs` [insert, explicit first-owner bootstrap]
  - `src/hooks.server.ts` [staff routes after validated session, before tenant context]

### communication_consent_events

**Columns**
  - `id` TEXT (PRIMARY KEY)
  - `user_id` TEXT (users.id, ON DELETE CASCADE)
  - `business_id` TEXT (optional context; businesses.id, ON DELETE SET NULL)
  - `channel` TEXT (email/sms)
  - `granted` INTEGER (0/1)
  - `disclosure_version` TEXT
  - `source` TEXT
  - `recorded_at` INTEGER

**Code Usage**
  - Migration `0099_communication_consent_records.sql` [existing per-user consent history]
  - `scripts/db-governance-check.mjs` [approved global/system table with optional business context]

### platform_staff_audit

**Columns**
  - `id` TEXT (PRIMARY KEY)
  - `actor_user_id` TEXT
  - `target_user_id` TEXT (optional target identity; no FK cascade)
  - `action` TEXT
  - `business_id` TEXT (optional target; not tenant-owned)
  - `device_serial` TEXT
  - `reason` TEXT
  - `created_at` INTEGER

**Code Usage**
  - `src/lib/server/platformStaff.ts` [transactional insert]
  - `/staff/activity` `src/routes/staff/activity/+page.server.ts` [owner-only bounded select]
  - Migration 0107 [membership insertion audit trigger]
  - `src/lib/server/platformStaffAdministration.ts` [transactional staff grants/revocations]
  - `/staff/security` [transactional password-confirmation audit, no credentials]

### platform_staff_step_up

**Columns**
  - `session_id` TEXT (PRIMARY KEY; sessions.id, ON DELETE CASCADE)
  - `user_id` TEXT (platform_staff_members.user_id, ON DELETE CASCADE)
  - `membership_revision` INTEGER (NOT NULL)
  - `verified_at` INTEGER (NOT NULL, Unix seconds)
  - `email_verified_at` INTEGER (0112; must equal `verified_at` for staff authority)

**Code Usage**
  - `src/lib/server/platformStaff.ts` [session/user/revision/expiry authorization checks]
  - `src/hooks.server.ts` [staff-only verification redirect; no tenant billing bypass]
  - `/staff/security` and `src/lib/server/platformStaffEmail.ts` [password and email-code verification, proof upsert, session-token rotation]
  - Migrations 0109/0110 [proof invalidation on membership/account/password changes]
  - `src/lib/server/trial.ts` [explicitly excluded from tenant cleanup]

### platform_staff_email_challenges

**Columns**
  - `session_id` TEXT (PRIMARY KEY; sessions.id, ON DELETE CASCADE)
  - `user_id` TEXT (NOT NULL; platform_staff_members.user_id, ON DELETE CASCADE)
  - `challenge_id` TEXT (NOT NULL, globally unique random challenge identifier; not the code)
  - `membership_revision` INTEGER (NOT NULL)
  - `session_token_hash` TEXT (NOT NULL; existing session-token binding)
  - `purpose` TEXT (NOT NULL; sign_in or change_email)
  - `source_email` TEXT (NOT NULL; current verification destination)
  - `recipient_email` TEXT (NOT NULL; current or proposed destination)
  - `code_hash` TEXT (NOT NULL; HMAC-SHA256, no plaintext code)
  - `created_at` INTEGER (NOT NULL; Unix seconds)
  - `expires_at` INTEGER (NOT NULL; Unix seconds)
  - `sent_at` INTEGER (NULL until email provider acceptance)
  - `attempts` INTEGER (NOT NULL; 0-5)

**Code Usage**
  - `src/lib/server/platformStaffEmail.ts` [bounded create/read/attempt/consume/cleanup]
  - `/staff/security` [ordinary code forms; masked destination only in page data]
  - Migration 0112 [invalidates on staff membership/account/password/address change]
  - `/api/internal/schema-readiness` [table, columns, and both indexes]

### platform_diagnostic_issues

**Columns**
  - `id` TEXT (PRIMARY KEY; SHA-256 of verified scope, route, known operation, kind, and status class)
  - `business_id` TEXT (nullable businesses.id, ON DELETE CASCADE; NULL is platform context)
  - `area` TEXT (NOT NULL; fixed application area)
  - `route_id` TEXT (NOT NULL; server route pattern, never the user-supplied path/query)
  - `operation` TEXT (NOT NULL; allowlisted action name or HTTP method)
  - `kind` TEXT (NOT NULL; server_error, access_denied, slow_request)
  - `status` INTEGER (NOT NULL; response/verified guard status)
  - `occurrences` INTEGER (NOT NULL; grouped recorded count since first_seen_at)
  - `first_seen_at` INTEGER (NOT NULL; Unix seconds)
  - `last_seen_at` INTEGER (NOT NULL; Unix seconds)
  - `max_duration_ms` INTEGER (NOT NULL; bounded server response time)
  - `last_request_id` TEXT (NOT NULL; validated Cloudflare ray or server-generated UUID, not a session token)

**Code Usage**
  - `src/lib/server/platformDiagnostics.ts` and `src/hooks.server.ts` [best-effort safe upsert; no business workflow writes]
  - `src/lib/server/platformStaffDashboard.ts` [guarded bounded cursor reads and labels]
  - `/staff`, `/staff/businesses/[id]?view=application` [read-only overview/investigation]
  - Existing operational dispatcher [bounded hourly expiry cleanup; no security/audit deletion]
  - Migration 0113 [global/business/kind/area recent indexes; tenant-delete cascade]

### platform_request_metrics

**Columns**
  - `scope_key` TEXT (composite PRIMARY KEY; platform or business:<verified ID>)
  - `business_id` TEXT (nullable businesses.id, ON DELETE CASCADE)
  - `bucket` INTEGER (composite PRIMARY KEY; Unix seconds rounded down to hour)
  - `success_samples` INTEGER (NOT NULL, DEFAULT 0)
  - `sample_duration_ms` INTEGER (NOT NULL, DEFAULT 0)
  - `sample_max_ms` INTEGER (NOT NULL, DEFAULT 0)
  - `server_errors` INTEGER (NOT NULL, DEFAULT 0)
  - `access_denials` INTEGER (NOT NULL, DEFAULT 0)
  - `slow_requests` INTEGER (NOT NULL, DEFAULT 0)

**Code Usage**
  - `src/lib/server/platformDiagnostics.ts` [atomic global/business aggregates; seven-day cleanup eligibility]
  - `src/lib/server/platformStaffDashboard.ts` [scope/time-indexed aggregation, max 168 buckets]
  - Staff dashboard and selected-business Application tab [sampled latency, not CPU/DB infrastructure metrics]
  - `/api/internal/schema-readiness` [table, columns, indexes]
  - Tenant deletion [cascade scoped rows; unidentifiable platform counters remain]

### iot_device_reservations

**Columns**
  - `serial` TEXT (PRIMARY KEY; iot_device_inventory.serial, ON DELETE CASCADE)
  - `business_id` TEXT (businesses.id, ON DELETE CASCADE)
  - `reserved_by` TEXT (users.id, ON DELETE SET NULL)
  - `created_at` INTEGER
  - `reservation_id` TEXT (unique immutable record version; not a credential; migration 0117 backfills existing rows and defaults legacy inserts through a trigger)

**Code Usage**
  - `src/lib/server/platformStaff.ts` [platform-authorized reservation/release]
  - `/staff/equipment` `src/routes/staff/equipment/+page.server.ts` [bounded select]
  - `src/lib/server/temperatureDeviceProvisioning.ts` [tenant gateway claim restriction]
  - Migration 0107 [reservation/claim concurrency triggers]
  - Migration 0117 [record-version index/backfill/immutability; release requires exact business, serial and reservation version]

### platform_support_requests

**Columns**
  - `id` TEXT PRIMARY KEY (server-generated request UUID)
  - `business_id` TEXT NOT NULL (businesses.id, ON DELETE CASCADE)
  - `requester_user_id` TEXT (users.id, ON DELETE SET NULL; NULL for staff-recorded phone/email requests)
  - `created_by` TEXT (users.id, ON DELETE SET NULL)
  - `submission_id` TEXT NOT NULL (form idempotency identifier, not an access credential)
  - `source` TEXT NOT NULL (customer or staff)
  - `subject` TEXT NOT NULL (1-160 characters, plain text)
  - `category` TEXT NOT NULL (application, accounts, billing, equipment, installation, feedback)
  - `priority` TEXT NOT NULL (normal or urgent)
  - `status` TEXT NOT NULL (open, waiting, closed)
  - `revision` INTEGER NOT NULL (optimistic update concurrency)
  - `created_at`, `updated_at` INTEGER NOT NULL (Unix seconds)

**Code Usage**
  - `platformSupport.ts` [verified-customer or explicitly authorized platform-support reads and atomic writes]
  - `/support` [authenticated active membership; each requester sees only their own requests in the selected business]
  - `/staff/support`, `/staff/support/[id]`, business Support tab [owner/support only; equipment and restaurant manager roles confer no staff access]
  - `platformStaffOverview.ts` [aggregate active request counts; no subjects or messages on dashboard]
  - Migration 0114 [status/recent/business/requester indexes, tenant-scoped idempotency and composite parent key]
  - Tenant purge and business deletion [scoped removal; no cross-tenant requests retained]

### platform_support_messages

**Columns**
  - `id` TEXT PRIMARY KEY
  - `business_id`, `request_id` TEXT NOT NULL (composite FK to matching request/business, ON DELETE CASCADE)
  - `author_user_id` TEXT (users.id, ON DELETE SET NULL)
  - `author_type` TEXT NOT NULL (customer or staff)
  - `visibility` TEXT NOT NULL (customer or internal; customer authors cannot create internal notes)
  - `body` TEXT NOT NULL (1-4,000 characters, plain text; never rendered with raw HTML)
  - `created_at` INTEGER NOT NULL (Unix seconds)

**Code Usage**
  - `platformSupport.ts` [customer queries exclude internal notes before serialization; 20-message cursor pages]
  - Support conversation component [escaped plain text; no attachments, HR records or automatic emails]
  - Staff updates [recent email proof and authority rechecked inside transaction; metadata-only platform audit]
  - Migration 0114 [business/request/time and business/request/visibility/time indexes]
  - Customer account removal [author reference removed by FK; business deletion removes request and messages]

### checklist_completed_runs

Migration: `0116_checklist_completed_runs.sql` (applied locally/remotely). Tenant-scoped completed checklist snapshots; 60-day report retention.

- `id` TEXT PRIMARY KEY
- `business_id` TEXT NOT NULL
- `section_id` TEXT NOT NULL
- `section_title_snapshot` TEXT NOT NULL
- `submitted_by_name_snapshot` TEXT NOT NULL
- `submitted_at` INTEGER NOT NULL

### checklist_completed_run_items

Migration: `0116_checklist_completed_runs.sql` (applied locally/remotely). Tenant-scoped completed checklist snapshots; 60-day report retention.

- `run_id` TEXT NOT NULL (composite PK part)
- `business_id` TEXT NOT NULL (composite PK part)
- `item_id` TEXT NOT NULL (composite PK part)
- `item_name_snapshot` TEXT NOT NULL
- `completed_by_name_snapshot` TEXT NOT NULL
- `completed_at` INTEGER

The composite primary key is `(run_id, business_id, item_id)`. The `(run_id, business_id)` foreign key references `checklist_completed_runs(id, business_id)` with cascade deletion; `business_id` also references `businesses(id)`.

### business_ownership_transfers

**Columns**
  - `id` TEXT (PK)
  - `business_id` TEXT (NOT NULL)
  - `from_user_id` TEXT (NOT NULL)
  - `to_user_id` TEXT (NOT NULL)
  - `token_hash` TEXT
  - `authority_proof` TEXT (NOT NULL)
  - `status` TEXT (NOT NULL, DEFAULT 'pending')
  - `created_at` INTEGER (NOT NULL)
  - `expires_at` INTEGER (NOT NULL)
  - `accepted_at` INTEGER
  - `sent_at` INTEGER
  - `revision` INTEGER (NOT NULL, DEFAULT 1)

**Code Usage**
  - `src/lib/server/ownershipTransfers.ts` [audited transactional authority, revision and target guards]
  - `/ownership-transfer` [restricted lifecycle controls]
  - `migrations/0120_verified_account_lifecycle.sql` [schema and indexes]

### privacy_record_holds

**Columns**
  - `id` TEXT (PK)
  - `scope` TEXT (NOT NULL)
  - `user_id` TEXT
  - `business_id` TEXT
  - `reason_code` TEXT (NOT NULL)
  - `created_at` INTEGER (NOT NULL)
  - `created_by` TEXT (NOT NULL)
  - `released_at` INTEGER
  - `released_by` TEXT
  - `revision` INTEGER (NOT NULL, DEFAULT 1)

**Code Usage**
  - `src/lib/server/accountLifecycle.ts` [audited transactional authority, revision and target guards]
  - `src/lib/server/recordHolds.ts` [indexed workspace-expiration predicates and private archive hold lookup]
  - `src/lib/server/announcements.ts`, `checklistHistory.ts`, `operationalEvents.ts`, `platformDiagnostics.ts` [commit-time automatic expiration exclusions]
  - `src/lib/server/temperatureArchive.ts`, `workers/operational-email-dispatcher/index.js` [hold-aware CSV expiration, fail-closed lookup]
  - `/staff/deletion-requests` [restricted lifecycle controls]
  - `migrations/0120_verified_account_lifecycle.sql` [schema and indexes]
