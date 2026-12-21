import { dev } from '$app/env';
import { prepareHrRevision } from '#lib/server/hrRecordHistory.ts';
import { requireFeatureAccess } from '#lib/server/featureAccess.ts';
import { documentFeatureKey, isAppFeatureReleased } from '#lib/features/appFeatures.ts';
import { fail, redirect } from '@sveltejs/kit';
import type { ReadableStream as WorkerReadableStream } from '@cloudflare/workers-types';
import {
  deleteAnnouncementHistoryEntry,
  ensureAnnouncementsSchema,
  loadAnnouncementHistory,
  loadHomepageAnnouncement,
  saveHomepageAnnouncement
} from '#lib/server/announcements.ts';
import {
  ensureEmployeeSpotlightSchema,
  getEmployeeSpotlightId,
  loadEmployeeSpotlight
} from '#lib/server/employeeSpotlight.ts';
import {
  ensureScheduleSchema,
  loadScheduleDepartmentApprovalsByUser,
  loadScheduleDepartments,
  loadScheduleManagerDepartments,
  scheduleWriteContext,
  scheduleWriteGuard
} from '#lib/server/schedules.ts';
import {
  isValidScheduleDepartment,
  type ScheduleDepartment
} from '#lib/assets/schedule.ts';
import { isEmailConfigured, sendEmployeeOnboardingPackageEmail, sendInviteEmail } from '#lib/server/email.ts';
import {
  ensureBusinessSchema,
  loadBusinessPositions,
  loadPositionCapabilityOverrides,
  syncUserAppRoleFromMemberships,
  type BusinessPosition
} from '#lib/server/business.ts';
import { ensureTenantSchema, requireBusinessId } from '#lib/server/tenant.ts';
import {
  checkRateLimit,
  rateLimitFailure,
  revokeUserSessions,
  hashedAuditValue,
  getRequestIpAddress,
  writeAuditLog,
  writeAuditLogSafe
} from '#lib/server/security.ts';
import {
  canAccessEmployeeSensitiveData,
  decryptSensitiveJsonPayload,
  encryptSensitiveJsonPayload,
  HR_SENSITIVE_PERMISSION,
  isSensitiveEncryptionConfigured,
  isSensitiveOnboardingFormKey,
  sensitiveConfigurationFailure,
  writeSensitiveRecordAudit
} from '#lib/server/sensitive.ts';
import {
  isBusinessAdminRole,
  ALL_BUSINESS_CAPABILITIES,
  defaultPermissionTemplateForRole,
  effectiveAppRoleFromBusinessRole,
  hasBusinessCapability,
  normalizeBusinessRole,
  normalizePermissionTemplate,
  resolveBusinessCapabilities,
  type BusinessCapability,
  type BusinessCapabilityOverrides
} from '#lib/server/permissions.ts';
import {
  loadItemAttachmentsForItems,
  type ItemAttachment
} from '#lib/server/itemAttachments.ts';
import { recordOperationalEventBestEffort } from '#lib/server/operationalEvents.ts';
import { workspaceExpiryAllowed } from '#lib/server/recordHolds.ts';
import { documentMediaReferenceSql } from '#lib/server/documentMediaReferences.ts';
import { documentMediaKeyFromUrl, deleteUnreferencedDocumentMedia } from '#lib/server/documentMediaCleanup.ts';
export { deleteUnreferencedDocumentMedia } from '#lib/server/documentMediaCleanup.ts';
import { normalizeFormText, normalizePlainTextInput } from '#lib/server/inputSanitizer.ts';
import { logOperationalError } from '#lib/server/observability.ts';
import { isCalendarDate } from '#lib/timeZones.ts';
import { readHrFileAuthority, commitHrFileWrite, hrFileWriteGuard, liveHrSessionSql } from '#lib/server/hrFileWrites.ts';
import { validateHrDocumentUpload } from '#lib/server/hrUploadValidation.ts';
import { encryptI9UploadEvidence, sha256File } from '#lib/server/i9AuditEvidence.ts';

type D1 = App.RuntimeEnv['DB'];
let creatorCategoryRegistryEnsured = false;
let employeeProfilesTableEnsured = false;
let employeeProfileEditRequestsTableEnsured = false;
let employeeOnboardingTablesEnsured = false;
let userInvitesTableEnsured = false;
const WHITEBOARD_CLEANUP_BATCH_SIZE = 50;
const WHITEBOARD_CLEANUP_INTERVAL_SECONDS = 15 * 60;
const lastWhiteboardCleanupAtByBusiness = new Map<string, number>();

export type AdminSectionRow = {
  section_id: string;
  domain: 'preplists' | 'inventory' | 'orders';
  slug: string;
  title: string;
  description: string | null;
  item_id: string | null;
  content: string | null;
  details: string | null;
  amount: number | null;
  par_count: number | null;
  is_checked: number | null;
  sort_order: number | null;
};

export type AdminSectionItem = {
  id: string;
  content: string;
  details: string;
  amount: number;
  par_count: number;
  is_checked: number;
  sort_order: number;
  attachments?: ItemAttachment[];
};

export type AdminSectionGroup = {
  id: string;
  domain: 'preplists' | 'inventory' | 'orders';
  slug: string;
  title: string;
  description: string;
  items: AdminSectionItem[];
};

export type AdminChecklistItem = {
  id: string;
  content: string;
  amount: number;
  par_count: number;
  is_checked: number;
  sort_order: number;
  attachments?: ItemAttachment[];
};

export type AdminChecklistGroup = {
  id: string;
  slug: string;
  title: string;
  items: AdminChecklistItem[];
};

export type AdminNodeName = {
  sensor_id: number;
  name: string;
};

export type AdminWhiteboardIdea = {
  id: string;
  content: string;
  votes: number;
  status: 'pending' | 'approved' | 'rejected';
  created_at: number;
  submitted_name: string | null;
  submitted_email: string | null;
};

export type AdminDocument = {
  id: string;
  slug: string;
  title: string;
  section: string;
  category: string;
  content: string | null;
  file_url: string | null;
  is_active: number;
};

export type AdminTodo = {
  id: string;
  title: string;
  description: string;
  completed_at: number | null;
  created_at: number;
  assigned_to: string | null;
  assigned_name: string | null;
  assigned_email: string | null;
};

export type AdminReminder = {
  id: string;
  content: string;
  created_at: number;
  updated_at: number;
};

export type AdminUser = {
  id: string;
  display_name: string | null;
  email: string;
  role: string;
  permission_template: string;
  position_id: string | null;
  position_name: string | null;
  position_account_type: 'manager' | 'staff' | 'external' | null;
  position_base_template: string | null;
  is_active: number;
  approved_departments: ScheduleDepartment[];
  capability_overrides: BusinessCapabilityOverrides;
  effective_capabilities: BusinessCapability[];
};

export type AdminInvite = {
  id: string;
  email: string;
  invite_code: string;
  role: string;
  permission_template: string;
  position_id: string | null;
  position_name: string | null;
  employment_type: string;
  job_title: string;
  department: string;
  primary_schedule_department: string;
  schedule_departments: string[];
  start_date: string;
  pay_type: string;
  onboarding_required: number;
  created_at: number;
  expires_at: number | null;
  used_at: number | null;
  revoked_at: number | null;
};

export type AdminEmailStatus = {
  emailConfigured: boolean;
};

type EmailEnv = Partial<App.RuntimeEnv>;

export type AdminAssignableUser = {
  id: string;
  display_name: string | null;
  email: string;
};

export type AdminEmployeeProfile = {
  user_id: string;
  real_name: string;
  phone: string;
  birthday: string;
  address_line_1: string;
  address_line_2: string;
  city: string;
  state: string;
  postal_code: string;
  emergency_contact_name: string;
  emergency_contact_phone: string;
  emergency_contact_relationship: string;
};

export type EmployeeProfileEditRequest = {
  id: string;
  user_id: string;
  requested_real_name: string;
  requested_birthday: string;
  status: 'pending' | 'approved' | 'declined';
  manager_note: string;
  requested_at: number;
  resolved_at: number | null;
  resolved_by: string | null;
};

export type EmployeeOnboardingPackage = {
  id: string;
  business_id: string;
  user_id: string;
  status: 'sent' | 'in_progress' | 'submitted' | 'returned' | 'approved';
  payroll_classification: 'employee' | 'contractor';
  sent_at: number;
  completed_at: number | null;
  approved_at: number | null;
  approved_by: string | null;
  created_by: string | null;
  updated_at: number;
  manager_note: string;
  submitted_at: number | null;
  returned_at: number | null;
  returned_by: string | null;
  locked_at: number | null;
  version: number;
  supersedes_package_id: string | null;
};

export type EmployeeI9Verification = {
  id: string;
  business_id: string;
  user_id: string;
  package_id: string;
  status: 'pending' | 'verified';
  examination_method: 'physical';
  document_selection: 'list_a' | 'list_b_and_c' | '';
  photo_matching_document_present: number;
  employee_first_day: string;
  examined_at: string;
  verifier_user_id: string | null;
  verifier_name: string;
  verifier_title: string;
  attested_at: number | null;
  completed_i9_file_url: string;
  completed_i9_file_name: string;
  created_at: number;
  updated_at: number;
  document_copies: EmployeeI9DocumentCopy[];
};

export type EmployeeI9DocumentCopy = {
  id: string;
  file_url: string;
  file_name: string;
  uploaded_at: number;
};

export type BusinessHrSettings = {
  retain_i9_document_copies: number;
  everify_participant: number;
};

export type EmployeeOnboardingItem = {
  id: string;
  package_id: string;
  business_id: string;
  user_id: string;
  item_type: 'form' | 'document' | 'acknowledgement';
  form_key: string;
  title: string;
  description: string;
  status: 'pending' | 'submitted' | 'approved' | 'needs_changes';
  file_url: string;
  file_name: string;
  form_payload: string;
  source_file_url: string;
  source_file_name: string;
  signed_name: string;
  manager_note: string;
  sort_order: number;
  created_at: number;
  submitted_at: number | null;
  reviewed_at: number | null;
  reviewed_by: string | null;
  sensitive_redacted?: boolean;
};

export type EmployeeOnboardingState = {
  package: EmployeeOnboardingPackage | null;
  items: EmployeeOnboardingItem[];
  i9Verification: EmployeeI9Verification | null;
  history: EmployeeOnboardingPackage[];
  historical?: boolean;
  historyHasMore?: boolean;
};

export type EmployeeOnboardingTemplateItem = {
  id: string;
  business_id: string;
  item_type: EmployeeOnboardingItem['item_type'];
  form_key: string;
  title: string;
  description: string;
  source_file_url: string;
  source_file_name: string;
  sort_order: number;
  is_active: number;
  created_at: number;
  updated_at: number;
  created_by: string | null;
};

export type AdminOnboardingDashboardRow = {
  user_id: string;
  display_name: string | null;
  email: string;
  role: string;
  is_active: number;
  package_id: string | null;
  package_status: EmployeeOnboardingPackage['status'] | 'not_sent';
  payroll_classification: EmployeeOnboardingPackage['payroll_classification'] | null;
  sent_at: number | null;
  completed_at: number | null;
  approved_at: number | null;
  updated_at: number | null;
  total_items: number;
  pending_items: number;
  submitted_items: number;
  approved_items: number;
  needs_changes_items: number;
};

export type AdminCreatorCatalog = {
  preplists: string[];
  inventory: string[];
  orders: string[];
  recipes: string[];
  documents: string[];
  recipeCountsByCategory: Record<string, number>;
  documentCountsByCategory: Record<string, number>;
  recipeTotal: number;
  documentTotal: number;
  menuTotal: number;
};

export type AdminCreatorPage<T> = {
  items: T[];
  total: number;
  page: number;
  pageSize: number;
};

export type AdminCreatorAttachmentTarget = {
  id: string;
  title: string;
};

export function requireAdmin(role: string | undefined | null) {
  if (role !== 'admin') {
    throw redirect(303, '/app');
  }
}

async function userBelongsToBusiness(db: D1, userId: string, businessId: string) {
  await ensureBusinessSchema(db);
  const row = await db
    .prepare(
      `
      SELECT user_id
      FROM business_users
      WHERE business_id = ?
        AND user_id = ?
      LIMIT 1
      `
    )
    .bind(businessId, userId)
    .first<{ user_id: string }>();
  return Boolean(row?.user_id);
}

async function activeBusinessUserCount(db: D1, businessId: string, adminOnly = false) {
  await ensureBusinessSchema(db);
  const row = await db
    .prepare(
      `
      SELECT COUNT(*) AS count
      FROM business_users
      WHERE business_id = ?
        AND COALESCE(is_active, 1) = 1
        ${adminOnly ? "AND role IN ('owner', 'admin', 'manager', 'general_manager', 'foh_manager', 'boh_manager', 'hourly_manager')" : ''}
      `
    )
    .bind(businessId)
    .first<{ count: number }>();
  return row?.count ?? 0;
}

export function normalizeSlug(value: string) {
  return value.trim().toLowerCase().replace(/\s+/g, '-');
}

function listSlugFromTitle(value: string) {
  return value
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

function normalizeCategoryName(value: string) {
  return value.trim().replace(/\s+/g, ' ');
}

type DocumentWriteSnapshot = {
  slug: string;
  title: string;
  section: string;
  category: string;
  content: string | null;
  file_url: string | null;
  is_active: number;
  updated_at: number;
};

// Compare the record read before the upload, including changes made within the same second.
const documentWriteCondition = `slug IS ? AND title IS ? AND section IS ? AND category IS ?
  AND content IS ? AND file_url IS ? AND is_active IS ? AND updated_at IS ?`;
function documentWriteBindings(record: DocumentWriteSnapshot) {
  return [record.slug, record.title, record.section, record.category, record.content,
    record.file_url, record.is_active, record.updated_at];
}

function extensionFromFilename(name: string) {
  const trimmed = name.trim();
  const dotIndex = trimmed.lastIndexOf('.');
  if (dotIndex <= 0 || dotIndex >= trimmed.length - 1) return '';
  return trimmed.slice(dotIndex + 1).toLowerCase();
}

function extensionFromContentType(contentType: string) {
  if (contentType === 'application/pdf') return 'pdf';
  if (contentType === 'image/jpeg') return 'jpg';
  if (contentType === 'image/png') return 'png';
  if (contentType === 'image/webp') return 'webp';
  if (contentType === 'image/gif') return 'gif';
  return '';
}

function isAllowedDocumentUpload(contentType: string, extension: string) {
  if (contentType === 'application/pdf') return true;
  if (['image/jpeg', 'image/png', 'image/webp', 'image/gif'].includes(contentType)) return true;
  return (!contentType || contentType === 'application/octet-stream') && ['pdf', 'jpg', 'jpeg', 'png', 'webp', 'gif'].includes(extension);
}

async function uploadDocumentMedia(
  bucket: NonNullable<App.Locals['MEDIA_BUCKET']>,
  businessId: string,
  slug: string,
  file: File
) {
  const contentType = file.type || 'application/octet-stream';
  const filenameExtension = extensionFromFilename(file.name);
  const typeExtension = extensionFromContentType(contentType);
  const extension = typeExtension || filenameExtension || 'bin';

  if (!isAllowedDocumentUpload(contentType, extension)) {
    throw new Error('Unsupported document type.');
  }

  const normalizedSlug = normalizeSlug(slug) || 'document';
  const key = `businesses/${businessId}/documents/${normalizedSlug}/${Date.now()}-${crypto.randomUUID()}.${extension}`;
  try {
    await bucket.put(key, file.stream() as unknown as WorkerReadableStream, {
      httpMetadata: {
        contentType: ({ pdf: 'application/pdf', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png',
          webp: 'image/webp', gif: 'image/gif' } as Record<string, string>)[extension] ?? 'application/octet-stream',
        cacheControl: 'private, max-age=0'
      }
    });
  } catch (error) {
    await bucket.delete(key).catch(() => console.warn('Document upload cleanup unavailable.'));
    throw error;
  }

  const encodedKey = key
    .split('/')
    .map((part) => encodeURIComponent(part))
    .join('/');

  return {
    key,
    url: `/api/documents/media/${encodedKey}`
  };
}

async function uploadEmployeeOnboardingMedia(
  bucket: NonNullable<App.Locals['MEDIA_BUCKET']>,
  businessId: string,
  userId: string,
  file: File,
  stagedUrls?: string[],
  sha256?: string
) {
  const contentType = file.type || 'application/octet-stream';
  const filenameExtension = extensionFromFilename(file.name);
  const typeExtension = extensionFromContentType(contentType);
  const extension = typeExtension || filenameExtension || 'bin';

  if (!isAllowedDocumentUpload(contentType, extension)) {
    throw new Error('Unsupported onboarding document type.');
  }

  const normalizedUserId = normalizeSlug(userId) || 'employee';
  const key = `businesses/${businessId}/employee-onboarding/${normalizedUserId}/${Date.now()}-${crypto.randomUUID()}.${extension}`;
  const url = `/api/documents/media/${key.split('/').map(encodeURIComponent).join('/')}`;
  // Track the unique object before put: a failed response can follow a successful R2 write.
  stagedUrls?.push(url);
  await bucket.put(key, file.stream() as unknown as WorkerReadableStream, {
    ...(sha256 ? { sha256 } : {}),
    httpMetadata: {
      contentType: extensionFromContentType(contentType) ? contentType :
        ({ pdf: 'application/pdf', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png',
          webp: 'image/webp', gif: 'image/gif' } as Record<string, string>)[extension],
      cacheControl: 'private, max-age=0'
    }
  });

  return { key, url };
}

export async function tableExists(db: D1, tableName: string) {
  if (!dev) return true;

  const table = await db
    .prepare(
      `
      SELECT name
      FROM sqlite_master
      WHERE type = 'table' AND name = ?
      LIMIT 1
      `
    )
    .bind(tableName)
    .first<{ name: string }>();
  return Boolean(table);
}

export async function usersHasIsActiveColumn(db: D1) {
  if (!dev) return true;

  const columns = await db.prepare(`PRAGMA table_info(users)`).all<{ name: string }>();
  return (columns.results ?? []).some((column) => column.name === 'is_active');
}

async function ensureOptionalColumn(db: D1, tableName: string, columnName: string, definition: string) {
  const columns = await db.prepare(`PRAGMA table_info(${tableName})`).all<{ name: string }>();
  const hasColumn = (columns.results ?? []).some((column) => column.name === columnName);
  if (hasColumn) return;

  await db.prepare(`ALTER TABLE ${tableName} ADD COLUMN ${columnName} ${definition}`).run();
}

async function ensureCreatorCategoryRegistry(db: D1) {
  if (!dev) {
    creatorCategoryRegistryEnsured = true;
    return;
  }
  if (creatorCategoryRegistryEnsured) return;

  await db
    .prepare(
      `
      CREATE TABLE IF NOT EXISTS creator_category_registry (
        id TEXT PRIMARY KEY,
        business_id TEXT,
        editor_type TEXT NOT NULL,
        category TEXT NOT NULL,
        created_at INTEGER NOT NULL
      )
      `
    )
    .run();

  await ensureOptionalColumn(db, 'creator_category_registry', 'business_id', 'TEXT');
  await db.prepare(`DROP INDEX IF EXISTS idx_creator_category_registry_unique`).run();
  await db
    .prepare(
      `
      CREATE UNIQUE INDEX IF NOT EXISTS idx_creator_category_registry_business_unique
      ON creator_category_registry(business_id, editor_type, category)
      `
    )
    .run();
  creatorCategoryRegistryEnsured = true;
}

export async function ensureEmployeeProfilesTable(db: D1) {
  if (!dev) {
    employeeProfilesTableEnsured = true;
    return;
  }
  if (employeeProfilesTableEnsured) return;

  await db
    .prepare(
      `
      CREATE TABLE IF NOT EXISTS employee_profiles (
        business_id TEXT NOT NULL DEFAULT '',
        user_id TEXT NOT NULL,
        real_name TEXT NOT NULL DEFAULT '',
        phone TEXT NOT NULL DEFAULT '',
        birthday TEXT NOT NULL DEFAULT '',
        address_line_1 TEXT NOT NULL DEFAULT '',
        address_line_2 TEXT NOT NULL DEFAULT '',
        city TEXT NOT NULL DEFAULT '',
        state TEXT NOT NULL DEFAULT '',
        postal_code TEXT NOT NULL DEFAULT '',
        emergency_contact_name TEXT NOT NULL DEFAULT '',
        emergency_contact_phone TEXT NOT NULL DEFAULT '',
        emergency_contact_relationship TEXT NOT NULL DEFAULT '',
        updated_at INTEGER NOT NULL DEFAULT (strftime('%s','now')),
        updated_by TEXT,
        PRIMARY KEY (business_id, user_id),
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
        FOREIGN KEY (updated_by) REFERENCES users(id) ON DELETE SET NULL
      )
      `
    )
    .run();

  await ensureOptionalColumn(db, 'employee_profiles', 'business_id', "TEXT NOT NULL DEFAULT ''");
  await ensureOptionalColumn(db, 'employee_profiles', 'real_name', "TEXT NOT NULL DEFAULT ''");
  await db
    .prepare(
      `
      CREATE UNIQUE INDEX IF NOT EXISTS idx_employee_profiles_business_user
      ON employee_profiles(business_id, user_id)
      `
    )
    .run();
  employeeProfilesTableEnsured = true;
}

export async function ensureEmployeeProfileEditRequestsTable(db: D1) {
  if (!dev) {
    employeeProfileEditRequestsTableEnsured = true;
    return;
  }
  if (employeeProfileEditRequestsTableEnsured) return;

  await db
    .prepare(
      `
      CREATE TABLE IF NOT EXISTS employee_profile_edit_requests (
        id TEXT PRIMARY KEY,
        business_id TEXT NOT NULL DEFAULT '',
        user_id TEXT NOT NULL,
        requested_real_name TEXT NOT NULL DEFAULT '',
        requested_birthday TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'pending',
        manager_note TEXT NOT NULL DEFAULT '',
        requested_at INTEGER NOT NULL,
        resolved_at INTEGER,
        resolved_by TEXT,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
        FOREIGN KEY (resolved_by) REFERENCES users(id) ON DELETE SET NULL
      )
      `
    )
    .run();

  await ensureOptionalColumn(db, 'employee_profile_edit_requests', 'business_id', "TEXT NOT NULL DEFAULT ''");
  await db
    .prepare(
      `
      CREATE INDEX IF NOT EXISTS idx_employee_profile_edit_requests_business
      ON employee_profile_edit_requests(business_id, status, requested_at)
      `
    )
    .run();
  employeeProfileEditRequestsTableEnsured = true;
}

export async function ensureEmployeeOnboardingTables(db: D1) {
  if (!dev) {
    employeeOnboardingTablesEnsured = true;
    return;
  }
  if (employeeOnboardingTablesEnsured) return;

  await db
    .prepare(
      `
      CREATE TABLE IF NOT EXISTS employee_onboarding_packages (
        id TEXT PRIMARY KEY,
        business_id TEXT NOT NULL DEFAULT '',
        user_id TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'sent',
        payroll_classification TEXT NOT NULL DEFAULT 'employee',
        sent_at INTEGER NOT NULL,
        completed_at INTEGER,
        approved_at INTEGER,
        approved_by TEXT,
        created_by TEXT,
        updated_at INTEGER NOT NULL,
        manager_note TEXT NOT NULL DEFAULT '',
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
        FOREIGN KEY (approved_by) REFERENCES users(id) ON DELETE SET NULL,
        FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL
      )
      `
    )
    .run();

  await ensureOptionalColumn(db, 'employee_onboarding_packages', 'submitted_at', 'INTEGER');
  await ensureOptionalColumn(db, 'employee_onboarding_packages', 'returned_at', 'INTEGER');
  await ensureOptionalColumn(db, 'employee_onboarding_packages', 'returned_by', 'TEXT');
  await ensureOptionalColumn(db, 'employee_onboarding_packages', 'locked_at', 'INTEGER');
  await ensureOptionalColumn(db, 'employee_onboarding_packages', 'version', 'INTEGER NOT NULL DEFAULT 1');
  await ensureOptionalColumn(db, 'employee_onboarding_packages', 'supersedes_package_id', 'TEXT');

  await db
    .prepare(
      `
      CREATE INDEX IF NOT EXISTS idx_employee_onboarding_packages_user
      ON employee_onboarding_packages(business_id, user_id, status, updated_at)
      `
    )
    .run();
  await db
    .prepare(
      `
      CREATE INDEX IF NOT EXISTS idx_employee_onboarding_packages_review
      ON employee_onboarding_packages(business_id, status, submitted_at, updated_at)
      `
    )
    .run();

  await db
    .prepare(
      `
      CREATE TABLE IF NOT EXISTS employee_onboarding_items (
        id TEXT PRIMARY KEY,
        package_id TEXT NOT NULL,
        business_id TEXT NOT NULL DEFAULT '',
        user_id TEXT NOT NULL,
        item_type TEXT NOT NULL DEFAULT 'acknowledgement',
        form_key TEXT NOT NULL DEFAULT '',
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'pending',
        file_url TEXT NOT NULL DEFAULT '',
        file_name TEXT NOT NULL DEFAULT '',
        form_payload TEXT NOT NULL DEFAULT '',
        signed_name TEXT NOT NULL DEFAULT '',
        manager_note TEXT NOT NULL DEFAULT '',
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        submitted_at INTEGER,
        reviewed_at INTEGER,
        reviewed_by TEXT,
        FOREIGN KEY (package_id) REFERENCES employee_onboarding_packages(id) ON DELETE CASCADE,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
        FOREIGN KEY (reviewed_by) REFERENCES users(id) ON DELETE SET NULL
      )
      `
    )
    .run();

  await ensureOptionalColumn(db, 'employee_onboarding_items', 'source_file_url', "TEXT NOT NULL DEFAULT ''");
  await ensureOptionalColumn(db, 'employee_onboarding_items', 'source_file_name', "TEXT NOT NULL DEFAULT ''");
  await ensureOptionalColumn(db, 'employee_onboarding_items', 'form_key', "TEXT NOT NULL DEFAULT ''");
  await ensureOptionalColumn(db, 'employee_onboarding_items', 'form_payload', "TEXT NOT NULL DEFAULT ''");

  await db
    .prepare(
      `
      CREATE INDEX IF NOT EXISTS idx_employee_onboarding_items_package
      ON employee_onboarding_items(package_id, sort_order, status)
      `
    )
    .run();

  await db
    .prepare(
      `
      CREATE TABLE IF NOT EXISTS employee_onboarding_template_items (
        id TEXT PRIMARY KEY,
        business_id TEXT NOT NULL DEFAULT '',
        item_type TEXT NOT NULL DEFAULT 'acknowledgement',
        form_key TEXT NOT NULL DEFAULT '',
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        source_file_url TEXT NOT NULL DEFAULT '',
        source_file_name TEXT NOT NULL DEFAULT '',
        sort_order INTEGER NOT NULL DEFAULT 0,
        is_active INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        created_by TEXT,
        FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL
      )
      `
    )
    .run();

  await db
    .prepare(
      `
      CREATE INDEX IF NOT EXISTS idx_employee_onboarding_template_business
      ON employee_onboarding_template_items(business_id, is_active, sort_order)
      `
    )
    .run();

  await ensureOptionalColumn(db, 'employee_onboarding_template_items', 'form_key', "TEXT NOT NULL DEFAULT ''");

  await db
    .prepare(
      `
      CREATE TABLE IF NOT EXISTS business_hr_settings (
        business_id TEXT PRIMARY KEY,
        retain_i9_document_copies INTEGER NOT NULL DEFAULT 0,
        everify_participant INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL,
        updated_by TEXT
      )
      `
    )
    .run();

  await db
    .prepare(
      `
      CREATE TABLE IF NOT EXISTS employee_i9_verifications (
        id TEXT PRIMARY KEY,
        business_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        package_id TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        examination_method TEXT NOT NULL DEFAULT 'physical',
        document_selection TEXT NOT NULL DEFAULT '',
        photo_matching_document_present INTEGER NOT NULL DEFAULT 0,
        employee_first_day TEXT NOT NULL DEFAULT '',
        examined_at TEXT NOT NULL DEFAULT '',
        verifier_user_id TEXT,
        verifier_name TEXT NOT NULL DEFAULT '',
        verifier_title TEXT NOT NULL DEFAULT '',
        attested_at INTEGER,
        completed_i9_file_url TEXT NOT NULL DEFAULT '',
        completed_i9_file_name TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )
      `
    )
    .run();
  await ensureOptionalColumn(
    db,
    'employee_i9_verifications',
    'photo_matching_document_present',
    'INTEGER NOT NULL DEFAULT 0'
  );
  await db
    .prepare(
      `
      CREATE UNIQUE INDEX IF NOT EXISTS idx_employee_i9_verifications_package
      ON employee_i9_verifications(business_id, package_id)
      `
    )
    .run();
  await db
    .prepare(
      `
      CREATE INDEX IF NOT EXISTS idx_employee_i9_verifications_user
      ON employee_i9_verifications(business_id, user_id, status, updated_at)
      `
    )
    .run();

  await db
    .prepare(
      `
      CREATE TABLE IF NOT EXISTS employee_i9_document_copies (
        id TEXT PRIMARY KEY,
        business_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        verification_id TEXT NOT NULL,
        file_url TEXT NOT NULL,
        file_name TEXT NOT NULL,
        uploaded_at INTEGER NOT NULL,
        uploaded_by TEXT
      )
      `
    )
    .run();
  await db
    .prepare(
      `
      CREATE INDEX IF NOT EXISTS idx_employee_i9_document_copies_verification
      ON employee_i9_document_copies(business_id, verification_id, uploaded_at)
      `
    )
    .run();
  await db
    .prepare(
      `
      CREATE TABLE IF NOT EXISTS employee_onboarding_sensitive_snapshots (
        id TEXT PRIMARY KEY,
        business_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        package_id TEXT NOT NULL,
        onboarding_item_id TEXT NOT NULL,
        source_vault_id TEXT,
        record_scope TEXT NOT NULL,
        record_type TEXT NOT NULL,
        encrypted_payload TEXT NOT NULL,
        payload_iv TEXT NOT NULL,
        payload_tag TEXT NOT NULL DEFAULT '',
        key_version TEXT NOT NULL,
        encryption_algorithm TEXT NOT NULL,
        display_last_four TEXT NOT NULL DEFAULT '',
        accepted_at INTEGER NOT NULL,
        accepted_by TEXT,
        locked_at INTEGER NOT NULL
      )
      `
    )
    .run();
  await db
    .prepare(
      `
      CREATE UNIQUE INDEX IF NOT EXISTS idx_employee_onboarding_sensitive_snapshot_item
      ON employee_onboarding_sensitive_snapshots(business_id, onboarding_item_id)
      `
    )
    .run();
  await db
    .prepare(
      `
      CREATE INDEX IF NOT EXISTS idx_employee_onboarding_sensitive_snapshot_package
      ON employee_onboarding_sensitive_snapshots(business_id, package_id, user_id)
      `
    )
    .run();
  employeeOnboardingTablesEnsured = true;
}

function emptyEmployeeProfile(userId: string): AdminEmployeeProfile {
  return {
    user_id: userId,
    real_name: '',
    phone: '',
    birthday: '',
    address_line_1: '',
    address_line_2: '',
    city: '',
    state: '',
    postal_code: '',
    emergency_contact_name: '',
    emergency_contact_phone: '',
    emergency_contact_relationship: ''
  };
}

export async function ensureUserInvitesTable(db: D1) {
  if (!dev) {
    userInvitesTableEnsured = true;
    return;
  }
  if (userInvitesTableEnsured) return;

  await db
    .prepare(
      `
      CREATE TABLE IF NOT EXISTS user_invites (
        id TEXT PRIMARY KEY,
        email TEXT NOT NULL,
        email_normalized TEXT NOT NULL,
        invite_code TEXT NOT NULL UNIQUE,
        invited_by TEXT,
        created_at INTEGER NOT NULL,
        expires_at INTEGER,
        used_at INTEGER,
        used_by_user_id TEXT,
        revoked_at INTEGER,
        FOREIGN KEY (invited_by) REFERENCES users(id) ON DELETE SET NULL,
        FOREIGN KEY (used_by_user_id) REFERENCES users(id) ON DELETE SET NULL
      )
      `
    )
    .run();

  await db
    .prepare(
      `
      CREATE INDEX IF NOT EXISTS idx_user_invites_email_normalized
      ON user_invites(email_normalized)
      `
    )
    .run();

  await db
    .prepare(
      `
      CREATE INDEX IF NOT EXISTS idx_user_invites_active
      ON user_invites(email_normalized, revoked_at, used_at, expires_at)
      `
    )
    .run();
  userInvitesTableEnsured = true;
}

function generateInviteCode() {
  return `INV-${crypto.randomUUID().replace(/-/g, '').slice(0, 12).toUpperCase()}`;
}

export async function loadAdminSections(db: D1, businessId: string) {
  await ensureTenantSchema(db);
  const sectionRows = await db
    .prepare(
      `
      SELECT
        s.id AS section_id,
        s.domain,
        s.slug,
        s.title,
        s.description,
        i.id AS item_id,
        i.content,
        i.details,
        i.amount,
        i.par_count,
        i.is_checked,
        i.sort_order
      FROM list_sections s
      LEFT JOIN list_items i ON i.section_id = s.id AND i.business_id = s.business_id
      WHERE s.domain IN ('preplists', 'inventory', 'orders')
        AND s.business_id = ?
      ORDER BY s.domain ASC, s.slug ASC, i.sort_order ASC, i.created_at ASC
      `
    )
    .bind(businessId)
    .all<AdminSectionRow>();

  const grouped = new Map<string, AdminSectionGroup>();
  for (const row of sectionRows.results ?? []) {
    if (!grouped.has(row.section_id)) {
      grouped.set(row.section_id, {
        id: row.section_id,
        domain: row.domain,
        slug: row.slug,
        title: row.title,
        description: row.description ?? '',
        items: []
      });
    }

    if (row.item_id) {
      grouped.get(row.section_id)?.items.push({
        id: row.item_id,
        content: row.content ?? '',
        details: row.details ?? '',
        amount: row.amount ?? 0,
        par_count: row.par_count ?? 0,
        is_checked: row.is_checked ?? 0,
        sort_order: row.sort_order ?? 0
      });
    }
  }

  const itemIds = Array.from(grouped.values()).flatMap((section) => section.items.map((item) => item.id));
  const attachmentsByItem = await loadItemAttachmentsForItems(db, businessId, 'list_item', itemIds);
  for (const section of grouped.values()) {
    section.items = section.items.map((item) => ({
      ...item,
      attachments: attachmentsByItem.get(item.id) ?? []
    }));
  }

  const sections = Array.from(grouped.values());
  return {
    preplists: sections.filter((section) => section.domain === 'preplists'),
    inventory: sections.filter((section) => section.domain === 'inventory'),
    orders: sections.filter((section) => section.domain === 'orders')
  };
}

export async function loadAdminChecklists(db: D1, businessId: string) {
  if (!(await tableExists(db, 'checklist_sections')) || !(await tableExists(db, 'checklist_items'))) {
    return [];
  }
  await ensureTenantSchema(db);

  const rows = await db
    .prepare(
      `
      SELECT
        s.id AS section_id,
        s.slug,
        s.title,
        i.id AS item_id,
        i.content,
        i.is_checked,
        i.sort_order
      FROM checklist_sections s
      LEFT JOIN checklist_items i ON i.section_id = s.id AND i.business_id = s.business_id
      WHERE s.business_id = ?
      ORDER BY s.slug ASC, i.sort_order ASC, i.created_at ASC
      `
    )
    .bind(businessId)
    .all<{
      section_id: string;
      slug: string;
      title: string;
      item_id: string | null;
      content: string | null;
      is_checked: number | null;
      sort_order: number | null;
    }>();

  const grouped = new Map<string, AdminChecklistGroup>();
  for (const row of rows.results ?? []) {
    if (!grouped.has(row.section_id)) {
      grouped.set(row.section_id, {
        id: row.section_id,
        slug: row.slug,
        title: row.title,
        items: []
      });
    }

    if (row.item_id) {
      grouped.get(row.section_id)?.items.push({
        id: row.item_id,
        content: row.content ?? '',
        amount: 0,
        par_count: 0,
        is_checked: row.is_checked ?? 0,
        sort_order: row.sort_order ?? 0
      });
    }
  }

  const itemIds = Array.from(grouped.values()).flatMap((section) => section.items.map((item) => item.id));
  const attachmentsByItem = await loadItemAttachmentsForItems(db, businessId, 'checklist_item', itemIds);
  for (const section of grouped.values()) {
    section.items = section.items.map((item) => ({
      ...item,
      attachments: attachmentsByItem.get(item.id) ?? []
    }));
  }

  return Array.from(grouped.values());
}

export async function loadAdminRecipes(db: D1, businessId: string) {
  await ensureTenantSchema(db);
  const recipes = await db
    .prepare(
      `
      SELECT id, title, category, ingredients, instructions, created_at
      FROM recipes
      WHERE business_id = ?
      ORDER BY created_at DESC
      `
    )
    .bind(businessId)
    .all();
  return recipes.results ?? [];
}

export const ADMIN_CREATOR_PAGE_SIZE = 25;

function creatorSearchText(value: string) {
  return value.trim().slice(0, 120);
}

function creatorPageNumber(requested: number, total: number) {
  const pageCount = Math.max(1, Math.ceil(total / ADMIN_CREATOR_PAGE_SIZE));
  const safeRequested = Number.isSafeInteger(requested) && requested > 0 ? requested : 1;
  return Math.min(safeRequested, pageCount);
}

const MENU_DOCUMENT_SQL = `(
  LOWER(TRIM(COALESCE(category, ''))) = 'menu'
  OR LOWER(TRIM(COALESCE(section, ''))) = 'menu'
  OR LOWER(TRIM(COALESCE(slug, ''))) LIKE 'menu%'
)`;

export async function loadAdminCreatorRecipePage(
  db: D1,
  businessId: string,
  category: string,
  search: string,
  requestedPage: number
): Promise<AdminCreatorPage<{
  id: number | string;
  title: string;
  category: string;
  ingredients: string;
  instructions: string;
  created_at: number;
}>> {
  await ensureTenantSchema(db);
  const normalizedCategory = normalizeCategoryName(category);
  if (!normalizedCategory) return { items: [], total: 0, page: 1, pageSize: ADMIN_CREATOR_PAGE_SIZE };

  const query = creatorSearchText(search);
  const count = await db.prepare(`
    SELECT COUNT(*) AS total
    FROM recipes
    WHERE business_id = ?
      AND LOWER(TRIM(COALESCE(category, ''))) = LOWER(TRIM(?))
      AND (? = '' OR INSTR(LOWER(COALESCE(title, '')), LOWER(?)) > 0)
  `).bind(businessId, normalizedCategory, query, query).first<{ total: number }>();
  const total = Number(count?.total ?? 0);
  const page = creatorPageNumber(requestedPage, total);
  const rows = total ? await db.prepare(`
    SELECT id, title, category, ingredients, instructions, created_at
    FROM recipes
    WHERE business_id = ?
      AND LOWER(TRIM(COALESCE(category, ''))) = LOWER(TRIM(?))
      AND (? = '' OR INSTR(LOWER(COALESCE(title, '')), LOWER(?)) > 0)
    ORDER BY title COLLATE NOCASE ASC, id ASC
    LIMIT ? OFFSET ?
  `).bind(businessId, normalizedCategory, query, query, ADMIN_CREATOR_PAGE_SIZE, (page - 1) * ADMIN_CREATOR_PAGE_SIZE)
    .all<{
      id: number | string;
      title: string;
      category: string;
      ingredients: string;
      instructions: string;
      created_at: number;
    }>() : { results: [] };

  return { items: rows.results ?? [], total, page, pageSize: ADMIN_CREATOR_PAGE_SIZE };
}

export async function loadAdminCreatorDocumentPage(
  db: D1,
  businessId: string,
  kind: 'documents' | 'menus',
  category: string,
  search: string,
  requestedPage: number
): Promise<AdminCreatorPage<AdminDocument>> {
  await ensureTenantSchema(db);
  const normalizedCategory = normalizeCategoryName(category);
  if (kind === 'documents' && !normalizedCategory) {
    return { items: [], total: 0, page: 1, pageSize: ADMIN_CREATOR_PAGE_SIZE };
  }

  const query = creatorSearchText(search);
  const kindCondition = kind === 'menus'
    ? MENU_DOCUMENT_SQL
    : `NOT ${MENU_DOCUMENT_SQL} AND LOWER(TRIM(COALESCE(category, ''))) = LOWER(TRIM(?))`;
  const kindValues = kind === 'menus' ? [] : [normalizedCategory];
  const count = await db.prepare(`
    SELECT COUNT(*) AS total
    FROM documents
    WHERE business_id = ? AND ${kindCondition}
      AND (? = '' OR INSTR(LOWER(COALESCE(title, '')), LOWER(?)) > 0)
  `).bind(businessId, ...kindValues, query, query).first<{ total: number }>();
  const total = Number(count?.total ?? 0);
  const page = creatorPageNumber(requestedPage, total);
  const rows = total ? await db.prepare(`
    SELECT id, slug, title, section, category, content, file_url, is_active
    FROM documents
    WHERE business_id = ? AND ${kindCondition}
      AND (? = '' OR INSTR(LOWER(COALESCE(title, '')), LOWER(?)) > 0)
    ORDER BY updated_at DESC, title ASC, id ASC
    LIMIT ? OFFSET ?
  `).bind(businessId, ...kindValues, query, query, ADMIN_CREATOR_PAGE_SIZE, (page - 1) * ADMIN_CREATOR_PAGE_SIZE)
    .all<AdminDocument>() : { results: [] };

  return { items: rows.results ?? [], total, page, pageSize: ADMIN_CREATOR_PAGE_SIZE };
}

export async function searchAdminCreatorAttachmentTargets(
  db: D1,
  businessId: string,
  type: 'recipe' | 'document',
  category: string,
  search: string,
  requestedPage: number
): Promise<AdminCreatorPage<AdminCreatorAttachmentTarget>> {
  await ensureTenantSchema(db);
  const normalizedCategory = normalizeCategoryName(category);
  if (!normalizedCategory) return { items: [], total: 0, page: 1, pageSize: ADMIN_CREATOR_PAGE_SIZE };

  const query = creatorSearchText(search);
  const table = type === 'recipe' ? 'recipes' : 'documents';
  const categoryCondition = type === 'recipe'
    ? `LOWER(TRIM(COALESCE(category, ''))) = LOWER(TRIM(?))`
    : `NOT ${MENU_DOCUMENT_SQL} AND LOWER(TRIM(COALESCE(category, ''))) = LOWER(TRIM(?))`;
  const count = await db.prepare(`
    SELECT COUNT(*) AS total
    FROM ${table}
    WHERE business_id = ? AND ${categoryCondition}
      AND (? = '' OR INSTR(LOWER(COALESCE(title, '')), LOWER(?)) > 0)
  `).bind(businessId, normalizedCategory, query, query).first<{ total: number }>();
  const total = Number(count?.total ?? 0);
  const page = creatorPageNumber(requestedPage, total);
  const rows = total ? await db.prepare(`
    SELECT CAST(id AS TEXT) AS id, title
    FROM ${table}
    WHERE business_id = ? AND ${categoryCondition}
      AND (? = '' OR INSTR(LOWER(COALESCE(title, '')), LOWER(?)) > 0)
    ORDER BY title COLLATE NOCASE ASC, id ASC
    LIMIT ? OFFSET ?
  `).bind(businessId, normalizedCategory, query, query, ADMIN_CREATOR_PAGE_SIZE, (page - 1) * ADMIN_CREATOR_PAGE_SIZE)
    .all<{ id: string; title: string }>() : { results: [] };

  const prefix = type === 'recipe' ? 'recipe:' : 'document:';
  return {
    items: (rows.results ?? []).map((row) => ({ id: prefix + row.id, title: row.title })),
    total,
    page,
    pageSize: ADMIN_CREATOR_PAGE_SIZE
  };
}

export async function loadAdminCreatorCatalog(db: D1, businessId: string): Promise<AdminCreatorCatalog> {
  await ensureTenantSchema(db);
  const preplists = new Set<string>();
  const inventory = new Set<string>();
  const orders = new Set<string>();
  const recipes = new Map<string, string>();
  const documents = new Map<string, string>();
  const recipeCountsByCategory: Record<string, number> = {};
  const documentCountsByCategory: Record<string, number> = {};
  let recipeTotal = 0;
  let documentTotal = 0;
  let menuTotal = 0;
  const addRecipeCategory = (value: string) => {
    const category = normalizeCategoryName(value);
    if (category) recipes.set(category.toLowerCase(), category);
  };
  const addDocumentCategory = (value: string) => {
    const category = normalizeCategoryName(value);
    if (category) documents.set(category.toLowerCase(), category);
  };

  try {
    const listRows = await db
      .prepare(
        `
        SELECT domain, title
        FROM list_sections
        WHERE domain IN ('preplists', 'inventory', 'orders')
          AND business_id = ?
        ORDER BY title ASC
        `
      )
      .bind(businessId)
      .all<{ domain: 'preplists' | 'inventory' | 'orders'; title: string }>();

    for (const row of listRows.results ?? []) {
      const title = String(row.title ?? '').trim();
      if (!title) continue;
      if (row.domain === 'preplists') preplists.add(title);
      if (row.domain === 'inventory') inventory.add(title);
      if (row.domain === 'orders') orders.add(title);
    }
  } catch {
    // Leave empty when list tables are unavailable.
  }

  try {
    const recipeRows = await db
      .prepare(
        `
        SELECT MIN(TRIM(COALESCE(category, ''))) AS category, COUNT(*) AS total
        FROM recipes
        WHERE business_id = ?
        GROUP BY LOWER(TRIM(COALESCE(category, '')))
        ORDER BY category ASC
        `
      )
      .bind(businessId)
      .all<{ category: string; total: number }>();
    for (const row of recipeRows.results ?? []) {
      const category = String(row.category ?? '');
      const total = Number(row.total ?? 0);
      recipeTotal += total;
      addRecipeCategory(category);
      const key = normalizeCategoryName(category).toLowerCase();
      if (key) recipeCountsByCategory[key] = (recipeCountsByCategory[key] ?? 0) + total;
    }
  } catch {
    // Leave empty when recipe table is unavailable.
  }

  try {
    const documentRows = await db.prepare(`
      SELECT
        MIN(TRIM(COALESCE(category, ''))) AS category,
        CASE WHEN
          LOWER(TRIM(COALESCE(category, ''))) = 'menu'
          OR LOWER(TRIM(COALESCE(section, ''))) = 'menu'
          OR LOWER(TRIM(COALESCE(slug, ''))) LIKE 'menu%'
        THEN 1 ELSE 0 END AS is_menu,
        COUNT(*) AS total
      FROM documents
      WHERE business_id = ?
      GROUP BY LOWER(TRIM(COALESCE(category, ''))), is_menu
    `).bind(businessId).all<{ category: string; is_menu: number; total: number }>();

    for (const row of documentRows.results ?? []) {
      const category = String(row.category ?? '');
      const total = Number(row.total ?? 0);
      if (row.is_menu === 1) {
        menuTotal += total;
        continue;
      }

      documentTotal += total;
      addDocumentCategory(category);
      const key = normalizeCategoryName(category).toLowerCase();
      if (key) documentCountsByCategory[key] = (documentCountsByCategory[key] ?? 0) + total;
    }
  } catch {
    // Leave empty when document tables are unavailable.
  }

  try {
    await ensureCreatorCategoryRegistry(db);
    const registryRows = await db
      .prepare(
        `
        SELECT editor_type, category
        FROM creator_category_registry
        WHERE business_id = ?
        ORDER BY category ASC
        `
      )
      .bind(businessId)
      .all<{ editor_type: string; category: string }>();

    for (const row of registryRows.results ?? []) {
      const category = String(row.category ?? '').trim();
      if (!category) continue;
      if (row.editor_type === 'recipe') addRecipeCategory(category);
      if (row.editor_type === 'document') addDocumentCategory(category);
    }
  } catch {
    // Leave empty when registry table is unavailable.
  }

  return {
    preplists: Array.from(preplists.values()),
    inventory: Array.from(inventory.values()),
    orders: Array.from(orders.values()),
    recipes: Array.from(recipes.values()).sort((a, b) => a.localeCompare(b)),
    documents: Array.from(documents.values()).sort((a, b) => a.localeCompare(b)),
    recipeCountsByCategory,
    documentCountsByCategory,
    recipeTotal,
    documentTotal,
    menuTotal
  };
}

export async function loadAdminDocumentCategories(db: D1, businessId: string) {
  await ensureTenantSchema(db);
  await ensureCreatorCategoryRegistry(db);

  const rows = await db
    .prepare(
      `
      SELECT category
      FROM creator_category_registry
      WHERE business_id = ?
        AND editor_type = 'document'
      ORDER BY category ASC
      `
    )
    .bind(businessId)
    .all<{ category: string }>();

  return Array.from(
    new Set(
      (rows.results ?? [])
        .map((row) => String(row.category ?? '').trim())
        .filter((category) => category.toLowerCase() !== 'menu')
        .filter(Boolean)
    )
  );
}

export async function loadAdminRecipeCategories(db: D1, businessId: string) {
  await ensureTenantSchema(db);
  await ensureCreatorCategoryRegistry(db);

  const rows = await db
    .prepare(
      `
      SELECT category
      FROM creator_category_registry
      WHERE business_id = ?
        AND editor_type = 'recipe'
      ORDER BY category ASC
      `
    )
    .bind(businessId)
    .all<{ category: string }>();

  return Array.from(
    new Set(
      (rows.results ?? [])
        .map((row) => normalizeCategoryName(String(row.category ?? '')))
        .filter(Boolean)
    )
  );
}

export async function loadAdminTodos(db: D1, businessId: string) {
  await ensureTenantSchema(db);
  const todos = await db
    .prepare(
      `
      SELECT
        t.id,
        t.title,
        t.description,
        t.completed_at,
        t.created_at,
        ta.user_id AS assigned_to,
        u.display_name AS assigned_name,
        u.email AS assigned_email
      FROM todos t
      LEFT JOIN todo_assignments ta ON ta.todo_id = t.id
      LEFT JOIN users u ON u.id = ta.user_id
      WHERE t.business_id = ?
      ORDER BY t.created_at DESC
      `
    )
    .bind(businessId)
    .all<AdminTodo>();
  return todos.results ?? [];
}

export async function loadAdminReminders(db: D1, businessId: string) {
  await ensureTenantSchema(db);
  if (!(await tableExists(db, 'admin_reminders'))) return [];

  const reminders = await db
    .prepare(
      `
      SELECT id, content, created_at, updated_at
      FROM admin_reminders
      WHERE business_id = ?
      ORDER BY updated_at DESC, created_at DESC
      `
    )
    .bind(businessId)
    .all<AdminReminder>();
  return reminders.results ?? [];
}

export async function loadAdminUsers(db: D1, businessId: string) {
  await ensureBusinessSchema(db);
  await ensureScheduleSchema(db);
  await ensureTenantSchema(db, true);

  const hasIsActive = await usersHasIsActiveColumn(db);
  const result = hasIsActive
    ? await db
        .prepare(
          `
          SELECT
            u.id,
            u.display_name,
            u.email,
            COALESCE(bu.role, 'staff') AS role,
            COALESCE(bp.base_template, bu.permission_template, bu.role, 'staff') AS permission_template,
            bp.id AS position_id,
            bp.name AS position_name,
            bp.account_type AS position_account_type,
            bp.base_template AS position_base_template,
            CASE WHEN COALESCE(u.is_active, 1) = 1 AND COALESCE(bu.is_active, 1) = 1 THEN 1 ELSE 0 END AS is_active
          FROM business_users bu
          JOIN users u ON u.id = bu.user_id
          LEFT JOIN business_positions bp ON bp.id = bu.position_id AND bp.business_id = bu.business_id
          WHERE bu.business_id = ?
          ORDER BY COALESCE(u.display_name, u.email) ASC
          `
        )
        .bind(businessId)
        .all<AdminUser>()
    : await db
        .prepare(
          `
          SELECT
            u.id,
            u.display_name,
            u.email,
            COALESCE(bu.role, 'staff') AS role,
            COALESCE(bp.base_template, bu.permission_template, bu.role, 'staff') AS permission_template,
            bp.id AS position_id,
            bp.name AS position_name,
            bp.account_type AS position_account_type,
            bp.base_template AS position_base_template,
            COALESCE(bu.is_active, 1) AS is_active
          FROM business_users bu
          JOIN users u ON u.id = bu.user_id
          LEFT JOIN business_positions bp ON bp.id = bu.position_id AND bp.business_id = bu.business_id
          WHERE bu.business_id = ?
          ORDER BY COALESCE(u.display_name, u.email) ASC
          `
        )
        .bind(businessId)
        .all<AdminUser>();

  const users = result.results ?? [];
  const [approvalsByUser, departments, capabilityOverrideRows, positions] = await Promise.all([
    loadScheduleDepartmentApprovalsByUser(
      db,
      users.map((user) => user.id),
      businessId
    ),
    loadScheduleDepartments(db, businessId),
    db
      .prepare(
        `
        SELECT user_id, permission_key, is_enabled
        FROM employee_role_permissions
        WHERE business_id = ?
        `
      )
      .bind(businessId)
      .all<{ user_id: string; permission_key: string; is_enabled: number }>(),
    loadBusinessPositions(db, businessId, true)
  ]);
  const positionsById = new Map(positions.map((position) => [position.id, position]));
  const validCapabilities = new Set<string>(ALL_BUSINESS_CAPABILITIES);
  const capabilityOverridesByUser = new Map<string, BusinessCapabilityOverrides>();
  for (const row of capabilityOverrideRows.results ?? []) {
    if (!validCapabilities.has(row.permission_key)) continue;
    const overrides = capabilityOverridesByUser.get(row.user_id) ?? {};
    overrides[row.permission_key as BusinessCapability] = row.is_enabled === 1;
    capabilityOverridesByUser.set(row.user_id, overrides);
  }

  return users.map((user) => ({
    ...user,
    approved_departments:
      (approvalsByUser.get(user.id) ?? []).length > 0 || !isBusinessAdminRole(user.role)
        ? approvalsByUser.get(user.id) ?? []
        : departments,
    capability_overrides: capabilityOverridesByUser.get(user.id) ?? {},
    effective_capabilities: resolveBusinessCapabilities(
      user.role,
      user.permission_template,
      capabilityOverridesByUser.get(user.id) ?? {},
      user.position_id ? positionsById.get(user.position_id)?.capability_overrides ?? {} : {}
    )
  }));
}

export async function loadAdminInvites(db: D1, businessId: string) {
  await ensureBusinessSchema(db);

  const invites = await db
    .prepare(
      `
      SELECT
        bi.id,
        bi.email,
        bi.invite_code,
        bi.role,
        COALESCE(bp.base_template, bi.permission_template, bi.role, 'staff') AS permission_template,
        bp.id AS position_id,
        bp.name AS position_name,
        bi.employment_type,
        bi.job_title,
        bi.department,
        bi.primary_schedule_department,
        bi.schedule_departments_json,
        bi.start_date,
        bi.pay_type,
        bi.onboarding_required,
        bi.created_at,
        bi.expires_at,
        bi.used_at,
        bi.revoked_at
      FROM business_invites bi
      LEFT JOIN business_positions bp ON bp.id = bi.position_id AND bp.business_id = bi.business_id
      WHERE bi.business_id = ?
      ORDER BY
        CASE
          WHEN bi.revoked_at IS NULL AND bi.used_at IS NULL THEN 0
          WHEN bi.used_at IS NOT NULL THEN 1
          ELSE 2
        END ASC,
        bi.created_at DESC
      `
    )
    .bind(businessId)
    .all<AdminInvite>();

  return (invites.results ?? []).map((invite) => ({
    ...invite,
    schedule_departments: parseScheduleDepartmentsJson(
      (invite as AdminInvite & { schedule_departments_json?: string }).schedule_departments_json,
      invite.primary_schedule_department || invite.department
    )
  }));
}

function normalizeInviteAccessType(value: string) {
  const normalized = normalizeBusinessRole(value);
  return normalized === 'user' ? 'staff' : normalized;
}

function canManageUserPermissions(locals: App.Locals) {
  return hasBusinessCapability(
    locals.businessRole,
    locals.businessPermissionTemplate,
    'manage_permissions',
    locals.businessCapabilities
  );
}

function canManageManagerAccounts(locals: App.Locals) {
  return (
    isOwnerRole(locals.businessRole) ||
    hasBusinessCapability(
      locals.businessRole,
      locals.businessPermissionTemplate,
      'manage_managers',
      locals.businessCapabilities
    )
  );
}

function normalizePositionAccountType(value: string): BusinessPosition['account_type'] {
  const normalized = normalizeBusinessRole(value);
  if (normalized === 'manager' || normalized === 'external') return normalized;
  return 'staff';
}

async function loadTenantPosition(db: D1, businessId: string, positionId: string) {
  return db
    .prepare(
      `
      SELECT id, business_id, name, description, account_type, base_template,
        is_active, sort_order
      FROM business_positions
      WHERE id = ? AND business_id = ?
      LIMIT 1
      `
    )
    .bind(positionId, businessId)
    .first<Omit<BusinessPosition, 'capability_overrides' | 'effective_capabilities'>>();
}

async function validatePositionAssignmentAuthority(
  db: D1,
  businessId: string,
  position: Omit<BusinessPosition, 'capability_overrides' | 'effective_capabilities'>,
  locals: App.Locals,
  capturedOverrides?: BusinessCapabilityOverrides
) {
  if (isOwnerRole(locals.businessRole)) return null;
  const positionOverrides = capturedOverrides ?? await loadPositionCapabilityOverrides(db, businessId, position.id);
  const effectiveCapabilities = resolveBusinessCapabilities(
    position.account_type,
    position.base_template,
    {},
    positionOverrides
  );
  if (effectiveCapabilities.includes('manage_managers')) {
    return 'Only the owner can assign Manage Managers access.';
  }
  const actorCapabilities = new Set(locals.businessCapabilities ?? []);
  if (effectiveCapabilities.some((capability) => !actorCapabilities.has(capability))) {
    return 'You cannot assign a position containing access you do not hold.';
  }
  return null;
}

function selectedPositionCapabilities(formData: FormData) {
  return new Set(
    formData
      .getAll('capabilities')
      .map((value) => String(value ?? '').trim())
      .filter((value): value is BusinessCapability =>
        ALL_BUSINESS_CAPABILITIES.includes(value as BusinessCapability)
      )
  );
}

function planPositionCapabilityOverrides(
  db: D1,
  businessId: string,
  positionId: string,
  accountType: BusinessPosition['account_type'],
  selected: Set<BusinessCapability>,
  authority: NonNullable<Awaited<ReturnType<typeof readHrFileAuthority>>>,
  current: BusinessCapabilityOverrides = {}
) {
  const actorIsOwner = isOwnerRole(authority.role);
  const actorCapabilities = new Set(authority.capabilities);
  const defaults = new Set(
    resolveBusinessCapabilities(accountType, defaultPermissionTemplateForRole(accountType))
  );
  const now = Math.floor(Date.now() / 1000);
  const overrides: BusinessCapabilityOverrides = { ...current };
  const operations: Array<(auditId: string) => ReturnType<D1['prepare']>> = [];
  for (const capability of ALL_BUSINESS_CAPABILITIES) {
    if (capability === 'manage_devices' && !isAppFeatureReleased('temps')) continue;
    if (!actorIsOwner && (capability === 'manage_managers' || !actorCapabilities.has(capability))) {
      continue;
    }
    const desired = selected.has(capability);
    if (desired === defaults.has(capability)) {
      delete overrides[capability];
      operations.push((auditId) =>
        db
          .prepare(
            `DELETE FROM business_position_permissions
             WHERE business_id = ? AND position_id = ? AND permission_key = ? AND ${hrFileWriteGuard}`
          )
          .bind(businessId, positionId, capability, auditId)
      );
    } else {
      overrides[capability] = desired;
      operations.push((auditId) =>
        db
          .prepare(
            `
            INSERT INTO business_position_permissions (
              business_id, position_id, permission_key, is_enabled, updated_by, updated_at
            )
            SELECT ?, ?, ?, ?, ?, ? WHERE ${hrFileWriteGuard}
            ON CONFLICT(business_id, position_id, permission_key) DO UPDATE SET
              is_enabled = excluded.is_enabled,
              updated_by = excluded.updated_by,
              updated_at = excluded.updated_at
            `
          )
          .bind(
            businessId,
            positionId,
            capability,
            desired ? 1 : 0,
            authority.actor,
            now,
            auditId
          )
      );
    }
  }
  return { overrides, writes: (auditId: string) => operations.map((operation) => operation(auditId)) };
}

function canManageEmployeeRecords(locals: App.Locals) {
  return hasBusinessCapability(
    locals.businessRole,
    locals.businessPermissionTemplate,
    'manage_people',
    locals.businessCapabilities
  );
}

function canManageEmployeeOnboarding(locals: App.Locals) {
  return hasBusinessCapability(
    locals.businessRole,
    locals.businessPermissionTemplate,
    'manage_onboarding',
    locals.businessCapabilities
  );
}

function canReviewEmployeeOnboarding(locals: App.Locals) {
  return hasBusinessCapability(
    locals.businessRole,
    locals.businessPermissionTemplate,
    'review_onboarding',
    locals.businessCapabilities
  );
}

function canManageHrSetup(locals: App.Locals) {
  return hasBusinessCapability(
    locals.businessRole,
    locals.businessPermissionTemplate,
    'manage_hr_setup',
    locals.businessCapabilities
  );
}

function isOwnerRole(role: string | null | undefined) {
  return normalizeBusinessRole(role) === 'owner';
}

function isManagerRole(role: string | null | undefined) {
  return normalizeBusinessRole(role) === 'manager';
}

function parseScheduleDepartmentsJson(value: string | null | undefined, fallback = '') {
  try {
    const parsed = JSON.parse(value || '[]');
    if (Array.isArray(parsed)) {
      const cleaned = parsed.map((item) => String(item ?? '').trim()).filter(Boolean);
      if (cleaned.length > 0) return Array.from(new Set(cleaned));
    }
  } catch {
    // Fall back to the legacy single-department fields below.
  }
  const normalizedFallback = fallback.trim();
  return normalizedFallback ? [normalizedFallback] : [];
}

export function getAdminEmailStatus(env?: EmailEnv | null): AdminEmailStatus {
  return {
    emailConfigured: isEmailConfigured(env)
  };
}

export async function loadAdminAssignableUsers(db: D1, businessId: string) {
  await ensureBusinessSchema(db);
  const hasIsActive = await usersHasIsActiveColumn(db);
  const users = hasIsActive
    ? await db
        .prepare(
          `
          SELECT
            u.id,
            display_name,
            email
          FROM users u
          JOIN business_users bu ON bu.user_id = u.id
          WHERE bu.business_id = ?
            AND COALESCE(bu.is_active, 1) = 1
            AND COALESCE(u.is_active, 1) = 1
          ORDER BY COALESCE(display_name, email) ASC
          `
        )
        .bind(businessId)
        .all<AdminAssignableUser>()
    : await db
        .prepare(
          `
          SELECT
            u.id,
            display_name,
            email
          FROM users u
          JOIN business_users bu ON bu.user_id = u.id
          WHERE bu.business_id = ?
            AND COALESCE(bu.is_active, 1) = 1
          ORDER BY COALESCE(display_name, email) ASC
          `
        )
        .bind(businessId)
        .all<AdminAssignableUser>();

  return users.results ?? [];
}

export async function loadAdminEmployeeProfile(db: D1, userId: string, businessId = '') {
  await ensureEmployeeProfilesTable(db);

  const profile = await db
    .prepare(
      `
      SELECT
        user_id,
        real_name,
        phone,
        birthday,
        address_line_1,
        address_line_2,
        city,
        state,
        postal_code,
        emergency_contact_name,
        emergency_contact_phone,
        emergency_contact_relationship
      FROM employee_profiles
      WHERE user_id = ? AND business_id = ?
      LIMIT 1
      `
    )
    .bind(userId, businessId)
    .first<AdminEmployeeProfile>();

  return profile ?? emptyEmployeeProfile(userId);
}

export type EmployeePosPermissions = {
  pos_external_id: string;
  can_clock_in: number;
  can_use_pos: number;
  can_open_cash_drawer: number;
  can_refund: number;
  can_void: number;
  can_manager_override: number;
};

export type EmployeeCertification = {
  id: string;
  certification_type: string;
  title: string;
  issuer: string;
  certificate_number: string;
  file_url: string;
  file_name: string;
  issued_at: number | null;
  expires_at: number | null;
  status: string;
  reviewed_at: number | null;
  created_at: number;
  updated_at: number;
};

export type EmployeeVerificationCheck = {
  id: string;
  check_type: string;
  status: string;
  provider_reference: string;
  result_summary: string;
  requested_at: number | null;
  completed_at: number | null;
  reviewed_at: number | null;
  created_at: number;
  updated_at: number;
};

export type EmployeeDocumentAccessAudit = {
  id: string;
  action: string;
  actor_name: string | null;
  actor_email: string | null;
  created_at: number;
};

export type EmployeeComplianceDocument = {
  id: string;
  document_type: string;
  status: string;
  file_url: string;
  file_name: string;
  signed_name: string;
  submitted_at: number | null;
  reviewed_at: number | null;
  locked_at: number | null;
  updated_at: number;
};

export type EmployeeEmploymentRecord = {
  employment_status: string;
  employment_type: string;
  job_title: string;
  department: string;
  primary_schedule_department: string;
  hire_date: string;
  start_date: string;
  termination_date: string;
  pay_type: string;
  manager_user_id: string | null;
};

export async function loadEmployeeEmploymentRecord(db: D1, userId: string, businessId: string) {
  const record = await db
    .prepare(
      `
      SELECT employment_status, employment_type, job_title, department,
        primary_schedule_department, hire_date, start_date, termination_date,
        pay_type, manager_user_id
      FROM employee_employment_records
      WHERE business_id = ? AND user_id = ?
      LIMIT 1
      `
    )
    .bind(businessId, userId)
    .first<EmployeeEmploymentRecord>();

  return record ?? {
    employment_status: 'active',
    employment_type: 'employee',
    job_title: '',
    department: '',
    primary_schedule_department: '',
    hire_date: '',
    start_date: '',
    termination_date: '',
    pay_type: '',
    manager_user_id: null
  };
}

function emptyEmployeePosPermissions(): EmployeePosPermissions {
  return {
    pos_external_id: '',
    can_clock_in: 1,
    can_use_pos: 0,
    can_open_cash_drawer: 0,
    can_refund: 0,
    can_void: 0,
    can_manager_override: 0
  };
}

export async function loadEmployeeHrPosAccess(db: D1, userId: string, businessId = '') {
  const [pos, certifications, verificationChecks, directHrAccess, documentAudit, complianceDocuments] = await Promise.all([
    db
      .prepare(
        `
        SELECT
          pos_external_id,
          can_clock_in,
          can_use_pos,
          can_open_cash_drawer,
          can_refund,
          can_void,
          can_manager_override
        FROM employee_pos_permissions
        WHERE business_id = ? AND user_id = ?
        LIMIT 1
        `
      )
      .bind(businessId, userId)
      .first<EmployeePosPermissions>(),
    db
      .prepare(
        `
        SELECT
          id,
          certification_type,
          title,
          issuer,
          certificate_number,
          file_url,
          file_name,
          issued_at,
          expires_at,
          status,
          reviewed_at,
          created_at,
          updated_at
        FROM employee_certifications
        WHERE business_id = ? AND user_id = ?
        ORDER BY COALESCE(expires_at, updated_at) ASC, updated_at DESC
        `
      )
      .bind(businessId, userId)
      .all<EmployeeCertification>(),
    db
      .prepare(
        `
        SELECT
          id,
          check_type,
          status,
          provider_reference,
          result_summary,
          requested_at,
          completed_at,
          reviewed_at,
          created_at,
          updated_at
        FROM employee_verification_checks
        WHERE business_id = ? AND user_id = ?
        ORDER BY updated_at DESC
        `
      )
      .bind(businessId, userId)
      .all<EmployeeVerificationCheck>(),
    db
      .prepare(
        `
        SELECT is_enabled
        FROM employee_role_permissions
        WHERE business_id = ? AND user_id = ? AND permission_key = ?
        LIMIT 1
        `
      )
      .bind(businessId, userId, HR_SENSITIVE_PERMISSION)
      .first<{ is_enabled: number }>(),
    db
      .prepare(
        `
        SELECT
          audit.id,
          audit.action,
          actor.display_name AS actor_name,
          actor.email AS actor_email,
          audit.created_at
        FROM employee_document_access_audit audit
        LEFT JOIN users actor ON actor.id = audit.actor_user_id
        WHERE audit.business_id = ? AND audit.user_id = ?
        ORDER BY audit.created_at DESC
        LIMIT 12
        `
      )
      .bind(businessId, userId)
      .all<EmployeeDocumentAccessAudit>(),
    db
      .prepare(
        `
        SELECT id, document_type, status, file_url, file_name, signed_name,
          submitted_at, reviewed_at, locked_at, updated_at
        FROM employee_compliance_documents
        WHERE business_id = ? AND user_id = ?
        ORDER BY updated_at DESC
        `
      )
      .bind(businessId, userId)
      .all<EmployeeComplianceDocument>()
  ]);

  return {
    pos: pos ?? emptyEmployeePosPermissions(),
    certifications: certifications.results ?? [],
    verificationChecks: verificationChecks.results ?? [],
    directHrAccess: directHrAccess?.is_enabled === 1,
    documentAudit: documentAudit.results ?? [],
    complianceDocuments: complianceDocuments.results ?? []
  };
}

export async function loadPendingEmployeeProfileEditRequest(db: D1, userId: string, businessId = '') {
  await ensureEmployeeProfileEditRequestsTable(db);

  const request = await db
    .prepare(
      `
      SELECT
        id,
        user_id,
        requested_real_name,
        requested_birthday,
        status,
        manager_note,
        requested_at,
        resolved_at,
        resolved_by
      FROM employee_profile_edit_requests
      WHERE user_id = ? AND business_id = ? AND status = 'pending'
      ORDER BY requested_at DESC
      LIMIT 1
      `
    )
    .bind(userId, businessId)
    .first<EmployeeProfileEditRequest>();

  return request ?? null;
}

function normalizeStateLabel(value: string | null | undefined) {
  return String(value ?? '').trim().toUpperCase().slice(0, 24);
}

async function loadBusinessRegisteredState(db: D1, businessId: string) {
  await ensureBusinessSchema(db);
  const row = await db
    .prepare(`SELECT address_state FROM businesses WHERE id = ? LIMIT 1`)
    .bind(businessId)
    .first<{ address_state: string | null }>();
  return normalizeStateLabel(row?.address_state);
}

type DefaultEmployeeOnboardingItem = {
  item_type: EmployeeOnboardingItem['item_type'];
  form_key: string;
  title: string;
  description: string;
  source_file_url: string;
  source_file_name: string;
  sort_order: number;
};

function defaultEmployeeOnboardingItems(_state = ''): DefaultEmployeeOnboardingItem[] {
  const items: DefaultEmployeeOnboardingItem[] = [
    {
      item_type: 'form',
      form_key: 'personal_information',
      title: 'Personal information',
      description: 'Complete legal name, birthday, phone, and home address.',
      source_file_url: '',
      source_file_name: '',
      sort_order: 0
    },
    {
      item_type: 'form',
      form_key: 'emergency_contact',
      title: 'Emergency contact',
      description: 'Add the emergency contact the business should use if needed.',
      source_file_url: '',
      source_file_name: '',
      sort_order: 1
    },
    {
      item_type: 'form',
      form_key: 'payroll_setup',
      title: 'Payroll setup',
      description: 'Confirm worker classification, start date, pay type, and direct deposit authorization details.',
      source_file_url: '',
      source_file_name: '',
      sort_order: 2
    },
    {
      item_type: 'document',
      form_key: 'federal_w4',
      title: 'Federal W-4',
      description: 'Complete and sign the current official federal Form W-4, then upload the completed PDF.',
      source_file_url: '',
      source_file_name: '',
      sort_order: 4
    }
  ];

  return items;
}

type EmployeeOnboardingPacketTemplateItem = DefaultEmployeeOnboardingItem | EmployeeOnboardingTemplateItem;

function onboardingTemplateIdentity(item: Pick<EmployeeOnboardingPacketTemplateItem, 'form_key' | 'title'>) {
  if (item.form_key) return `form:${item.form_key}`;
  return `custom:${normalizeComplianceKey(item.title)}`;
}

function canIncludeOnboardingTemplateItem(item: EmployeeOnboardingPacketTemplateItem) {
  if (item.form_key === 'federal_i9') return false;
  if ('is_active' in item && item.is_active !== 1) return false;
  if (item.item_type === 'acknowledgement' && !item.source_file_url) return false;
  if (item.form_key === 'state_withholding' && !item.source_file_url) return false;
  return true;
}

function composeEmployeeOnboardingPacket(
  templateItems: EmployeeOnboardingTemplateItem[],
  state = ''
): EmployeeOnboardingPacketTemplateItem[] {
  const defaults = defaultEmployeeOnboardingItems(state);
  const configuredByIdentity = new Map(
    templateItems.map((item) => [onboardingTemplateIdentity(item), item] as const)
  );
  const standardIdentities = new Set(defaults.map(onboardingTemplateIdentity));
  const packetItems: EmployeeOnboardingPacketTemplateItem[] = [];

  for (const item of defaults) {
    const configured = configuredByIdentity.get(onboardingTemplateIdentity(item));
    const selected = configured ?? item;
    if (canIncludeOnboardingTemplateItem(selected)) packetItems.push(selected);
  }

  for (const item of templateItems) {
    if (standardIdentities.has(onboardingTemplateIdentity(item))) continue;
    if (canIncludeOnboardingTemplateItem(item)) packetItems.push(item);
  }

  return packetItems.sort((left, right) => left.sort_order - right.sort_order);
}

export function buildEmployeeOnboardingRecommendations(state = '') {
  return defaultEmployeeOnboardingItems(state).map((item) => ({
    title: item.title,
    type: item.item_type,
    description: item.description,
    needsUpload: item.item_type === 'document'
  }));
}

export async function loadEmployeeOnboardingRecommendations(db: D1, businessId: string) {
  const state = await loadBusinessRegisteredState(db, businessId);
  return {
    state,
    items: buildEmployeeOnboardingRecommendations(state)
  };
}

type ComplianceClassification = {
  requirementKey: string;
  title: string;
  category: string;
  documentType: string;
  requiresDocument: boolean;
  requiresSignature: boolean;
  retentionYears: number | null;
  sensitiveScope: string | null;
  sensitiveRecordType: string | null;
};

function normalizeComplianceKey(value: string) {
  return (
    value
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 80) || 'general'
  );
}

function classifyOnboardingComplianceItem(item: {
  item_type: EmployeeOnboardingItem['item_type'];
  form_key: string;
  title: string;
}) {
  const title = item.title.trim();
  const lower = `${item.form_key} ${title}`.toLowerCase();
  const base = {
    title,
    requiresDocument: item.item_type === 'document',
    requiresSignature: item.item_type === 'form' || item.item_type === 'acknowledgement',
    retentionYears: null,
    sensitiveScope: null,
    sensitiveRecordType: null
  } satisfies Omit<ComplianceClassification, 'requirementKey' | 'category' | 'documentType'>;

  if (item.form_key === 'personal_information') {
    return {
      ...base,
      requirementKey: 'personal_information',
      category: 'profile',
      documentType: 'personal_information',
      sensitiveScope: 'personal',
      sensitiveRecordType: 'profile'
    };
  }
  if (item.form_key === 'emergency_contact') {
    return {
      ...base,
      requirementKey: 'emergency_contact',
      category: 'profile',
      documentType: 'emergency_contact',
      sensitiveScope: 'personal',
      sensitiveRecordType: 'emergency_contact'
    };
  }
  if (item.form_key === 'payroll_setup') {
    return {
      ...base,
      requirementKey: 'payroll_setup',
      category: 'payroll',
      documentType: 'payroll_setup',
      retentionYears: 4,
      sensitiveScope: 'bank',
      sensitiveRecordType: 'direct_deposit'
    };
  }
  if (lower.includes('i-9') || lower.includes('employment eligibility')) {
    return {
      ...base,
      requirementKey: 'i9_employment_eligibility',
      category: 'employment_eligibility',
      documentType: 'i9',
      sensitiveScope: 'identity',
      sensitiveRecordType: 'employment_eligibility'
    };
  }
  if (lower.includes('tax') || lower.includes('w-4') || lower.includes('withholding')) {
    return {
      ...base,
      requirementKey: 'tax_withholding',
      category: 'tax',
      documentType: 'tax_withholding',
      retentionYears: 4,
      sensitiveScope: 'tax',
      sensitiveRecordType: 'withholding'
    };
  }
  if (lower.includes('handbook')) {
    return {
      ...base,
      requirementKey: 'handbook_acknowledgement',
      category: 'policy',
      documentType: 'handbook_acknowledgement'
    };
  }
  if (lower.includes('food') || lower.includes('safety')) {
    return {
      ...base,
      requirementKey: 'food_safety_acknowledgement',
      category: 'certification',
      documentType: 'food_safety'
    };
  }

  return {
    ...base,
    requirementKey: normalizeComplianceKey(`${item.item_type}_${item.form_key || title}`),
    category: item.item_type === 'document' ? 'document' : item.item_type,
    documentType: normalizeComplianceKey(item.form_key || title)
  };
}

function complianceStatusFromOnboardingStatus(status: EmployeeOnboardingItem['status']) {
  if (status === 'needs_changes') return 'needs_changes';
  return status;
}

async function ensureSensitiveVaultPlaceholder(
  db: D1,
  businessId: string,
  userId: string,
  classification: ComplianceClassification,
  updatedBy: string | null,
  now: number
) {
  if (!classification.sensitiveScope || !classification.sensitiveRecordType) return;

  await db
    .prepare(
      `
      INSERT INTO employee_sensitive_record_vault (
        id,
        business_id,
        user_id,
        record_scope,
        record_type,
        status,
        created_at,
        updated_at,
        updated_by
      )
      VALUES (?, ?, ?, ?, ?, 'empty', ?, ?, ?)
      ON CONFLICT(business_id, user_id, record_scope, record_type) DO UPDATE SET
        updated_at = employee_sensitive_record_vault.updated_at
      `
    )
    .bind(
      crypto.randomUUID(),
      businessId,
      userId,
      classification.sensitiveScope,
      classification.sensitiveRecordType,
      now,
      now,
      updatedBy
    )
    .run();
}

function sanitizeSensitiveOnboardingPayload(formKey: string, payload: Record<string, string>) {
  if (formKey === 'payroll_setup') {
    return {
      worker_classification: payload.worker_classification,
      start_date: payload.start_date,
      pay_type: payload.pay_type,
      direct_deposit_authorized: payload.direct_deposit_authorized,
      protected_record: 'Encrypted HR record'
    };
  }

  if (formKey === 'federal_i9') {
    return {
      citizenship_status: payload.citizenship_status,
      ssn_last_four: payload.ssn_last_four,
      document_choice: payload.document_choice,
      protected_record: 'Encrypted HR record'
    };
  }

  if (formKey === 'federal_w4') {
    return {
      filing_status: payload.filing_status,
      multiple_jobs: payload.multiple_jobs,
      extra_withholding: payload.extra_withholding,
      exempt: payload.exempt,
      protected_record: 'Encrypted HR record'
    };
  }

  if (formKey === 'state_withholding') {
    return {
      state: payload.state,
      filing_status: payload.filing_status,
      additional_withholding: payload.additional_withholding,
      exempt: payload.exempt,
      protected_record: 'Encrypted HR record'
    };
  }

  return {
    protected_record: 'Encrypted HR record'
  };
}

async function prepareSensitiveOnboardingFormPayload(db: D1, env: Partial<App.RuntimeEnv> | undefined,
  item: Pick<EmployeeOnboardingItem, 'id' | 'package_id' | 'business_id' | 'user_id' | 'item_type' | 'form_key' | 'title'>,
  payload: Record<string, string>, updatedBy: string | null, now: number, auditId: string
) {
  if (!isSensitiveOnboardingFormKey(item.form_key)) return [];
  if (!isSensitiveEncryptionConfigured(env)) throw new Error('sensitive_encryption_missing');
  const classification = classifyOnboardingComplianceItem(item);
  if (!classification.sensitiveScope || !classification.sensitiveRecordType) return [];
  const encrypted = await encryptSensitiveJsonPayload(env, payload, { businessId: item.business_id, userId: item.user_id,
    recordScope: classification.sensitiveScope, recordType: classification.sensitiveRecordType });
  const displayLastFour = payload.ssn_last_four || payload.account_last_four || payload.routing_last_four || payload.postal_code?.slice(-4) || '';
  return [db.prepare(`INSERT INTO employee_sensitive_record_vault
    (id, business_id, user_id, record_scope, record_type, status, encrypted_payload, payload_iv, payload_tag,
      key_version, encryption_algorithm, display_last_four, created_at, updated_at, updated_by)
    SELECT ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${hrFileWriteGuard}
    ON CONFLICT(business_id, user_id, record_scope, record_type) DO UPDATE SET status = 'active',
      encrypted_payload = excluded.encrypted_payload, payload_iv = excluded.payload_iv, payload_tag = excluded.payload_tag,
      key_version = excluded.key_version, encryption_algorithm = excluded.encryption_algorithm,
      display_last_four = excluded.display_last_four, locked_at = NULL, updated_at = excluded.updated_at, updated_by = excluded.updated_by`)
    .bind(crypto.randomUUID(), item.business_id, item.user_id, classification.sensitiveScope, classification.sensitiveRecordType,
      encrypted.encryptedPayload, encrypted.payloadIv, encrypted.payloadTag, encrypted.keyVersion, encrypted.encryptionAlgorithm,
      displayLastFour, now, now, updatedBy, auditId),
    db.prepare(`INSERT INTO employee_sensitive_record_audit
      (id, business_id, user_id, vault_record_id, actor_user_id, action, metadata_json, created_at)
      SELECT ?, business_id, user_id, id, ?, 'sensitive_record_encrypted_write', ?, ? FROM employee_sensitive_record_vault
      WHERE business_id = ? AND user_id = ? AND record_scope = ? AND record_type = ? AND ${hrFileWriteGuard}`)
      .bind(crypto.randomUUID(), updatedBy, JSON.stringify({ recordScope: classification.sensitiveScope,
        recordType: classification.sensitiveRecordType }), now, item.business_id, item.user_id,
        classification.sensitiveScope, classification.sensitiveRecordType, auditId)];
}

async function decryptSensitiveOnboardingFormPayload(
  db: D1,
  env: Partial<App.RuntimeEnv> | undefined,
  item: Pick<
    EmployeeOnboardingItem,
    'id' | 'package_id' | 'business_id' | 'user_id' | 'item_type' | 'form_key' | 'title'
  >,
  actorUserId: string | null | undefined,
  shouldAudit = false
) {
  if (!isSensitiveOnboardingFormKey(item.form_key) || !isSensitiveEncryptionConfigured(env)) return null;
  const classification = classifyOnboardingComplianceItem(item);
  if (!classification.sensitiveScope || !classification.sensitiveRecordType) return null;

  type EncryptedOnboardingRecord = {
    id: string;
    audit_vault_id: string | null;
    encrypted_payload: string;
    payload_iv: string;
    key_version: string;
    encryption_algorithm: string;
  };

  let record = await db
    .prepare(
      `
      SELECT
        id,
        source_vault_id AS audit_vault_id,
        encrypted_payload,
        payload_iv,
        key_version,
        encryption_algorithm
      FROM employee_onboarding_sensitive_snapshots
      WHERE business_id = ?
        AND user_id = ?
        AND package_id = ?
        AND onboarding_item_id = ?
      LIMIT 1
      `
    )
    .bind(item.business_id, item.user_id, item.package_id, item.id)
    .first<EncryptedOnboardingRecord>();

  if (!record?.encrypted_payload) {
    record = await db
    .prepare(
      `
      SELECT
        id,
        id AS audit_vault_id,
        encrypted_payload,
        payload_iv,
        key_version,
        encryption_algorithm
      FROM employee_sensitive_record_vault
      WHERE business_id = ?
        AND user_id = ?
        AND record_scope = ?
        AND record_type = ?
        AND status IN ('active', 'accepted')
        AND EXISTS (SELECT 1 FROM employee_onboarding_packages p
          WHERE p.id = ? AND p.business_id = employee_sensitive_record_vault.business_id
            AND p.user_id = employee_sensitive_record_vault.user_id AND p.status <> 'approved'
            AND p.id = (SELECT id FROM employee_onboarding_packages
              WHERE business_id = p.business_id AND user_id = p.user_id
              ORDER BY COALESCE(version, 1) DESC, updated_at DESC, id DESC LIMIT 1))
      LIMIT 1
      `
    )
    .bind(item.business_id, item.user_id, classification.sensitiveScope, classification.sensitiveRecordType, item.package_id)
    .first<EncryptedOnboardingRecord>();
  }

  if (!record?.encrypted_payload) return null;

  const payload = await decryptSensitiveJsonPayload<Record<string, string>>(env, record, {
    businessId: item.business_id,
    userId: item.user_id,
    recordScope: classification.sensitiveScope,
    recordType: classification.sensitiveRecordType
  });

  if (payload && shouldAudit) {
    await writeSensitiveRecordAudit(db, {
      businessId: item.business_id,
      userId: item.user_id,
      vaultRecordId: record.audit_vault_id,
      actorUserId: actorUserId ?? null,
      action: 'sensitive_record_decrypted_read',
      metadata: {
        recordScope: classification.sensitiveScope,
        recordType: classification.sensitiveRecordType,
        packageId: item.package_id,
        onboardingItemId: item.id,
        immutableSnapshot: record.id !== record.audit_vault_id
      }
    });
  }

  return payload;
}

type OnboardingComplianceItem = Pick<
    EmployeeOnboardingItem,
    | 'id'
    | 'business_id'
    | 'user_id'
    | 'item_type'
    | 'form_key'
    | 'title'
    | 'status'
    | 'file_url'
    | 'file_name'
    | 'signed_name'
    | 'submitted_at'
    | 'reviewed_at'
    | 'reviewed_by'
  >;

function prepareComplianceDocumentForOnboardingItem(
  db: D1,
  item: OnboardingComplianceItem,
  updatedBy: string | null,
  now: number,
  auditId: string | null = null
) {
  const classification = classifyOnboardingComplianceItem(item);
  const guard = '(? IS NULL OR EXISTS (SELECT 1 FROM account_audit_logs WHERE id = ?))';
  const statements = [db.prepare(`
    INSERT INTO employee_compliance_requirements (
      id, business_id, requirement_key, title, category, applies_to_type, is_required,
      requires_document, requires_signature, retention_years, is_active, created_at, updated_at, updated_by
    ) SELECT ?, ?, ?, ?, ?, 'employee', 1, ?, ?, ?, 1, ?, ?, ? WHERE ${guard}
    ON CONFLICT(business_id, requirement_key) DO NOTHING
  `).bind(crypto.randomUUID(), item.business_id, classification.requirementKey, classification.title,
    classification.category, classification.requiresDocument ? 1 : 0, classification.requiresSignature ? 1 : 0,
    classification.retentionYears, now, now, updatedBy, auditId, auditId)];
  if (classification.sensitiveScope && classification.sensitiveRecordType) {
    statements.push(db.prepare(`
      INSERT INTO employee_sensitive_record_vault (
        id, business_id, user_id, record_scope, record_type, status, created_at, updated_at, updated_by
      ) SELECT ?, ?, ?, ?, ?, 'empty', ?, ?, ? WHERE ${guard}
      ON CONFLICT(business_id, user_id, record_scope, record_type) DO NOTHING
    `).bind(crypto.randomUUID(), item.business_id, item.user_id, classification.sensitiveScope,
      classification.sensitiveRecordType, now, now, updatedBy, auditId, auditId));
  }

  statements.push(db
    .prepare(
      `
      INSERT INTO employee_compliance_documents (
        id,
        business_id,
        user_id,
        requirement_id,
        onboarding_item_id,
        document_type,
        status,
        file_url,
        file_name,
        signed_name,
        submitted_at,
        reviewed_at,
        reviewed_by,
        created_at,
        updated_at
      )
      SELECT ?, ?, ?, (SELECT id FROM employee_compliance_requirements WHERE business_id = ? AND requirement_key = ?),
        ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${guard}
      ON CONFLICT(business_id, onboarding_item_id) DO UPDATE SET
        requirement_id = excluded.requirement_id,
        document_type = excluded.document_type,
        status = excluded.status,
        file_url = excluded.file_url,
        file_name = excluded.file_name,
        signed_name = excluded.signed_name,
        submitted_at = excluded.submitted_at,
        reviewed_at = excluded.reviewed_at,
        reviewed_by = excluded.reviewed_by,
        updated_at = excluded.updated_at
      `
    )
    .bind(
      crypto.randomUUID(),
      item.business_id,
      item.user_id,
      item.business_id,
      classification.requirementKey,
      item.id,
      classification.documentType,
      complianceStatusFromOnboardingStatus(item.status),
      item.file_url,
      item.file_name,
      item.signed_name,
      item.submitted_at,
      item.reviewed_at,
      item.reviewed_by,
      now,
      now,
      auditId,
      auditId
    ));
  return statements;
}

function normalizeOnboardingItemType(value: string): EmployeeOnboardingItem['item_type'] | null {
  if (value === 'form' || value === 'document' || value === 'acknowledgement') return value;
  if (value === 'profile') return 'form';
  return null;
}

function normalizeOnboardingFormKey(value: string, itemType: EmployeeOnboardingItem['item_type']) {
  const normalized = value.trim().toLowerCase();
  if (itemType === 'document') {
    return ['federal_i9', 'federal_w4', 'state_withholding'].includes(normalized) ? normalized : '';
  }
  if (itemType !== 'form') return '';
  if (
    [
      'personal_information',
      'emergency_contact',
      'payroll_setup'
    ].includes(normalized)
  ) {
    return normalized;
  }
  return 'personal_information';
}

function formString(formData: FormData, key: string, maxLength = 180) {
  return normalizeFormText(formData, key, { maxLength });
}

function formMultilineString(formData: FormData, key: string, maxLength = 1000) {
  return normalizeFormText(formData, key, { maxLength, multiline: true });
}

function requireFormFields(fields: Record<string, string>, required: string[]) {
  const missing = required.find((key) => !fields[key]);
  return missing ? false : true;
}

function buildOnboardingFormPayload(formData: FormData, formKey: string) {
  if (formKey === 'personal_information') {
    const fields = {
      legal_name: formString(formData, 'legal_name', 120),
      preferred_name: formString(formData, 'preferred_name', 120),
      birthday: formString(formData, 'birthday', 10),
      phone: formString(formData, 'phone', 48),
      address_line_1: formString(formData, 'address_line_1', 120),
      address_line_2: formString(formData, 'address_line_2', 120),
      city: formString(formData, 'city', 80),
      state: formString(formData, 'state', 80),
      postal_code: formString(formData, 'postal_code', 24)
    };
    if (!requireFormFields(fields, ['legal_name', 'birthday', 'phone', 'address_line_1', 'city', 'state', 'postal_code'])) {
      return { error: 'Complete every required personal information field.' };
    }
    if (!isCalendarDate(fields.birthday)) {
      return { error: 'Birthday must use a valid date.' };
    }
    return { payload: fields };
  }

  if (formKey === 'emergency_contact') {
    const fields = {
      emergency_contact_name: formString(formData, 'emergency_contact_name', 120),
      emergency_contact_phone: formString(formData, 'emergency_contact_phone', 48),
      emergency_contact_relationship: formString(formData, 'emergency_contact_relationship', 80)
    };
    if (!requireFormFields(fields, ['emergency_contact_name', 'emergency_contact_phone', 'emergency_contact_relationship'])) {
      return { error: 'Complete every emergency contact field.' };
    }
    return { payload: fields };
  }

  if (formKey === 'payroll_setup') {
    const directDepositAuthorized = String(formData.get('direct_deposit_authorized') ?? '0') === '1';
    const references: Record<string, string> = {};
    for (const key of ['routing_last_four', 'account_last_four']) {
      const values = formData.getAll(key), raw = values[0] ?? '';
      if (values.length > 1 || typeof raw !== 'string' || (raw.trim() && !/^\d{4}$/.test(raw.trim()))) {
        return { error: key === 'routing_last_four'
          ? 'Enter only the last four digits of the routing number.'
          : 'Enter only the last four digits of the account number.' };
      }
      references[key] = raw.trim();
    }
    const fields = {
      worker_classification:
        formString(formData, 'worker_classification', 32) === 'contractor' ? 'contractor' : 'employee',
      start_date: formString(formData, 'start_date', 10),
      pay_type: formString(formData, 'pay_type', 32) === 'salary' ? 'salary' : 'hourly',
      direct_deposit_authorized: directDepositAuthorized ? 'yes' : 'no',
      bank_name: formString(formData, 'bank_name', 120),
      routing_last_four: references.routing_last_four,
      account_last_four: references.account_last_four
    };
    if (!requireFormFields(fields, ['worker_classification', 'start_date', 'pay_type'])) {
      return { error: 'Complete every required payroll setup field.' };
    }
    if (!isCalendarDate(fields.start_date)) {
      return { error: 'Start date must use a valid date.' };
    }
    if (directDepositAuthorized && !requireFormFields(fields, ['bank_name', 'routing_last_four', 'account_last_four'])) {
      return { error: 'Add the direct deposit authorization details or turn direct deposit authorization off.' };
    }
    if (
      directDepositAuthorized &&
      (!/^\d{4}$/.test(fields.routing_last_four) || !/^\d{4}$/.test(fields.account_last_four))
    ) {
      return { error: 'Direct deposit routing and account references must be the last four digits.' };
    }
    return { payload: fields };
  }

  return { error: 'This onboarding form is not configured correctly.' };
}

function prepareOnboardingFormProfile(db: D1, businessId: string, userId: string, formKey: string,
  payload: Record<string, string>, updatedBy: string | null, now: number, auditId: string
) {
  const fields: Record<string, string> = formKey === 'personal_information' ? {
    real_name: payload.legal_name, phone: payload.phone, birthday: payload.birthday, address_line_1: payload.address_line_1,
    address_line_2: payload.address_line_2, city: payload.city, state: payload.state, postal_code: payload.postal_code
  } : formKey === 'emergency_contact' ? { emergency_contact_name: payload.emergency_contact_name,
    emergency_contact_phone: payload.emergency_contact_phone, emergency_contact_relationship: payload.emergency_contact_relationship } : {};
  const keys = Object.keys(fields);
  if (!keys.length) return [];
  // Each form updates only its own columns, so a concurrent emergency-contact save is not erased.
  return [db.prepare(`INSERT INTO employee_profiles (business_id, user_id, ${keys.join(',')}, updated_at, updated_by)
    SELECT ?, ?, ${keys.map(() => '?').join(',')}, ?, ? WHERE ${hrFileWriteGuard}
    ON CONFLICT(business_id, user_id) DO UPDATE SET ${keys.map(key => `${key} = excluded.${key}`).join(',')},
      updated_at = excluded.updated_at, updated_by = excluded.updated_by`)
    .bind(businessId, userId, ...Object.values(fields), now, updatedBy, auditId)];
}

const templateFileSnapshotSql = `SELECT json_array(id, item_type, form_key, title, description,
  source_file_url, source_file_name, sort_order, is_active, created_at, updated_at, created_by) AS proof
  FROM employee_onboarding_template_items WHERE business_id = ? AND id = ?`;

async function saveEmployeeOnboardingTemplateItem(request: Request, locals: App.Locals, editing: boolean) {
  requireAdmin(locals.userRole);
  if (!canManageHrSetup(locals)) return fail(403, { error: 'HR setup access required.' });
  const db = locals.DB;
  if (!db) return fail(503, { error: 'Database not configured.' });
  const businessId = requireBusinessId(locals);
  await ensureEmployeeOnboardingTables(db);
  const authority = await readHrFileAuthority(db, businessId, locals.userId, 'template');
  if (!authority) return fail(403, { error: 'HR setup access required.' });
  const formData = await request.formData();
  const id = editing ? String(formData.get('id') ?? '').trim() : crypto.randomUUID();
  if (!id) return fail(400, { error: 'Missing onboarding item id.' });
  const existing = editing ? await db.prepare(`SELECT *, (${templateFileSnapshotSql}) AS proof
    FROM employee_onboarding_template_items WHERE business_id = ? AND id = ?`)
    .bind(businessId, id, businessId, id).first<EmployeeOnboardingTemplateItem & { proof: string }>() : null;
  if (editing && !existing) return fail(404, { error: 'Onboarding item not found.' });
  const kind = editing ? '' : String(formData.get('item_kind') ?? '').trim().toLowerCase();
  const requestedKey = kind === 'state_withholding' ? kind : String(formData.get('form_key') ?? '').trim().toLowerCase();
  if (requestedKey === 'federal_i9') return fail(400, { error: 'Upload completed I-9 forms in the employee\'s Documents area.' });
  const requestedType = kind === 'acknowledgement' ? kind : ['document', 'state_withholding'].includes(kind)
    ? 'document' : String(formData.get('item_type') ?? '').trim();
  const itemType = ['federal_i9', 'federal_w4', 'state_withholding'].includes(requestedKey)
    ? 'document' : normalizeOnboardingItemType(requestedType);
  const formKey = normalizeOnboardingFormKey(requestedKey, itemType ?? 'acknowledgement');
  const title = formString(formData, 'title', 160), description = formMultilineString(formData, 'description', 1000);
  const order = Number(formData.get('sort_order') ?? 0);
  const isActive = Number(formData.get('is_active') ?? 1) === 1 ? 1 : 0;
  if (!itemType) return fail(400, { error: 'Choose a valid onboarding item type.' });
  if (!title) return fail(400, { error: 'Title is required.' });
  const duplicate = formKey && await db.prepare(`SELECT 1 FROM employee_onboarding_template_items
    WHERE business_id = ? AND form_key = ? AND id <> ?`).bind(businessId, formKey, id).first();
  if (duplicate) return fail(400, { error: 'That packet form already exists.' });
  const upload = formData.get('source_file'), hasUpload = upload instanceof File && upload.size > 0;
  if (hasUpload) {
    if (upload.size > 15 * 1024 * 1024) return fail(400, { error: 'Onboarding source documents must be 15MB or smaller.' });
    if (!isAllowedDocumentUpload(upload.type, extensionFromFilename(upload.name))) return fail(400, { error: 'Only PDF or image documents can be uploaded.' });
    if (!locals.MEDIA_BUCKET) return fail(503, { error: 'Document storage is not configured.' });
    const uploadError = await validateHrDocumentUpload(upload);
    if (uploadError) return fail(400, { error: uploadError });
  }
  if (!hasUpload && !existing?.source_file_url) {
    if (itemType === 'acknowledgement') return fail(400, { error: 'Upload the policy or handbook employees will acknowledge.' });
    if (formKey === 'state_withholding') return fail(400, { error: 'Upload the current state withholding form.' });
  }
  const staged: string[] = [];
  let outcome: string;
  try {
    const fileUrl = hasUpload ? (await uploadEmployeeOnboardingMedia(locals.MEDIA_BUCKET!, businessId,
      `template-${businessId}`, upload, staged)).url : existing?.source_file_url ?? '';
    const fileName = hasUpload ? upload.name : existing?.source_file_name ?? '';
    const now = Math.floor(Date.now() / 1000);
    outcome = await commitHrFileWrite(db, request, authority, {
    sessionId: locals.sessionId,
      action: editing ? 'employee_onboarding_template_updated' : 'employee_onboarding_template_created',
      metadata: { templateId: id },
      condition: `(${templateFileSnapshotSql}) IS ? AND (? = '' OR NOT EXISTS
        (SELECT 1 FROM employee_onboarding_template_items WHERE business_id = ? AND form_key = ? AND id <> ?))`,
      values: [businessId, id, existing?.proof ?? null, formKey, businessId, formKey, id],
      writes: auditId => [editing ? db.prepare(`UPDATE employee_onboarding_template_items SET
        item_type = ?, form_key = ?, title = ?, description = ?, source_file_url = ?, source_file_name = ?,
        sort_order = ?, is_active = ?, updated_at = ? WHERE business_id = ? AND id = ? AND ${hrFileWriteGuard}`)
        .bind(itemType, formKey, title, description, fileUrl, fileName, Number.isFinite(order) ? order : 0,
          isActive, now, businessId, id, auditId) : db.prepare(`INSERT INTO employee_onboarding_template_items
        (id, business_id, item_type, form_key, title, description, source_file_url, source_file_name,
          sort_order, is_active, created_at, updated_at, created_by)
        SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${hrFileWriteGuard}`)
        .bind(id, businessId, itemType, formKey, title, description, fileUrl, fileName,
          Number.isFinite(order) ? order : 0, isActive, now, now, authority.actor, auditId)]
    });
  } catch {
    outcome = 'unavailable';
    logOperationalError({ event: 'hr_file_write_failed', businessId, metadata: { phase: 'upload', action: 'template' } });
  }
  await cleanUpOnboardingMedia(db, locals, businessId, outcome === 'saved' ? existing?.source_file_url ?? '' : staged, outcome !== 'saved');
  if (outcome === 'changed') return fail(409, { error: 'This packet form or your access changed. Refresh before saving again.' });
  if (outcome !== 'saved') return fail(503, { error: 'The packet form could not be saved. Please try again.' });
  return { success: true, message: editing ? 'Onboarding item saved.' : 'Onboarding item added.' };
}

const onboardingSetupSql = `SELECT json_object('state', (SELECT address_state FROM businesses WHERE id = ?),
  'forms', (SELECT json_group_array(json_object('id', id, 'business_id', business_id, 'item_type', item_type,
    'form_key', form_key, 'title', title, 'description', description, 'source_file_url', source_file_url,
    'source_file_name', source_file_name, 'sort_order', sort_order, 'is_active', is_active,
    'created_at', created_at, 'updated_at', updated_at, 'created_by', created_by))
    FROM (SELECT * FROM employee_onboarding_template_items WHERE business_id = ? ORDER BY sort_order, created_at, id))) AS proof`;
const latestOnboardingSql = `SELECT json_array(id, COALESCE(version, 1), status, updated_at) AS proof
  FROM employee_onboarding_packages WHERE business_id = ? AND user_id = ?
  ORDER BY COALESCE(version, 1) DESC, updated_at DESC, id DESC LIMIT 1`;

async function readOnboardingSetup(db: D1, businessId: string) {
  const row = await db.prepare(onboardingSetupSql).bind(businessId, businessId).first<{ proof: string }>();
  const setup = JSON.parse(row!.proof) as { state: string | null; forms: EmployeeOnboardingTemplateItem[] };
  return { proof: row!.proof, state: normalizeStateLabel(setup.state), items: setup.forms.map(item => ({ ...item,
    item_type: (item.item_type as string) === 'profile' ? 'form' as const : item.item_type,
    form_key: (item.item_type as string) === 'profile' && !item.form_key ? 'personal_information' : item.form_key
  })) };
}

export async function loadEmployeeOnboardingTemplate(db: D1, businessId: string) {
  await ensureEmployeeOnboardingTables(db);
  return (await readOnboardingSetup(db, businessId)).items.filter(item => item.form_key !== 'federal_i9');
}

export async function createEmployeeOnboardingTemplateItem(request: Request, locals: App.Locals) {
  return saveEmployeeOnboardingTemplateItem(request, locals, false);
}

export async function installStandardEmployeeOnboardingTemplate(request: Request, locals: App.Locals) {
  requireAdmin(locals.userRole);
  if (!canManageHrSetup(locals)) return fail(403, { error: 'HR setup access required.' });
  const db = locals.DB;
  if (!db) return fail(503, { error: 'Database not configured.' });
  const businessId = requireBusinessId(locals);
  await ensureEmployeeOnboardingTables(db);
  const authority = await readHrFileAuthority(db, businessId, locals.userId, 'template');
  if (!authority) return fail(403, { error: 'HR setup access required.' });
  const setup = await readOnboardingSetup(db, businessId);
  const claimedFormKeys = new Set(setup.items.map(item => item.form_key).filter(Boolean));
  const normalized = setup.items.map(item => {
    if (item.item_type !== 'document' || item.form_key) return item;
    const title = item.title.toLowerCase();
    const key = title.includes('i-9') || title.includes('employment eligibility') ? 'federal_i9' :
      title.includes('w-4') || title.includes('federal withholding') ? 'federal_w4' : title.includes('withholding') ? 'state_withholding' : '';
    if (!key || claimedFormKeys.has(key)) return item;
    claimedFormKeys.add(key);
    return { ...item, form_key: key };
  });
  const existingRows = { results: normalized };
  const existingKeys = new Set((existingRows.results ?? []).map(onboardingTemplateIdentity));
  const additions = defaultEmployeeOnboardingItems(setup.state).filter(item => !existingKeys.has(onboardingTemplateIdentity(item)));
  const now = Math.floor(Date.now() / 1000);
  const outcome = await commitHrFileWrite(db, request, authority, {
    sessionId: locals.sessionId,
    action: 'employee_onboarding_standard_forms_installed', metadata: { formsAdded: additions.length },
    condition: `(${onboardingSetupSql}) IS ?`, values: [businessId, businessId, setup.proof],
    writes: auditId => [
      ...normalized.filter((item, index) => item.form_key !== setup.items[index].form_key).map(item =>
        db.prepare(`UPDATE employee_onboarding_template_items SET form_key = ?, updated_at = ?
          WHERE business_id = ? AND id = ? AND ${hrFileWriteGuard}`).bind(item.form_key, now, businessId, item.id, auditId)),
      ...additions.map(item => db.prepare(`INSERT INTO employee_onboarding_template_items
        (id, business_id, item_type, form_key, title, description, source_file_url, source_file_name,
          sort_order, is_active, created_at, updated_at, created_by)
        SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ? WHERE ${hrFileWriteGuard}`)
        .bind(crypto.randomUUID(), businessId, item.item_type, item.form_key, item.title, item.description,
          item.source_file_url, item.source_file_name, item.sort_order, now, now, authority.actor, auditId))]
  });
  if (outcome === 'changed') return fail(409, { error: 'The packet setup or your access changed. Refresh before trying again.' });
  if (outcome !== 'saved') return fail(503, { error: 'Standard forms could not be saved. Please try again.' });
  return { success: true, message: additions.length ? 'Standard packet added.' : 'Standard packet already exists.' };
}

export async function updateEmployeeOnboardingTemplateItem(request: Request, locals: App.Locals) {
  return saveEmployeeOnboardingTemplateItem(request, locals, true);
}

export async function deleteEmployeeOnboardingTemplateItem(request: Request, locals: App.Locals) {
  requireAdmin(locals.userRole);
  if (!canManageHrSetup(locals)) return fail(403, { error: 'HR setup access required.' });
  const db = locals.DB;
  if (!db) return fail(503, { error: 'Database not configured.' });
  const businessId = requireBusinessId(locals);

  await ensureEmployeeOnboardingTables(db);
  const authority = await readHrFileAuthority(db, businessId, locals.userId, 'template');
  if (!authority) return fail(403, { error: 'HR setup access required.' });

  const formData = await request.formData();
  const id = String(formData.get('id') ?? '').trim();
  if (!id) return fail(400, { error: 'Missing onboarding item id.' });

  const existing = await db
    .prepare(
      `
      SELECT source_file_url, (${templateFileSnapshotSql}) AS proof
      FROM employee_onboarding_template_items
      WHERE id = ? AND business_id = ?
      LIMIT 1
      `
    )
    .bind(businessId, id, id, businessId)
    .first<{ source_file_url: string; proof: string }>();
  if (!existing) return fail(404, { error: 'Onboarding item not found.' });
  const outcome = await commitHrFileWrite(db, request, authority, {
    sessionId: locals.sessionId,
    action: 'employee_onboarding_template_deleted', metadata: { templateId: id },
    condition: `(${templateFileSnapshotSql}) IS ?`, values: [businessId, id, existing.proof],
    writes: auditId => [db.prepare(`DELETE FROM employee_onboarding_template_items
      WHERE id = ? AND business_id = ? AND ${hrFileWriteGuard}`).bind(id, businessId, auditId)]
  });
  if (outcome === 'changed') return fail(409, { error: 'This packet form or your access changed. Refresh before deleting.' });
  if (outcome !== 'saved') return fail(503, { error: 'The packet form could not be deleted. Please try again.' });
  await cleanUpOnboardingMedia(db, locals, businessId, existing.source_file_url);

  return { success: true, message: 'Onboarding item deleted.' };
}

function profilePayloadForCompletedOnboardingItem(
  profile: AdminEmployeeProfile,
  formKey: string
) {
  if (formKey === 'personal_information') {
    const payload = {
      legal_name: profile.real_name,
      preferred_name: '',
      birthday: profile.birthday,
      phone: profile.phone,
      address_line_1: profile.address_line_1,
      address_line_2: profile.address_line_2,
      city: profile.city,
      state: profile.state,
      postal_code: profile.postal_code
    };
    return requireFormFields(payload, ['legal_name', 'birthday', 'phone', 'address_line_1', 'city', 'state', 'postal_code'])
      ? payload
      : null;
  }

  if (formKey === 'emergency_contact') {
    const payload = {
      emergency_contact_name: profile.emergency_contact_name,
      emergency_contact_phone: profile.emergency_contact_phone,
      emergency_contact_relationship: profile.emergency_contact_relationship
    };
    return requireFormFields(payload, [
      'emergency_contact_name',
      'emergency_contact_phone',
      'emergency_contact_relationship'
    ])
      ? payload
      : null;
  }

  return null;
}

const onboardingPacketSql = `SELECT p.*, json_object(
  'packet', json_array(p.user_id, p.status, p.payroll_classification, p.sent_at, p.completed_at, p.approved_at,
    p.approved_by, p.created_by, p.updated_at, p.manager_note, p.submitted_at, p.returned_at,
    p.returned_by, p.locked_at, p.version, p.supersedes_package_id),
  'items', (SELECT json_group_array(json_object('id', id, 'package_id', package_id, 'business_id', business_id,
    'user_id', user_id, 'item_type', item_type, 'form_key', form_key, 'title', title, 'description', description,
    'status', status, 'file_url', file_url, 'file_name', file_name, 'form_payload', form_payload,
    'source_file_url', source_file_url, 'source_file_name', source_file_name, 'signed_name', signed_name,
    'manager_note', manager_note, 'sort_order', sort_order, 'created_at', created_at,
    'submitted_at', submitted_at, 'reviewed_at', reviewed_at, 'reviewed_by', reviewed_by)) FROM
    (SELECT * FROM employee_onboarding_items WHERE business_id = p.business_id AND package_id = p.id AND user_id = p.user_id ORDER BY sort_order, created_at, id)),
  'vaults', (SELECT json_group_array(json_object('id', id, 'record_scope', record_scope, 'record_type', record_type,
    'status', status, 'encrypted_payload', encrypted_payload, 'payload_iv', payload_iv, 'payload_tag', payload_tag,
    'key_version', key_version, 'encryption_algorithm', encryption_algorithm, 'display_last_four', display_last_four,
    'updated_at', updated_at, 'locked_at', locked_at)) FROM
    (SELECT * FROM employee_sensitive_record_vault WHERE business_id = p.business_id AND user_id = p.user_id ORDER BY id)),
  'verifications', (SELECT json_group_array(json_object('id', id, 'status', status, 'user_id', user_id,
    'file_url', completed_i9_file_url, 'file_name', completed_i9_file_name, 'attested_at', attested_at,
    'examined_at', examined_at, 'document_selection', document_selection, 'verifier_user_id', verifier_user_id,
    'updated_at', updated_at)) FROM
    (SELECT * FROM employee_i9_verifications WHERE business_id = p.business_id AND package_id = p.id ORDER BY id)),
  'compliance', (SELECT json_group_array(json_array(c.id, c.user_id, c.status, c.file_url, c.file_name,
    c.signed_name, c.submitted_at, c.reviewed_at, c.reviewed_by, c.locked_at, c.updated_at))
    FROM employee_compliance_documents c WHERE c.business_id = p.business_id AND c.user_id = p.user_id
      AND c.onboarding_item_id IN (SELECT id FROM employee_onboarding_items WHERE business_id = p.business_id AND package_id = p.id AND user_id = p.user_id)),
  'snapshots', (SELECT json_group_array(id) FROM employee_onboarding_sensitive_snapshots
    WHERE business_id = p.business_id AND package_id = p.id AND user_id = p.user_id)
) AS proof FROM employee_onboarding_packages p WHERE p.id = ? AND p.business_id = ?`;

type OnboardingVaultState = { id: string; record_scope: string; record_type: string; status: string;
  encrypted_payload: string; payload_iv: string; payload_tag: string; key_version: string;
  encryption_algorithm: string; display_last_four: string };
type OnboardingPacketState = EmployeeOnboardingPackage & { proof: string; items: EmployeeOnboardingItem[];
  vaults: OnboardingVaultState[]; verifications: { status: string; user_id: string }[]; snapshots: string[] };

async function readOnboardingPacket(db: D1, businessId: string, packageId: string) {
  const row = await db.prepare(onboardingPacketSql).bind(packageId, businessId).first<EmployeeOnboardingPackage & { proof: string }>();
  if (!row) return null;
  const state = JSON.parse(row.proof) as Pick<OnboardingPacketState, 'items' | 'vaults' | 'verifications' | 'snapshots'>;
  return { ...row, ...state, items: state.items.map(item => ({ ...item,
    item_type: (item.item_type as string) === 'profile' ? 'form' as const : item.item_type,
    form_key: (item.item_type as string) === 'profile' && !item.form_key ? 'personal_information' : item.form_key
  })) };
}

function onboardingPacketCondition(packet: OnboardingPacketState) {
  return { condition: `(SELECT proof FROM (${onboardingPacketSql})) IS ? AND ? =
    (SELECT id FROM employee_onboarding_packages WHERE business_id = ? AND user_id = ?
      ORDER BY COALESCE(version, 1) DESC, updated_at DESC, id DESC LIMIT 1)`,
    values: [packet.id, packet.business_id, packet.proof, packet.id, packet.business_id, packet.user_id] };
}

const onboardingProfileSql = `SELECT json_array(real_name, phone, birthday, address_line_1, address_line_2, city,
  state, postal_code, emergency_contact_name, emergency_contact_phone, emergency_contact_relationship, updated_at, updated_by)
  FROM employee_profiles WHERE business_id = ? AND user_id = ?`;

async function hydrateProfileBackedOnboardingItems(db: D1, userId: string, businessId: string,
  items: EmployeeOnboardingItem[], packageId: string, env: Partial<App.RuntimeEnv> | undefined,
  actorUserId: string | null | undefined, sessionId: string | null | undefined
) {
  if (!sessionId || !items.some(item => item.status === 'pending' && ['personal_information', 'emergency_contact'].includes(item.form_key)) ||
    !isSensitiveEncryptionConfigured(env)) return items;
  const packet = await readOnboardingPacket(db, businessId, packageId);
  if (!packet || packet.user_id !== userId || !['sent', 'in_progress', 'returned'].includes(packet.status) || packet.locked_at !== null) return items;
  const authority = await readHrFileAuthority(db, businessId, actorUserId, actorUserId === userId ? 'self' : 'i9', userId);
  if (!authority) return items;
  const profile = await db.prepare(`SELECT *, (${onboardingProfileSql}) AS proof FROM employee_profiles
    WHERE business_id = ? AND user_id = ?`).bind(businessId, userId, businessId, userId).first<AdminEmployeeProfile & { proof: string }>();
  if (!profile) return items;
  const completed: { item: EmployeeOnboardingItem; payload: Record<string, string> }[] = packet.items
    .filter(item => item.status === 'pending').flatMap(item => {
      const payload = profilePayloadForCompletedOnboardingItem(profile, item.form_key);
      return payload ? [{ item, payload }] : [];
    });
  if (!completed.length) return items;
  const now = Math.floor(Date.now() / 1000), auditId = crypto.randomUUID();
  try {
    const writes: ReturnType<D1['prepare']>[] = [];
    for (const { item, payload } of completed) {
      writes.push(...await prepareSensitiveOnboardingFormPayload(db, env, item, payload, authority.actor, now, auditId),
        ...prepareOnboardingItemSubmission(db, { ...item,
          form_payload: JSON.stringify(sanitizeSensitiveOnboardingPayload(item.form_key, payload)) }, now, auditId));
    }
    const guard = onboardingPacketCondition(packet);
    const outcome = await commitHrFileWrite(db, new Request('https://criminiops.com/onboarding'), authority, {
      auditId, sessionId, action: 'employee_onboarding_profile_hydrated', targetUserId: userId,
      metadata: { packageId, formCount: completed.length },
      condition: `(${guard.condition}) AND (${onboardingProfileSql}) IS ?`,
      values: [...guard.values, businessId, userId, profile.proof], writes: () => writes
    });
    if (outcome === 'saved') return items.map(item => completed.some(entry => entry.item.id === item.id)
      ? { ...item, status: 'submitted' as const, submitted_at: now,
        form_payload: JSON.stringify(sanitizeSensitiveOnboardingPayload(item.form_key, {})) } : item);
  } catch {
    logOperationalError({ event: 'onboarding_profile_hydration_failed', businessId, metadata: { phase: 'hydrate' } });
  }
  return items;
}

export async function loadEmployeeOnboarding(
  db: D1,
  userId: string,
  businessId: string,
  options: {
    env?: Partial<App.RuntimeEnv>;
    actorUserId?: string | null;
    actorSessionId?: string | null;
    actorBusinessRole?: string | null;
    actorPermissionTemplate?: string | null;
    actorCapabilities?: readonly import('#lib/server/permissions.ts').BusinessCapability[] | null;
    auditSensitiveRead?: boolean;
    packageId?: string;
    historyOffset?: number;
  } = {}
): Promise<EmployeeOnboardingState> {
  await ensureEmployeeOnboardingTables(db);
  await ensureBusinessSchema(db);

  const onboardingPackage = await db
    .prepare(
      `
      SELECT
        id,
        business_id,
        user_id,
        status,
        payroll_classification,
        sent_at,
        completed_at,
        approved_at,
        approved_by,
        created_by,
        updated_at,
        manager_note,
        submitted_at,
        returned_at,
        returned_by,
        locked_at,
        COALESCE(version, 1) AS version,
        supersedes_package_id
      FROM employee_onboarding_packages
      WHERE user_id = ? AND business_id = ?
        AND (?3 IS NULL OR id = ?3)
      ORDER BY COALESCE(version, 1) DESC, updated_at DESC, id DESC
      LIMIT 1
      `
    )
    .bind(userId, businessId, options.packageId ?? null)
    .first<EmployeeOnboardingPackage>();

  if (!onboardingPackage) {
    return { package: null, items: [], i9Verification: null, history: [] };
  }

  const items = await db
    .prepare(
      `
      SELECT
        id,
        package_id,
        business_id,
        user_id,
        CASE WHEN item_type = 'profile' THEN 'form' ELSE item_type END AS item_type,
        CASE
          WHEN item_type = 'profile' AND COALESCE(form_key, '') = '' THEN 'personal_information'
          ELSE form_key
        END AS form_key,
        title,
        description,
        status,
        file_url,
        file_name,
        form_payload,
        source_file_url,
        source_file_name,
        signed_name,
        manager_note,
        sort_order,
        created_at,
        submitted_at,
        reviewed_at,
        reviewed_by
      FROM employee_onboarding_items
      WHERE package_id = ? AND business_id = ? AND user_id = ? AND COALESCE(form_key, '') <> 'federal_i9'
      ORDER BY sort_order ASC, created_at ASC
      `
    )
    .bind(onboardingPackage.id, businessId, userId)
    .all<EmployeeOnboardingItem>();

  const canReadSensitive = await canAccessEmployeeSensitiveData(
    db,
    businessId,
    options.actorUserId ?? null,
    options.actorBusinessRole ?? null,
    userId,
    options.actorPermissionTemplate ?? null,
    options.actorCapabilities ?? null
  );
  const latest = options.packageId ? await db.prepare(`SELECT id FROM employee_onboarding_packages
    WHERE business_id = ? AND user_id = ? ORDER BY COALESCE(version, 1) DESC, updated_at DESC, id DESC LIMIT 1`)
    .bind(businessId, userId).first<{ id: string }>() : onboardingPackage;
  const historical = latest?.id !== onboardingPackage.id;
  const rawItems = canReadSensitive && !historical && !options.packageId ? await hydrateProfileBackedOnboardingItems(
    db, userId, businessId, items.results ?? [], onboardingPackage.id, options.env, options.actorUserId, options.actorSessionId
  ) : items.results ?? [];

  const hydratedItems = await Promise.all(
    rawItems.map(async (item) => {
      if (!canReadSensitive) {
        return {
          ...item,
          file_url: '',
          file_name: '',
          source_file_url: '',
          source_file_name: '',
          manager_note: '',
          signed_name: '',
          form_payload: JSON.stringify(sanitizeSensitiveOnboardingPayload(item.form_key, {})),
          sensitive_redacted: true
        };
      }
      if (!isSensitiveOnboardingFormKey(item.form_key)) return item;

      const decrypted = await decryptSensitiveOnboardingFormPayload(
        db,
        options.env,
        item,
        options.actorUserId ?? null,
        Boolean(options.auditSensitiveRead && options.actorUserId && options.actorUserId !== userId)
      );
      if (!decrypted) return { ...item,
        form_payload: JSON.stringify(sanitizeSensitiveOnboardingPayload(item.form_key, {})),
        sensitive_redacted: item.item_type === 'form'
      };
      return {
        ...item,
        form_payload: JSON.stringify(decrypted),
        sensitive_redacted: false
      };
    })
  );

  const historyRows = await db
    .prepare(
      `
      SELECT
        id, business_id, user_id, status, payroll_classification, sent_at, completed_at,
        approved_at, approved_by, created_by, updated_at, manager_note, submitted_at,
        returned_at, returned_by, locked_at, COALESCE(version, 1) AS version,
        supersedes_package_id
      FROM employee_onboarding_packages
      WHERE user_id = ? AND business_id = ?
      ORDER BY COALESCE(version, 1) DESC, updated_at DESC, id DESC
      LIMIT 51 OFFSET ?
      `
    )
    .bind(userId, businessId, Math.max(0, Math.floor(options.historyOffset ?? 0)))
    .all<EmployeeOnboardingPackage>();

  const i9Row = canReadSensitive
    ? await db
        .prepare(
          `
          SELECT
            id, business_id, user_id, package_id, status, examination_method,
            document_selection, photo_matching_document_present, employee_first_day, examined_at, verifier_user_id,
            verifier_name, verifier_title, attested_at, completed_i9_file_url,
            completed_i9_file_name, created_at, updated_at
          FROM employee_i9_verifications
          WHERE business_id = ? AND package_id = ? AND user_id = ?
          LIMIT 1
          `
        )
        .bind(businessId, onboardingPackage.id, userId)
        .first<Omit<EmployeeI9Verification, 'document_copies'>>()
    : null;
  const i9Copies = i9Row
    ? await db
        .prepare(
          `
          SELECT id, file_url, file_name, uploaded_at
          FROM employee_i9_document_copies
          WHERE business_id = ? AND verification_id = ? AND user_id = ?
          ORDER BY uploaded_at ASC
          `
        )
        .bind(businessId, i9Row.id, userId)
        .all<EmployeeI9DocumentCopy>()
    : null;

  if (canReadSensitive && options.auditSensitiveRead && options.actorUserId) {
    await writeSensitiveRecordAudit(db, { businessId, userId, actorUserId: options.actorUserId,
      action: 'employee_onboarding_packet_read', metadata: { packageId: onboardingPackage.id, historical } });
  }
  return {
    package: canReadSensitive ? onboardingPackage : { ...onboardingPackage, manager_note: '' },
    items: hydratedItems,
    i9Verification: i9Row
      ? { ...i9Row, document_copies: i9Copies?.results ?? [] }
      : null,
    history: (historyRows.results ?? []).slice(0, 50).map(packet => canReadSensitive ? packet : { ...packet, manager_note: '' }),
    historical,
    historyHasMore: (historyRows.results?.length ?? 0) > 50
  };
}

export async function prepareEmployeeOnboardingPacket(
  db: D1,
  options: { businessId: string; userId: string; createdBy?: string | null; ownerPacket?: boolean;
    payrollClassification?: 'employee' | 'contractor'; auditId?: string; now?: number;
    initialProfile?: AdminEmployeeProfile; env?: Partial<App.RuntimeEnv> }
) {
  await ensureEmployeeOnboardingTables(db);
  const now = options.now ?? Math.floor(Date.now() / 1000);
  const packageId = crypto.randomUUID();
  const previousRow = await db.prepare(latestOnboardingSql).bind(options.businessId, options.userId).first<{ proof: string }>();
  const previous = previousRow ? JSON.parse(previousRow.proof) as [string, number, string, number] : null;
  const setup = await readOnboardingSetup(db, options.businessId);
  const templateItems = setup.items;
  const businessState = setup.state;
  const onboardingItems = composeEmployeeOnboardingPacket(templateItems, businessState);
  if (onboardingItems.length > 200) throw new Error('Onboarding packets are limited to 200 forms.');
  const guard = options.auditId ? 'EXISTS (SELECT 1 FROM account_audit_logs WHERE id = ?)' : '1 = 1';
  const guardValues = options.auditId ? [options.auditId] : [];
  const actor = options.createdBy ?? null;
  const initialPayloads = onboardingItems.map(item => options.initialProfile && item.item_type === 'form'
    ? profilePayloadForCompletedOnboardingItem(options.initialProfile, item.form_key) : null);
  const statements = [db.prepare(`INSERT INTO employee_onboarding_packages (
    id, business_id, user_id, status, payroll_classification, sent_at, completed_at, approved_at, approved_by,
    created_by, updated_at, manager_note, submitted_at, returned_at, returned_by, locked_at, version, supersedes_package_id
  ) SELECT ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?, '', NULL, NULL, NULL, NULL, ?, ? WHERE ${guard}`)
    .bind(packageId, options.businessId, options.userId, initialPayloads.some(Boolean) ? 'in_progress' : 'sent', options.payrollClassification ?? 'employee', now,
      actor, now, Math.max(1, Number(previous?.[1] ?? 0) + 1), previous?.[0] ?? null, ...guardValues)];
  for (const [index, item] of onboardingItems.entries()) {
    const itemId = crypto.randomUUID();
    const classification = classifyOnboardingComplianceItem(item);
    const initialPayload = initialPayloads[index];
    const status = initialPayload ? 'submitted' : 'pending';
    const submittedAt = initialPayload ? now : null;
    const formPayload = initialPayload ? JSON.stringify(sanitizeSensitiveOnboardingPayload(item.form_key, initialPayload)) : '';
    statements.push(db.prepare(`INSERT INTO employee_onboarding_items (
      id, package_id, business_id, user_id, item_type, form_key, title, description, status, file_url, file_name,
      form_payload, source_file_url, source_file_name, signed_name, manager_note, sort_order, created_at,
      submitted_at, reviewed_at, reviewed_by
    ) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, '', '', ?, ?, ?, '', '', ?, ?, ?, NULL, NULL WHERE ${guard}`)
      .bind(itemId, packageId, options.businessId, options.userId, item.item_type, item.form_key, item.title,
        item.description, status, formPayload, item.source_file_url, item.source_file_name, item.sort_order, now, submittedAt, ...guardValues));
    statements.push(db.prepare(`INSERT INTO employee_compliance_requirements (
      id, business_id, requirement_key, title, category, applies_to_type, is_required, requires_document,
      requires_signature, default_due_days, renewal_interval_days, retention_years, is_active, created_at, updated_at, updated_by
    ) SELECT ?, ?, ?, ?, ?, 'employee', 1, ?, ?, NULL, NULL, ?, 1, ?, ?, ? WHERE ${guard}
      ON CONFLICT(business_id, requirement_key) DO NOTHING`)
      .bind(crypto.randomUUID(), options.businessId, classification.requirementKey, classification.title,
        classification.category, classification.requiresDocument ? 1 : 0, classification.requiresSignature ? 1 : 0,
        classification.retentionYears, now, now, actor, ...guardValues));
    if (classification.sensitiveScope && classification.sensitiveRecordType) {
      statements.push(db.prepare(`INSERT INTO employee_sensitive_record_vault (
        id, business_id, user_id, record_scope, record_type, status, created_at, updated_at, updated_by
      ) SELECT ?, ?, ?, ?, ?, 'empty', ?, ?, ? WHERE ${guard}
        ON CONFLICT(business_id, user_id, record_scope, record_type) DO NOTHING`)
        .bind(crypto.randomUUID(), options.businessId, options.userId, classification.sensitiveScope,
          classification.sensitiveRecordType, now, now, actor, ...guardValues));
      if (initialPayload) {
        const encrypted = await encryptSensitiveJsonPayload(options.env, initialPayload, {
          businessId: options.businessId, userId: options.userId,
          recordScope: classification.sensitiveScope, recordType: classification.sensitiveRecordType
        });
        statements.push(db.prepare(`UPDATE employee_sensitive_record_vault SET status = 'active',
          encrypted_payload = ?, payload_iv = ?, payload_tag = ?, key_version = ?, encryption_algorithm = ?,
          locked_at = NULL, updated_at = ?, updated_by = ?
          WHERE business_id = ? AND user_id = ? AND record_scope = ? AND record_type = ? AND ${guard}`)
          .bind(encrypted.encryptedPayload, encrypted.payloadIv, encrypted.payloadTag, encrypted.keyVersion,
            encrypted.encryptionAlgorithm, now, actor, options.businessId, options.userId,
            classification.sensitiveScope, classification.sensitiveRecordType, ...guardValues));
        statements.push(db.prepare(`INSERT INTO employee_sensitive_record_audit (
          id, business_id, user_id, vault_record_id, actor_user_id, action, metadata_json, created_at
        ) SELECT ?, business_id, user_id, id, ?, 'sensitive_record_encrypted_write', ?, ?
          FROM employee_sensitive_record_vault
          WHERE business_id = ? AND user_id = ? AND record_scope = ? AND record_type = ? AND ${guard}`)
          .bind(crypto.randomUUID(), actor, JSON.stringify({ recordScope: classification.sensitiveScope,
            recordType: classification.sensitiveRecordType }), now, options.businessId, options.userId,
            classification.sensitiveScope, classification.sensitiveRecordType, ...guardValues));
      }
    }
    statements.push(db.prepare(`INSERT INTO employee_compliance_documents (
      id, business_id, user_id, requirement_id, onboarding_item_id, document_type, status, file_url, file_name,
      signed_name, submitted_at, reviewed_at, reviewed_by, created_at, updated_at
    ) SELECT ?, ?, ?, r.id, ?, ?, ?, '', '', '', ?, NULL, NULL, ?, ?
      FROM employee_compliance_requirements r WHERE r.business_id = ? AND r.requirement_key = ? AND ${guard}`)
      .bind(crypto.randomUUID(), options.businessId, options.userId, itemId, classification.documentType,
        status, submittedAt, now, now, options.businessId, classification.requirementKey, ...guardValues));
  }
  statements.push(db.prepare(`INSERT INTO employee_employment_records (
    business_id, user_id, employment_status, employment_type, onboarding_package_id, created_at, updated_at, updated_by
  ) SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE ${guard}
    ON CONFLICT(business_id, user_id) DO UPDATE SET
      employment_status = CASE WHEN employee_employment_records.employment_status = 'terminated' THEN 'terminated'
        WHEN employee_employment_records.employment_type = 'owner' OR excluded.employment_type = 'owner' THEN 'active' ELSE 'onboarding' END,
      employment_type = CASE WHEN employee_employment_records.employment_type = 'owner' THEN 'owner' ELSE excluded.employment_type END,
      onboarding_package_id = excluded.onboarding_package_id, updated_at = excluded.updated_at, updated_by = excluded.updated_by`)
    .bind(options.businessId, options.userId, options.ownerPacket ? 'active' : 'onboarding',
      options.ownerPacket ? 'owner' : options.payrollClassification ?? 'employee', packageId, now, now, actor, ...guardValues));
  return { packageId, statements,
    condition: `(${onboardingSetupSql}) IS ? AND (${latestOnboardingSql}) IS ?`,
    values: [options.businessId, options.businessId, setup.proof, options.businessId, options.userId, previousRow?.proof ?? null]
  };
}

const onboardingEmployeeSql = `SELECT json_array(bu.role, COALESCE(bu.is_active, 1), u.is_active,
  e.employment_type, e.employment_status, e.onboarding_package_id) AS proof
  FROM business_users bu JOIN users u ON u.id = bu.user_id
  LEFT JOIN employee_employment_records e ON e.business_id = bu.business_id AND e.user_id = bu.user_id
  WHERE bu.business_id = ? AND bu.user_id = ?`;

class OnboardingWriteError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

async function createEmployeeOnboardingPackageForUser(db: D1, options: {
  businessId: string; userId: string; payrollClassification?: EmployeeOnboardingPackage['payroll_classification'];
  createdBy?: string | null; allowOwnerPacket?: boolean; request?: Request; sessionId?: string | null;
}) {
  await ensureEmployeeOnboardingTables(db);
  const row = await db.prepare(onboardingEmployeeSql).bind(options.businessId, options.userId).first<{ proof: string }>();
  const member = row ? JSON.parse(row.proof) as [string, number, number, string | null, string | null, string | null] : null;
  if (!member || member[1] !== 1 || member[2] !== 1) throw new OnboardingWriteError(400, 'Employee must be active before onboarding.');
  if (member[3] === 'contractor' || options.payrollClassification === 'contractor') {
    throw new OnboardingWriteError(400, 'Contractors do not receive employee onboarding packets.');
  }
  const owner = normalizeBusinessRole(member[0]) === 'owner';
  if (owner && !options.allowOwnerPacket) return { created: false, packageId: null, status: 'not_required' as const };
  const existing = await db.prepare(`SELECT id, status FROM employee_onboarding_packages
    WHERE business_id = ? AND user_id = ? AND status <> 'approved'
    ORDER BY COALESCE(version, 1) DESC, updated_at DESC, id DESC LIMIT 1`)
    .bind(options.businessId, options.userId).first<{ id: string; status: EmployeeOnboardingPackage['status'] }>();
  if (existing) return { created: false, packageId: existing.id, status: existing.status };
  const authority = await readHrFileAuthority(db, options.businessId, options.createdBy ?? options.userId,
    options.request ? 'send' : 'self', options.userId);
  if (!authority) throw new OnboardingWriteError(403, 'Employee onboarding access required.');
  const auditId = crypto.randomUUID();
  const plan = await prepareEmployeeOnboardingPacket(db, { ...options, ownerPacket: owner, auditId });
  const outcome = await commitHrFileWrite(db, options.request ?? new Request('https://criminiops.com/onboarding'), authority, {
    auditId, sessionId: options.sessionId, action: options.request ? 'employee_onboarding_package_sent' : 'employee_onboarding_package_created',
    targetUserId: options.userId, metadata: { packageId: plan.packageId, payrollClassification: options.payrollClassification ?? 'employee' },
    condition: `(${plan.condition}) AND (${onboardingEmployeeSql}) IS ? AND NOT EXISTS
      (SELECT 1 FROM employee_onboarding_packages WHERE business_id = ? AND user_id = ? AND status <> 'approved')`,
    values: [...plan.values, options.businessId, options.userId, row!.proof, options.businessId, options.userId],
    writes: () => plan.statements
  });
  if (outcome === 'changed') throw new OnboardingWriteError(409, 'The employee or packet setup changed. Refresh before sending again.');
  if (outcome !== 'saved') throw new OnboardingWriteError(503, 'The onboarding packet could not be saved. Please try again.');
  return { created: true, packageId: plan.packageId, status: 'sent' as const };
}

export async function loadEmployeeOnboardingDashboard(
  db: D1,
  businessId: string,
  preloadedUsers?: Awaited<ReturnType<typeof loadAdminUsers>>
): Promise<AdminOnboardingDashboardRow[]> {
  await ensureEmployeeOnboardingTables(db);

  const users = preloadedUsers ?? await loadAdminUsers(db, businessId);
  const packages = await db
    .prepare(
      `
      SELECT
        id,
        business_id,
        user_id,
        status,
        payroll_classification,
        sent_at,
        completed_at,
        approved_at,
        approved_by,
        created_by,
        updated_at,
        manager_note
      FROM employee_onboarding_packages p
      WHERE p.business_id = ? AND p.id IN (
        SELECT (SELECT recent.id FROM employee_onboarding_packages recent
          WHERE recent.business_id = bu.business_id AND recent.user_id = bu.user_id
          ORDER BY COALESCE(recent.version, 1) DESC, recent.updated_at DESC, recent.id DESC LIMIT 1)
        FROM business_users bu WHERE bu.business_id = p.business_id
      )
      ORDER BY COALESCE(p.version, 1) DESC, p.updated_at DESC, p.id DESC
      `
    )
    .bind(businessId)
    .all<EmployeeOnboardingPackage>();

  const itemCounts = await db
    .prepare(
      `
      SELECT
        package_id,
        COUNT(*) AS total_items,
        SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending_items,
        SUM(CASE WHEN status = 'submitted' THEN 1 ELSE 0 END) AS submitted_items,
        SUM(CASE WHEN status = 'approved' THEN 1 ELSE 0 END) AS approved_items,
        SUM(CASE WHEN status = 'needs_changes' THEN 1 ELSE 0 END) AS needs_changes_items
      FROM employee_onboarding_items
      WHERE business_id = ? AND package_id IN (SELECT value FROM json_each(?)) AND COALESCE(form_key, '') <> 'federal_i9'
      GROUP BY package_id
      `
    )
    .bind(businessId, JSON.stringify((packages.results ?? []).map(packet => packet.id)))
    .all<{
      package_id: string;
      total_items: number;
      pending_items: number | null;
      submitted_items: number | null;
      approved_items: number | null;
      needs_changes_items: number | null;
    }>();

  const latestPackageByUser = new Map<string, EmployeeOnboardingPackage>();
  for (const packet of packages.results ?? []) {
    if (!latestPackageByUser.has(packet.user_id)) {
      latestPackageByUser.set(packet.user_id, packet);
    }
  }

  const countsByPackage = new Map(
    (itemCounts.results ?? []).map((row) => [
      row.package_id,
      {
        total_items: row.total_items ?? 0,
        pending_items: row.pending_items ?? 0,
        submitted_items: row.submitted_items ?? 0,
        approved_items: row.approved_items ?? 0,
        needs_changes_items: row.needs_changes_items ?? 0
      }
    ])
  );
  const employmentRows = await db
    .prepare(
      `
      SELECT user_id, employment_type
      FROM employee_employment_records
      WHERE business_id = ?
      `
    )
    .bind(businessId)
    .all<{ user_id: string; employment_type: string | null }>();
  const employmentTypeByUser = new Map(
    (employmentRows.results ?? []).map((row) => [
      row.user_id,
      String(row.employment_type ?? '').trim().toLowerCase()
    ])
  );

  return users
    .filter((user) => {
      if (normalizeBusinessRole(user.role) === 'owner' && !latestPackageByUser.has(user.id)) return false;
      const employmentType = employmentTypeByUser.get(user.id) ?? '';
      if (employmentType === 'contractor') return false;
      if (latestPackageByUser.has(user.id)) return true;
      if (employmentType === 'employee') return true;
      return !isBusinessAdminRole(user.role);
    })
    .map((user) => {
      const packet = latestPackageByUser.get(user.id) ?? null;
      const counts = packet ? countsByPackage.get(packet.id) : null;

      return {
        user_id: user.id,
        display_name: user.display_name,
        email: user.email,
        role: user.role,
        is_active: user.is_active,
        package_id: packet?.id ?? null,
        package_status: packet?.status ?? 'not_sent',
        payroll_classification: packet?.payroll_classification ?? null,
        sent_at: packet?.sent_at ?? null,
        completed_at: packet?.completed_at ?? null,
        approved_at: packet?.approved_at ?? null,
        updated_at: packet?.updated_at ?? null,
        total_items: counts?.total_items ?? 0,
        pending_items: counts?.pending_items ?? 0,
        submitted_items: counts?.submitted_items ?? 0,
        approved_items: counts?.approved_items ?? 0,
        needs_changes_items: counts?.needs_changes_items ?? 0
      };
    });
}

export async function loadAdminNodeNames(db: D1, businessId: string) {
  if (!(await tableExists(db, 'temperature_sensor_nodes'))) return [];
  await ensureTenantSchema(db, true);
  const nodeResult = await db
    .prepare(
      `
      SELECT sensor_id, display_name AS name
      FROM temperature_sensor_nodes
      WHERE business_id = ?
        AND is_active = 1
        AND revoked_at IS NULL
      ORDER BY sensor_id ASC
      `
    )
    .bind(businessId)
    .all<AdminNodeName>();
  return nodeResult.results ?? [];
}

export async function loadAdminWhiteboardIdeas(db: D1, businessId: string) {
  await ensureTenantSchema(db);
  const whiteboardReviewExists = await tableExists(db, 'whiteboard_review');
  const ideas = whiteboardReviewExists
    ? await db
        .prepare(
          `
          WITH ideas AS (
            SELECT
              p.id,
              p.content,
              p.votes,
              CASE WHEN EXISTS (SELECT 1 FROM whiteboard_review mismatched
                WHERE mismatched.post_id = p.id AND mismatched.business_id IS NOT p.business_id)
                THEN 'pending' ELSE COALESCE(r.status, 'approved') END AS status,
              p.created_at,
              u.display_name AS submitted_name,
              u.email AS submitted_email
            FROM whiteboard_posts p
            LEFT JOIN whiteboard_review r ON r.post_id = p.id AND r.business_id = p.business_id
            LEFT JOIN users u ON u.id = p.created_by
            WHERE p.business_id = ?
          )
          SELECT * FROM ideas
          ORDER BY
            CASE status
              WHEN 'pending' THEN 0
              WHEN 'approved' THEN 1
              ELSE 2
            END ASC,
            votes DESC,
            created_at DESC
          `
        )
        .bind(businessId)
        .all<AdminWhiteboardIdea>()
    : await db
        .prepare(
          `
          SELECT
            p.id,
            p.content,
            p.votes,
            'approved' AS status,
            p.created_at,
            u.display_name AS submitted_name,
            u.email AS submitted_email
          FROM whiteboard_posts p
          LEFT JOIN users u ON u.id = p.created_by
          WHERE p.business_id = ?
          ORDER BY p.votes DESC, p.created_at DESC
          `
        )
        .bind(businessId)
        .all<AdminWhiteboardIdea>();

  return ideas.results ?? [];
}

export async function cleanupExpiredRejectedWhiteboardIdeas(db: D1, businessId: string) {
  if (!(await tableExists(db, 'whiteboard_review'))) return;
  await ensureTenantSchema(db);

  const now = Math.floor(Date.now() / 1000);
  const lastCleanupAt = lastWhiteboardCleanupAtByBusiness.get(businessId) ?? 0;
  if (now - lastCleanupAt < WHITEBOARD_CLEANUP_INTERVAL_SECONDS) return;
  lastWhiteboardCleanupAtByBusiness.set(businessId, now);

  const cutoff = now - 60 * 60 * 24 * 7;
  await db.prepare(`
    DELETE FROM whiteboard_posts WHERE business_id = ?
      AND id IN (SELECT post_id FROM whiteboard_review
        WHERE status = 'rejected' AND COALESCE(reviewed_at, 0) < ? AND business_id = ?
        ORDER BY COALESCE(reviewed_at, 0) ASC LIMIT ?)
      AND ${workspaceExpiryAllowed('whiteboard_posts.business_id')}
  `).bind(businessId, cutoff, businessId, WHITEBOARD_CLEANUP_BATCH_SIZE).run();
}

export async function loadAdminDocuments(db: D1, businessId: string) {
  await ensureTenantSchema(db);
  const documents = await db
    .prepare(
      `
      SELECT id, slug, title, section, category, content, file_url, is_active
      FROM documents
      WHERE business_id = ?
      ORDER BY updated_at DESC, title ASC
      `
    )
    .bind(businessId)
    .all<AdminDocument>();
  return documents.results ?? [];
}

export async function loadAdminAnnouncement(db: D1, businessId: string) {
  await ensureAnnouncementsSchema(db);
  await ensureTenantSchema(db, true);
  return loadHomepageAnnouncement(db, businessId);
}

export async function loadAdminAnnouncementHistory(db: D1, businessId: string) {
  await ensureAnnouncementsSchema(db);
  await ensureTenantSchema(db, true);
  return loadAnnouncementHistory(db, businessId);
}

export async function loadAdminEmployeeSpotlight(db: D1, businessId: string) {
  await ensureEmployeeSpotlightSchema(db);
  await ensureTenantSchema(db, true);
  return loadEmployeeSpotlight(db, businessId);
}

async function requireCreatorCategoryFeatures(
  db: D1, businessId: string, locals: App.Locals, editorType: string, category: string, nextCategory?: string
) {
  if (editorType === 'recipe') return requireFeatureAccess(locals, 'recipes');
  requireFeatureAccess(locals, documentFeatureKey({ category }));
  if (nextCategory) requireFeatureAccess(locals, documentFeatureKey({ category: nextCategory }));
  // A general category can also contain menus; classify existing records, not just the submitted name.
  const documents = await db.prepare(`SELECT DISTINCT slug, section, category FROM documents
    WHERE business_id = ? AND TRIM(COALESCE(category, '')) = ?`)
    .bind(businessId, category).all<{ slug: string; section: string; category: string }>();
  for (const document of documents.results ?? []) requireFeatureAccess(locals, documentFeatureKey(document));
}

export async function createCreatorCategory(request: Request, locals: App.Locals) {
  requireAdmin(locals.userRole);
  const db = locals.DB;
  if (!db) return fail(503, { error: 'Database not configured.' });
  const businessId = requireBusinessId(locals);

  const formData = await request.formData();
  const editorType = String(formData.get('editor_type') ?? '').trim().toLowerCase();
  const category = normalizeCategoryName(String(formData.get('category') ?? ''));

  if (editorType !== 'recipe' && editorType !== 'document') {
    return fail(400, { error: 'Invalid category editor type.' });
  }
  if (!category) {
    return fail(400, { error: 'Category name is required.' });
  }

  await requireCreatorCategoryFeatures(db, businessId, locals, editorType, category);
  await ensureCreatorCategoryRegistry(db);
  await db
    .prepare(
      `
      INSERT OR IGNORE INTO creator_category_registry (id, business_id, editor_type, category, created_at)
      VALUES (?, ?, ?, ?, ?)
      `
    )
    .bind(crypto.randomUUID(), businessId, editorType, category, Math.floor(Date.now() / 1000))
    .run();

  return { success: true };
}

export async function updateCreatorCategory(request: Request, locals: App.Locals) {
  requireAdmin(locals.userRole);
  const db = locals.DB;
  if (!db) return fail(503, { error: 'Database not configured.' });
  const businessId = requireBusinessId(locals);

  const formData = await request.formData();
  const editorType = String(formData.get('editor_type') ?? '').trim().toLowerCase();
  const previousCategory = normalizeCategoryName(String(formData.get('previous_category') ?? ''));
  const nextCategory = normalizeCategoryName(String(formData.get('next_category') ?? ''));

  if (editorType !== 'recipe' && editorType !== 'document') {
    return fail(400, { error: 'Invalid category editor type.' });
  }
  if (!previousCategory || !nextCategory) {
    return fail(400, { error: 'Both current and new category names are required.' });
  }
  await requireCreatorCategoryFeatures(db, businessId, locals, editorType, previousCategory, nextCategory);
  if (previousCategory === nextCategory) return { success: true };

  await ensureCreatorCategoryRegistry(db);
  const table = editorType === 'recipe' ? 'recipes' : 'documents';
  await db.batch([
    db.prepare(`UPDATE ${table} SET category = ? WHERE TRIM(COALESCE(category, '')) = ? AND business_id = ?`)
      .bind(nextCategory, previousCategory, businessId),
    db
    .prepare(`DELETE FROM creator_category_registry WHERE business_id = ? AND editor_type = ? AND category = ?`)
    .bind(businessId, editorType, previousCategory),
    db
    .prepare(
      `
      INSERT OR IGNORE INTO creator_category_registry (id, business_id, editor_type, category, created_at)
      VALUES (?, ?, ?, ?, ?)
      `
    )
    .bind(crypto.randomUUID(), businessId, editorType, nextCategory, Math.floor(Date.now() / 1000))
  ]);

  return { success: true };
}

export async function deleteCreatorCategory(request: Request, locals: App.Locals) {
  requireAdmin(locals.userRole);
  const db = locals.DB;
  if (!db) return fail(503, { error: 'Database not configured.' });
  const businessId = requireBusinessId(locals);

  const formData = await request.formData();
  const editorType = String(formData.get('editor_type') ?? '').trim().toLowerCase();
  const category = normalizeCategoryName(String(formData.get('category') ?? ''));
  const deleteWithContent = String(formData.get('delete_with_content') ?? '').trim() === '1';

  if (editorType !== 'recipe' && editorType !== 'document') {
    return fail(400, { error: 'Invalid category editor type.' });
  }
  if (!category) {
    return fail(400, { error: 'Category name is required.' });
  }

  await requireCreatorCategoryFeatures(db, businessId, locals, editorType, category);
  const inUse =
    editorType === 'recipe'
      ? await db
          .prepare(`SELECT COUNT(*) AS total FROM recipes WHERE TRIM(COALESCE(category, '')) = ? AND business_id = ?`)
          .bind(category, businessId)
          .first<{ total: number }>()
      : await db
          .prepare(`SELECT COUNT(*) AS total FROM documents WHERE TRIM(COALESCE(category, '')) = ? AND business_id = ?`)
          .bind(category, businessId)
          .first<{ total: number }>();

  if ((inUse?.total ?? 0) > 0 && !deleteWithContent) {
    return fail(400, { error: 'Category still has content. Move or delete content first.' });
  }

  await ensureCreatorCategoryRegistry(db);
  const table = editorType === 'recipe' ? 'recipes' : 'documents';
  const files = deleteWithContent && editorType === 'document'
    ? (await db.prepare(`SELECT DISTINCT file_url FROM documents WHERE business_id = ? AND TRIM(COALESCE(category, '')) = ?`)
      .bind(businessId, category).all<{ file_url: string | null }>()).results : [];
  const guardDocuments = deleteWithContent && editorType === 'document';
  const holdCondition = guardDocuments ? ` AND ${workspaceExpiryAllowed('documents.business_id')}` : '';
  const registryHoldCondition = guardDocuments ? ` AND NOT EXISTS (
    SELECT 1 FROM documents WHERE business_id = ? AND TRIM(COALESCE(category, '')) = ?
      AND NOT ${workspaceExpiryAllowed('documents.business_id')})` : '';
  const results = await db.batch([
    ...(guardDocuments ? [db.prepare(`SELECT EXISTS (
      SELECT 1 FROM documents WHERE business_id = ? AND TRIM(COALESCE(category, '')) = ?
        AND NOT ${workspaceExpiryAllowed('documents.business_id')}) AS held`).bind(businessId, category)] : []),
    ...(deleteWithContent ? [
      db.prepare(`DELETE FROM item_attachments WHERE business_id = ? AND target_type = ?
        AND target_id IN (SELECT CAST(id AS TEXT) FROM ${table} WHERE business_id = ? AND TRIM(COALESCE(category, '')) = ?${holdCondition})`)
        .bind(businessId, editorType === 'recipe' ? 'recipe' : 'document', businessId, category),
      db.prepare(`DELETE FROM ${table} WHERE business_id = ? AND TRIM(COALESCE(category, '')) = ?${holdCondition}`)
        .bind(businessId, category)
    ] : []),
    db.prepare(`DELETE FROM creator_category_registry WHERE business_id = ? AND editor_type = ? AND category = ?${registryHoldCondition}`)
      .bind(businessId, editorType, category, ...(guardDocuments ? [businessId, category] : []))
  ]);
  if (guardDocuments && Number((results[0].results?.[0] as { held?: number } | undefined)?.held ?? 0)) {
    return fail(409, { error: 'Documents cannot be deleted while records are on hold.' });
  }
  await deleteUnreferencedDocumentMedia(db, locals, businessId, (files ?? []).map(file => file.file_url ?? ''))
    .catch(() => console.warn('Document media cleanup unavailable.'));

  return { success: true };
}

export async function createListSection(request: Request, locals: App.Locals) {
  requireFeatureAccess(locals, 'lists');
  requireAdmin(locals.userRole);
  const db = locals.DB;
  if (!db) return fail(503, { error: 'Database not configured.' });
  const businessId = requireBusinessId(locals);
  await ensureTenantSchema(db, true);

  const formData = await request.formData();
  const domain = String(formData.get('domain') ?? '').trim().toLowerCase();
  const title = formString(formData, 'title', 120);
  const requestedSlug = String(formData.get('slug') ?? '').trim();
  const description = formMultilineString(formData, 'description', 400);
  const firstItem = formString(formData, 'first_item', 160);
  const firstDetails = formMultilineString(formData, 'first_details', 500);
  const firstParCountRaw = Number(formData.get('first_par_count') ?? 0);
  const slug = listSlugFromTitle(requestedSlug || title);

  if (domain !== 'preplists' && domain !== 'inventory' && domain !== 'orders') {
    return fail(400, { error: 'Invalid list type.' });
  }
  if (!title) return fail(400, { error: 'Section title is required.' });
  if (!slug) return fail(400, { error: 'Include letters or numbers in the list name.' });
  if (firstItem && (!Number.isFinite(firstParCountRaw) || firstParCountRaw < 0)) {
    return fail(400, { error: 'First item par count must be a valid non-negative number.' });
  }

  const existing = await db
    .prepare(
      `
      SELECT id
      FROM list_sections
      WHERE domain = ? AND slug = ? AND business_id = ?
      LIMIT 1
      `
    )
    .bind(domain, slug, businessId)
    .first<{ id: string }>();
  if (existing) {
    return fail(400, { error: 'A list with this name already exists.' });
  }

  const now = Math.floor(Date.now() / 1000);
  const sectionId = crypto.randomUUID();
  const statements = [db
    .prepare(
      `
      INSERT INTO list_sections (id, domain, slug, title, description, created_at, updated_at, business_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(business_id, domain, slug) DO NOTHING
      `
    )
    .bind(sectionId, domain, slug, title, description || null, now, now, businessId)];

  if (firstItem) {
    const columns = await db.prepare(`PRAGMA table_info(list_items)`).all<{ name: string }>();
    const detailsEnabled = (columns.results ?? []).some((column) => column.name === 'details');
    if (detailsEnabled) {
      statements.push(db
        .prepare(
          `
          INSERT INTO list_items (
            id, section_id, content, details, sort_order, is_checked,
            amount, par_count, created_at, updated_at, business_id
          )
          SELECT ?, ?, ?, ?, 0, 0, 0, ?, ?, ?, ?
          WHERE EXISTS (SELECT 1 FROM list_sections WHERE id = ? AND business_id = ?)
          `
        )
        .bind(
          crypto.randomUUID(),
          sectionId,
          firstItem,
          firstDetails,
          firstParCountRaw || 0,
          now,
          now,
          businessId,
          sectionId,
          businessId
        ));
    } else {
      statements.push(db
        .prepare(
          `
          INSERT INTO list_items (
            id, section_id, content, sort_order, is_checked,
            amount, par_count, created_at, updated_at, business_id
          )
          SELECT ?, ?, ?, 0, 0, 0, ?, ?, ?, ?
          WHERE EXISTS (SELECT 1 FROM list_sections WHERE id = ? AND business_id = ?)
          `
        )
        .bind(
          crypto.randomUUID(),
          sectionId,
          firstItem,
          firstParCountRaw || 0,
          now,
          now,
          businessId,
          sectionId,
          businessId
        ));
    }
  }

  const results = await db.batch(statements);
  if (!results[0].meta.changes) return fail(400, { error: 'A list with this name already exists.' });
  return { success: true };
}

export async function updateListSection(request: Request, locals: App.Locals) {
  requireFeatureAccess(locals, 'lists');
  requireAdmin(locals.userRole);
  const db = locals.DB;
  if (!db) return fail(503, { error: 'Database not configured.' });
  const businessId = requireBusinessId(locals);
  await ensureTenantSchema(db);

  const formData = await request.formData();
  const sectionId = String(formData.get('section_id') ?? '').trim();
  const title = formString(formData, 'title', 120);
  const description = formMultilineString(formData, 'description', 400);

  if (!sectionId) return fail(400, { error: 'Missing section id.' });
  if (!title) return fail(400, { error: 'Section title is required.' });

  const result = await db
    .prepare(
      `
      UPDATE list_sections
      SET title = ?, description = ?, updated_at = ?
      WHERE id = ? AND business_id = ?
      `
    )
    .bind(title, description || null, Math.floor(Date.now() / 1000), sectionId, businessId)
    .run();
  if (!result.meta.changes) return fail(404, { error: 'List section not found.' });

  return { success: true };
}

export async function deleteListSection(request: Request, locals: App.Locals) {
  requireFeatureAccess(locals, 'lists');
  requireAdmin(locals.userRole);
  const db = locals.DB;
  if (!db) return fail(503, { error: 'Database not configured.' });
  const businessId = requireBusinessId(locals);
  await ensureTenantSchema(db);

  const formData = await request.formData();
  const sectionId = String(formData.get('section_id') ?? '').trim();
  if (!sectionId) return fail(400, { error: 'Missing section id.' });

  const results = await db.batch([
    db.prepare(`DELETE FROM item_attachments WHERE business_id = ? AND source_type = 'list_item'
      AND source_item_id IN (SELECT id FROM list_items WHERE section_id = ? AND business_id = ?)`)
      .bind(businessId, sectionId, businessId),
    db.prepare(`DELETE FROM list_items WHERE section_id = ? AND business_id = ?`).bind(sectionId, businessId),
    db.prepare(`DELETE FROM list_sections WHERE id = ? AND business_id = ?`).bind(sectionId, businessId)
  ]);
  if (!results[2].meta.changes) return fail(404, { error: 'List section not found.' });

  return { success: true };
}

export async function createChecklistCategory(request: Request, locals: App.Locals) {
  requireFeatureAccess(locals, 'lists');
  requireAdmin(locals.userRole);
  const db = locals.DB;
  if (!db) return fail(503, { error: 'Database not configured.' });
  const businessId = requireBusinessId(locals);
  await ensureTenantSchema(db, true);

  const formData = await request.formData();
  const title = formString(formData, 'title', 120);
  const requestedSlug = String(formData.get('slug') ?? '').trim();
  const description = formMultilineString(formData, 'description', 400);
  const baseSlug = listSlugFromTitle(requestedSlug || title);

  if (!title) return fail(400, { error: 'Checklist category title is required.' });
  if (!baseSlug) return fail(400, { error: 'Include letters or numbers in the checklist name.' });

  if (!(await tableExists(db, 'checklist_sections')) || !(await tableExists(db, 'checklist_items'))) {
    return fail(503, { error: 'Checklist tables are not available yet.' });
  }

  const sections = [{ slug: baseSlug, title: checklistSectionTitle(title) }];

  for (const section of sections) {
    const existing = await db
      .prepare(
        `
        SELECT id
        FROM checklist_sections
        WHERE slug = ? AND business_id = ?
        LIMIT 1
        `
      )
      .bind(section.slug, businessId)
      .first<{ id: string }>();
    if (existing) {
      return fail(400, { error: 'A checklist with this name already exists.' });
    }
  }

  const now = Math.floor(Date.now() / 1000);
  for (const section of sections) {
    const result = await db
      .prepare(
        `
        INSERT INTO checklist_sections (id, slug, title, description, created_at, updated_at, business_id)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(business_id, slug) DO NOTHING
        `
      )
      .bind(crypto.randomUUID(), section.slug, section.title, description || null, now, now, businessId)
      .run();
    if (!result.meta.changes) return fail(400, { error: 'A checklist with this name already exists.' });
  }

  return { success: true };
}

function checklistCategoryBaseTitle(title: string) {
  return title.trim().replace(/\s+checklist$/i, '').trim() || title.trim();
}

function checklistSectionTitle(title: string) {
  const baseTitle = checklistCategoryBaseTitle(title);
  return `${baseTitle} Checklist`;
}

export async function updateChecklistCategory(request: Request, locals: App.Locals) {
  requireFeatureAccess(locals, 'lists');
  requireAdmin(locals.userRole);
  const db = locals.DB;
  if (!db) return fail(503, { error: 'Database not configured.' });
  const businessId = requireBusinessId(locals);
  await ensureTenantSchema(db, true);

  const formData = await request.formData();
  const previousBaseSlug = normalizeSlug(String(formData.get('base_slug') ?? ''));
  const nextTitle = formString(formData, 'title', 120);
  const nextBaseSlug = listSlugFromTitle(String(formData.get('next_slug') ?? nextTitle));
  const description = formMultilineString(formData, 'description', 400);

  if (!previousBaseSlug || !nextTitle) {
    return fail(400, { error: 'Checklist category title is required.' });
  }
  if (!nextBaseSlug) return fail(400, { error: 'Include letters or numbers in the checklist name.' });

  const sections = await db
    .prepare(
      `
      SELECT id, slug
      FROM checklist_sections
      WHERE business_id = ? AND slug = ?
      ORDER BY slug ASC
      `
    )
    .bind(businessId, previousBaseSlug)
    .all<{ id: string; slug: string }>();

  const currentSections = sections.results ?? [];
  if (currentSections.length === 0) {
    return fail(404, { error: 'Checklist category not found.' });
  }

  const currentIds = new Set(currentSections.map((section) => section.id));
  const conflict = await db
    .prepare(
      `
      SELECT id
      FROM checklist_sections
      WHERE business_id = ? AND slug = ?
      LIMIT 1
      `
    )
    .bind(businessId, nextBaseSlug)
    .first<{ id: string }>();
  if (conflict && !currentIds.has(conflict.id)) {
    return fail(400, { error: 'A checklist with this name already exists.' });
  }

  const now = Math.floor(Date.now() / 1000);
  for (const section of currentSections) {
    await db
      .prepare(
        `
        UPDATE checklist_sections
        SET slug = ?, title = ?, description = ?, updated_at = ?
        WHERE id = ? AND business_id = ?
        `
      )
      .bind(nextBaseSlug, checklistSectionTitle(nextTitle), description || null, now, section.id, businessId)
      .run();
  }

  return { success: true };
}

export async function deleteChecklistCategory(request: Request, locals: App.Locals) {
  requireFeatureAccess(locals, 'lists');
  requireAdmin(locals.userRole);
  const db = locals.DB;
  if (!db) return fail(503, { error: 'Database not configured.' });
  const businessId = requireBusinessId(locals);
  await ensureTenantSchema(db, true);

  const formData = await request.formData();
  const baseSlug = normalizeSlug(String(formData.get('base_slug') ?? ''));
  if (!baseSlug) return fail(400, { error: 'Missing checklist category.' });

  const sections = await db
    .prepare(
      `
      SELECT id
      FROM checklist_sections
      WHERE business_id = ? AND slug = ?
      `
    )
    .bind(businessId, baseSlug)
    .all<{ id: string }>();

  const sectionIds = (sections.results ?? []).map((section) => section.id);
  if (sectionIds.length === 0) return fail(404, { error: 'Checklist category not found.' });

  const ids = JSON.stringify(sectionIds);
  await db.batch([
    db.prepare(`DELETE FROM item_attachments WHERE business_id = ? AND source_type = 'checklist_item'
      AND source_item_id IN (SELECT id FROM checklist_items WHERE business_id = ? AND section_id IN (SELECT value FROM json_each(?)))`)
      .bind(businessId, businessId, ids),
    db.prepare(`DELETE FROM checklist_items WHERE business_id = ? AND section_id IN (SELECT value FROM json_each(?))`).bind(businessId, ids),
    db.prepare(`DELETE FROM checklist_sections WHERE business_id = ? AND id IN (SELECT value FROM json_each(?))`).bind(businessId, ids)
  ]);

  return { success: true };
}

export async function addListItem(request: Request, locals: App.Locals) {
  requireFeatureAccess(locals, 'lists');
  requireAdmin(locals.userRole);
  const db = locals.DB;
  if (!db) return fail(503, { error: 'Database not configured.' });
  const businessId = requireBusinessId(locals);
  await ensureTenantSchema(db);

  const formData = await request.formData();
  const sectionId = String(formData.get('section_id') ?? '');
  const content = formMultilineString(formData, 'content', 500);
  const details = formMultilineString(formData, 'details', 500);
  const parCount = Number(formData.get('par_count') ?? 0);
  if (!sectionId || !content || !Number.isFinite(parCount) || parCount < 0) {
    return fail(400, { error: 'Invalid list item input.' });
  }

  const section = await db
    .prepare(
      `
      SELECT id
      FROM list_sections
      WHERE id = ? AND business_id = ?
      LIMIT 1
      `
    )
    .bind(sectionId, businessId)
    .first<{ id: string }>();
  if (!section) return fail(404, { error: 'List section not found.' });

  const now = Math.floor(Date.now() / 1000);
  const maxSort = await db
    .prepare(`SELECT COALESCE(MAX(sort_order), -1) AS max_sort FROM list_items WHERE section_id = ? AND business_id = ?`)
    .bind(sectionId, businessId)
    .first<{ max_sort: number }>();

  const columns = await db.prepare(`PRAGMA table_info(list_items)`).all<{ name: string }>();
  const detailsEnabled = (columns.results ?? []).some((column) => column.name === 'details');

  if (detailsEnabled) {
    await db
      .prepare(
        `
        INSERT INTO list_items (
          id, section_id, content, details, sort_order, is_checked,
          amount, par_count, created_at, updated_at, business_id
        )
        VALUES (?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?)
        `
      )
      .bind(crypto.randomUUID(), sectionId, content, details, (maxSort?.max_sort ?? -1) + 1, parCount, now, now, businessId)
      .run();
  } else {
    await db
      .prepare(
        `
        INSERT INTO list_items (
          id, section_id, content, sort_order, is_checked,
          amount, par_count, created_at, updated_at, business_id
        )
        VALUES (?, ?, ?, ?, 0, 0, ?, ?, ?, ?)
        `
      )
      .bind(crypto.randomUUID(), sectionId, content, (maxSort?.max_sort ?? -1) + 1, parCount, now, now, businessId)
      .run();
  }

  return { success: true };
}

export async function updateListItem(request: Request, locals: App.Locals) {
  requireFeatureAccess(locals, 'lists');
  requireAdmin(locals.userRole);
  const db = locals.DB;
  if (!db) return fail(503, { error: 'Database not configured.' });
  const businessId = requireBusinessId(locals);
  await ensureTenantSchema(db);

  const formData = await request.formData();
  const id = String(formData.get('id') ?? '');
  const content = formMultilineString(formData, 'content', 500);
  const details = formMultilineString(formData, 'details', 500);
  const parCount = Number(formData.get('par_count') ?? 0);
  if (!id || !content || !Number.isFinite(parCount) || parCount < 0) {
    return fail(400, { error: 'Invalid update input.' });
  }

  const columns = await db.prepare(`PRAGMA table_info(list_items)`).all<{ name: string }>();
  const detailsEnabled = (columns.results ?? []).some((column) => column.name === 'details');

  let changed = 0;
  if (detailsEnabled) {
    const result = await db
      .prepare(`UPDATE list_items SET content = ?, details = ?, par_count = ?, updated_at = ? WHERE id = ? AND business_id = ?`)
      .bind(content, details, parCount, Math.floor(Date.now() / 1000), id, businessId)
      .run();
    changed = result.meta.changes;
  } else {
    const result = await db
      .prepare(`UPDATE list_items SET content = ?, par_count = ?, updated_at = ? WHERE id = ? AND business_id = ?`)
      .bind(content, parCount, Math.floor(Date.now() / 1000), id, businessId)
      .run();
    changed = result.meta.changes;
  }
  if (!changed) return fail(404, { error: 'List item not found.' });

  return { success: true };
}

export async function deleteListItem(request: Request, locals: App.Locals) {
  requireFeatureAccess(locals, 'lists');
  requireAdmin(locals.userRole);
  const db = locals.DB;
  if (!db) return fail(503, { error: 'Database not configured.' });
  const businessId = requireBusinessId(locals);
  await ensureTenantSchema(db);

  const formData = await request.formData();
  const id = String(formData.get('id') ?? '');
  if (!id) return fail(400, { error: 'Missing list item id.' });

  const results = await db.batch([
    db.prepare(`DELETE FROM item_attachments WHERE business_id = ? AND source_type = 'list_item' AND source_item_id = ?`).bind(businessId, id),
    db.prepare(`DELETE FROM list_items WHERE id = ? AND business_id = ?`).bind(id, businessId)
  ]);
  if (!results[1].meta.changes) return fail(404, { error: 'List item not found.' });
  return { success: true };
}

export async function addChecklistItem(request: Request, locals: App.Locals) {
  requireFeatureAccess(locals, 'lists');
  requireAdmin(locals.userRole);
  const db = locals.DB;
  if (!db) return fail(503, { error: 'Database not configured.' });
  const businessId = requireBusinessId(locals);
  await ensureTenantSchema(db);

  const formData = await request.formData();
  const sectionId = String(formData.get('section_id') ?? '');
  const content = formString(formData, 'content', 180);
  if (!sectionId || !content) {
    return fail(400, { error: 'Invalid checklist item input.' });
  }

  const section = await db
    .prepare(
      `
      SELECT id
      FROM checklist_sections
      WHERE id = ? AND business_id = ?
      LIMIT 1
      `
    )
    .bind(sectionId, businessId)
    .first<{ id: string }>();
  if (!section) return fail(404, { error: 'Checklist section not found.' });

  const now = Math.floor(Date.now() / 1000);
  const maxSort = await db
    .prepare(`SELECT COALESCE(MAX(sort_order), -1) AS max_sort FROM checklist_items WHERE section_id = ? AND business_id = ?`)
    .bind(sectionId, businessId)
    .first<{ max_sort: number }>();

  await db
    .prepare(
      `
      INSERT INTO checklist_items (
        id, section_id, content, sort_order, is_checked, created_at, updated_at, business_id
      )
      VALUES (?, ?, ?, ?, 0, ?, ?, ?)
      `
    )
    .bind(crypto.randomUUID(), sectionId, content, (maxSort?.max_sort ?? -1) + 1, now, now, businessId)
    .run();

  return { success: true };
}

export async function updateChecklistItem(request: Request, locals: App.Locals) {
  requireFeatureAccess(locals, 'lists');
  requireAdmin(locals.userRole);
  const db = locals.DB;
  if (!db) return fail(503, { error: 'Database not configured.' });
  const businessId = requireBusinessId(locals);
  await ensureTenantSchema(db);

  const formData = await request.formData();
  const id = String(formData.get('id') ?? '');
  const content = formString(formData, 'content', 180);
  if (!id || !content) {
    return fail(400, { error: 'Invalid checklist update input.' });
  }

  const result = await db
    .prepare(`UPDATE checklist_items SET content = ?, updated_at = ? WHERE id = ? AND business_id = ?`)
    .bind(content, Math.floor(Date.now() / 1000), id, businessId)
    .run();
  if (!result.meta.changes) return fail(404, { error: 'Checklist item not found.' });

  return { success: true };
}

export async function deleteChecklistItem(request: Request, locals: App.Locals) {
  requireFeatureAccess(locals, 'lists');
  requireAdmin(locals.userRole);
  const db = locals.DB;
  if (!db) return fail(503, { error: 'Database not configured.' });
  const businessId = requireBusinessId(locals);
  await ensureTenantSchema(db);

  const formData = await request.formData();
  const id = String(formData.get('id') ?? '');
  if (!id) return fail(400, { error: 'Missing checklist item id.' });

  const results = await db.batch([
    db.prepare(`DELETE FROM item_attachments WHERE business_id = ? AND source_type = 'checklist_item' AND source_item_id = ?`).bind(businessId, id),
    db.prepare(`DELETE FROM checklist_items WHERE id = ? AND business_id = ?`).bind(id, businessId)
  ]);
  if (!results[1].meta.changes) return fail(404, { error: 'Checklist item not found.' });
  return { success: true };
}

export async function createRecipe(request: Request, locals: App.Locals) {
  requireFeatureAccess(locals, 'recipes');
  requireAdmin(locals.userRole);
  const db = locals.DB;
  if (!db) return fail(503, { error: 'Database not configured.' });
  const businessId = requireBusinessId(locals);
  await ensureTenantSchema(db);

  const f = await request.formData();
  const title = normalizeFormText(f, 'title', { maxLength: 160 });
  const category = normalizeCategoryName(String(f.get('category') ?? ''));
  const ingredients = normalizeFormText(f, 'ingredients', { maxLength: 4000, multiline: true });
  const materialsNeeded = normalizePlainTextInput(f.get('materials_needed') ?? f.get('procedure'), {
    maxLength: 3000,
    multiline: true
  });
  const instruction = normalizeFormText(f, 'instruction', { maxLength: 6000, multiline: true });
  const fallbackInstructions = normalizeFormText(f, 'instructions', { maxLength: 9000, multiline: true });

  const instructions = materialsNeeded && instruction
    ? `Materials needed:\n${materialsNeeded}\n\nInstruction:\n${instruction}`
    : fallbackInstructions;

  if (!title || !category || !ingredients || !instructions) {
    return fail(400, { error: 'All recipe fields are required.' });
  }
  await ensureCreatorCategoryRegistry(db);
  await db.batch([db
    .prepare(
      `
      INSERT INTO recipes (title, category, ingredients, instructions, created_at, business_id)
      VALUES (?, ?, ?, ?, datetime('now'), ?)
      `
    )
    .bind(title, category, ingredients, instructions, businessId),
    db
    .prepare(
      `
      INSERT OR IGNORE INTO creator_category_registry (id, business_id, editor_type, category, created_at)
      VALUES (?, ?, 'recipe', ?, ?)
      `
    )
    .bind(crypto.randomUUID(), businessId, category, Math.floor(Date.now() / 1000))
  ]);

  return { success: true };
}

export async function updateRecipe(request: Request, locals: App.Locals) {
  requireFeatureAccess(locals, 'recipes');
  requireAdmin(locals.userRole);
  const db = locals.DB;
  if (!db) return fail(503, { error: 'Database not configured.' });
  const businessId = requireBusinessId(locals);
  await ensureTenantSchema(db);

  const f = await request.formData();
  const id = Number(f.get('id'));
  const title = normalizeFormText(f, 'title', { maxLength: 160 });
  const category = normalizeCategoryName(String(f.get('category') ?? ''));
  const ingredients = normalizeFormText(f, 'ingredients', { maxLength: 4000, multiline: true });
  const materialsNeeded = normalizePlainTextInput(f.get('materials_needed') ?? f.get('procedure'), {
    maxLength: 3000,
    multiline: true
  });
  const instruction = normalizeFormText(f, 'instruction', { maxLength: 6000, multiline: true });
  const fallbackInstructions = normalizeFormText(f, 'instructions', { maxLength: 9000, multiline: true });

  const instructions =
    materialsNeeded && instruction
      ? `Materials needed:\n${materialsNeeded}\n\nInstruction:\n${instruction}`
      : fallbackInstructions;

  if (!Number.isFinite(id)) return fail(400, { error: 'Invalid recipe id.' });
  if (!title || !category || !ingredients || !instructions) {
    return fail(400, { error: 'All recipe fields are required.' });
  }
  await ensureCreatorCategoryRegistry(db);

  const results = await db.batch([db
    .prepare(
      `
      UPDATE recipes
      SET title = ?, category = ?, ingredients = ?, instructions = ?
      WHERE id = ? AND business_id = ?
      `
    )
    .bind(title, category, ingredients, instructions, id, businessId),
    db
    .prepare(
      `
      INSERT OR IGNORE INTO creator_category_registry (id, business_id, editor_type, category, created_at)
      SELECT ?, ?, 'recipe', ?, ? WHERE changes() = 1
      `
    )
    .bind(crypto.randomUUID(), businessId, category, Math.floor(Date.now() / 1000))
  ]);
  if (!results[0].meta.changes) return fail(404, { error: 'Recipe not found.' });

  return { success: true };
}

export async function deleteRecipe(request: Request, locals: App.Locals) {
  requireFeatureAccess(locals, 'recipes');
  requireAdmin(locals.userRole);
  const db = locals.DB;
  if (!db) return fail(503, { error: 'Database not configured.' });
  const businessId = requireBusinessId(locals);
  await ensureTenantSchema(db);

  const f = await request.formData();
  const id = Number(f.get('id'));
  if (!Number.isFinite(id)) return fail(400, { error: 'Invalid recipe id.' });

  const results = await db.batch([
    db.prepare(`DELETE FROM item_attachments WHERE business_id = ? AND target_type = 'recipe' AND target_id = ?`).bind(businessId, String(id)),
    db.prepare(`DELETE FROM recipes WHERE id = ? AND business_id = ?`).bind(id, businessId)
  ]);
  if (!results[1].meta.changes) return fail(404, { error: 'Recipe not found.' });
  return { success: true };
}

export async function createTodo(request: Request, locals: App.Locals) {
  requireFeatureAccess(locals, 'todo');
  requireAdmin(locals.userRole);
  const db = locals.DB;
  if (!db) return fail(503, { error: 'Database not configured.' });
  const businessId = requireBusinessId(locals);
  await ensureTenantSchema(db);

  const formData = await request.formData();
  const title = formString(formData, 'title', 160);
  const description = formMultilineString(formData, 'description', 600);
  const assignedTo = String(formData.get('assigned_to') ?? '').trim();
  if (!title) return fail(400, { error: 'Todo title is required.' });
  if (assignedTo && !(await db.prepare(`SELECT user_id FROM business_users WHERE business_id = ? AND user_id = ?`)
    .bind(businessId, assignedTo).first())) return fail(400, { error: 'Choose an employee in this workspace.' });

  const now = Math.floor(Date.now() / 1000);
  const todoId = crypto.randomUUID();
  const statements = [db
    .prepare(
      `
      INSERT INTO todos (
        id, title, description, created_by, created_at, updated_at, business_id
      )
      SELECT ?, ?, ?, ?, ?, ?, ?
      WHERE ? = '' OR EXISTS (SELECT 1 FROM business_users WHERE business_id = ? AND user_id = ?)
      `
    )
    .bind(todoId, title, description, locals.userId, now, now, businessId, assignedTo, businessId, assignedTo)];

  if (assignedTo) {
    statements.push(db
      .prepare(
        `
        INSERT OR REPLACE INTO todo_assignments (todo_id, user_id, assigned_at, business_id)
        SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM todos WHERE id = ? AND business_id = ?)
        `
      )
      .bind(todoId, assignedTo, now, businessId, todoId, businessId));
  }
  const results = await db.batch(statements);
  if (!results[0].meta.changes) return fail(409, { error: 'Employee access changed. Refresh and try again.' });
  return { success: true };
}

export async function deleteTodo(request: Request, locals: App.Locals) {
  requireFeatureAccess(locals, 'todo');
  requireAdmin(locals.userRole);
  const db = locals.DB;
  if (!db) return fail(503, { error: 'Database not configured.' });
  const businessId = requireBusinessId(locals);
  await ensureTenantSchema(db);

  const formData = await request.formData();
  const id = String(formData.get('id') ?? '');
  if (!id) return fail(400, { error: 'Missing todo id.' });

  const results = await db.batch([
    db.prepare(`DELETE FROM todo_assignments WHERE todo_id = ? AND business_id = ?`).bind(id, businessId),
    db.prepare(`DELETE FROM todo_completion_log WHERE todo_id = ? AND business_id = ?`).bind(id, businessId),
    db.prepare(`DELETE FROM todos WHERE id = ? AND business_id = ?`).bind(id, businessId)
  ]);
  if (!results[2].meta.changes) return fail(404, { error: 'Task not found.' });
  return { success: true };
}

export async function createAdminReminder(request: Request, locals: App.Locals) {
  requireAdmin(locals.userRole);
  const db = locals.DB;
  if (!db) return fail(503, { error: 'Database not configured.' });
  const businessId = requireBusinessId(locals);
  await ensureTenantSchema(db);

  const formData = await request.formData();
  const content = formString(formData, 'content', 180);
  if (!content) return fail(400, { error: 'Reminder is required.' });

  const now = Math.floor(Date.now() / 1000);
  await db
    .prepare(
      `
      INSERT INTO admin_reminders (id, business_id, content, created_by, updated_by, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      `
    )
    .bind(crypto.randomUUID(), businessId, content, locals.userId ?? null, locals.userId ?? null, now, now)
    .run();

  return { success: true };
}

export async function updateAdminReminder(request: Request, locals: App.Locals) {
  requireAdmin(locals.userRole);
  const db = locals.DB;
  if (!db) return fail(503, { error: 'Database not configured.' });
  const businessId = requireBusinessId(locals);
  await ensureTenantSchema(db);

  const formData = await request.formData();
  const id = String(formData.get('id') ?? '').trim();
  const content = formString(formData, 'content', 180);
  if (!id || !content) return fail(400, { error: 'Reminder is required.' });

  const result = await db
    .prepare(
      `
      UPDATE admin_reminders
      SET content = ?, updated_by = ?, updated_at = ?
      WHERE id = ? AND business_id = ?
      `
    )
    .bind(content, locals.userId ?? null, Math.floor(Date.now() / 1000), id, businessId)
    .run();
  if (!result.meta.changes) return fail(404, { error: 'Reminder not found.' });

  return { success: true };
}

export async function deleteAdminReminder(request: Request, locals: App.Locals) {
  requireAdmin(locals.userRole);
  const db = locals.DB;
  if (!db) return fail(503, { error: 'Database not configured.' });
  const businessId = requireBusinessId(locals);
  await ensureTenantSchema(db);

  const formData = await request.formData();
  const id = String(formData.get('id') ?? '').trim();
  if (!id) return fail(400, { error: 'Missing reminder id.' });

  const result = await db.prepare(`DELETE FROM admin_reminders WHERE id = ? AND business_id = ?`).bind(id, businessId).run();
  if (!result.meta.changes) return fail(404, { error: 'Reminder not found.' });
  return { success: true };
}

export async function approveWhiteboard(request: Request, locals: App.Locals) {
  requireFeatureAccess(locals, 'whiteboard');
  requireAdmin(locals.userRole);
  const db = locals.DB;
  if (!db) return fail(503, { error: 'Database not configured.' });
  const businessId = requireBusinessId(locals);
  if (!(await tableExists(db, 'whiteboard_review'))) {
    return fail(400, { error: 'whiteboard_review table missing. Run db:migrate:whiteboardmod first.' });
  }
  await ensureTenantSchema(db, true);

  const formData = await request.formData();
  const id = String(formData.get('id') ?? '');
  if (!id) return fail(400, { error: 'Missing whiteboard id.' });

  const now = Math.floor(Date.now() / 1000);
  const result = await db
    .prepare(
      `
      INSERT INTO whiteboard_review (post_id, status, reviewed_by, reviewed_at, business_id)
      SELECT id, 'approved', ?, ?, business_id FROM whiteboard_posts WHERE id = ? AND business_id = ?
      ON CONFLICT(post_id) DO UPDATE SET status = excluded.status, reviewed_by = excluded.reviewed_by,
        reviewed_at = excluded.reviewed_at WHERE whiteboard_review.business_id = excluded.business_id
      `
    )
    .bind(locals.userId ?? null, now, id, businessId)
    .run();
  if (!result.meta.changes) return fail(404, { error: 'Idea not found.' });

  return { success: true };
}

export async function rejectWhiteboard(request: Request, locals: App.Locals) {
  requireFeatureAccess(locals, 'whiteboard');
  requireAdmin(locals.userRole);
  const db = locals.DB;
  if (!db) return fail(503, { error: 'Database not configured.' });
  const businessId = requireBusinessId(locals);
  if (!(await tableExists(db, 'whiteboard_review'))) {
    return fail(400, { error: 'whiteboard_review table missing. Run db:migrate:whiteboardmod first.' });
  }
  await ensureTenantSchema(db, true);

  const formData = await request.formData();
  const id = String(formData.get('id') ?? '');
  if (!id) return fail(400, { error: 'Missing whiteboard id.' });

  const now = Math.floor(Date.now() / 1000);
  const result = await db
    .prepare(
      `
      INSERT INTO whiteboard_review (post_id, status, reviewed_by, reviewed_at, business_id)
      SELECT id, 'rejected', ?, ?, business_id FROM whiteboard_posts WHERE id = ? AND business_id = ?
      ON CONFLICT(post_id) DO UPDATE SET status = excluded.status, reviewed_by = excluded.reviewed_by,
        reviewed_at = excluded.reviewed_at WHERE whiteboard_review.business_id = excluded.business_id
      `
    )
    .bind(locals.userId ?? null, now, id, businessId)
    .run();
  if (!result.meta.changes) return fail(404, { error: 'Idea not found.' });

  return { success: true };
}

export async function deleteWhiteboard(request: Request, locals: App.Locals) {
  requireFeatureAccess(locals, 'whiteboard');
  requireAdmin(locals.userRole);
  const db = locals.DB;
  if (!db) return fail(503, { error: 'Database not configured.' });
  const businessId = requireBusinessId(locals);
  await ensureTenantSchema(db);

  const formData = await request.formData();
  const id = String(formData.get('id') ?? '');
  if (!id) return fail(400, { error: 'Missing whiteboard id.' });

  const result = await db.prepare(`DELETE FROM whiteboard_posts
    WHERE id = ? AND business_id = ? AND ${workspaceExpiryAllowed('whiteboard_posts.business_id')}`)
    .bind(id, businessId).run();
  if (!result.meta.changes) {
    const existing = await db.prepare('SELECT id FROM whiteboard_posts WHERE id = ? AND business_id = ?')
      .bind(id, businessId).first<{ id: string }>();
    return existing ? fail(409, { error: 'This idea cannot be removed while records are on hold.' })
      : fail(404, { error: 'Idea not found.' });
  }

  return { success: true };
}

export async function createDocument(request: Request, locals: App.Locals) {
  requireAdmin(locals.userRole);
  const db = locals.DB;
  if (!db) return fail(503, { error: 'Database not configured.' });
  const businessId = requireBusinessId(locals);
  await ensureTenantSchema(db);

  const formData = await request.formData();
  const rawSlug = String(formData.get('slug') ?? '');
  const customSlug = String(formData.get('slug_custom') ?? '');
  const title = formString(formData, 'title', 180);
  const section = formString(formData, 'section', 80) || 'Docs';
  const category = formString(formData, 'category', 120) || 'General';
  const providedSlug = listSlugFromTitle(rawSlug === 'custom' ? customSlug : rawSlug);
  const slug = providedSlug || listSlugFromTitle(title) || listSlugFromTitle(category) || 'document';
  requireFeatureAccess(locals, documentFeatureKey({ slug, section, category }));
  const content = formMultilineString(formData, 'content', 2000);
  let fileUrl = String(formData.get('file_url') ?? '').trim();
  let uploadedUrl = '';
  const isActive = Number(formData.get('is_active') ?? 1) === 1 ? 1 : 0;

  if (!title) return fail(400, { error: 'Title is required.' });
  if (!/^[a-z0-9-]+$/.test(slug)) return fail(400, { error: 'Slug can only use letters, numbers, and hyphens.' });

  const upload = formData.get('file');
  if (upload instanceof File && upload.size > 0) {
    if (upload.size > 15 * 1024 * 1024) {
      return fail(400, { error: 'Document upload must be 15MB or smaller.' });
    }

    const contentType = upload.type || 'application/octet-stream';
    const extension = extensionFromFilename(upload.name);
    if (!isAllowedDocumentUpload(contentType, extension)) {
      return fail(400, { error: 'Only PDF and image uploads are supported.' });
    }
    const uploadError = await validateHrDocumentUpload(upload);
    if (uploadError) return fail(400, { error: uploadError });

    if (!locals.MEDIA_BUCKET) {
      return fail(503, { error: 'Document media bucket is not configured. Use File URL for now.' });
    }

    try {
      const uploaded = await uploadDocumentMedia(locals.MEDIA_BUCKET, businessId, slug, upload);
      fileUrl = uploaded.url;
      uploadedUrl = uploaded.url;
    } catch {
      return fail(503, { error: 'File upload storage is unavailable locally.' });
    }
  }

  if (!fileUrl) {
    return fail(400, { error: 'Upload a PDF or image file before saving.' });
  }
  let directMediaKey: string | null = null;
  try {
    const url = new URL(fileUrl, request.url);
    if (!['http:', 'https:'].includes(url.protocol)) {
      return fail(400, { error: 'Use a valid document link or upload a file.' });
    }
    const appOrigins = new Set([new URL(request.url).origin, 'https://criminiops.com',
      'https://criminikitchenappwebsite.pages.dev']);
    if (locals.env?.APP_BASE_URL) {
      try { appOrigins.add(new URL(locals.env.APP_BASE_URL).origin); } catch { /* Ignore an invalid optional origin. */ }
    }
    if (!uploadedUrl && appOrigins.has(url.origin) && url.pathname.startsWith('/api/documents/media/')) {
      directMediaKey = documentMediaKeyFromUrl(url.pathname);
      if (!directMediaKey || directMediaKey.startsWith('/') || directMediaKey.includes('..') || directMediaKey.includes('\\')) {
        return fail(400, { error: 'Use a valid document link or upload a file.' });
      }
      if (directMediaKey.startsWith('businesses/') && !directMediaKey.startsWith(`businesses/${businessId}/`)) {
        return fail(404, { error: 'Document file not found.' });
      }
      fileUrl = `/api/documents/media/${directMediaKey.split('/').map(encodeURIComponent).join('/')}`;
    }
  } catch {
    return fail(400, { error: 'Use a valid document link or upload a file.' });
  }
  if (directMediaKey) {
    if (!locals.MEDIA_BUCKET) return fail(503, { error: 'Document storage is unavailable.' });
    try {
      if (!await locals.MEDIA_BUCKET.head(directMediaKey)) {
        return fail(409, { error: 'This document file is no longer available. Upload it again.' });
      }
    } catch {
      return fail(503, { error: 'Document storage is unavailable.' });
    }
  }

  const now = Math.floor(Date.now() / 1000);

  await ensureCreatorCategoryRegistry(db);
  const referenceGuard = directMediaKey ? `WHERE (
    EXISTS (SELECT 1 FROM documents WHERE business_id = ?11 AND ${documentMediaReferenceSql('?12')})
    OR EXISTS (SELECT 1 FROM businesses WHERE id = ?11 AND ${documentMediaReferenceSql('?12', 'sidebar_logo_url')})
    OR EXISTS (SELECT 1 FROM employee_onboarding_template_items WHERE business_id = ?11 AND ${documentMediaReferenceSql('?12', 'source_file_url')})
    OR EXISTS (SELECT 1 FROM employee_onboarding_items WHERE business_id = ?11 AND (${documentMediaReferenceSql('?12')} OR ${documentMediaReferenceSql('?12', 'source_file_url')}))
    OR EXISTS (SELECT 1 FROM employee_compliance_documents WHERE business_id = ?11 AND ${documentMediaReferenceSql('?12')})
    OR EXISTS (SELECT 1 FROM employee_i9_verifications WHERE business_id = ?11 AND ${documentMediaReferenceSql('?12', 'completed_i9_file_url')})
    OR EXISTS (SELECT 1 FROM employee_i9_document_copies WHERE business_id = ?11 AND ${documentMediaReferenceSql('?12')})
    OR EXISTS (SELECT 1 FROM employee_onboarding_revisions WHERE business_id = ?11 AND (${documentMediaReferenceSql('?12')} OR ${documentMediaReferenceSql('?12', 'source_file_url')}))
  )` : '';
  try {
    const results = await db.batch([db
    .prepare(
      `
      INSERT INTO documents (
        id, slug, title, section, category, content, file_url, is_active, created_at, updated_at, business_id
      )
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
      ${referenceGuard}
      ON CONFLICT(business_id, slug) DO NOTHING
      `
    )
    .bind(crypto.randomUUID(), slug, title, section, category, content || null, fileUrl || null, isActive, now, now, businessId,
      ...(directMediaKey ? [fileUrl] : [])),
    db.prepare(`INSERT OR IGNORE INTO creator_category_registry (id, business_id, editor_type, category, created_at)
      SELECT ?, ?, 'document', ?, ? WHERE changes() = 1`)
      .bind(crypto.randomUUID(), businessId, category, now)
    ]);
    if (!results[0].meta.changes) {
      if (uploadedUrl) await deleteUnreferencedDocumentMedia(db, locals, businessId, uploadedUrl, { staged: true })
        .catch(() => console.warn('Document upload cleanup unavailable.'));
      if (directMediaKey) {
        const duplicate = await db.prepare('SELECT 1 AS found FROM documents WHERE business_id = ? AND slug = ?')
          .bind(businessId, slug).first<{ found: number }>();
        if (!duplicate) return fail(409, { error: 'This document file is no longer available. Upload it again.' });
      }
      return fail(400, { error: 'A document or menu with this name already exists.' });
    }
  } catch (error) {
    if (uploadedUrl) await deleteUnreferencedDocumentMedia(db, locals, businessId, uploadedUrl, { staged: true })
      .catch(() => console.warn('Document upload cleanup unavailable.'));
    throw error;
  }

  return { success: true };
}

export async function updateDocument(request: Request, locals: App.Locals) {
  requireAdmin(locals.userRole);
  const db = locals.DB;
  if (!db) return fail(503, { error: 'Database not configured.' });
  const businessId = requireBusinessId(locals);
  await ensureTenantSchema(db);

  const formData = await request.formData();
  const id = String(formData.get('id') ?? '').trim();
  const rawSlug = String(formData.get('slug') ?? '');
  const customSlug = String(formData.get('slug_custom') ?? '');
  const title = formString(formData, 'title', 180);
  const section = formString(formData, 'section', 80) || 'Docs';
  const category = formString(formData, 'category', 120) || 'General';
  const providedSlug = listSlugFromTitle(rawSlug === 'custom' ? customSlug : rawSlug);
  const slug = providedSlug || listSlugFromTitle(title) || listSlugFromTitle(category) || 'document';
  const content = formMultilineString(formData, 'content', 2000);
  let fileUrl = String(formData.get('file_url') ?? '').trim();
  const isActive = Number(formData.get('is_active') ?? 1) === 1 ? 1 : 0;

  if (!id || !title) return fail(400, { error: 'Document id and title are required.' });
  if (!/^[a-z0-9-]+$/.test(slug)) return fail(400, { error: 'Slug can only use letters, numbers, and hyphens.' });

  const existing = await db.prepare(`SELECT slug, title, section, category, content, file_url, is_active, updated_at
    FROM documents WHERE id = ? AND business_id = ?`)
    .bind(id, businessId).first<DocumentWriteSnapshot>();
  if (!existing) return fail(404, { error: 'Document not found.' });
  requireFeatureAccess(locals, documentFeatureKey(existing), documentFeatureKey({ slug, section, category }));
  const displayedFileUrl = formData.get('existing_file_url');
  if (displayedFileUrl !== null && String(displayedFileUrl) !== (existing.file_url ?? '')) {
    return fail(409, { error: 'This document changed. Refresh and try again.' });
  }
  fileUrl = existing.file_url ?? '';
  let uploadedUrl = '';

  const upload = formData.get('file');
  if (upload instanceof File && upload.size > 0) {
    if (upload.size > 15 * 1024 * 1024) {
      return fail(400, { error: 'Document upload must be 15MB or smaller.' });
    }

    const contentType = upload.type || 'application/octet-stream';
    const extension = extensionFromFilename(upload.name);
    if (!isAllowedDocumentUpload(contentType, extension)) {
      return fail(400, { error: 'Only PDF and image uploads are supported.' });
    }
    const uploadError = await validateHrDocumentUpload(upload);
    if (uploadError) return fail(400, { error: uploadError });

    if (!locals.MEDIA_BUCKET) {
      return fail(503, { error: 'Document media bucket is not configured. Use File URL for now.' });
    }

    try {
      const uploaded = await uploadDocumentMedia(locals.MEDIA_BUCKET, businessId, slug, upload);
      fileUrl = uploaded.url;
      uploadedUrl = uploaded.url;
    } catch {
      return fail(503, { error: 'File upload storage is unavailable locally.' });
    }
  }

  await ensureCreatorCategoryRegistry(db);
  try {
    const results = await db.batch([db
    .prepare(
      `
      UPDATE OR IGNORE documents
      SET slug = ?, title = ?, section = ?, category = ?, content = ?, file_url = ?, is_active = ?, updated_at = ?
      WHERE id = ? AND business_id = ? AND ${documentWriteCondition}
        ${uploadedUrl ? `AND ${workspaceExpiryAllowed('documents.business_id')}` : ''}
      `
    )
    .bind(slug, title, section, category, content || null, fileUrl || null, isActive, Math.floor(Date.now() / 1000), id, businessId,
      ...documentWriteBindings(existing)),
    db.prepare(`INSERT OR IGNORE INTO creator_category_registry (id, business_id, editor_type, category, created_at)
      SELECT ?, ?, 'document', ?, ? WHERE changes() = 1`)
      .bind(crypto.randomUUID(), businessId, category, Math.floor(Date.now() / 1000))
    ]);
    if (!results[0].meta.changes) {
      if (uploadedUrl) await deleteUnreferencedDocumentMedia(db, locals, businessId, uploadedUrl, { staged: true })
        .catch(() => console.warn('Document upload cleanup unavailable.'));
      return fail(409, { error: 'This document changed or its records are on hold. Refresh and try again.' });
    }
  } catch (error) {
    if (uploadedUrl) await deleteUnreferencedDocumentMedia(db, locals, businessId, uploadedUrl, { staged: true })
      .catch(() => console.warn('Document upload cleanup unavailable.'));
    throw error;
  }
  if (existing.file_url && existing.file_url !== fileUrl) {
    await deleteUnreferencedDocumentMedia(db, locals, businessId, existing.file_url)
      .catch(() => console.warn('Document media cleanup unavailable.'));
  }

  return { success: true };
}

export async function deleteDocument(request: Request, locals: App.Locals) {
  requireAdmin(locals.userRole);
  const db = locals.DB;
  if (!db) return fail(503, { error: 'Database not configured.' });
  const businessId = requireBusinessId(locals);
  await ensureTenantSchema(db);

  const formData = await request.formData();
  const id = String(formData.get('id') ?? '').trim();
  if (!id) return fail(400, { error: 'Missing document id.' });

  const existing = await db
    .prepare(`SELECT slug, title, section, category, content, file_url, is_active, updated_at
      FROM documents WHERE id = ? AND business_id = ? LIMIT 1`)
    .bind(id, businessId)
    .first<DocumentWriteSnapshot>();

  if (!existing) return fail(404, { error: 'Document not found.' });
  requireFeatureAccess(locals, documentFeatureKey(existing));

  const results = await db.batch([
    db.prepare(`DELETE FROM item_attachments WHERE business_id = ? AND target_type = 'document' AND target_id = ?
      AND EXISTS (SELECT 1 FROM documents WHERE id = ? AND business_id = ? AND ${documentWriteCondition}
        AND ${workspaceExpiryAllowed('documents.business_id')})`)
      .bind(businessId, id, id, businessId, ...documentWriteBindings(existing)),
    db.prepare(`DELETE FROM documents WHERE id = ? AND business_id = ? AND ${documentWriteCondition}
      AND ${workspaceExpiryAllowed('documents.business_id')}`)
      .bind(id, businessId, ...documentWriteBindings(existing))
  ]);
  if (!results[1].meta.changes) return fail(409, { error: 'This document changed or its records are on hold. Refresh and try again.' });

  await deleteUnreferencedDocumentMedia(db, locals, businessId, existing.file_url ?? '')
    .catch(() => console.warn('Document media cleanup unavailable.'));

  return { success: true };
}

export async function saveAnnouncement(request: Request, locals: App.Locals) {
  requireFeatureAccess(locals, 'announcements');
  requireAdmin(locals.userRole);
  const db = locals.DB;
  if (!db) return fail(503, { error: 'Database not configured.' });
  const businessId = requireBusinessId(locals);

  await ensureAnnouncementsSchema(db);
  await ensureTenantSchema(db, true);

  const formData = await request.formData();
  const content = formMultilineString(formData, 'content', 2000);
  const saved = await saveHomepageAnnouncement(db, businessId, locals.userId, content);
  if (!saved) return fail(409, { error: 'This announcement record does not belong to this restaurant.' });

  return { success: true };
}

export async function saveEmployeeSpotlight(request: Request, locals: App.Locals) {
  requireFeatureAccess(locals, 'employee_spotlight');
  requireAdmin(locals.userRole);
  const db = locals.DB;
  if (!db) return fail(503, { error: 'Database not configured.' });
  const businessId = requireBusinessId(locals);

  await ensureEmployeeSpotlightSchema(db);
  await ensureTenantSchema(db, true);

  const formData = await request.formData();
  const employeeName = formString(formData, 'employee_name', 120);
  const shoutout = formMultilineString(formData, 'shoutout', 500);
  const now = Math.floor(Date.now() / 1000);

  const result = await db
    .prepare(
      `
      INSERT INTO employee_spotlight (id, employee_name, shoutout, updated_by, updated_at, business_id)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        employee_name = excluded.employee_name,
        shoutout = excluded.shoutout,
        updated_by = excluded.updated_by,
        updated_at = excluded.updated_at
      WHERE employee_spotlight.business_id = excluded.business_id
      `
    )
    .bind(getEmployeeSpotlightId(businessId), employeeName, shoutout, locals.userId ?? null, now, businessId)
    .run();
  if (!result.meta.changes) return fail(409, { error: 'This spotlight record does not belong to this restaurant.' });

  return { success: true };
}

export async function deleteAnnouncementHistory(request: Request, locals: App.Locals) {
  requireFeatureAccess(locals, 'announcements');
  requireAdmin(locals.userRole);
  const db = locals.DB;
  if (!db) return fail(503, { error: 'Database not configured.' });
  const businessId = requireBusinessId(locals);
  const formData = await request.formData();
  const historyId = String(formData.get('history_id') ?? '').trim();
  if (!historyId) return fail(400, { error: 'Missing announcement history id.' });

  await deleteAnnouncementHistoryEntry(db, businessId, historyId);
  return { success: true };
}

const employmentRecordSnapshotSql = `SELECT json_object(
  'role', bu.role, 'active', COALESCE(bu.is_active, 1), 'position', bu.position_id,
  'positionName', bp.name, 'record', (SELECT json_array(employment_status, employment_type,
    job_title, department, primary_schedule_department, hire_date, start_date, termination_date,
    pay_type, manager_user_id, onboarding_package_id, updated_at, updated_by)
    FROM employee_employment_records WHERE business_id = bu.business_id AND user_id = bu.user_id)
) AS proof FROM business_users bu LEFT JOIN business_positions bp
  ON bp.id = bu.position_id AND bp.business_id = bu.business_id
  WHERE bu.business_id = ? AND bu.user_id = ?`;

const employmentManagerSnapshotSql = `SELECT json_array(role, COALESCE(is_active, 1)) AS proof
  FROM business_users WHERE business_id = ? AND user_id = ?`;

export async function updateEmployeeEmploymentRecord(request: Request, locals: App.Locals) {
  requireAdmin(locals.userRole);
  if (!canManageEmployeeRecords(locals)) return fail(403, { error: 'Employee profile access required.' });
  const db = locals.DB;
  if (!db) return fail(503, { error: 'Database not configured.' });
  const businessId = requireBusinessId(locals);
  const authority = await readHrFileAuthority(db, businessId, locals.userId, 'people');
  if (!authority || !locals.sessionId) return fail(403, { error: 'Employee profile access required.' });
  const formData = await request.formData();
  const userId = String(formData.get('user_id') ?? '').trim();
  if (!userId) return fail(404, { error: 'Employee not found.' });
  const targetSnapshot = await db.prepare(employmentRecordSnapshotSql).bind(businessId, userId).first<{ proof: string }>();
  if (!targetSnapshot) return fail(404, { error: 'Employee not found.' });
  const target = JSON.parse(targetSnapshot.proof) as { role: string; positionName: string | null };
  const actorIsOwner = isOwnerRole(authority.role);
  const targetRole = normalizeBusinessRole(target.role);
  if (targetRole === 'owner' && (!actorIsOwner || userId !== locals.userId)) {
    return fail(403, { error: 'Only the owner can update the owner employment record.' });
  }
  if (targetRole === 'manager' && !actorIsOwner && !authority.capabilities.includes('manage_managers')) {
    return fail(403, { error: 'Manage Managers access is required to update manager employment records.' });
  }

  const employmentStatusRaw = formString(formData, 'employment_status', 32).toLowerCase();
  const employmentTypeRaw = formString(formData, 'employment_type', 32).toLowerCase();
  const payTypeRaw = formString(formData, 'pay_type', 32).toLowerCase();
  const employmentStatus = ['onboarding', 'active', 'inactive', 'terminated'].includes(employmentStatusRaw)
    ? employmentStatusRaw
    : 'active';
  const employmentType = ['employee', 'contractor', 'owner'].includes(employmentTypeRaw)
    ? employmentTypeRaw
    : 'employee';
  const payType = ['', 'hourly', 'salary'].includes(payTypeRaw) ? payTypeRaw : '';
  const jobTitle = target.positionName || formString(formData, 'job_title', 120);
  const primaryDepartment = formString(formData, 'primary_schedule_department', 120);
  const hireDate = formString(formData, 'hire_date', 10);
  const startDate = formString(formData, 'start_date', 10);
  const terminationDate = formString(formData, 'termination_date', 10);
  const managerUserId = String(formData.get('manager_user_id') ?? '').trim() || null;
  const validDate = (value: string) => !value || isCalendarDate(value);
  if (![hireDate, startDate, terminationDate].every(validDate)) {
    return fail(400, { error: 'Employment dates must use a valid date.' });
  }
  if (managerUserId === userId) return fail(400, { error: 'An employee cannot report to themselves.' });

  const departments = await loadScheduleDepartments(db, businessId);
  if (primaryDepartment && !departments.includes(primaryDepartment)) {
    return fail(400, { error: 'Choose a valid schedule department.' });
  }
  let managerProof: string | null = null;
  if (managerUserId) {
    const manager = await db.prepare(employmentManagerSnapshotSql).bind(businessId, managerUserId).first<{ proof: string }>();
    const managerState = manager ? JSON.parse(manager.proof) as [string, number] : null;
    if (!managerState || managerState[1] !== 1 || !isBusinessAdminRole(managerState[0])) {
      return fail(400, { error: 'Choose an active manager from this business.' });
    }
    managerProof = manager!.proof;
  }

  const now = Math.floor(Date.now() / 1000);
  const result = await commitHrFileWrite(db, request, authority, {
    sessionId: locals.sessionId, action: 'employee_employment_record_updated', targetUserId: userId,
    metadata: { employmentStatus, employmentType, jobTitle, primaryDepartment },
    condition: `(${employmentRecordSnapshotSql}) IS ?
      AND (? = '' OR EXISTS (SELECT 1 FROM schedule_departments
        WHERE business_id = ? AND trim(name) = ? AND is_active = 1))
      AND (? IS NULL OR (${employmentManagerSnapshotSql}) IS ?)`,
    values: [businessId, userId, targetSnapshot.proof, primaryDepartment, businessId, primaryDepartment,
      managerUserId, businessId, managerUserId, managerProof],
    writes: auditId => [db.prepare(`INSERT INTO employee_employment_records (
        business_id, user_id, employment_status, employment_type, job_title,
        department, primary_schedule_department, hire_date, start_date,
        termination_date, pay_type, manager_user_id, created_at, updated_at, updated_by
      )
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${hrFileWriteGuard}
      ON CONFLICT(business_id, user_id) DO UPDATE SET
        employment_status = excluded.employment_status,
        employment_type = excluded.employment_type,
        job_title = excluded.job_title,
        department = excluded.department,
        primary_schedule_department = excluded.primary_schedule_department,
        hire_date = excluded.hire_date,
        start_date = excluded.start_date,
        termination_date = excluded.termination_date,
        pay_type = excluded.pay_type,
        manager_user_id = excluded.manager_user_id,
        updated_at = excluded.updated_at,
        updated_by = excluded.updated_by
      `).bind(businessId, userId, employmentStatus, employmentType, jobTitle, primaryDepartment,
        primaryDepartment, hireDate, startDate, terminationDate, payType, managerUserId, now, now,
        authority.actor, auditId)]
  });
  if (result === 'changed') return fail(409, { error: 'Employee details or your access changed. Refresh and try again.' });
  if (result !== 'saved') return fail(503, { error: 'Employment details could not be saved. Please try again.' });
  return { success: true, message: 'Employment details saved.' };
}

// Capture only the membership and permission state needed to recompute shared login roles.
const positionMembersSnapshotSql = `SELECT json_object(
  'assigned', json((SELECT json_group_array(json(entry)) FROM (
    SELECT json_array(user_id, role, COALESCE(is_active, 1), permission_template, updated_at) AS entry FROM business_users
    WHERE business_id = ? AND position_id = ? ORDER BY user_id))),
  'memberships', json((SELECT json_group_array(json(entry)) FROM (
    SELECT json_object('user', bu.user_id, 'business', bu.business_id, 'role', bu.role,
      'template', COALESCE(bp.base_template, bu.permission_template, bu.role, 'staff'),
      'position', bp.id,
      'individual', (SELECT json_group_array(json_array(permission_key, is_enabled)) FROM
        (SELECT permission_key, is_enabled FROM employee_role_permissions
         WHERE business_id = bu.business_id AND user_id = bu.user_id ORDER BY permission_key)),
      'positionOverrides', (SELECT json_group_array(json_array(permission_key, is_enabled)) FROM
        (SELECT permission_key, is_enabled FROM business_position_permissions
         WHERE business_id = bu.business_id AND position_id = bp.id ORDER BY permission_key))) AS entry
    FROM business_users bu
    LEFT JOIN business_positions bp ON bp.id = bu.position_id AND bp.business_id = bu.business_id
    WHERE COALESCE(bu.is_active, 1) = 1 AND bu.user_id IN (
      SELECT user_id FROM business_users WHERE business_id = ? AND position_id = ?)
    ORDER BY bu.user_id, bu.business_id)))
) AS proof`;

type PositionMembersSnapshot = {
  assigned: [string, string, number, string | null, number | null][];
  memberships: Array<{ user: string; business: string; role: string; template: string; position: string | null;
    individual: [string, number][]; positionOverrides: [string, number][] }>;
};

function plannedPositionLoginRoles(snapshot: PositionMembersSnapshot, businessId: string, positionId: string,
  accountType: BusinessPosition['account_type'], overrides: BusinessCapabilityOverrides) {
  const roles = new Map(snapshot.assigned.map(([user]) => [user, 'user' as 'admin' | 'user']));
  for (const membership of snapshot.memberships) {
    const changed = membership.business === businessId && membership.position === positionId;
    const role = changed ? accountType : membership.role;
    const template = changed ? defaultPermissionTemplateForRole(accountType) : membership.template;
    const capabilities = resolveBusinessCapabilities(role, template,
      permissionOverridesFromSnapshot(membership.individual),
      changed ? overrides : permissionOverridesFromSnapshot(membership.positionOverrides));
    if (effectiveAppRoleFromBusinessRole(role, template, capabilities) === 'admin') roles.set(membership.user, 'admin');
  }
  return JSON.stringify(Array.from(roles));
}

function positionGrantError(accountType: BusinessPosition['account_type'], selected: Set<BusinessCapability>,
  authority: NonNullable<Awaited<ReturnType<typeof readHrFileAuthority>>>, overrides: BusinessCapabilityOverrides) {
  if (selected.has('manage_managers') && accountType !== 'manager') {
    return 'Manage Managers can only be assigned to a manager position.';
  }
  if (isOwnerRole(authority.role)) return null;
  const effective = resolveBusinessCapabilities(accountType, defaultPermissionTemplateForRole(accountType), {}, overrides);
  if (effective.includes('manage_managers') || selected.has('manage_managers')) {
    return 'Only the owner can grant Manage Managers access.';
  }
  const actorCapabilities = new Set(authority.capabilities);
  if (effective.some((capability) => !actorCapabilities.has(capability)) ||
      Array.from(selected).some((capability) => !actorCapabilities.has(capability))) {
    return 'A position cannot grant access you do not hold.';
  }
  return null;
}

export async function createBusinessPosition(request: Request, locals: App.Locals) {
  requireAdmin(locals.userRole);
  if (!canManageUserPermissions(locals)) return fail(403, { error: 'Permission access required.' });
  const db = locals.DB;
  if (!db) return fail(503, { error: 'Database not configured.' });
  const businessId = requireBusinessId(locals);
  const authority = await readHrFileAuthority(db, businessId, locals.userId, 'permissions');
  if (!authority || !locals.sessionId) return fail(403, { error: 'Permission access required.' });
  const formData = await request.formData();
  const name = formString(formData, 'name', 80);
  const description = formString(formData, 'description', 240);
  const accountType = normalizePositionAccountType(String(formData.get('account_type') ?? 'staff'));
  const selected = selectedPositionCapabilities(formData);
  if (!name) return fail(400, { error: 'Position name is required.' });
  if (accountType === 'manager' && !isOwnerRole(authority.role) && !authority.capabilities.includes('manage_managers')) {
    return fail(403, { error: 'Manage Managers access is required to create a manager position.' });
  }
  await ensureBusinessSchema(db);
  const positionId = crypto.randomUUID();
  const now = Math.floor(Date.now() / 1000);
  const plan = planPositionCapabilityOverrides(db, businessId, positionId, accountType, selected, authority);
  const grantError = positionGrantError(accountType, selected, authority, plan.overrides);
  if (grantError) return fail(grantError.startsWith('Manage Managers can') ? 400 : 403, { error: grantError });
  const duplicate = await db.prepare(`SELECT 1 AS found FROM business_positions WHERE business_id = ? AND name = ? COLLATE NOCASE`)
    .bind(businessId, name).first();
  if (duplicate) return fail(400, { error: 'That position already exists.' });
  const result = await commitHrFileWrite(db, request, authority, {
    sessionId: locals.sessionId, action: 'business_position_created', metadata: { positionId, name, accountType },
    condition: `NOT EXISTS (SELECT 1 FROM business_positions WHERE business_id = ? AND name = ? COLLATE NOCASE)`,
    values: [businessId, name], writes: (auditId) => [
      db.prepare(`INSERT INTO business_positions (id, business_id, name, description, account_type, base_template,
        is_active, sort_order, created_by, created_at, updated_at)
        SELECT ?, ?, ?, ?, ?, ?, 1, 100, ?, ?, ? WHERE ${hrFileWriteGuard}`)
        .bind(positionId, businessId, name, description, accountType, defaultPermissionTemplateForRole(accountType),
          authority.actor, now, now, auditId), ...plan.writes(auditId)]
  });
  if (result === 'changed') return fail(409, { error: 'Your access or positions changed. Refresh and try again.' });
  if (result !== 'saved') return fail(503, { error: 'Position could not be saved. Please try again.' });
  return { success: true, message: 'Position created.' };
}

export async function updateBusinessPosition(request: Request, locals: App.Locals) {
  requireAdmin(locals.userRole);
  if (!canManageUserPermissions(locals)) return fail(403, { error: 'Permission access required.' });
  const db = locals.DB;
  if (!db) return fail(503, { error: 'Database not configured.' });
  const businessId = requireBusinessId(locals);
  const authority = await readHrFileAuthority(db, businessId, locals.userId, 'permissions');
  if (!authority || !locals.sessionId) return fail(403, { error: 'Permission access required.' });
  const formData = await request.formData();
  const positionId = String(formData.get('position_id') ?? '').trim();
  const name = formString(formData, 'name', 80);
  const description = formString(formData, 'description', 240);
  const accountType = normalizePositionAccountType(String(formData.get('account_type') ?? 'staff'));
  const selected = selectedPositionCapabilities(formData);
  if (!positionId || !name) return fail(400, { error: 'Position and name are required.' });
  const [positionSnapshot, membersSnapshot] = await Promise.all([
    db.prepare(assignablePositionSnapshotSql).bind(businessId, positionId).first<{ proof: string }>(),
    db.prepare(positionMembersSnapshotSql).bind(businessId, positionId, businessId, positionId).first<{ proof: string }>()
  ]);
  if (!positionSnapshot || !membersSnapshot) return fail(404, { error: 'Position not found.' });
  const position = JSON.parse(positionSnapshot.proof) as
    Omit<BusinessPosition, 'capability_overrides' | 'effective_capabilities'> & { overrides: [string, number][] };
  const members = JSON.parse(membersSnapshot.proof) as PositionMembersSnapshot;
  if ((position.account_type === 'manager' || accountType === 'manager' || members.assigned.some(([, role]) => isManagerRole(role))) &&
      !isOwnerRole(authority.role) && !authority.capabilities.includes('manage_managers')) {
    return fail(403, { error: 'Manage Managers access is required to change a manager position.' });
  }
  if (members.assigned.some(([user]) => user === authority.actor) && !isOwnerRole(authority.role)) {
    return fail(403, { error: 'You cannot modify the position assigned to your own account.' });
  }
  if (members.assigned.some(([, role]) => isOwnerRole(role))) {
    return fail(409, { error: 'The owner cannot be changed through a position. Review the owner assignment first.' });
  }
  const now = Math.floor(Date.now() / 1000);
  const baseTemplate = defaultPermissionTemplateForRole(accountType);
  const plan = planPositionCapabilityOverrides(db, businessId, positionId, accountType, selected, authority,
    permissionOverridesFromSnapshot(position.overrides));
  const grantError = positionGrantError(accountType, selected, authority, plan.overrides);
  if (grantError) return fail(grantError.startsWith('Manage Managers can') ? 400 : 403, { error: grantError });
  const duplicate = await db.prepare(`SELECT 1 AS found FROM business_positions
    WHERE business_id = ? AND name = ? COLLATE NOCASE AND id <> ?`).bind(businessId, name, positionId).first();
  if (duplicate) return fail(400, { error: 'That position already exists.' });
  const demotesManager = accountType !== 'manager' && members.assigned.some(([, role, active]) => active === 1 && isManagerRole(role));
  const rolePlan = plannedPositionLoginRoles(members, businessId, positionId, accountType, plan.overrides);
  const result = await commitHrFileWrite(db, request, authority, {
    sessionId: locals.sessionId, action: 'business_position_updated', metadata: { positionId, name, accountType },
    condition: `(${assignablePositionSnapshotSql}) IS ? AND (${positionMembersSnapshotSql}) IS ?
      AND NOT EXISTS (SELECT 1 FROM business_positions WHERE business_id = ? AND name = ? COLLATE NOCASE AND id <> ?)
      AND (? = 0 OR EXISTS (SELECT 1 FROM business_users bu JOIN users u ON u.id = bu.user_id
        AND COALESCE(u.is_active, 1) = 1 WHERE bu.business_id = ? AND COALESCE(bu.is_active, 1) = 1
        AND (bu.position_id IS NULL OR bu.position_id <> ?)
        AND bu.role IN ('owner', 'admin', 'manager', 'general_manager', 'foh_manager', 'boh_manager', 'hourly_manager')))` ,
    values: [businessId, positionId, positionSnapshot.proof, businessId, positionId, businessId, positionId,
      membersSnapshot.proof, businessId, name, positionId, demotesManager ? 1 : 0, businessId, positionId],
    writes: (auditId) => [
      db.prepare(`UPDATE business_positions SET name = ?, description = ?, account_type = ?, base_template = ?, updated_at = ?
        WHERE id = ? AND business_id = ? AND ${hrFileWriteGuard}`)
        .bind(name, description, accountType, baseTemplate, now, positionId, businessId, auditId),
      db.prepare(`UPDATE business_users SET role = ?, permission_template = ?, updated_at = ?
        WHERE business_id = ? AND position_id = ? AND ${hrFileWriteGuard}`)
        .bind(accountType, baseTemplate, now, businessId, positionId, auditId),
      db.prepare(`UPDATE business_invites SET role = ?, permission_template = ?, job_title = ?
        WHERE business_id = ? AND position_id = ? AND used_at IS NULL AND revoked_at IS NULL AND ${hrFileWriteGuard}`)
        .bind(accountType, baseTemplate, name, businessId, positionId, auditId),
      db.prepare(`UPDATE employee_employment_records SET job_title = ?, updated_at = ?, updated_by = ?
        WHERE business_id = ? AND user_id IN (SELECT user_id FROM business_users WHERE business_id = ? AND position_id = ?)
        AND ${hrFileWriteGuard}`).bind(name, now, authority.actor, businessId, businessId, positionId, auditId),
      ...plan.writes(auditId),
      db.prepare(`WITH role_plan AS (SELECT json_extract(value, '$[0]') AS user_id, json_extract(value, '$[1]') AS app_role
        FROM json_each(?)) UPDATE users SET role = (SELECT app_role FROM role_plan WHERE user_id = users.id)
        WHERE id IN (SELECT user_id FROM role_plan) AND ${hrFileWriteGuard}`).bind(rolePlan, auditId)
    ]
  });
  if (result === 'changed') return fail(409, { error: 'Position, employee access, or your access changed. Refresh and try again.' });
  if (result !== 'saved') return fail(503, { error: 'Position could not be saved. Please try again.' });
  return { success: true, message: 'Position updated.' };
}

export async function toggleBusinessPosition(request: Request, locals: App.Locals) {
  requireAdmin(locals.userRole);
  if (!canManageUserPermissions(locals)) return fail(403, { error: 'Permission access required.' });
  const db = locals.DB;
  if (!db) return fail(503, { error: 'Database not configured.' });
  const businessId = requireBusinessId(locals);
  const authority = await readHrFileAuthority(db, businessId, locals.userId, 'permissions');
  if (!authority || !locals.sessionId) return fail(403, { error: 'Permission access required.' });
  const formData = await request.formData();
  const positionId = String(formData.get('position_id') ?? '').trim();
  const snapshot = positionId ? await db.prepare(assignablePositionSnapshotSql)
    .bind(businessId, positionId).first<{ proof: string }>() : null;
  if (!snapshot) return fail(404, { error: 'Position not found.' });
  const position = JSON.parse(snapshot.proof) as Omit<BusinessPosition, 'capability_overrides' | 'effective_capabilities'>;
  if (position.account_type === 'manager' && !isOwnerRole(authority.role) && !authority.capabilities.includes('manage_managers')) {
    return fail(403, { error: 'Manage Managers access is required to change a manager position.' });
  }
  const nextActive = position.is_active === 1 ? 0 : 1;
  const result = await commitHrFileWrite(db, request, authority, {
    sessionId: locals.sessionId, action: nextActive ? 'business_position_restored' : 'business_position_archived',
    metadata: { positionId, name: position.name },
    condition: `(${assignablePositionSnapshotSql}) IS ?`, values: [businessId, positionId, snapshot.proof],
    writes: (auditId) => [db.prepare(`UPDATE business_positions SET is_active = ?, updated_at = ?
      WHERE id = ? AND business_id = ? AND ${hrFileWriteGuard}`)
      .bind(nextActive, Math.floor(Date.now() / 1000), positionId, businessId, auditId)]
  });
  if (result === 'changed') return fail(409, { error: 'Position or your access changed. Refresh and try again.' });
  if (result !== 'saved') return fail(503, { error: 'Position could not be saved. Please try again.' });
  return { success: true, message: nextActive ? 'Position restored.' : 'Position archived.' };
}

const employeePermissionsSnapshotSql = `SELECT json_object(
  'role', bu.role, 'template', COALESCE(bu.permission_template, bu.role, 'staff'),
  'position', bu.position_id, 'active', COALESCE(bu.is_active, 1),
  'individual', (SELECT json_group_array(json_array(permission_key, is_enabled)) FROM
    (SELECT permission_key, is_enabled FROM employee_role_permissions
     WHERE business_id = bu.business_id AND user_id = bu.user_id ORDER BY permission_key)),
  'positionOverrides', (SELECT json_group_array(json_array(permission_key, is_enabled)) FROM
    (SELECT permission_key, is_enabled FROM business_position_permissions
     WHERE business_id = bu.business_id AND position_id = bu.position_id ORDER BY permission_key))
) AS proof FROM business_users bu WHERE bu.business_id = ? AND bu.user_id = ?`;

const assignablePositionSnapshotSql = `SELECT json_object(
  'id', p.id, 'business_id', p.business_id, 'name', p.name, 'description', p.description,
  'account_type', p.account_type, 'base_template', p.base_template, 'is_active', p.is_active,
  'sort_order', p.sort_order, 'overrides', (SELECT json_group_array(json_array(permission_key, is_enabled)) FROM
    (SELECT permission_key, is_enabled FROM business_position_permissions
     WHERE business_id = p.business_id AND position_id = p.id ORDER BY permission_key))
) AS proof FROM business_positions p WHERE p.business_id = ? AND p.id = ?`;

function permissionOverridesFromSnapshot(rows: [string, number][]): BusinessCapabilityOverrides {
  return Object.fromEntries(rows.filter(([key]) => (ALL_BUSINESS_CAPABILITIES as readonly string[]).includes(key))
    .map(([key, value]) => [key, value === 1])) as BusinessCapabilityOverrides;
}

export async function updateUserBusinessPermissions(request: Request, locals: App.Locals) {
  requireAdmin(locals.userRole);
  if (!canManageUserPermissions(locals)) return fail(403, { error: 'Permission access required.' });
  const db = locals.DB;
  if (!db) return fail(503, { error: 'Database not configured.' });
  const businessId = requireBusinessId(locals);
  const authority = await readHrFileAuthority(db, businessId, locals.userId, 'permissions');
  if (!authority || !locals.sessionId) return fail(403, { error: 'Permission access required.' });
  const formData = await request.formData();
  const userId = String(formData.get('user_id') ?? '').trim();
  const positionId = String(formData.get('position_id') ?? '').trim();
  if (!userId || !positionId) return fail(400, { error: 'Employee and position are required.' });
  if (userId === locals.userId) return fail(400, { error: 'You cannot change your own position.' });
  const [currentSnapshot, positionSnapshot] = await Promise.all([
    db.prepare(employeePermissionsSnapshotSql).bind(businessId, userId).first<{ proof: string }>(),
    db.prepare(assignablePositionSnapshotSql).bind(businessId, positionId).first<{ proof: string }>()
  ]);
  if (!currentSnapshot) return fail(404, { error: 'User not found in this business.' });
  const current = JSON.parse(currentSnapshot.proof) as { role: string; active: number };
  if (current.active !== 1) return fail(409, { error: 'Employee access is inactive.' });
  const position = positionSnapshot ? JSON.parse(positionSnapshot.proof) as
    Omit<BusinessPosition, 'capability_overrides' | 'effective_capabilities'> & { overrides: [string, number][] } : null;
  if (!position || position.is_active !== 1) return fail(400, { error: 'Choose an active position.' });
  if (isOwnerRole(current.role)) return fail(400, { error: 'Owner access cannot be changed here.' });
  if (
    (isManagerRole(current.role) || position.account_type === 'manager') &&
    !isOwnerRole(authority.role) && !authority.capabilities.includes('manage_managers')
  ) {
    return fail(403, { error: 'Manage Managers access is required to change manager positions.' });
  }
  if (isManagerRole(current.role) && position.account_type !== 'manager' && (await countAdmins(db, businessId)) <= 1) {
    return fail(400, { error: 'At least one management account must remain active.' });
  }
  const assignmentAuthorityError = await validatePositionAssignmentAuthority(
    db,
    businessId,
    position,
    { ...locals, businessRole: authority.role, businessPermissionTemplate: authority.template,
      businessCapabilities: authority.capabilities },
    permissionOverridesFromSnapshot(position.overrides)
  );
  if (assignmentAuthorityError) return fail(403, { error: assignmentAuthorityError });

  const now = Math.floor(Date.now() / 1000);
  const demotingManager = isManagerRole(current.role) && position.account_type !== 'manager';
  const result = await commitHrFileWrite(db, request, authority, {
    sessionId: locals.sessionId, action: 'business_position_assigned', targetUserId: userId,
    metadata: { positionId: position.id, positionName: position.name, accountType: position.account_type },
    condition: `(${employeePermissionsSnapshotSql}) IS ? AND (${assignablePositionSnapshotSql}) IS ?
      AND (? = 0 OR (SELECT COUNT(*) FROM business_users bu
        JOIN users u ON u.id = bu.user_id AND COALESCE(u.is_active, 1) = 1
        WHERE bu.business_id = ? AND COALESCE(bu.is_active, 1) = 1
        AND bu.role IN ('owner', 'admin', 'manager', 'general_manager', 'foh_manager', 'boh_manager', 'hourly_manager')) > 1)`,
    values: [businessId, userId, currentSnapshot.proof, businessId, positionId, positionSnapshot!.proof,
      demotingManager ? 1 : 0, businessId],
    writes: auditId => [
      db.prepare(`UPDATE business_users SET role = ?, permission_template = ?, position_id = ?, updated_at = ?
        WHERE business_id = ? AND user_id = ? AND ${hrFileWriteGuard}`)
        .bind(position.account_type, position.base_template, position.id, now, businessId, userId, auditId),
      db.prepare(`UPDATE employee_employment_records SET job_title = ?, updated_at = ?, updated_by = ?
        WHERE business_id = ? AND user_id = ? AND ${hrFileWriteGuard}`)
        .bind(position.name, now, authority.actor, businessId, userId, auditId)
    ]
  });
  if (result === 'changed') return fail(409, { error: 'Employee access changed. Refresh and try again.' });
  if (result !== 'saved') return fail(503, { error: 'Position could not be updated. Please try again.' });
  await syncUserAppRoleFromMemberships(db, userId);
  return { success: true, message: 'Position updated.' };
}

export async function updateUserCapabilityOverrides(request: Request, locals: App.Locals) {
  requireAdmin(locals.userRole);
  if (!canManageUserPermissions(locals)) return fail(403, { error: 'Permission access required.' });
  const db = locals.DB;
  if (!db) return fail(503, { error: 'Database not configured.' });
  const businessId = requireBusinessId(locals);
  const authority = await readHrFileAuthority(db, businessId, locals.userId, 'permissions');
  if (!authority || !locals.sessionId) return fail(403, { error: 'Permission access required.' });

  const formData = await request.formData();
  const userId = String(formData.get('user_id') ?? '').trim();
  if (!userId) return fail(400, { error: 'Missing user id.' });

  const targetSnapshot = await db.prepare(employeePermissionsSnapshotSql).bind(businessId, userId)
    .first<{ proof: string }>();
  if (!targetSnapshot) return fail(404, { error: 'User not found in this business.' });
  const target = JSON.parse(targetSnapshot.proof) as { role: string; template: string; active: number;
    positionOverrides: [string, number][] };
  if (target.active !== 1) return fail(409, { error: 'Employee access is inactive.' });

  const actorIsOwner = isOwnerRole(authority.role);
  if (isOwnerRole(target.role)) return fail(400, { error: 'Owner permissions are locked.' });
  if (!actorIsOwner && userId === locals.userId) {
    return fail(403, { error: 'You cannot change your own permissions.' });
  }
  if (isManagerRole(target.role) && !actorIsOwner && !authority.capabilities.includes('manage_managers')) {
    return fail(403, { error: 'Manage Managers access is required to change manager permissions.' });
  }

  const selected = new Set(
    formData
      .getAll('capabilities')
      .map((value) => String(value ?? '').trim())
      .filter((value): value is BusinessCapability =>
        ALL_BUSINESS_CAPABILITIES.includes(value as BusinessCapability)
      )
  );
  if (!actorIsOwner && selected.has('manage_managers')) {
    return fail(403, { error: 'Only the owner can grant Manage Managers access.' });
  }
  if (selected.has('manage_managers') && !isManagerRole(target.role)) {
    return fail(400, { error: 'Manage Managers can only be assigned to a manager.' });
  }
  const actorCapabilities = new Set(authority.capabilities);
  const positionOverrides = permissionOverridesFromSnapshot(target.positionOverrides);
  const targetDefaults = new Set(
    resolveBusinessCapabilities(target.role, target.template, {}, positionOverrides)
  );
  const now = Math.floor(Date.now() / 1000);
  const statements: Array<(auditId: string) => ReturnType<D1['prepare']>> = [];

  for (const capability of ALL_BUSINESS_CAPABILITIES) {
    if (capability === 'manage_devices' && !isAppFeatureReleased('temps')) continue;
    if (!actorIsOwner && (capability === 'manage_managers' || !actorCapabilities.has(capability))) continue;
    const desired = selected.has(capability);
    const defaultEnabled = targetDefaults.has(capability);
    if (desired === defaultEnabled) {
      statements.push(
        auditId => db
          .prepare(
            `
            DELETE FROM employee_role_permissions
            WHERE business_id = ? AND user_id = ? AND permission_key = ? AND ${hrFileWriteGuard}
            `
          )
          .bind(businessId, userId, capability, auditId)
      );
      continue;
    }
    statements.push(
      auditId => db
        .prepare(
          `
          INSERT INTO employee_role_permissions (
            business_id, user_id, permission_key, is_enabled, granted_by, updated_at
          )
          SELECT ?, ?, ?, ?, ?, ? WHERE ${hrFileWriteGuard}
          ON CONFLICT(business_id, user_id, permission_key) DO UPDATE SET
            is_enabled = excluded.is_enabled,
            granted_by = excluded.granted_by,
            updated_at = excluded.updated_at
          `
        )
        .bind(businessId, userId, capability, desired ? 1 : 0, authority.actor, now, auditId)
    );
  }

  const result = await commitHrFileWrite(db, request, authority, {
    sessionId: locals.sessionId, action: 'business_capabilities_updated', targetUserId: userId,
    metadata: { selected: Array.from(selected) },
    condition: `(${employeePermissionsSnapshotSql}) IS ?`,
    values: [businessId, userId, targetSnapshot.proof],
    writes: auditId => statements.map(statement => statement(auditId))
  });
  if (result === 'changed') return fail(409, { error: 'Employee access changed. Refresh and try again.' });
  if (result !== 'saved') return fail(503, { error: 'Permissions could not be updated. Please try again.' });
  await syncUserAppRoleFromMemberships(db, userId);
  return { success: true, message: 'Permissions updated.' };
}

async function getUserById(db: D1, userId: string) {
  return db
    .prepare(
      `
      SELECT id, email, COALESCE(role, 'user') AS role, COALESCE(is_active, 1) AS is_active
      FROM users
      WHERE id = ?
      LIMIT 1
      `
    )
    .bind(userId)
    .first<{ id: string; email: string | null; role: string; is_active: number }>();
}

async function countAdmins(db: D1, businessId: string) {
  await ensureBusinessSchema(db);
  const result = await db
    .prepare(
      `
      SELECT COUNT(*) AS count
      FROM business_users bu
      JOIN users u ON u.id = bu.user_id AND COALESCE(u.is_active, 1) = 1
      WHERE bu.business_id = ?
        AND COALESCE(bu.is_active, 1) = 1
        AND bu.role IN ('owner', 'admin', 'manager', 'general_manager', 'foh_manager', 'boh_manager', 'hourly_manager')
      `
    )
    .bind(businessId)
    .first<{ count: number }>();
  return result?.count ?? 0;
}

const employeeMembershipSnapshotSql = `SELECT json_array(role, permission_template, position_id,
  COALESCE(is_active, 1), updated_at) AS proof FROM business_users WHERE business_id = ? AND user_id = ?`;

export async function deleteUser(request: Request, locals: App.Locals) {
  requireAdmin(locals.userRole);
  if (!canManageEmployeeRecords(locals)) return fail(403, { error: 'Employee profile access required.' });
  const db = locals.DB;
  if (!db) return fail(503, { error: 'Database not configured.' });
  const businessId = requireBusinessId(locals);

  const authority = await readHrFileAuthority(db, businessId, locals.userId, 'people');
  if (!authority || !locals.sessionId) return fail(403, { error: 'Employee profile access required.' });

  const formData = await request.formData();
  const userId = String(formData.get('user_id') ?? '').trim();
  if (!userId) return fail(400, { error: 'Missing user id.' });
  if (userId === locals.userId) {
    return fail(400, { error: 'You cannot remove your own access.' });
  }

  const target = await getUserById(db, userId);
  if (!target) return fail(404, { error: 'User not found.' });
  const membership = await db.prepare(employeeMembershipSnapshotSql).bind(businessId, userId)
    .first<{ proof: string }>();
  if (!membership) {
    return fail(404, { error: 'User not found in this business.' });
  }
  const [role, , , isActive] = JSON.parse(membership.proof) as [string, string | null, string | null, number, number];
  if (isOwnerRole(role)) {
    return fail(403, { error: 'The owner account cannot be removed.' });
  }
  if (isManagerRole(role) && !isOwnerRole(authority.role) && !authority.capabilities.includes('manage_managers')) {
    return fail(403, { error: 'Manage Managers access is required to remove a manager.' });
  }
  if (isActive !== 1) throw redirect(303, '/admin/users');
  if ((await countAdmins(db, businessId)) <= 1) {
    if (isBusinessAdminRole(role)) {
      return fail(400, { error: 'At least one management account must remain.' });
    }
  }

  const now = Math.floor(Date.now() / 1000);
  // Global sessions serve every restaurant and Staff: revoke them only if no other active access remains.
  const noOtherAccess = `NOT EXISTS (SELECT 1 FROM business_users WHERE user_id = ?
    AND business_id != ? AND COALESCE(is_active, 1) = 1)
    AND NOT EXISTS (SELECT 1 FROM platform_staff_members WHERE user_id = ? AND is_active = 1)`;
  const result = await commitHrFileWrite(db, request, authority, {
    sessionId: locals.sessionId,
    action: 'user_deleted_from_business', targetUserId: userId, email: target.email ?? undefined,
    metadata: { removedUserId: userId, accountDeleted: false, membershipDeactivated: true },
    condition: `(${employeeMembershipSnapshotSql}) IS ?
      AND EXISTS (SELECT 1 FROM sessions s WHERE s.id = ? AND s.user_id = ?
        AND s.revoked_at IS NULL AND s.expires_at > MAX(?, unixepoch())
        AND (s.device_id IS NULL OR EXISTS (SELECT 1 FROM devices d
          WHERE d.id = s.device_id AND d.user_id = s.user_id AND d.revoked_at IS NULL)))
      AND (? = 0 OR (SELECT COUNT(*) FROM business_users bu
        JOIN users u ON u.id = bu.user_id AND COALESCE(u.is_active, 1) = 1
        WHERE bu.business_id = ? AND COALESCE(bu.is_active, 1) = 1
        AND bu.role IN ('owner', 'admin', 'manager', 'general_manager', 'foh_manager', 'boh_manager', 'hourly_manager')) > 1)`,
    values: [businessId, userId, membership.proof, locals.sessionId, authority.actor, now,
      isBusinessAdminRole(role) ? 1 : 0, businessId],
    writes: auditId => [
      db.prepare(`UPDATE business_users SET is_active = 0, updated_at = ?
        WHERE business_id = ? AND user_id = ? AND ${hrFileWriteGuard}`).bind(now, businessId, userId, auditId),
      db.prepare(`UPDATE business_invites SET revoked_at = ? WHERE business_id = ?
        AND email_normalized = (SELECT email_normalized FROM users WHERE id = ?)
        AND used_at IS NULL AND revoked_at IS NULL AND ${hrFileWriteGuard}`)
        .bind(now, businessId, userId, auditId),
      db.prepare(`UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL
        AND ${noOtherAccess} AND ${hrFileWriteGuard}`).bind(now, userId, userId, businessId, userId, auditId),
      db.prepare(`UPDATE devices SET revoked_at = ?, updated_at = ? WHERE user_id = ? AND revoked_at IS NULL
        AND ${noOtherAccess} AND ${hrFileWriteGuard}`).bind(now, now, userId, userId, businessId, userId, auditId)
    ]
  });
  if (result === 'changed') return fail(409, { error: 'Employee access changed. Refresh and try again.' });
  if (result !== 'saved') return fail(503, { error: 'Employee access could not be removed. Please try again.' });

  throw redirect(303, '/admin/users');
}

// The employee, assignment and roles being removed must still match the state that was reviewed.
const scheduleDepartmentTargetSql = `SELECT bu.role,
  EXISTS (SELECT 1 FROM user_schedule_departments d WHERE d.business_id = bu.business_id
    AND d.user_id = bu.user_id AND d.department = ?) AS assigned,
  json_array(bu.role, COALESCE(bu.is_active, 1), COALESCE(u.is_active, 1), u.deleted_at,
    (SELECT json_array(d.updated_at) FROM user_schedule_departments d WHERE d.business_id = bu.business_id
      AND d.user_id = bu.user_id AND d.department = ?),
    (SELECT json_group_array(json_array(role_definition_id, updated_at, department, is_active)) FROM (
      SELECT r.role_definition_id, r.updated_at, def.department, def.is_active
      FROM user_schedule_roles r JOIN schedule_role_definitions def
        ON def.id = r.role_definition_id AND def.business_id = r.business_id
      WHERE r.business_id = bu.business_id AND r.user_id = bu.user_id AND def.department = ?
      ORDER BY r.role_definition_id))) AS proof
  FROM business_users bu JOIN users u ON u.id = bu.user_id
  WHERE bu.business_id = ? AND bu.user_id = ?`;

export async function toggleScheduleDepartmentApproval(request: Request, locals: App.Locals) {
  requireFeatureAccess(locals, 'scheduling');
  requireAdmin(locals.userRole);
  const db = locals.DB;
  if (!db) return fail(503, { error: 'Database not configured.' });
  const businessId = requireBusinessId(locals);
  await ensureScheduleSchema(db);
  await ensureTenantSchema(db, true);

  const formData = await request.formData();
  const userId = String(formData.get('user_id') ?? '').trim();
  const department = String(formData.get('department') ?? '').trim();
  if (!userId) return fail(400, { error: 'Missing user id.' });
  const context = await scheduleWriteContext(db, locals, businessId);
  if (!context) return fail(403, { error: 'Schedule access required.' });
  if (!isValidScheduleDepartment(department, context.scope.allDepartments)) {
    return fail(400, { error: 'Invalid schedule department.' });
  }
  if (!context.scope.allowedSet.has(department)) {
    return fail(403, { error: 'That schedule department is outside your access.' });
  }

  const targetValues = [department, department, department, businessId, userId];
  const target = await db.prepare(scheduleDepartmentTargetSql).bind(...targetValues)
    .first<{ role: string; assigned: number; proof: string }>();
  if (!target) return fail(404, { error: 'That user could not be found in this business.' });
  const owner = isOwnerRole(context.authority.role);
  if (isOwnerRole(target.role) && !owner) {
    return fail(403, { error: 'Only the owner can change owner schedule access.' });
  }
  if (isManagerRole(target.role) && !owner && !context.authority.capabilities.includes('manage_managers')) {
    return fail(403, { error: 'Manage Managers access is required to change manager schedule access.' });
  }

  const scope = scheduleWriteGuard(context);
  const now = Math.floor(Date.now() / 1000);
  const result = await commitHrFileWrite(db, request, context.authority, {
    sessionId: context.sessionId, action: 'employee_schedule_department_updated', targetUserId: userId,
    metadata: { department, assigned: !target.assigned },
    condition: `(${scope.sql}) AND (SELECT proof FROM (${scheduleDepartmentTargetSql})) IS ?`,
    values: [...scope.values, ...targetValues, target.proof],
    writes: auditId => target.assigned ? [
      db.prepare(`DELETE FROM user_schedule_departments WHERE business_id = ? AND user_id = ?
        AND department = ? AND ${hrFileWriteGuard}`).bind(businessId, userId, department, auditId),
      db.prepare(`DELETE FROM user_schedule_roles WHERE business_id = ? AND user_id = ?
        AND role_definition_id IN (SELECT id FROM schedule_role_definitions WHERE business_id = ? AND department = ?)
        AND ${hrFileWriteGuard}`).bind(businessId, userId, businessId, department, auditId)
    ] : [db.prepare(`INSERT INTO user_schedule_departments (user_id, department, updated_at, business_id)
        SELECT ?, ?, ?, ? WHERE ${hrFileWriteGuard}`).bind(userId, department, now, businessId, auditId)]
  });
  if (result === 'changed') return fail(409, { error: 'Schedule access changed. Refresh and try again.' });
  if (result !== 'saved') return fail(503, { error: 'Schedule access could not be saved. Please try again.' });
  return { success: true, message: target.assigned ? 'Schedule department removed.' : 'Schedule department assigned.' };
}
type HrEditAuthority = NonNullable<Awaited<ReturnType<typeof readHrFileAuthority>>>;

function hrTargetHierarchyError(authority: HrEditAuthority, targetRole: string, targetUserId: string, permissions: boolean) {
  const owner = isOwnerRole(authority.role);
  if (isOwnerRole(targetRole) && (!owner || targetUserId !== authority.actor)) return 'Only the owner can manage the owner record.';
  if (!owner && permissions && targetUserId === authority.actor) return 'You cannot change your own permissions.';
  if (isManagerRole(targetRole) && !owner && !authority.capabilities.includes('manage_managers')) {
    return 'Manage Managers access is required to change manager records.';
  }
  return null;
}

const hrRecordHoldGuard = `NOT EXISTS (SELECT 1 FROM privacy_record_holds h WHERE h.released_at IS NULL
  AND ((h.scope = 'workspace' AND h.business_id = ?) OR (h.scope = 'user' AND h.user_id = ?)))`;

function checkboxValue(formData: FormData, key: string, fallback = 0) {
  if (!formData.has(key)) return fallback;
  const value = String(formData.get(key) ?? '').trim().toLowerCase();
  return value === '1' || value === 'on' || value === 'true' ? 1 : 0;
}

function dateToUnixSeconds(value: FormDataEntryValue | null) {
  const text = String(value ?? '').trim();
  if (!text) return null;
  const time = Date.parse(`${text}T00:00:00Z`);
  return Number.isFinite(time) ? Math.floor(time / 1000) : null;
}

function normalizeRecordStatus(value: FormDataEntryValue | null) {
  const normalized = String(value ?? '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  if (['pending', 'active', 'approved', 'needs_review', 'expired', 'failed', 'complete', 'completed'].includes(normalized)) {
    return normalized === 'completed' ? 'complete' : normalized;
  }
  return 'pending';
}

export async function saveEmployeePosPermissions(request: Request, locals: App.Locals) {
  requireAdmin(locals.userRole);
  if (!canManageUserPermissions(locals)) return fail(403, { error: 'Permission access required.' });
  const db = locals.DB;
  if (!db) return fail(503, { error: 'Database not configured.' });
  const businessId = requireBusinessId(locals);
  const authority = await readHrFileAuthority(db, businessId, locals.userId, 'permissions');
  if (!authority || !locals.sessionId) return fail(403, { error: 'Permission access required.' });
  const formData = await request.formData();
  const userId = String(formData.get('user_id') ?? '').trim();
  if (!userId) return fail(400, { error: 'Missing user id.' });
  const target = await db.prepare(employeeMembershipSnapshotSql).bind(businessId, userId).first<{ proof: string }>();
  if (!target) return fail(404, { error: 'Employee not found in this business.' });
  const [role] = JSON.parse(target.proof) as [string];
  const hierarchyError = hrTargetHierarchyError(authority, role, userId, true);
  if (hierarchyError) return fail(403, { error: hierarchyError });
  const posSnapshotSql = `SELECT json_array(pos_external_id, can_clock_in, can_use_pos, can_open_cash_drawer,
    can_refund, can_void, can_manager_override, updated_at, updated_by) AS proof
    FROM employee_pos_permissions WHERE business_id = ? AND user_id = ?`;
  const existing = await db.prepare(posSnapshotSql).bind(businessId, userId).first<{ proof: string }>();
  const now = Math.floor(Date.now() / 1000);
  const posExternalId = String(formData.get('pos_external_id') ?? '').trim().slice(0, 120);
  const result = await commitHrFileWrite(db, request, authority, {
    sessionId: locals.sessionId, action: 'employee_pos_permissions_updated', targetUserId: userId, metadata: {},
    condition: `(${employeeMembershipSnapshotSql}) IS ? AND (${posSnapshotSql}) IS ?`,
    values: [businessId, userId, target.proof, businessId, userId, existing?.proof ?? null],
    writes: auditId => [db.prepare(`INSERT INTO employee_pos_permissions (
        business_id, user_id, pos_external_id, can_clock_in, can_use_pos, can_open_cash_drawer,
        can_refund, can_void, can_manager_override, updated_at, updated_by
      ) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${hrFileWriteGuard}
      ON CONFLICT(business_id, user_id) DO UPDATE SET
        pos_external_id = excluded.pos_external_id,
        can_clock_in = excluded.can_clock_in,
        can_use_pos = excluded.can_use_pos,
        can_open_cash_drawer = excluded.can_open_cash_drawer,
        can_refund = excluded.can_refund,
        can_void = excluded.can_void,
        can_manager_override = excluded.can_manager_override,
        updated_at = excluded.updated_at,
        updated_by = excluded.updated_by
      `).bind(businessId, userId, posExternalId, checkboxValue(formData, 'can_clock_in'),
      checkboxValue(formData, 'can_use_pos'), checkboxValue(formData, 'can_open_cash_drawer'),
      checkboxValue(formData, 'can_refund'), checkboxValue(formData, 'can_void'),
      checkboxValue(formData, 'can_manager_override'), now, authority.actor, auditId)]
  });
  if (result === 'changed') return fail(409, { error: 'Employee permissions or your access changed. Refresh and try again.' });
  if (result !== 'saved') return fail(503, { error: 'POS access could not be saved. Please try again.' });
  return { success: true, message: 'POS access saved.' };
}

export async function toggleEmployeeHrAccess(request: Request, locals: App.Locals) {
  requireAdmin(locals.userRole);
  if (!canManageUserPermissions(locals)) return fail(403, { error: 'Permission access required.' });
  const db = locals.DB;
  if (!db) return fail(503, { error: 'Database not configured.' });
  const businessId = requireBusinessId(locals);
  const formData = await request.formData();
  const userId = String(formData.get('user_id') ?? '').trim();
  if (!userId) return fail(400, { error: 'Missing user id.' });
  const authority = await readHrFileAuthority(db, businessId, locals.userId, 'permissions');
  if (!authority || !locals.sessionId) return fail(403, { error: 'Permission access required.' });
  const targetSql = `SELECT json_array(role, position_id, COALESCE(is_active, 1),
    (SELECT is_enabled FROM employee_role_permissions WHERE business_id = bu.business_id AND user_id = bu.user_id
      AND permission_key = 'hr_sensitive_access')) AS proof FROM business_users bu WHERE business_id = ? AND user_id = ?`;
  const target = await db.prepare(targetSql).bind(businessId, userId).first<{ proof: string }>();
  if (!target) return fail(404, { error: 'Employee not found in this business.' });
  const [role, , , existing] = JSON.parse(target.proof) as [string, string | null, number, number | null];
  const owner = isOwnerRole(authority.role);
  if (isOwnerRole(role)) return fail(400, { error: 'Owner permissions are locked.' });
  if (!owner && userId === authority.actor) return fail(403, { error: 'You cannot change your own permissions.' });
  if (isManagerRole(role) && !owner && !authority.capabilities.includes('manage_managers')) {
    return fail(403, { error: 'Manage Managers access is required to change manager permissions.' });
  }
  if (!owner && !(await readHrFileAuthority(db, businessId, authority.actor, 'media', userId))) {
    return fail(403, { error: 'You cannot grant HR access you do not hold.' });
  }
  const nextValue = existing === 1 ? 0 : 1;
  const now = Math.floor(Date.now() / 1000);
  const outcome = await commitHrFileWrite(db, request, authority, {
    sessionId: locals.sessionId, action: nextValue ? 'employee_hr_access_granted' : 'employee_hr_access_removed',
    targetUserId: userId, metadata: { enabled: nextValue === 1 }, condition: `(${targetSql}) IS ?`,
    values: [businessId, userId, target.proof], writes: id => [db.prepare(`INSERT INTO employee_role_permissions
      (business_id,user_id,permission_key,is_enabled,granted_by,updated_at)
      SELECT ?,?,?,?,?,? WHERE ${hrFileWriteGuard}
      ON CONFLICT(business_id,user_id,permission_key) DO UPDATE SET is_enabled=excluded.is_enabled,
        granted_by=excluded.granted_by,updated_at=excluded.updated_at`)
      .bind(businessId, userId, HR_SENSITIVE_PERMISSION, nextValue, authority.actor, now, id)]
  });
  if (outcome === 'changed') return fail(409, { error: 'The employee or your access changed. Refresh before trying again.' });
  if (outcome !== 'saved') return fail(503, { error: 'HR access could not be saved. Please try again.' });
  return { success: true, message: nextValue ? 'HR access granted.' : 'HR access removed.' };
}

export async function addEmployeeCertification(request: Request, locals: App.Locals) {
  requireAdmin(locals.userRole);
  const db = locals.DB;
  if (!db) return fail(503, { error: 'Database not configured.' });
  const businessId = requireBusinessId(locals);
  const authority = await readHrFileAuthority(db, businessId, locals.userId, 'records_edit');
  if (!authority || !locals.sessionId) return fail(403, { error: 'HR editing access required.' });
  const formData = await request.formData();
  const userId = String(formData.get('user_id') ?? '').trim();
  const title = formString(formData, 'title', 160);
  if (!userId || !title) return fail(400, { error: 'Certification title is required.' });
  const target = await db.prepare(employeeMembershipSnapshotSql).bind(businessId, userId).first<{ proof: string }>();
  if (!target) return fail(404, { error: 'Employee not found in this business.' });
  const [role] = JSON.parse(target.proof) as [string];
  const hierarchyError = hrTargetHierarchyError(authority, role, userId, false);
  if (hierarchyError) return fail(403, { error: hierarchyError });
  const certificationId = crypto.randomUUID();
  const now = Math.floor(Date.now() / 1000);
  const result = await commitHrFileWrite(db, request, authority, {
    sessionId: locals.sessionId, action: 'employee_certification_added', targetUserId: userId,
    metadata: { certificationId }, condition: `(${employeeMembershipSnapshotSql}) IS ?`,
    values: [businessId, userId, target.proof], writes: auditId => [db.prepare(`INSERT INTO employee_certifications (
        id,
        business_id,
        user_id,
        certification_type,
        title,
        issuer,
        certificate_number,
        issued_at,
        expires_at,
        status,
        reviewed_at,
        reviewed_by,
        created_at,
        updated_at
      )
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${hrFileWriteGuard}`)
    .bind(
      certificationId,
      businessId,
      userId,
      formString(formData, 'certification_type', 80) || 'general',
      title,
      formString(formData, 'issuer', 160),
      formString(formData, 'certificate_number', 120),
      dateToUnixSeconds(formData.get('issued_at')),
      dateToUnixSeconds(formData.get('expires_at')),
      normalizeRecordStatus(formData.get('status')),
      now,
      authority.actor,
      now,
      now,
      auditId
    )]
  });
  if (result === 'changed') return fail(409, { error: 'Employee or your access changed. Refresh and try again.' });
  if (result !== 'saved') return fail(503, { error: 'Certification could not be saved. Please try again.' });
  return { success: true, message: 'Certification added.' };
}

export async function deleteEmployeeCertification(request: Request, locals: App.Locals) {
  requireAdmin(locals.userRole);
  const db = locals.DB;
  if (!db) return fail(503, { error: 'Database not configured.' });
  const businessId = requireBusinessId(locals);
  const authority = await readHrFileAuthority(db, businessId, locals.userId, 'records_edit');
  if (!authority || !locals.sessionId) return fail(403, { error: 'HR editing access required.' });
  const formData = await request.formData();
  const certificationId = String(formData.get('certification_id') ?? '').trim();
  if (!certificationId) return fail(400, { error: 'Missing certification.' });

  const certificationSql = `SELECT json_array(user_id, certification_type, title, issuer, certificate_number,
    file_url, file_name, issued_at, expires_at, status, reviewed_at, reviewed_by, created_at, updated_at) AS proof
    FROM employee_certifications WHERE id = ? AND business_id = ?`;
  const row = await db.prepare(certificationSql).bind(certificationId, businessId).first<{ proof: string }>();
  if (!row) return fail(404, { error: 'Certification not found.' });
  const [userId] = JSON.parse(row.proof) as [string];
  const target = await db.prepare(employeeMembershipSnapshotSql).bind(businessId, userId).first<{ proof: string }>();
  if (!target) return fail(404, { error: 'Employee not found in this business.' });
  const [role] = JSON.parse(target.proof) as [string];
  const hierarchyError = hrTargetHierarchyError(authority, role, userId, false);
  if (hierarchyError) return fail(403, { error: hierarchyError });
  const result = await commitHrFileWrite(db, request, authority, {
    sessionId: locals.sessionId, action: 'employee_certification_deleted', targetUserId: userId,
    metadata: { certificationId },
    condition: `(${employeeMembershipSnapshotSql}) IS ? AND (${certificationSql}) IS ? AND ${hrRecordHoldGuard}`,
    values: [businessId, userId, target.proof, certificationId, businessId, row.proof, businessId, userId],
    writes: auditId => [db.prepare(`DELETE FROM employee_certifications WHERE id = ? AND business_id = ? AND ${hrFileWriteGuard}`)
      .bind(certificationId, businessId, auditId)]
  });
  if (result === 'changed') return fail(409, { error: 'The record, its hold, or your access changed. Refresh and try again.' });
  if (result !== 'saved') return fail(503, { error: 'Certification could not be removed. Please try again.' });
  return { success: true, message: 'Certification removed.' };
}

export async function addEmployeeVerificationCheck(request: Request, locals: App.Locals) {
  requireAdmin(locals.userRole);
  const db = locals.DB;
  if (!db) return fail(503, { error: 'Database not configured.' });
  const businessId = requireBusinessId(locals);
  const authority = await readHrFileAuthority(db, businessId, locals.userId, 'records_edit');
  if (!authority || !locals.sessionId) return fail(403, { error: 'HR editing access required.' });
  const formData = await request.formData();
  const userId = String(formData.get('user_id') ?? '').trim();
  const checkType = formString(formData, 'check_type', 100);
  if (!userId || !checkType) return fail(400, { error: 'Check type is required.' });
  const target = await db.prepare(employeeMembershipSnapshotSql).bind(businessId, userId).first<{ proof: string }>();
  if (!target) return fail(404, { error: 'Employee not found in this business.' });
  const [role] = JSON.parse(target.proof) as [string];
  const hierarchyError = hrTargetHierarchyError(authority, role, userId, false);
  if (hierarchyError) return fail(403, { error: hierarchyError });
  const checkId = crypto.randomUUID();
  const now = Math.floor(Date.now() / 1000);
  const result = await commitHrFileWrite(db, request, authority, {
    sessionId: locals.sessionId, action: 'employee_verification_added', targetUserId: userId,
    metadata: { checkId }, condition: `(${employeeMembershipSnapshotSql}) IS ?`,
    values: [businessId, userId, target.proof], writes: auditId => [db.prepare(`INSERT INTO employee_verification_checks (
        id,
        business_id,
        user_id,
        check_type,
        status,
        provider_reference,
        result_summary,
        requested_at,
        completed_at,
        reviewed_at,
        reviewed_by,
        created_at,
        updated_at
      )
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${hrFileWriteGuard}`)
    .bind(
      checkId,
      businessId,
      userId,
      checkType,
      normalizeRecordStatus(formData.get('status')),
      formString(formData, 'provider_reference', 160),
      formMultilineString(formData, 'result_summary', 500),
      now,
      null,
      now,
      authority.actor,
      now,
      now,
      auditId
    )]
  });
  if (result === 'changed') return fail(409, { error: 'Employee or your access changed. Refresh and try again.' });
  if (result !== 'saved') return fail(503, { error: 'Verification could not be saved. Please try again.' });
  return { success: true, message: 'Verification added.' };
}

export async function updateEmployeeVerificationCheck(request: Request, locals: App.Locals) {
  requireAdmin(locals.userRole);
  const db = locals.DB;
  if (!db) return fail(503, { error: 'Database not configured.' });
  const businessId = requireBusinessId(locals);
  const authority = await readHrFileAuthority(db, businessId, locals.userId, 'records_edit');
  if (!authority || !locals.sessionId) return fail(403, { error: 'HR editing access required.' });
  const formData = await request.formData();
  const checkId = String(formData.get('check_id') ?? '').trim();
  const status = normalizeRecordStatus(formData.get('status'));
  if (!checkId) return fail(400, { error: 'Missing verification check.' });

  const checkSql = `SELECT json_array(user_id, check_type, status, provider_reference, result_summary,
    requested_at, completed_at, reviewed_at, reviewed_by, created_at, updated_at) AS proof
    FROM employee_verification_checks WHERE id = ? AND business_id = ?`;
  const row = await db.prepare(checkSql).bind(checkId, businessId).first<{ proof: string }>();
  if (!row) return fail(404, { error: 'Verification check not found.' });
  const [userId] = JSON.parse(row.proof) as [string];
  const target = await db.prepare(employeeMembershipSnapshotSql).bind(businessId, userId).first<{ proof: string }>();
  if (!target) return fail(404, { error: 'Employee not found in this business.' });
  const [role] = JSON.parse(target.proof) as [string];
  const hierarchyError = hrTargetHierarchyError(authority, role, userId, false);
  if (hierarchyError) return fail(403, { error: hierarchyError });
  const now = Math.floor(Date.now() / 1000);
  const result = await commitHrFileWrite(db, request, authority, {
    sessionId: locals.sessionId, action: 'employee_verification_updated', targetUserId: userId, metadata: { checkId },
    condition: `(${employeeMembershipSnapshotSql}) IS ? AND (${checkSql}) IS ? AND ${hrRecordHoldGuard}`,
    values: [businessId, userId, target.proof, checkId, businessId, row.proof, businessId, userId],
    writes: auditId => [db.prepare(`UPDATE employee_verification_checks
      SET status = ?,
          result_summary = ?,
          completed_at = CASE WHEN ? IN ('approved', 'complete', 'failed') THEN COALESCE(completed_at, ?) ELSE completed_at END,
          reviewed_at = ?,
          reviewed_by = ?,
          updated_at = ?
      WHERE id = ? AND business_id = ? AND ${hrFileWriteGuard}`)
    .bind(
      status,
      formMultilineString(formData, 'result_summary', 500),
      status,
      now,
      now,
      authority.actor,
      now,
      checkId,
      businessId,
      auditId
    )]
  });
  if (result === 'changed') return fail(409, { error: 'The record, its hold, or your access changed. Refresh and try again.' });
  if (result !== 'saved') return fail(503, { error: 'Verification could not be saved. Please try again.' });
  return { success: true, message: 'Verification updated.' };
}

export async function sendEmployeeOnboardingPackage(
  request: Request,
  locals: App.Locals,
  origin?: string,
  env?: EmailEnv | null
) {
  requireAdmin(locals.userRole);
  if (!canManageEmployeeOnboarding(locals)) {
    return fail(403, { error: 'Employee onboarding access required.' });
  }
  const db = locals.DB;
  if (!db) return fail(503, { error: 'Database not configured.' });
  const businessId = requireBusinessId(locals);

  await ensureEmployeeOnboardingTables(db);

  const formData = await request.formData();
  const userId = String(formData.get('user_id') ?? '').trim();
  const payrollClassification =
    String(formData.get('payroll_classification') ?? 'employee') === 'contractor' ? 'contractor' : 'employee';

  if (!userId) return fail(400, { error: 'Missing employee id.' });
  if (!(await userBelongsToBusiness(db, userId, businessId))) {
    return fail(404, { error: 'Employee not found in this business.' });
  }

  const membership = await db
    .prepare(
      `
      SELECT bu.role, COALESCE(bu.is_active, 1) AS is_active, u.email, u.display_name
      FROM business_users bu
      JOIN users u ON u.id = bu.user_id
      WHERE bu.business_id = ? AND bu.user_id = ?
      LIMIT 1
      `
    )
    .bind(businessId, userId)
    .first<{ role: string | null; is_active: number; email: string; display_name: string | null }>();

  if (!membership || membership.is_active !== 1) {
    return fail(400, { error: 'Employee must be active before onboarding.' });
  }

  if (payrollClassification === 'contractor') {
    return fail(400, { error: 'Contractors do not receive employee onboarding packets.' });
  }

  let created: Awaited<ReturnType<typeof createEmployeeOnboardingPackageForUser>>;
  try {
    created = await createEmployeeOnboardingPackageForUser(db, {
      businessId, userId, payrollClassification, createdBy: locals.userId ?? null, allowOwnerPacket: true, request,
      sessionId: locals.sessionId
    });
  } catch (error) {
    if (error instanceof OnboardingWriteError) return fail(error.status, { error: error.message });
    logOperationalError({ event: 'onboarding_packet_send_failed', businessId, metadata: { phase: 'save' } });
    return fail(503, { error: 'The onboarding packet could not be saved. Please try again.' });
  }

  if (!created.created) {
    return fail(400, { error: 'This employee already has an active onboarding package.' });
  }
  if (!created.packageId) {
    return fail(500, { error: 'Onboarding package could not be created.' });
  }

  let emailResult: { sent: boolean; reason?: string };
  try { emailResult = await sendEmployeeOnboardingPackageEmail({
    env,
    origin: origin ?? env?.APP_BASE_URL ?? 'http://localhost:5173',
    employeeEmail: membership.email,
    employeeName: membership.display_name,
    businessName: locals.businessName,
    packageId: created.packageId
  }); } catch {
    emailResult = { sent: false, reason: 'Email could not be sent.' };
    logOperationalError({ event: 'onboarding_packet_email_failed', businessId, metadata: { phase: 'notification' } });
  }

  await recordOperationalEventBestEffort(
    db,
    {
      businessId,
      eventType: 'onboarding.package.sent',
      category: 'onboarding',
      actorUserId: locals.userId ?? null,
      targetUserId: userId,
      subjectType: 'employee_onboarding_package',
      subjectId: created.packageId,
      title: 'Onboarding package sent',
      payload: { payrollClassification, emailSentDirectly: emailResult.sent }
    },
    request
  );


  return {
    success: true,
    message: emailResult.sent
      ? 'Onboarding package sent.'
      : `Onboarding package created. ${emailResult.reason ?? 'Email was not sent.'}`
  };
}

async function cleanUpOnboardingMedia(db: D1, locals: App.Locals, businessId: string, fileUrl: string | string[], staged = false) {
  try {
    await deleteUnreferencedDocumentMedia(db, locals, businessId, fileUrl, { staged });
  } catch {
    // An R2 cleanup outage must not undo, or misreport, a committed HR record.
    logOperationalError({ event: 'onboarding_media_cleanup_failed', businessId, metadata: { phase: 'cleanup' } });
  }
}

const onboardingItemSql = `SELECT i.*, p.status AS package_status, p.locked_at AS package_locked_at,
  json_array(i.item_type, i.form_key, i.title, i.description, i.status, i.file_url, i.file_name, i.form_payload,
    i.source_file_url, i.source_file_name, i.signed_name, i.manager_note, i.sort_order, i.submitted_at,
    i.reviewed_at, i.reviewed_by, p.status, p.locked_at, p.updated_at, p.version) AS proof
  FROM employee_onboarding_items i JOIN employee_onboarding_packages p
    ON p.id = i.package_id AND p.business_id = i.business_id AND p.user_id = i.user_id
  WHERE i.id = ? AND i.business_id = ? AND i.user_id = ?`;
type EditableOnboardingItem = EmployeeOnboardingItem & { package_status: EmployeeOnboardingPackage['status'];
  package_locked_at: number | null; proof: string };

function onboardingItemCondition(item: EditableOnboardingItem): { condition: string; values: (string | number | null)[] } {
  return {
    condition: `(SELECT proof FROM (${onboardingItemSql})) IS ?
      AND EXISTS (SELECT 1 FROM employee_onboarding_packages p WHERE p.id = ? AND p.business_id = ? AND p.user_id = ?
        AND p.status IN ('sent', 'in_progress', 'returned') AND p.locked_at IS NULL
        AND p.id = (SELECT id FROM employee_onboarding_packages WHERE business_id = p.business_id AND user_id = p.user_id
          ORDER BY COALESCE(version, 1) DESC, updated_at DESC, id DESC LIMIT 1))
      AND NOT EXISTS (SELECT 1 FROM employee_compliance_documents WHERE business_id = ? AND user_id = ?
        AND onboarding_item_id = ? AND (locked_at IS NOT NULL OR status = 'approved'))`,
    values: [item.id, item.business_id, item.user_id, item.proof, item.package_id, item.business_id,
      item.user_id, item.business_id, item.user_id, item.id]
  };
}

function prepareOnboardingItemSubmission(db: D1, item: EmployeeOnboardingItem, now: number, auditId: string) {
  return [db.prepare(`UPDATE employee_onboarding_items SET status = 'submitted', file_url = ?, file_name = ?,
      form_payload = ?, signed_name = ?, manager_note = '', submitted_at = ?, reviewed_at = NULL, reviewed_by = NULL
    WHERE id = ? AND business_id = ? AND user_id = ? AND ${hrFileWriteGuard}`)
    .bind(item.file_url, item.file_name, item.form_payload, item.signed_name, now, item.id, item.business_id, item.user_id, auditId),
    ...prepareComplianceDocumentForOnboardingItem(db, { ...item, status: 'submitted', submitted_at: now,
      reviewed_at: null, reviewed_by: null }, item.user_id, now, auditId),
    db.prepare(`UPDATE employee_onboarding_packages SET status = 'in_progress', submitted_at = NULL, completed_at = NULL,
      returned_at = NULL, returned_by = NULL, manager_note = '', updated_at = ?
      WHERE id = ? AND business_id = ? AND user_id = ? AND ${hrFileWriteGuard}`)
      .bind(now, item.package_id, item.business_id, item.user_id, auditId),
    ...(item.form_key !== 'federal_i9' ? [] : [db.prepare(`UPDATE employee_i9_verifications SET status = 'pending',
      attested_at = NULL, verifier_user_id = NULL, verifier_name = '', verifier_title = '',
      completed_i9_file_url = '', completed_i9_file_name = '', updated_at = ?
      WHERE business_id = ? AND user_id = ? AND package_id = ? AND ${hrFileWriteGuard}`)
      .bind(now, item.business_id, item.user_id, item.package_id, auditId)])];
}

const correctionVaultSql = `SELECT *, json_array(id, encrypted_payload, payload_iv, payload_tag,
  key_version, encryption_algorithm, updated_at, updated_by, locked_at) AS proof
  FROM employee_sensitive_record_vault WHERE business_id = ? AND user_id = ? AND record_scope = ? AND record_type = ?`;

async function prepareI9Correction(db: D1, env: Partial<App.RuntimeEnv> | undefined,
  businessId: string, userId: string, packageId: string, actor: string, now: number, auditId: string) {
  const packet = await db.prepare(i9FileSnapshotSql).bind(packageId, businessId).first<{ proof: string }>();
  const prior = await db.prepare(`SELECT * FROM employee_i9_verifications
    WHERE business_id = ? AND user_id = ? AND package_id = ?`)
    .bind(businessId, userId, packageId).first<EmployeeI9Verification>();
  if (!packet) return null;
  const copies = prior ? await db.prepare(`SELECT id, file_url, file_name, uploaded_at, uploaded_by
    FROM employee_i9_document_copies WHERE business_id = ? AND user_id = ? AND verification_id = ? ORDER BY uploaded_at, id`)
    .bind(businessId, userId, prior.id).all<EmployeeI9DocumentCopy>() : null;
  const statement = prior && (prior.attested_at || prior.completed_i9_file_url || prior.status === 'verified')
    ? await prepareHrRevision(db, env, { business_id: businessId, user_id: userId,
    package_id: packageId, source_id: prior.id, record_kind: 'i9', file_url: prior.completed_i9_file_url,
    source_file_url: '' }, { record: { ...prior, document_copies: copies?.results ?? [] } }, actor, now, auditId) : null;
  return { statement, condition: `(SELECT proof FROM (${i9FileSnapshotSql})) IS ?`,
    values: [packageId, businessId, packet.proof] };
}

export async function submitEmployeeOnboardingItem(request: Request, locals: App.Locals, env?: Partial<App.RuntimeEnv>) {
  if (!locals.userId) throw redirect(303, '/login');
  const db = locals.DB;
  if (!db) return fail(503, { error: 'Database not configured.' });
  const businessId = requireBusinessId(locals);
  await ensureEmployeeOnboardingTables(db);
  const formData = await request.formData(), itemId = String(formData.get('item_id') ?? '').trim();
  const signedName = formString(formData, 'signed_name', 120);
  if (!itemId) return fail(400, { error: 'Missing onboarding item.' });
  const raw = await db.prepare(onboardingItemSql).bind(itemId, businessId, locals.userId).first<EditableOnboardingItem>();
  if (!raw) return fail(404, { error: 'Onboarding item not found.' });
  const item = { ...raw, item_type: (raw.item_type as string) === 'profile' ? 'form' as const : raw.item_type,
    form_key: (raw.item_type as string) === 'profile' && !raw.form_key ? 'personal_information' : raw.form_key };
  if (item.form_key === 'federal_i9') return fail(400, { error: 'Your employer handles I-9 forms directly.' });
  if (item.package_status === 'approved' || item.package_locked_at !== null) return fail(400, { error: 'This onboarding package is already approved.' });
  if (item.package_status === 'submitted') return fail(400, { error: 'This onboarding package is under review. It must be returned before it can be changed.' });
  const authority = await readHrFileAuthority(db, businessId, locals.userId, 'self', item.user_id);
  if (!authority) return fail(403, { error: 'Employee onboarding access required.' });
  const upload = formData.get('file'), hasUpload = upload instanceof File && upload.size > 0;
  let payload: Record<string, string> | null = null;
  if (item.item_type === 'document') {
    const official = ['federal_i9', 'federal_w4', 'state_withholding'].includes(item.form_key);
    if (!item.file_url && !hasUpload) return fail(400, { error: 'Upload the requested document before submitting.' });
    if (official && String(formData.get('official_form_confirmed') ?? '0') !== '1') return fail(400, { error: 'Confirm that the current official form is complete and signed.' });
    if (official && !signedName) return fail(400, { error: 'Type your name to certify this submission.' });
    if (hasUpload) {
      if (upload.size > 15 * 1024 * 1024) return fail(400, { error: 'Document uploads must be 15MB or smaller.' });
      if (!isAllowedDocumentUpload(upload.type, extensionFromFilename(upload.name))) return fail(400, { error: 'Only PDF or image documents can be uploaded.' });
      if (official && !isPdfUpload(upload)) return fail(400, { error: 'Official employment and tax forms must be uploaded as PDF files.' });
      if (!locals.MEDIA_BUCKET) return fail(503, { error: 'Document storage is not configured.' });
      const uploadError = await validateHrDocumentUpload(upload, official);
      if (uploadError) return fail(400, { error: uploadError });
    }
  } else if (item.item_type === 'form') {
    const result = buildOnboardingFormPayload(formData, item.form_key);
    if ('error' in result) return fail(400, { error: result.error });
    payload = result.payload;
    if (!signedName) return fail(400, { error: 'Typed name is required.' });
    if (isSensitiveOnboardingFormKey(item.form_key) && !isSensitiveEncryptionConfigured(env)) return sensitiveConfigurationFailure();
  } else {
    if (String(formData.get('acknowledged') ?? '0') !== '1') return fail(400, { error: 'Confirm the acknowledgement before submitting.' });
    if (!signedName) return fail(400, { error: 'Typed name is required.' });
  }
  const staged: string[] = [], now = Math.floor(Date.now() / 1000), auditId = crypto.randomUUID();
  let outcome: string;
  try {
    const condition = onboardingItemCondition(item);
    const revisions: ReturnType<D1['prepare']>[] = [];
    if (item.submitted_at !== null || item.status === 'submitted' || item.status === 'needs_changes') {
      const { proof: _proof, package_status: _status, package_locked_at: _lock, ...record } = item;
      const classification = classifyOnboardingComplianceItem(item);
      const vault = isSensitiveOnboardingFormKey(item.form_key) && classification.sensitiveScope && classification.sensitiveRecordType
        ? await db.prepare(correctionVaultSql).bind(businessId, item.user_id,
          classification.sensitiveScope, classification.sensitiveRecordType).first<Record<string, unknown> & { proof: string }>() : null;
      if (classification.sensitiveScope && classification.sensitiveRecordType) {
        condition.condition += ` AND (SELECT proof FROM (${correctionVaultSql})) IS ?`;
        condition.values.push(businessId, item.user_id, classification.sensitiveScope, classification.sensitiveRecordType, vault?.proof ?? null);
      }
      revisions.push(await prepareHrRevision(db, env ?? locals.env, { business_id: businessId, user_id: item.user_id,
        package_id: item.package_id, source_id: item.id, record_kind: 'item', file_url: item.file_url,
        source_file_url: item.source_file_url }, { record, vault }, locals.userId, now, auditId));
    }
    const previousI9 = item.form_key === 'federal_i9'
      ? await prepareI9Correction(db, env ?? locals.env, businessId, item.user_id, item.package_id, locals.userId, now, auditId) : null;
    if (previousI9) {
      if (previousI9.statement) revisions.push(previousI9.statement);
      condition.condition += ` AND (${previousI9.condition})`;
      condition.values.push(...previousI9.values);
    }
    const uploaded = item.item_type === 'document' && hasUpload
      ? await uploadEmployeeOnboardingMedia(locals.MEDIA_BUCKET!, businessId, item.user_id, upload, staged) : null;
    const next = { ...item, file_url: uploaded?.url ?? item.file_url, file_name: uploaded && hasUpload ? upload.name : item.file_name,
      signed_name: signedName, form_payload: payload ? JSON.stringify(isSensitiveOnboardingFormKey(item.form_key)
        ? sanitizeSensitiveOnboardingPayload(item.form_key, payload) : payload) : item.form_payload };
    const sensitive = payload ? await prepareSensitiveOnboardingFormPayload(db, env, item, payload, locals.userId, now, auditId) : [];
    outcome = await commitHrFileWrite(db, request, authority, {
    sessionId: locals.sessionId,
      auditId, action: 'employee_onboarding_item_submitted', targetUserId: item.user_id,
      metadata: { packageId: item.package_id, itemId: item.id, itemType: item.item_type,
        formKey: item.form_key, sensitive: isSensitiveOnboardingFormKey(item.form_key) },
      ...condition, writes: () => [
        ...revisions,
        ...(payload ? prepareOnboardingFormProfile(db, businessId, item.user_id, item.form_key, payload, locals.userId!, now, auditId) : []),
        ...sensitive, ...prepareOnboardingItemSubmission(db, next, now, auditId)]
    });
  } catch {
    outcome = 'unavailable';
    logOperationalError({ event: 'onboarding_item_save_failed', businessId, metadata: { phase: 'save' } });
  }
  await cleanUpOnboardingMedia(db, locals, businessId, outcome === 'saved' && staged.length ? item.file_url : staged, outcome !== 'saved');
  if (outcome === 'changed') return fail(409, { error: 'This onboarding packet or your access changed. Refresh before submitting again.' });
  if (outcome !== 'saved') return fail(503, { error: 'The onboarding item could not be saved. Please try again.' });
  return { success: true, message: 'Onboarding item submitted.' };
}

export async function submitEmployeeOnboardingPacket(request: Request, locals: App.Locals) {
  if (!locals.userId) throw redirect(303, '/login');
  const db = locals.DB;
  if (!db) return fail(503, { error: 'Database not configured.' });
  const businessId = requireBusinessId(locals);
  await ensureEmployeeOnboardingTables(db);
  const formData = await request.formData(), packageId = String(formData.get('package_id') ?? '').trim();
  if (!packageId) return fail(400, { error: 'Missing onboarding packet.' });
  const packet = await readOnboardingPacket(db, businessId, packageId);
  if (!packet || packet.user_id !== locals.userId) return fail(404, { error: 'Onboarding packet not found.' });
  if (packet.status === 'approved' || packet.locked_at !== null) return fail(400, { error: 'This onboarding packet is already accepted.' });
  if (packet.status === 'submitted') return fail(400, { error: 'This onboarding packet is already under review.' });
  const packetItems = packet.items.filter(item => item.form_key !== 'federal_i9');
  if (!packetItems.length || packetItems.some(item => item.status !== 'submitted')) {
    return fail(400, { error: 'Complete every packet item before submitting the packet.' });
  }
  const authority = await readHrFileAuthority(db, businessId, locals.userId, 'self', packet.user_id);
  if (!authority) return fail(403, { error: 'Employee onboarding access required.' });
  const now = Math.floor(Date.now() / 1000);
  const outcome = await commitHrFileWrite(db, request, authority, {
    sessionId: locals.sessionId,
    action: 'employee_onboarding_packet_submitted', targetUserId: packet.user_id, metadata: { packageId },
    ...onboardingPacketCondition(packet), writes: auditId => [db.prepare(`UPDATE employee_onboarding_packages
      SET status = 'submitted', submitted_at = ?, completed_at = ?, returned_at = NULL, returned_by = NULL,
        manager_note = '', updated_at = ? WHERE id = ? AND business_id = ? AND user_id = ? AND ${hrFileWriteGuard}`)
      .bind(now, now, now, packageId, businessId, packet.user_id, auditId)]
  });
  if (outcome === 'changed') return fail(409, { error: 'This onboarding packet or your access changed. Refresh before submitting again.' });
  if (outcome !== 'saved') return fail(503, { error: 'The onboarding packet could not be submitted. Please try again.' });
  await recordOperationalEventBestEffort(db, { businessId, eventType: 'onboarding.package.submitted', category: 'onboarding',
    actorUserId: locals.userId, targetUserId: packet.user_id, subjectType: 'employee_onboarding_package',
    subjectId: packageId, title: 'Onboarding packet submitted' }, request);
  return { success: true, message: 'Onboarding packet submitted for review.' };
}

export async function loadBusinessHrSettings(db: D1, businessId: string): Promise<BusinessHrSettings> {
  await ensureEmployeeOnboardingTables(db);
  const settings = await db
    .prepare(
      `
      SELECT retain_i9_document_copies, everify_participant
      FROM business_hr_settings
      WHERE business_id = ?
      LIMIT 1
      `
    )
    .bind(businessId)
    .first<BusinessHrSettings>();
  return settings ?? { retain_i9_document_copies: 0, everify_participant: 0 };
}

export async function saveBusinessHrSettings(request: Request, locals: App.Locals) {
  requireAdmin(locals.userRole);
  if (!canManageHrSetup(locals)) return fail(403, { error: 'HR setup access required.' });
  const db = locals.DB;
  if (!db) return fail(503, { error: 'Database not configured.' });
  const businessId = requireBusinessId(locals);
  await ensureEmployeeOnboardingTables(db);
  const authority = await readHrFileAuthority(db, businessId, locals.userId, 'template');
  if (!authority) return fail(403, { error: 'HR setup access required.' });
  const snapshotSql = `SELECT json_array(retain_i9_document_copies, everify_participant, updated_at, updated_by) AS proof
    FROM business_hr_settings WHERE business_id = ?`;
  const previous = await db.prepare(snapshotSql).bind(businessId).first<{ proof: string }>();
  const formData = await request.formData();
  const retainCopies = String(formData.get('retain_i9_document_copies') ?? '0') === '1' ? 1 : 0;
  const everifyParticipant = String(formData.get('everify_participant') ?? '0') === '1' ? 1 : 0;
  const now = Math.floor(Date.now() / 1000);
  const outcome = await commitHrFileWrite(db, request, authority, {
    sessionId: locals.sessionId,
    action: 'business_i9_policy_updated', metadata: { retainCopies: retainCopies === 1, everifyParticipant: everifyParticipant === 1 },
    condition: `(${snapshotSql}) IS ?`, values: [businessId, previous?.proof ?? null],
    writes: auditId => [db.prepare(`INSERT INTO business_hr_settings
      (business_id, retain_i9_document_copies, everify_participant, updated_at, updated_by)
      SELECT ?, ?, ?, ?, ? WHERE ${hrFileWriteGuard}
      ON CONFLICT(business_id) DO UPDATE SET retain_i9_document_copies = excluded.retain_i9_document_copies,
        everify_participant = excluded.everify_participant, updated_at = excluded.updated_at, updated_by = excluded.updated_by`)
      .bind(businessId, retainCopies, everifyParticipant, now, authority.actor, auditId)]
  });
  if (outcome === 'changed') return fail(409, { error: 'The I-9 policy or your access changed. Refresh before saving again.' });
  if (outcome !== 'saved') return fail(503, { error: 'The I-9 policy could not be saved. Please try again.' });
  return { success: true, message: 'I-9 verification policy saved.' };
}

function isPdfUpload(file: File) {
  return file.type === 'application/pdf' ||
    (['', 'application/octet-stream'].includes(file.type) && extensionFromFilename(file.name) === 'pdf');
}

const i9FileSnapshotSql = `SELECT p.user_id, p.status, p.locked_at,
  v.id AS verification_id, v.user_id AS verification_user_id, v.completed_i9_file_url, v.completed_i9_file_name,
  (SELECT COUNT(*) FROM employee_i9_document_copies c WHERE c.business_id = p.business_id
    AND c.verification_id = v.id AND c.user_id = p.user_id) AS copy_count,
  (SELECT COUNT(*) FROM employee_onboarding_items i WHERE i.business_id = p.business_id
    AND i.package_id = p.id AND i.user_id = p.user_id AND i.form_key = 'federal_i9' AND i.status = 'submitted') AS i9_submitted,
  json_array(p.user_id, p.status, p.locked_at, p.updated_at, p.version, p.submitted_at,
    v.id, v.user_id, v.status, v.examination_method, v.document_selection, v.photo_matching_document_present,
    v.employee_first_day, v.examined_at, v.verifier_user_id, v.verifier_name, v.verifier_title,
    v.attested_at, v.completed_i9_file_url, v.completed_i9_file_name, v.created_at, v.updated_at,
    (SELECT json_group_array(json_array(id, status, item_type, form_key, file_url, file_name,
       submitted_at, reviewed_at, reviewed_by, signed_name)) FROM
      (SELECT * FROM employee_onboarding_items WHERE business_id = p.business_id
        AND package_id = p.id AND user_id = p.user_id AND form_key = 'federal_i9' ORDER BY id)),
    (SELECT json_group_array(json_array(id, user_id, file_url, file_name, uploaded_at, uploaded_by)) FROM
      (SELECT * FROM employee_i9_document_copies WHERE business_id = p.business_id AND verification_id = v.id ORDER BY id)),
    (SELECT json_array(retain_i9_document_copies, everify_participant, updated_at, updated_by)
      FROM business_hr_settings WHERE business_id = p.business_id)) AS proof
  FROM employee_onboarding_packages p
  LEFT JOIN employee_i9_verifications v ON v.business_id = p.business_id AND v.package_id = p.id
  WHERE p.id = ? AND p.business_id = ?`;

export async function uploadCompletedI9(request: Request, locals: App.Locals, userId: string) {
  const db = locals.DB;
  if (!db) return fail(503, { error: 'Database not configured.' });
  if (!locals.sessionId) return fail(401, { error: 'Sign in again before uploading.' });
  const businessId = requireBusinessId(locals);
  const authority = await readHrFileAuthority(db, businessId, locals.userId, 'i9', userId);
  if (!authority) return fail(403, { error: 'Sensitive employee data access is required.' });
  const employee = await db.prepare(onboardingEmployeeSql).bind(businessId, userId).first<{ proof: string }>();
  if (!employee) return fail(404, { error: 'Employee not found.' });
  const file = (await request.formData()).get('file');
  if (!(file instanceof File) || !file.size || file.size > 15 * 1024 * 1024 || !isPdfUpload(file)) {
    return fail(400, { error: 'Upload the completed Form I-9 as a PDF no larger than 15MB.' });
  }
  const uploadError = await validateHrDocumentUpload(file, true);
  if (uploadError) return fail(400, { error: uploadError });
  if (!locals.MEDIA_BUCKET) return fail(503, { error: 'Document storage is not configured.' });
  if (!isSensitiveEncryptionConfigured(locals.env)) return sensitiveConfigurationFailure();

  const identity = await db.prepare(`SELECT json_array(COALESCE(display_name, ''), email) AS proof
    FROM users WHERE id = ?`).bind(authority.actor).first<{ proof: string }>();
  if (!identity) return fail(403, { error: 'Your access changed. Sign in again.' });
  const [actorName, actorEmail] = JSON.parse(identity.proof) as [string, string];
  if (!actorEmail) return fail(503, { error: 'The uploader identity could not be recorded.' });
  const staged: string[] = [], id = crypto.randomUUID(), eventId = crypto.randomUUID();
  let outcome: 'saved' | 'changed' | 'unavailable' = 'unavailable';
  try {
    const sha256 = await sha256File(file);
    const uploaded = await uploadEmployeeOnboardingMedia(locals.MEDIA_BUCKET, businessId, userId, file, staged, sha256);
    const now = Math.floor(Date.now() / 1000);
    const evidence = await encryptI9UploadEvidence(locals.env, businessId, userId, eventId, {
      actorId: authority.actor, actorName, actorEmail, action: 'employee_i9_direct_uploaded', documentId: id,
      createdAt: now, sha256
    });
    const fileName = normalizePlainTextInput(file.name, { maxLength: 180 }) || 'completed-i9.pdf';
    outcome = await commitHrFileWrite(db, request, authority, {
    sessionId: locals.sessionId, createdAt: now,
      action: 'employee_i9_direct_uploaded', targetUserId: userId,
      metadata: { recordId: id, recordKind: 'direct_i9' },
      condition: `(${onboardingEmployeeSql}) IS ? AND ${liveHrSessionSql}
        AND (SELECT json_array(COALESCE(display_name, ''), email) FROM users WHERE id = ?) IS ?`,
      values: [businessId, userId, employee.proof, locals.sessionId, authority.actor, authority.actor, identity.proof],
      writes: auditId => [db.prepare(`INSERT INTO employee_compliance_documents
        (id, business_id, user_id, document_type, status, file_url, file_name, submitted_at, created_at, updated_at, i9_upload_audit_id)
        SELECT ?, ?, ?, 'i9_direct', 'stored', ?, ?, ?, ?, ?, ? WHERE ${hrFileWriteGuard}`)
        .bind(id, businessId, userId, uploaded.url, fileName, now, now, now, eventId, auditId),
      db.prepare(`INSERT INTO employee_sensitive_record_audit
        (id, business_id, user_id, actor_user_id, action, ip_hash, user_agent_hash, metadata_json, created_at, i9_evidence_json)
        SELECT ?, business_id, target_user_id, actor_user_id, action, ip_hash, user_agent_hash, metadata_json, created_at, ?
        FROM account_audit_logs WHERE id = ?`).bind(eventId, evidence, auditId)]
    });
  } catch {
    logOperationalError({ event: 'hr_file_write_failed', businessId, metadata: { phase: 'upload', action: 'direct_i9' } });
  }
  if (outcome !== 'saved') await cleanUpOnboardingMedia(db, locals, businessId, staged, true);
  if (outcome === 'changed') return fail(409, { error: 'The employee or your access changed. Refresh before uploading.' });
  if (outcome !== 'saved') return fail(503, { error: 'The I-9 could not be saved. Please try again.' });
  return { success: true, message: 'Completed I-9 saved.' };
}

export async function verifyEmployeeI9(request: Request, locals: App.Locals) {
  const db = locals.DB;
  if (!db) return fail(503, { error: 'Database not configured.' });
  const businessId = requireBusinessId(locals);
  await ensureEmployeeOnboardingTables(db);
  const formData = await request.formData();
  const packageId = String(formData.get('package_id') ?? '').trim();
  const documentSelection = String(formData.get('document_selection') ?? '').trim();
  const employeeFirstDay = formString(formData, 'employee_first_day', 10);
  const examinedAt = formString(formData, 'examined_at', 10);
  const verifierName = formString(formData, 'verifier_name', 120);
  const verifierTitle = formString(formData, 'verifier_title', 120);
  const photoMatchingDocumentPresent = String(formData.get('photo_matching_document_present') ?? '0') === '1';
  const completed = formData.get('completed_i9');
  const hasCompleted = completed instanceof File && completed.size > 0;
  const copies = formData.getAll('document_copies').filter((value): value is File => value instanceof File && value.size > 0);
  if (!packageId) return fail(400, { error: 'Missing onboarding packet.' });
  if (!['list_a', 'list_b_and_c'].includes(documentSelection)) return fail(400, { error: 'Record whether the employee presented List A or List B and List C documents.' });
  const dateValid = (value: string) => /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
  if (!dateValid(employeeFirstDay) || !dateValid(examinedAt)) return fail(400, { error: 'Add the employee start date and physical examination date.' });
  if (!verifierName || !verifierTitle || String(formData.get('attested') ?? '0') !== '1') {
    return fail(400, { error: 'The authorized verifier must complete and attest to the examination.' });
  }
  const packet = await db.prepare(i9FileSnapshotSql).bind(packageId, businessId).first<{
    user_id: string; status: string; locked_at: number | null; verification_id: string | null;
    verification_user_id: string | null; completed_i9_file_url: string | null;
    completed_i9_file_name: string | null; copy_count: number; i9_submitted: number; proof: string;
  }>();
  if (!packet) return fail(404, { error: 'Onboarding packet not found.' });
  const authority = await readHrFileAuthority(db, businessId, locals.userId, 'i9', packet.user_id);
  if (!authority) return fail(403, { error: 'Sensitive employee data access is required for I-9 verification.' });
  if (packet.status !== 'submitted' || packet.locked_at !== null) return fail(400, { error: 'The employee must submit the complete packet before I-9 verification.' });
  if (packet.i9_submitted < 1) return fail(400, { error: 'The employee has not submitted Form I-9 Section 1.' });
  if (packet.verification_user_id && packet.verification_user_id !== packet.user_id) {
    return fail(409, { error: 'This onboarding packet changed. Refresh before verifying.' });
  }
  if (!locals.MEDIA_BUCKET) return fail(503, { error: 'Document storage is not configured.' });
  if (hasCompleted && (completed.size > 15 * 1024 * 1024 || !isPdfUpload(completed))) {
    return fail(400, { error: 'The completed Form I-9 must be a PDF no larger than 15MB.' });
  }
  if (hasCompleted) {
    const uploadError = await validateHrDocumentUpload(completed, true);
    if (uploadError) return fail(400, { error: uploadError });
  }
  if (!hasCompleted && !packet.completed_i9_file_url) return fail(400, { error: 'Upload the completed Form I-9 with Section 2 before verifying.' });
  if (copies.length > 6) return fail(400, { error: 'Upload no more than six document copies at a time.' });
  for (const copy of copies) {
    if (copy.size > 15 * 1024 * 1024) return fail(400, { error: 'Each retained document copy must be 15MB or smaller.' });
    if (!isAllowedDocumentUpload(copy.type, extensionFromFilename(copy.name))) return fail(400, { error: 'Only PDF or image documents can be uploaded.' });
    const uploadError = await validateHrDocumentUpload(copy);
    if (uploadError) return fail(400, { error: uploadError });
  }
  const hrSettings = await loadBusinessHrSettings(db, businessId);
  const copiesRequired = hrSettings.retain_i9_document_copies === 1 ||
    (hrSettings.everify_participant === 1 && photoMatchingDocumentPresent);
  if (copiesRequired && !copies.length && !packet.copy_count) return fail(400, { error: 'This business policy requires retained copies of the examined documents.' });
  if (hrSettings.retain_i9_document_copies !== 1 && !copiesRequired && copies.length) {
    return fail(400, { error: 'Document-copy retention is disabled in the business I-9 policy.' });
  }

  const staged: string[] = [], uploadedCopies: { url: string; name: string }[] = [];
  let outcome: string;
  try {
    const fileUrl = hasCompleted ? (await uploadEmployeeOnboardingMedia(locals.MEDIA_BUCKET, businessId,
      packet.user_id, completed, staged)).url : packet.completed_i9_file_url!;
    const fileName = hasCompleted ? completed.name : packet.completed_i9_file_name ?? '';
    for (const copy of copies) uploadedCopies.push({
      url: (await uploadEmployeeOnboardingMedia(locals.MEDIA_BUCKET, businessId, packet.user_id, copy, staged)).url, name: copy.name
    });
    const now = Math.floor(Date.now() / 1000), verificationId = packet.verification_id ?? crypto.randomUUID();
    const auditId = crypto.randomUUID();
    const previous = await prepareI9Correction(db, locals.env, businessId, packet.user_id, packageId, authority.actor, now, auditId);
    const metadata = { packageId, documentSelection, copiesRetained: copies.length,
      everifyPhotoMatch: hrSettings.everify_participant === 1 && photoMatchingDocumentPresent };
    outcome = await commitHrFileWrite(db, request, authority, {
    sessionId: locals.sessionId,
      auditId, action: 'employee_i9_physically_verified', targetUserId: packet.user_id, metadata,
      i9Actor: { env: locals.env },
      condition: `(SELECT proof FROM (${i9FileSnapshotSql})) IS ?`, values: [packageId, businessId, packet.proof],
      writes: (auditId, i9Evidence) => [...(previous?.statement ? [previous.statement] : []), db.prepare(`INSERT INTO employee_i9_verifications (
        id, business_id, user_id, package_id, status, examination_method,
        document_selection, photo_matching_document_present, employee_first_day, examined_at,
        verifier_user_id, verifier_name, verifier_title, attested_at,
        completed_i9_file_url, completed_i9_file_name, created_at, updated_at
      ) SELECT ?, ?, ?, ?, 'verified', 'physical', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${hrFileWriteGuard}
      ON CONFLICT(business_id, package_id) DO UPDATE SET status = 'verified', examination_method = 'physical',
        document_selection = excluded.document_selection, photo_matching_document_present = excluded.photo_matching_document_present,
        employee_first_day = excluded.employee_first_day, examined_at = excluded.examined_at,
        verifier_user_id = excluded.verifier_user_id, verifier_name = excluded.verifier_name,
        verifier_title = excluded.verifier_title, attested_at = excluded.attested_at,
        completed_i9_file_url = excluded.completed_i9_file_url, completed_i9_file_name = excluded.completed_i9_file_name,
        updated_at = excluded.updated_at WHERE employee_i9_verifications.user_id = excluded.user_id`)
        .bind(verificationId, businessId, packet.user_id, packageId, documentSelection,
          photoMatchingDocumentPresent ? 1 : 0, employeeFirstDay, examinedAt, authority.actor, verifierName,
          verifierTitle, now, fileUrl, fileName, now, now, auditId),
        ...uploadedCopies.map(copy => db.prepare(`INSERT INTO employee_i9_document_copies
          (id, business_id, user_id, verification_id, file_url, file_name, uploaded_at, uploaded_by)
          SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE ${hrFileWriteGuard}`)
          .bind(crypto.randomUUID(), businessId, packet.user_id, verificationId, copy.url, copy.name, now, authority.actor, auditId)),
        db.prepare(`INSERT INTO employee_sensitive_record_audit
          (id, business_id, user_id, actor_user_id, action, ip_hash, user_agent_hash, metadata_json, created_at, i9_evidence_json)
          SELECT ?, business_id, target_user_id, actor_user_id, action, ip_hash, user_agent_hash, metadata_json, created_at, ?
          FROM account_audit_logs WHERE id = ?`).bind(auditId, i9Evidence ?? null, auditId)]
    });
  } catch {
    outcome = 'unavailable';
    logOperationalError({ event: 'hr_file_write_failed', businessId, metadata: { phase: 'upload', action: 'i9' } });
  }
  await cleanUpOnboardingMedia(db, locals, businessId, outcome === 'saved' ? packet.completed_i9_file_url ?? '' : staged, outcome !== 'saved');
  if (outcome === 'changed') return fail(409, { error: 'This onboarding packet, policy or your access changed. Refresh before verifying.' });
  if (outcome !== 'saved') return fail(503, { error: 'I-9 verification could not be saved. Please try again.' });
  return { success: true, message: 'Physical I-9 verification recorded.' };
}

async function reviewEmployeeOnboardingPacket(request: Request, locals: App.Locals, decision: 'approved' | 'returned') {
  const db = locals.DB;
  if (!db) return fail(503, { error: 'Database not configured.' });
  const businessId = requireBusinessId(locals);
  await ensureEmployeeOnboardingTables(db);
  const formData = await request.formData(), packageId = String(formData.get('package_id') ?? '').trim();
  const managerNote = formMultilineString(formData, 'manager_note', 1000);
  if (!packageId) return fail(400, { error: 'Missing onboarding packet.' });
  if (decision === 'returned' && !managerNote) return fail(400, { error: 'Explain what the employee needs to correct.' });
  const packet = await readOnboardingPacket(db, businessId, packageId);
  if (!packet) return fail(404, { error: 'Onboarding packet not found.' });
  const authority = await readHrFileAuthority(db, businessId, locals.userId, 'i9', packet.user_id);
  if (!authority) return fail(403, { error: 'Sensitive employee data access is required to review onboarding packets.' });
  if (packet.status !== 'submitted' || packet.locked_at !== null) return fail(400, { error: 'Only a submitted packet can be accepted or returned.' });
  const packetItems = packet.items.filter(item => item.form_key !== 'federal_i9');
  const sensitiveItems = packetItems.filter(item => item.item_type === 'form' && isSensitiveOnboardingFormKey(item.form_key));
  if (decision === 'approved') {
    if (!packetItems.length || packetItems.some(item => item.status !== 'submitted')) return fail(400, { error: 'Every packet item must be submitted before acceptance.' });
    for (const item of sensitiveItems) {
      const classification = classifyOnboardingComplianceItem(item);
      const record = packet.vaults.find(v => v.record_scope === classification.sensitiveScope && v.record_type === classification.sensitiveRecordType);
      if (!record?.encrypted_payload || !record.payload_iv || !record.key_version || record.status !== 'active') {
        return fail(400, { error: 'A protected form is incomplete. Return the packet so the employee can submit it again.' });
      }
    }
    if (packet.snapshots.length) return fail(409, { error: 'This packet already has accepted records. Refresh before reviewing.' });
  }
  const now = Math.floor(Date.now() / 1000);
  const outcome = await commitHrFileWrite(db, request, authority, {
    sessionId: locals.sessionId,
    action: decision === 'approved' ? 'employee_onboarding_packet_approved' : 'employee_onboarding_packet_returned',
    targetUserId: packet.user_id, metadata: { packageId, hasManagerNote: decision === 'returned' && Boolean(managerNote) },
    ...onboardingPacketCondition(packet), writes: auditId => {
      if (decision === 'returned') return [db.prepare(`UPDATE employee_onboarding_packages
        SET status = 'returned', returned_at = ?, returned_by = ?, manager_note = ?, updated_at = ?
        WHERE id = ? AND business_id = ? AND user_id = ? AND ${hrFileWriteGuard}`)
        .bind(now, authority.actor, managerNote, now, packageId, businessId, packet.user_id, auditId)];
      const statements = packetItems.flatMap(item => prepareComplianceDocumentForOnboardingItem(db,
        { ...item, status: 'approved', reviewed_at: now, reviewed_by: authority.actor }, authority.actor, now, auditId));
      for (const item of sensitiveItems) {
        const classification = classifyOnboardingComplianceItem(item);
        statements.push(db.prepare(`INSERT OR IGNORE INTO employee_onboarding_sensitive_snapshots
          (id, business_id, user_id, package_id, onboarding_item_id, source_vault_id, record_scope, record_type,
            encrypted_payload, payload_iv, payload_tag, key_version, encryption_algorithm, display_last_four,
            accepted_at, accepted_by, locked_at)
          SELECT ?, business_id, user_id, ?, ?, id, record_scope, record_type, encrypted_payload, payload_iv, payload_tag,
            key_version, encryption_algorithm, display_last_four, ?, ?, ? FROM employee_sensitive_record_vault
          WHERE business_id = ? AND user_id = ? AND record_scope = ? AND record_type = ? AND ${hrFileWriteGuard}`)
          .bind(crypto.randomUUID(), packageId, item.id, now, authority.actor, now, businessId, packet.user_id,
            classification.sensitiveScope, classification.sensitiveRecordType, auditId),
        db.prepare(`UPDATE employee_sensitive_record_vault SET locked_at = ?, status = 'accepted', updated_at = ?
          WHERE business_id = ? AND user_id = ? AND record_scope = ? AND record_type = ? AND ${hrFileWriteGuard}`)
          .bind(now, now, businessId, packet.user_id, classification.sensitiveScope, classification.sensitiveRecordType, auditId));
      }
      statements.push(db.prepare(`UPDATE employee_onboarding_items SET status = 'approved', reviewed_at = ?, reviewed_by = ?, manager_note = ''
        WHERE package_id = ? AND business_id = ? AND user_id = ? AND COALESCE(form_key, '') <> 'federal_i9' AND ${hrFileWriteGuard}`)
        .bind(now, authority.actor, packageId, businessId, packet.user_id, auditId),
      db.prepare(`UPDATE employee_onboarding_packages SET status = 'approved', approved_at = ?, approved_by = ?, locked_at = ?,
        completed_at = COALESCE(completed_at, ?), manager_note = '', updated_at = ?
        WHERE id = ? AND business_id = ? AND user_id = ? AND ${hrFileWriteGuard}`)
        .bind(now, authority.actor, now, now, now, packageId, businessId, packet.user_id, auditId),
      db.prepare(`UPDATE employee_compliance_documents SET status = 'approved', reviewed_at = ?, reviewed_by = ?, locked_at = ?, updated_at = ?
        WHERE business_id = ? AND user_id = ? AND onboarding_item_id IN
          (SELECT id FROM employee_onboarding_items WHERE package_id = ? AND business_id = ? AND user_id = ? AND COALESCE(form_key, '') <> 'federal_i9') AND ${hrFileWriteGuard}`)
        .bind(now, authority.actor, now, now, businessId, packet.user_id, packageId, businessId, packet.user_id, auditId),
      db.prepare(`UPDATE employee_employment_records
        SET employment_status = CASE WHEN employment_status = 'terminated' THEN employment_status ELSE 'active' END,
          updated_at = ?, updated_by = ? WHERE business_id = ? AND user_id = ? AND onboarding_package_id = ? AND ${hrFileWriteGuard}`)
        .bind(now, authority.actor, businessId, packet.user_id, packageId, auditId),
      db.prepare(`INSERT INTO employee_sensitive_record_audit
        (id, business_id, user_id, actor_user_id, action, ip_hash, user_agent_hash, metadata_json, created_at)
        SELECT ?, business_id, target_user_id, actor_user_id, action, ip_hash, user_agent_hash, metadata_json, created_at
        FROM account_audit_logs WHERE id = ?`).bind(crypto.randomUUID(), auditId));
      return statements;
    }
  });
  if (outcome === 'changed') return fail(409, { error: 'This onboarding packet or your access changed. Refresh before reviewing again.' });
  if (outcome !== 'saved') return fail(503, { error: 'The packet review could not be saved. Please try again.' });
  await recordOperationalEventBestEffort(db, { businessId,
    eventType: decision === 'approved' ? 'onboarding.package.approved' : 'onboarding.package.returned', category: 'onboarding',
    actorUserId: authority.actor, targetUserId: packet.user_id, subjectType: 'employee_onboarding_package', subjectId: packageId,
    title: decision === 'approved' ? 'Onboarding approved' : 'Onboarding returned',
    payload: decision === 'returned' ? { managerNote } : {} }, request);
  return { success: true, message: decision === 'approved' ? 'Onboarding packet accepted.' : 'Onboarding packet returned.' };
}

export const approveEmployeeOnboardingPackage = (request: Request, locals: App.Locals) =>
  reviewEmployeeOnboardingPacket(request, locals, 'approved');

export const returnEmployeeOnboardingPackage = (request: Request, locals: App.Locals) =>
  reviewEmployeeOnboardingPacket(request, locals, 'returned');

const invitePositionSql = `SELECT json_array(p.id, p.business_id, p.name, p.description, p.account_type,
  p.base_template, p.is_active, p.sort_order,
  (SELECT json_group_array(json_array(permission_key, is_enabled)) FROM
    (SELECT permission_key, is_enabled FROM business_position_permissions WHERE business_id = p.business_id
      AND position_id = p.id AND permission_key IN (SELECT value FROM json_each(?)) ORDER BY permission_key)))
  FROM business_positions p WHERE p.business_id = ? AND p.id = ?`;
const invitationWriteSql = `SELECT json_array(email_normalized, invite_code, role, permission_template, position_id,
  invited_by, employment_type, job_title, department, primary_schedule_department, schedule_departments_json,
  start_date, pay_type, onboarding_required, expires_at, used_at, used_by_user_id, revoked_at) AS proof
  FROM business_invites WHERE business_id = ? AND id = ?`;

export async function createUserInvite(
  request: Request,
  locals: App.Locals,
  origin?: string,
  env?: EmailEnv | null
) {
  requireAdmin(locals.userRole);
  if (!canManageEmployeeOnboarding(locals)) {
    return fail(403, { error: 'Employee onboarding access required.' });
  }
  const db = locals.DB;
  if (!db) return fail(503, { error: 'Database not configured.' });
  const businessId = requireBusinessId(locals);

  await ensureBusinessSchema(db);

  const authority = await readHrFileAuthority(db, businessId, locals.userId, 'send');
  if (!authority) return fail(403, { error: 'Employee onboarding access required.' });
  locals = { ...locals, businessRole: authority.role, businessPermissionTemplate: authority.template,
    businessCapabilities: authority.capabilities };

  const formData = await request.formData();
  const email = String(formData.get('email') ?? '').trim();
  const emailNormalized = email.toLowerCase();
  const requestedPositionId = String(formData.get('position_id') ?? '').trim();
  if (!requestedPositionId) return fail(400, { error: 'Choose a position.' });
  const invitingOwner = requestedPositionId === '__owner__';
  if (invitingOwner && !isOwnerRole(locals.businessRole)) {
    return fail(403, { error: 'Only the owner can invite another owner.' });
  }
  const position = invitingOwner ? null : await loadTenantPosition(db, businessId, requestedPositionId);
  const positionOverrides = position ? await loadPositionCapabilityOverrides(db, businessId, position.id) : {};
  const positionProof = position ? JSON.stringify([position.id, position.business_id, position.name, position.description,
    position.account_type, position.base_template, position.is_active, position.sort_order,
    Object.entries(positionOverrides).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, value]) => [key, value ? 1 : 0])]) : null;
  if (!invitingOwner && (!position || position.is_active !== 1)) {
    return fail(400, { error: 'Choose an active position.' });
  }
  if (position?.account_type === 'manager' && !canManageManagerAccounts(locals)) {
    return fail(403, { error: 'Manage Managers access is required to invite a manager.' });
  }
  if (position) {
    const assignmentAuthorityError = await validatePositionAssignmentAuthority(
      db,
      businessId,
      position,
      locals,
      positionOverrides
    );
    if (assignmentAuthorityError) return fail(403, { error: assignmentAuthorityError });
  }
  const accessType = invitingOwner ? 'owner' : position!.account_type;
  const permissionTemplate = invitingOwner ? 'owner' : position!.base_template;
  const employmentType = String(formData.get('employment_type') ?? 'employee') === 'contractor' ? 'contractor' : 'employee';
  const jobTitle = invitingOwner ? 'Owner' : position!.name;
  const primaryDepartment = formString(formData, 'primary_schedule_department', 120);
  const allowedDepartments = await loadScheduleDepartments(db, businessId);
  if (primaryDepartment && !allowedDepartments.includes(primaryDepartment)) return fail(400, { error: 'Choose an active schedule department.' });
  const scheduleDepartments = Array.from(
    new Set(
      formData
        .getAll('schedule_departments')
        .map((value) => String(value ?? '').trim())
        .filter((value) => allowedDepartments.includes(value))
    )
  );
  if (primaryDepartment && allowedDepartments.includes(primaryDepartment) && !scheduleDepartments.includes(primaryDepartment)) {
    scheduleDepartments.unshift(primaryDepartment);
  }
  const department = primaryDepartment || scheduleDepartments[0] || '';
  const startDate = String(formData.get('start_date') ?? '').trim().slice(0, 10);
  const payTypeRaw = String(formData.get('pay_type') ?? '').trim().toLowerCase();
  const payType = payTypeRaw === 'hourly' || payTypeRaw === 'salary' ? payTypeRaw : '';
  const onboardingRequested = String(formData.get('onboarding_required') ?? '0') === '1';
  const onboardingRequired =
    onboardingRequested && employmentType !== 'contractor' ? 1 : 0;
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return fail(400, { error: 'A valid email is required.' });
  }
  if (startDate && !isCalendarDate(startDate)) {
    return fail(400, { error: 'Start date must use a valid date.' });
  }

  const [businessLimit, adminLimit, emailLimit] = await Promise.all([
    checkRateLimit(db, {
      action: 'invite_business',
      identifier: businessId,
      limit: 40,
      windowSeconds: 60 * 60,
      blockSeconds: 60 * 60
    }),
    checkRateLimit(db, {
      action: 'invite_admin',
      identifier: `${businessId}:${locals.userId ?? 'unknown'}`,
      limit: 20,
      windowSeconds: 60 * 60,
      blockSeconds: 60 * 60
    }),
    checkRateLimit(db, {
      action: 'invite_email',
      identifier: `${businessId}:${emailNormalized}`,
      limit: 3,
      windowSeconds: 24 * 60 * 60,
      blockSeconds: 24 * 60 * 60
    })
  ]);

  if (!businessLimit.allowed || !adminLimit.allowed || !emailLimit.allowed) {
    await writeAuditLog(db, {
      action: 'invite_rate_limited',
      request,
      businessId,
      actorUserId: locals.userId ?? null,
      email
    });
    return rateLimitFailure();
  }

  const now = Math.floor(Date.now() / 1000);
  const expiresAt = now + 60 * 60 * 24 * 14;
  const inviteCode = generateInviteCode();
  const inviteId = crypto.randomUUID();

  const outcome = await commitHrFileWrite(db, request, authority, {
    sessionId: locals.sessionId,
    action: 'invite_created', email: emailNormalized,
    metadata: { inviteId, accessType, permissionTemplate, positionId: position?.id ?? null,
      employmentType, jobTitle: Boolean(jobTitle), department: Boolean(department),
      departmentCount: scheduleDepartments.length, startDate: Boolean(startDate), onboardingRequired: onboardingRequired === 1 },
    condition: `(${invitePositionSql}) IS ? AND (SELECT COUNT(*) FROM schedule_departments
      WHERE business_id = ? AND is_active = 1 AND name IN (SELECT value FROM json_each(?))) = ?`,
    values: [JSON.stringify(ALL_BUSINESS_CAPABILITIES), businessId, requestedPositionId, positionProof,
      businessId, JSON.stringify(scheduleDepartments), scheduleDepartments.length],
    writes: auditId => [db.prepare(`INSERT INTO business_invites
      (id, business_id, email, email_normalized, invite_code, role, invited_by, permission_template, position_id,
        employment_type, job_title, department, primary_schedule_department, schedule_departments_json,
        start_date, pay_type, onboarding_required, created_at, expires_at, revoked_at)
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL WHERE ${hrFileWriteGuard}`)
      .bind(inviteId, businessId, email, emailNormalized, inviteCode, accessType, authority.actor, permissionTemplate,
        position?.id ?? null, employmentType, jobTitle, department, department, JSON.stringify(scheduleDepartments),
        startDate, payType, onboardingRequired, now, expiresAt, auditId)]
  });
  if (outcome === 'changed') return fail(409, { error: 'The position, departments or your access changed. Refresh before inviting again.' });
  if (outcome !== 'saved') return fail(503, { error: 'The invitation could not be saved. Please try again.' });

  let emailResult: { sent: boolean; reason?: string };
  try { emailResult = await sendInviteEmail({
    env,
    origin: origin ?? env?.APP_BASE_URL ?? 'http://localhost:5173',
    inviteeEmail: email,
    inviteCode,
    expiresAt,
    businessName: locals.businessName,
    onboardingRequired: onboardingRequired === 1
  }); } catch {
    emailResult = { sent: false, reason: 'Invite email was not sent.' };
    logOperationalError({ event: 'invite_email_failed', businessId, metadata: { phase: 'notification' } });
  }

  return {
    success: true,
    message: emailResult.sent
      ? 'Invite created and email sent.'
      : `Invite created. ${emailResult.reason ?? 'Invite email was not sent.'}`
  };
}

export async function revokeUserInvite(request: Request, locals: App.Locals) {
  requireAdmin(locals.userRole);
  if (!canManageEmployeeOnboarding(locals)) return fail(403, { error: 'Employee onboarding access required.' });
  const db = locals.DB;
  if (!db) return fail(503, { error: 'Database not configured.' });
  const businessId = requireBusinessId(locals);
  await ensureBusinessSchema(db);
  const authority = await readHrFileAuthority(db, businessId, locals.userId, 'send');
  if (!authority) return fail(403, { error: 'Employee onboarding access required.' });
  const freshLocals = { ...locals, businessRole: authority.role, businessPermissionTemplate: authority.template,
    businessCapabilities: authority.capabilities };
  const formData = await request.formData(), inviteId = String(formData.get('invite_id') ?? '').trim();
  if (!inviteId) return fail(400, { error: 'Missing invite id.' });
  const invite = await db.prepare(`SELECT role, (${invitationWriteSql}) AS proof FROM business_invites
    WHERE business_id = ? AND id = ?`).bind(businessId, inviteId, businessId, inviteId).first<{ role: string; proof: string }>();
  if (!invite) return fail(404, { error: 'Invite not found.' });
  if (isOwnerRole(invite.role) && !isOwnerRole(freshLocals.businessRole)) return fail(403, { error: 'Only the owner can revoke an owner invite.' });
  if (isManagerRole(invite.role) && !canManageManagerAccounts(freshLocals)) return fail(403, { error: 'Manage Managers access is required to revoke a manager invite.' });
  const outcome = await commitHrFileWrite(db, request, authority, {
    sessionId: locals.sessionId,
    action: 'invite_revoked', metadata: { inviteId }, condition: `(${invitationWriteSql}) IS ?`,
    values: [businessId, inviteId, invite.proof], writes: auditId => [db.prepare(`UPDATE business_invites SET revoked_at = ?
      WHERE id = ? AND business_id = ? AND ${hrFileWriteGuard}`)
      .bind(Math.floor(Date.now() / 1000), inviteId, businessId, auditId)]
  });
  if (outcome === 'changed') return fail(409, { error: 'The invitation or your access changed. Refresh before revoking it.' });
  if (outcome !== 'saved') return fail(503, { error: 'The invitation could not be revoked. Please try again.' });
  return { success: true };
}

export async function revokeEmployeeSessions(request: Request, locals: App.Locals) {
  requireAdmin(locals.userRole);
  const db = locals.DB;
  if (!db) return fail(503, { error: 'Database not configured.' });
  const businessId = requireBusinessId(locals);

  const formData = await request.formData();
  const userId = String(formData.get('user_id') ?? '').trim();
  if (!userId) return fail(400, { error: 'Missing user id.' });
  if (userId === locals.userId) {
    return fail(400, { error: 'Use Profile & Settings to manage your own sessions.' });
  }
  if (!(await userBelongsToBusiness(db, userId, businessId))) {
    return fail(404, { error: 'User not found in this business.' });
  }

  await revokeUserSessions(db, userId, { revokeDevices: false });
  await writeAuditLog(db, {
    action: 'admin_revoked_user_sessions',
    request,
    businessId,
    actorUserId: locals.userId ?? null,
    targetUserId: userId
  });

  return { success: true, message: 'Active sessions revoked.' };
}
