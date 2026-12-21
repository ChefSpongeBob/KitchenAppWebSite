import { dev } from '$app/env';
import { requireFeatureAccess } from '#lib/server/featureAccess.ts';
import { fail } from '@sveltejs/kit';
import {
  isValidScheduleDepartment,
  scheduleEndLabels,
  weekdayIndexFromDate,
  type ScheduleDepartment
} from '#lib/assets/schedule.ts';
import { ensureTenantSchema, requireBusinessId } from '#lib/server/tenant.ts';
import { recordSchedulePublishSnapshot } from '#lib/server/history.ts';
import { getBusinessDate, getBusinessWeekStart, isCalendarDate } from '#lib/timeZones.ts';
import { ensureBusinessSchema } from '#lib/server/business.ts';
import { hasBusinessCapability, normalizeBusinessRole } from '#lib/server/permissions.ts';
import { recordOperationalEventBestEffort } from '#lib/server/operationalEvents.ts';
import { businessAuthoritySnapshotGuard, commitHrFileWrite, hrFileWriteGuard, liveHrSessionSql, readHrFileAuthority } from '#lib/server/hrFileWrites.ts';
import { canRoleAccessFeature, defaultAppFeatureModes, isValidAppFeatureMode } from '#lib/features/appFeatures.ts';

type DB = App.RuntimeEnv['DB'];

export type ScheduleWeek = {
  id: string;
  weekStart: string;
  status: 'draft' | 'published';
  publishedAt: number | null;
  updatedAt: number;
  draftVersion: number;
  publishedVersion: number;
  hasUnpublishedChanges: boolean;
  draftUpdatedAt: number | null;
};

export type ScheduleShift = {
  id: string;
  weekId: string;
  shiftDate: string;
  userId: string;
  userName: string | null;
  userEmail: string;
  department: string;
  role: string;
  detail: string;
  startTime: string;
  endLabel: string;
  breakMinutes: number;
  notes: string;
  sortOrder: number;
};

export type ScheduleShiftOffer = {
  id: string;
  shiftId: string;
  weekId: string;
  shiftDate: string;
  userId: string;
  userName: string | null;
  userEmail: string;
  department: string;
  role: string;
  detail: string;
  startTime: string;
  endLabel: string;
  breakMinutes: number;
  notes: string;
  offeredByUserId: string;
  offeredByUserName: string | null;
  offeredByUserEmail: string;
  targetUserId: string | null;
  targetUserName: string | null;
  targetUserEmail: string | null;
  requestedByUserId: string | null;
  requestedByUserName: string | null;
  requestedByUserEmail: string | null;
  managerNote: string;
  createdAt: number;
  updatedAt: number;
};

export type ScheduleAssignableUser = {
  id: string;
  displayName: string | null;
  email: string;
  approvedDepartments: ScheduleDepartment[];
};

export type ScheduleOpenShift = {
  id: string;
  weekId: string;
  shiftDate: string;
  department: string;
  role: string;
  detail: string;
  startTime: string;
  endLabel: string;
  breakMinutes: number;
  notes: string;
  sortOrder: number;
};

export type ScheduleOpenShiftRequest = ScheduleOpenShift & {
  requestId: string;
  requestedByUserId: string;
  requestedByUserName: string | null;
  requestedByUserEmail: string;
  status: 'pending' | 'approved' | 'declined';
  managerNote: string;
  createdAt: number;
  updatedAt: number;
};

export type ScheduleTemplate = {
  id: string;
  name: string;
  department: string;
  laborTargetPercent: number;
  projectedSales: number;
  averageHourlyRate: number;
  shiftCount: number;
  updatedAt: number;
};

export type ScheduleLaborTarget = {
  dayDate: string;
  weekStart: string;
  projectedSales: number;
  targetLaborPercent: number;
  averageHourlyRate: number;
};

export type ScheduleRoleOptionsByDepartment = Record<string, string[]>;

export type ScheduleSettings = {
  autofillNewWeeks: boolean;
  departments: ScheduleDepartment[];
  roleOptionsByDepartment: ScheduleRoleOptionsByDepartment;
};

export type ScheduleRoleDefinition = {
  id: string;
  department: ScheduleDepartment;
  roleName: string;
  sortOrder: number;
};

export type UserScheduleRoleAccess = {
  restrictToSelected: boolean;
  roleDefinitionIds: string[];
};

export type UserScheduleAvailability = {
  weekday: number;
  isAvailable: boolean;
  startTime: string;
  endTime: string;
};

export type ScheduleAvailabilityRequest = {
  id: string;
  userId: string;
  userName: string | null;
  userEmail: string;
  availability: UserScheduleAvailability[];
  status: 'pending' | 'approved' | 'declined';
  managerNote: string;
  createdAt: number;
  updatedAt: number;
  resolvedAt: number | null;
  resolvedByUserId: string | null;
};

export type ScheduleTimeOffRequest = {
  id: string;
  userId: string;
  userName: string | null;
  userEmail: string;
  startDate: string;
  endDate: string;
  note: string;
  status: 'pending' | 'approved' | 'declined';
  managerNote: string;
  createdAt: number;
  updatedAt: number;
  resolvedAt: number | null;
  resolvedByUserId: string | null;
};

export type ScheduleDay = {
  date: string;
  label: string;
  shifts: ScheduleShift[];
};

export type ScheduleWeekTeamMember = {
  weekId: string;
  userId: string;
  sortOrder: number;
};

type ScheduleDraftRow = {
  id: string;
  shiftDate: string;
  userId: string;
  department: string;
  role: string;
  detail?: string;
  startTime: string;
  endLabel?: string;
  breakMinutes?: number;
  notes?: string;
};

type ShiftInsertRow = {
  id: string;
  shiftDate: string;
  userId: string;
  department: string;
  role: string;
  detail: string;
  startTime: string;
  endLabel: string;
  breakMinutes: number;
  notes: string;
  sortOrder: number;
};

type PublishShiftRow = {
  id: string;
  shift_date: string;
  user_id: string;
  department: string;
  role: string;
  start_time: string;
  end_label: string;
  break_minutes: number;
  user_name: string | null;
  user_email: string;
};

let scheduleSchemaEnsured = false;
let scheduleSchemaPromise: Promise<void> | null = null;

function requireScheduleManager(locals: App.Locals) {
  return Boolean(
    locals.userId &&
      hasBusinessCapability(
        locals.businessRole,
        locals.businessPermissionTemplate,
        'manage_schedule',
        locals.businessCapabilities
      )
  );
}

const scheduleScopeSnapshotSql = `SELECT json_array(
  (SELECT json_group_array(name) FROM (SELECT name FROM schedule_departments
    WHERE business_id = ? AND is_active = 1 ORDER BY sort_order, name)),
  (SELECT json_group_array(department) FROM (SELECT department FROM user_schedule_departments
    WHERE business_id = ? AND user_id = ? ORDER BY department)),
  (SELECT mode FROM app_feature_flags_business WHERE business_id = ? AND feature_key = 'scheduling')
) AS proof`;

export async function scheduleWriteContext(db: DB, locals: App.Locals, businessId: string) {
  if (!locals.sessionId) return null;
  const authority = await readHrFileAuthority(db, businessId, locals.userId, 'schedule');
  if (!authority) return null;
  const snapshot = await db.prepare(scheduleScopeSnapshotSql).bind(businessId, businessId, authority.actor, businessId)
    .first<{ proof: string }>();
  if (!snapshot) return null;
  const [all, assigned, mode] = JSON.parse(snapshot.proof) as [string[], string[], string | null];
  const featureMode = mode && isValidAppFeatureMode(mode) ? mode : defaultAppFeatureModes.scheduling;
  if (!canRoleAccessFeature(featureMode, authority.role, 'scheduling', authority.template, authority.capabilities)) return null;
  const allDepartments = all.map(value => String(value).trim()).filter(Boolean);
  const assignedSet = new Set(assigned.map(value => String(value).trim()).filter(Boolean));
  const allowedDepartments = normalizeBusinessRole(authority.role) === 'owner' || assignedSet.size === 0
    ? allDepartments : allDepartments.filter(value => assignedSet.has(value));
  const allowedSet = new Set(allowedDepartments);
  const hasAllAccess = allDepartments.every(value => allowedSet.has(value));
  const role = normalizeBusinessRole(authority.role);
  const canManageRoleMode = role === 'owner' || (role === 'manager' &&
    (assignedSet.size === 0 || (allDepartments.length > 0 && hasAllAccess)));
  return { authority, sessionId: locals.sessionId, scopeProof: snapshot.proof,
    scope: { allDepartments, allowedDepartments, allowedSet, hasAllAccess, canManageRoleMode } };
}

type ScheduleWriteContext = NonNullable<Awaited<ReturnType<typeof scheduleWriteContext>>>;
export function scheduleWriteGuard(context: ScheduleWriteContext) {
  const authority = businessAuthoritySnapshotGuard(context.authority);
  return { sql: `${authority.sql} AND ${liveHrSessionSql} AND (${scheduleScopeSnapshotSql}) IS ?`,
    values: [...authority.values, context.sessionId, context.authority.actor, context.authority.businessId,
      context.authority.businessId, context.authority.actor, context.authority.businessId, context.scopeProof] };
}

function scheduleDepartmentWriteGuard(context: ScheduleWriteContext, departmentExpression: string) {
  return context.scope.hasAllAccess
    ? { sql: '1 = 1', values: [] as string[] }
    : { sql: `${departmentExpression} IN (SELECT value FROM json_each(?))`,
        values: [JSON.stringify(context.scope.allowedDepartments)] };
}

function scheduleDepartmentValueWriteGuard(context: ScheduleWriteContext, department: string) {
  return context.scope.hasAllAccess
    ? { sql: '1 = 1', values: [] as string[] }
    : { sql: '? IN (SELECT value FROM json_each(?))',
        values: [department, JSON.stringify(context.scope.allowedDepartments)] };
}

function scheduleEmployeeWriteGuard(context: ScheduleWriteContext, userExpression: string) {
  return context.scope.hasAllAccess
    ? { sql: '1 = 1', values: [] as string[] }
    : { sql: `EXISTS (SELECT 1 FROM user_schedule_departments target_scope
        WHERE target_scope.business_id = ? AND target_scope.user_id = ${userExpression}
          AND target_scope.department IN (SELECT value FROM json_each(?)))`,
        values: [context.authority.businessId, JSON.stringify(context.scope.allowedDepartments)] };
}

function scheduleMemberWriteGuard(locals: App.Locals, businessId: string) {
  if (!locals.userId || !locals.sessionId) return null;
  return {
    sql: `${liveHrSessionSql} AND EXISTS (SELECT 1 FROM business_users current_membership
      JOIN businesses current_business ON current_business.id = current_membership.business_id
      WHERE current_membership.business_id = ? AND current_membership.user_id = ?
        AND COALESCE(current_membership.is_active, 1) = 1
        AND COALESCE(current_business.status, 'active') IN ('active', 'trialing', 'past_due', 'pending_payment'))`,
    values: [locals.sessionId, locals.userId, businessId, locals.userId]
  };
}

export async function loadScheduleManagerDepartments(
  db: DB,
  locals: App.Locals,
  businessId: string
): Promise<ScheduleDepartment[]> {
  const departments = await loadScheduleDepartments(db, businessId);
  if (!locals.userId || normalizeBusinessRole(locals.businessRole) === 'owner') return departments;

  const assigned = await db
    .prepare(
      `
      SELECT department
      FROM user_schedule_departments
      WHERE business_id = ? AND user_id = ?
      ORDER BY department ASC
      `
    )
    .bind(businessId, locals.userId)
    .all<{ department: string }>();
  const assignedDepartments = new Set(
    (assigned.results ?? []).map((row) => String(row.department ?? '').trim()).filter(Boolean)
  );

  // Existing managers without explicit department assignments retain full access.
  if (assignedDepartments.size === 0) return departments;
  return departments.filter((department) => assignedDepartments.has(department));
}

async function loadScheduleManagerDepartmentScope(db: DB, locals: App.Locals, businessId: string) {
  const allDepartments = await loadScheduleDepartments(db, businessId);
  const allowedDepartments = await loadScheduleManagerDepartments(db, locals, businessId);
  const allowedSet = new Set(allowedDepartments);
  return {
    allDepartments,
    allowedDepartments,
    allowedSet,
    hasAllAccess: allDepartments.every((department) => allowedSet.has(department))
  };
}

async function managerCanAccessScheduleDepartment(
  db: DB,
  locals: App.Locals,
  businessId: string,
  department: string
) {
  const allowedDepartments = await loadScheduleManagerDepartments(db, locals, businessId);
  return allowedDepartments.includes(department);
}

async function scheduleDepartmentAccessFailure(
  db: DB,
  locals: App.Locals,
  businessId: string,
  department: string
) {
  return (await managerCanAccessScheduleDepartment(db, locals, businessId, department))
    ? null
    : fail(403, { error: 'That schedule department is outside your access.' });
}

async function scheduleUserAccessFailure(
  db: DB,
  locals: App.Locals,
  businessId: string,
  userId: string
) {
  const scope = await loadScheduleManagerDepartmentScope(db, locals, businessId);
  if (scope.hasAllAccess) return null;
  if (scope.allowedDepartments.length === 0) {
    return fail(403, { error: 'That employee is outside your schedule access.' });
  }
  const row = await db
    .prepare(
      `
      SELECT user_id
      FROM user_schedule_departments
      WHERE business_id = ? AND user_id = ? AND department IN (SELECT value FROM json_each(?))
      LIMIT 1
      `
    )
    .bind(businessId, userId, JSON.stringify(scope.allowedDepartments))
    .first<{ user_id: string }>();
  return row ? null : fail(403, { error: 'That employee is outside your schedule access.' });
}

async function scheduleAllDepartmentAccessFailure(db: DB, locals: App.Locals, businessId: string) {
  return (await loadScheduleManagerDepartmentScope(db, locals, businessId)).hasAllAccess
    ? null
    : fail(403, { error: 'All schedule departments are required for that change.' });
}

async function loadScheduleDepartmentsFromTable(db: DB, businessId?: string | null): Promise<ScheduleDepartment[]> {
  if (!businessId) return [];
  const rows = await db
    .prepare(
      `
      SELECT name
      FROM schedule_departments
      WHERE is_active = 1
        AND business_id = ?
      ORDER BY sort_order ASC, name ASC
      `
    )
    .bind(businessId)
    .all<{ name: string }>();

  return (rows.results ?? [])
    .map((row) => String(row.name ?? '').trim())
    .filter((department) => department.length > 0);
}

export async function loadScheduleDepartments(db: DB, businessId?: string | null): Promise<ScheduleDepartment[]> {
  await ensureScheduleSchema(db);
  return loadScheduleDepartmentsFromTable(db, businessId);
}

async function ensureOptionalColumn(db: DB, tableName: string, columnName: string, definition: string) {
  try {
    await db.prepare(`ALTER TABLE ${tableName} ADD COLUMN ${columnName} ${definition}`).run();
  } catch (error) {
    const message = error instanceof Error ? error.message.toLowerCase() : '';
    if (message.includes('duplicate column name') || message.includes('already exists')) {
      return;
    }
    throw error;
  }
}

function formatAssignableUserLabel(user: Pick<ScheduleAssignableUser, 'displayName' | 'email'>) {
  return user.displayName ?? user.email;
}

export async function loadScheduleDepartmentApprovalsByUser(db: DB, userIds?: string[], businessId?: string | null) {
  await ensureScheduleSchema(db);
  await ensureTenantSchema(db, true);

  const requestedUserIds = userIds ? Array.from(new Set(userIds.filter((userId) => userId.length > 0))) : null;
  if (requestedUserIds && requestedUserIds.length === 0) {
    return new Map<string, ScheduleDepartment[]>();
  }

  const userFilter = requestedUserIds ? `user_id IN (SELECT value FROM json_each(?)) AND` : '';
  const rows = await db
    .prepare(
      `
      SELECT user_id, department
      FROM user_schedule_departments
      WHERE ${userFilter} business_id = ?
      ORDER BY department ASC
      `
    )
    .bind(...(requestedUserIds ? [JSON.stringify(requestedUserIds)] : []), businessId ?? '')
    .all<{ user_id: string; department: string }>();

  const approvals = new Map<string, ScheduleDepartment[]>();
  if (requestedUserIds) {
    for (const userId of requestedUserIds) {
      approvals.set(userId, []);
    }
  }

  for (const row of rows.results ?? []) {
    if (!isValidScheduleDepartment(row.department)) continue;
    const userApprovals = approvals.get(row.user_id) ?? [];
    userApprovals.push(row.department);
    approvals.set(row.user_id, userApprovals);
  }

  return approvals;
}

export async function loadScheduleAvailabilityByUser(db: DB, userIds?: string[], businessId?: string | null) {
  await ensureScheduleSchema(db);
  await ensureTenantSchema(db, true);

  const requestedUserIds = userIds ? Array.from(new Set(userIds.filter((userId) => userId.length > 0))) : null;
  if (requestedUserIds && requestedUserIds.length === 0) {
    return new Map<string, UserScheduleAvailability[]>();
  }

  const rows = await db
    .prepare(
      `
      SELECT user_id, weekday, is_available, start_time, end_time
      FROM user_schedule_availability
      WHERE ${requestedUserIds ? `user_id IN (SELECT value FROM json_each(?)) AND` : ''} business_id = ?
      ORDER BY weekday ASC
      `
    )
    .bind(...(requestedUserIds ? [JSON.stringify(requestedUserIds)] : []), businessId ?? '')
    .all<{
      user_id: string;
      weekday: number;
      is_available: number;
      start_time: string;
      end_time: string;
    }>();

  const availability = new Map<string, UserScheduleAvailability[]>();
  if (requestedUserIds) {
    for (const userId of requestedUserIds) {
      availability.set(userId, []);
    }
  }

  for (const row of rows.results ?? []) {
    const userAvailability = availability.get(row.user_id) ?? [];
    userAvailability.push({
      weekday: row.weekday,
      isAvailable: row.is_available === 1,
      startTime: row.start_time,
      endTime: row.end_time
    });
    availability.set(row.user_id, userAvailability);
  }

  return availability;
}

export async function loadPendingScheduleAvailabilityRequests(
  db: DB,
  businessId: string,
  userIds?: string[]
) {
  await ensureScheduleSchema(db);
  await ensureTenantSchema(db, true);

  const requestedUserIds = userIds ? Array.from(new Set(userIds.filter(Boolean))) : null;
  if (requestedUserIds && requestedUserIds.length === 0) return [];
  const rows = await db
    .prepare(
      `
      SELECT
        r.id,
        r.user_id,
        u.display_name AS user_name,
        u.email AS user_email,
        r.availability_json,
        r.status,
        r.manager_note,
        r.created_at,
        r.updated_at,
        r.resolved_at,
        r.resolved_by_user_id
      FROM user_schedule_availability_requests r
      JOIN business_users member
        ON member.business_id = r.business_id
       AND member.user_id = r.user_id
      JOIN users u ON u.id = member.user_id
      WHERE r.business_id = ?
        AND r.status = 'pending'
        ${requestedUserIds ? `AND r.user_id IN (SELECT value FROM json_each(?))` : ''}
      ORDER BY r.updated_at ASC
      LIMIT 100
      `
    )
    .bind(businessId, ...(requestedUserIds ? [JSON.stringify(requestedUserIds)] : []))
    .all<{
      id: string;
      user_id: string;
      user_name: string | null;
      user_email: string;
      availability_json: string;
      status: 'pending' | 'approved' | 'declined';
      manager_note: string;
      created_at: number;
      updated_at: number;
      resolved_at: number | null;
      resolved_by_user_id: string | null;
    }>();

  return (rows.results ?? []).flatMap((row) => {
    try {
      const parsed = parseScheduleAvailabilityPayload(JSON.parse(row.availability_json));
      if (parsed.error) return [];
      return [{
        id: row.id,
        userId: row.user_id,
        userName: row.user_name,
        userEmail: row.user_email,
        availability: parsed.rows,
        status: row.status,
        managerNote: row.manager_note,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        resolvedAt: row.resolved_at,
        resolvedByUserId: row.resolved_by_user_id
      } satisfies ScheduleAvailabilityRequest];
    } catch {
      return [];
    }
  });
}

export async function countPendingScheduleRequests(
  db: DB,
  businessId: string,
  userIds?: string[]
) {
  await ensureScheduleSchema(db);
  await ensureTenantSchema(db, true);

  const requestedUserIds = userIds ? Array.from(new Set(userIds.filter(Boolean))) : null;
  if (requestedUserIds && requestedUserIds.length === 0) return 0;
  const userFilter = requestedUserIds
    ? `AND user_id IN (SELECT value FROM json_each(?))`
    : '';
  const bindings = [businessId, ...(requestedUserIds ? [JSON.stringify(requestedUserIds)] : [])];
  const [timeOff, availability] = await Promise.all([
    db
      .prepare(
        `
        SELECT COUNT(*) AS count
        FROM user_schedule_time_off_requests
        WHERE business_id = ? AND status = 'pending' ${userFilter}
        `
      )
      .bind(...bindings)
      .first<{ count: number }>(),
    db
      .prepare(
        `
        SELECT COUNT(*) AS count
        FROM user_schedule_availability_requests
        WHERE business_id = ? AND status = 'pending' ${userFilter}
        `
      )
      .bind(...bindings)
      .first<{ count: number }>()
  ]);

  return (timeOff?.count ?? 0) + (availability?.count ?? 0);
}

export async function loadUserPendingScheduleAvailabilityRequest(
  db: DB,
  userId: string,
  businessId: string
) {
  const requests = await loadPendingScheduleAvailabilityRequests(db, businessId, [userId]);
  return requests[0] ?? null;
}

async function loadScheduleAssignableUsersById(db: DB, userIds: string[], businessId?: string | null) {
  await ensureBusinessSchema(db);
  const requestedUserIds = Array.from(new Set(userIds.filter((userId) => userId.length > 0)));
  if (requestedUserIds.length === 0) {
    return new Map<string, ScheduleAssignableUser>();
  }

  const departments = await loadScheduleDepartments(db, businessId);
  const [rows, approvalsByUser] = await Promise.all([
    db
      .prepare(
        `
        SELECT u.id, u.display_name, u.email, bu.role
        FROM business_users bu
        JOIN users u ON u.id = bu.user_id
        WHERE bu.business_id = ?
          AND COALESCE(u.is_active, 1) = 1
          AND COALESCE(bu.is_active, 1) = 1
          AND u.id IN (SELECT value FROM json_each(?))
        ORDER BY COALESCE(u.display_name, u.email) ASC
        `
      )
      .bind(businessId ?? '', JSON.stringify(requestedUserIds))
      .all<{ id: string; display_name: string | null; email: string; role: string | null }>(),
    loadScheduleDepartmentApprovalsByUser(db, requestedUserIds, businessId)
  ]);

  const users = new Map<string, ScheduleAssignableUser>();
  for (const row of rows.results ?? []) {
    const approvedDepartments = approvalsByUser.get(row.id) ?? [];
    const role = normalizeBusinessRole(row.role);
    users.set(row.id, {
      id: row.id,
      displayName: row.display_name,
      email: row.email,
      approvedDepartments:
        approvedDepartments.length > 0 || (role !== 'owner' && role !== 'manager')
          ? approvedDepartments
          : departments
    });
  }

  return users;
}

type ScheduleAssignmentCandidate = {
  userId: string;
  department: ScheduleDepartment;
  role?: string;
  shiftDate?: string;
};

async function validateScheduleAssignments(
  db: DB,
  assignments: ScheduleAssignmentCandidate[],
  businessId?: string | null
) {
  const usersById = await loadScheduleAssignableUsersById(
    db,
    assignments.map((assignment) => assignment.userId),
    businessId
  );
  const roleAccessByUser = await loadScheduleRoleAccessByUser(
    db,
    businessId ?? '',
    assignments.map((assignment) => assignment.userId)
  );
  const roleDefinitions = await loadScheduleRoleDefinitions(db, businessId);
  const roleDefinitionsById = new Map(roleDefinitions.map((role) => [role.id, role]));

  for (const assignment of assignments) {
    const user = usersById.get(assignment.userId);
    const dateLabel = assignment.shiftDate ? ` on ${assignment.shiftDate}` : '';
    if (!user) {
      return `The selected employee${dateLabel} is no longer active.`;
    }
    if (!user.approvedDepartments.includes(assignment.department)) {
      return `${formatAssignableUserLabel(user)} is not approved for ${assignment.department}${dateLabel}.`;
    }
    const roleAccess = roleAccessByUser.get(assignment.userId);
    if (assignment.role && roleAccess?.restrictToSelected) {
      const isAllowed = roleAccess.roleDefinitionIds.some((roleId) => {
        const definition = roleDefinitionsById.get(roleId);
        return definition?.department === assignment.department && definition.roleName === assignment.role;
      });
      if (!isAllowed) {
        return `${formatAssignableUserLabel(user)} is not approved for the ${assignment.role} role${dateLabel}.`;
      }
    }
  }

  return null;
}

function isoDate(date: Date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function getWeekStart(date = new Date()) {
  const base = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  const day = base.getDay();
  const diff = day === 0 ? -6 : 1 - day;
  base.setDate(base.getDate() + diff);
  return isoDate(base);
}

export function addDays(value: string, days: number) {
  const date = new Date(`${value}T00:00:00`);
  date.setDate(date.getDate() + days);
  return isoDate(date);
}

export function formatDisplayDate(value: string) {
  return new Date(`${value}T00:00:00`).toLocaleDateString('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric'
  });
}

export function formatTimeLabel(value: string) {
  if (!value) return '';
  const [hours, minutes] = value.split(':').map((part) => Number(part));
  if (!Number.isFinite(hours) || !Number.isFinite(minutes)) return value;
  const date = new Date();
  date.setHours(hours, minutes, 0, 0);
  return date.toLocaleTimeString('en-US', {
    hour: 'numeric',
    minute: '2-digit'
  });
}

export function buildWeekDays(weekStart: string, shifts: ScheduleShift[]) {
  return Array.from({ length: 7 }, (_, index) => {
    const date = addDays(weekStart, index);
    return {
      date,
      label: formatDisplayDate(date),
      shifts: shifts
        .filter((shift) => shift.shiftDate === date)
        .sort((a, b) => a.startTime.localeCompare(b.startTime) || a.sortOrder - b.sortOrder)
    } satisfies ScheduleDay;
  });
}

export async function ensureScheduleSchema(db: DB) {
  if (!dev) {
    scheduleSchemaEnsured = true;
    return;
  }

  if (scheduleSchemaEnsured) return;
  if (scheduleSchemaPromise) {
    await scheduleSchemaPromise;
    return;
  }

  scheduleSchemaPromise = (async () => {
    await db
      .prepare(
        `
        CREATE TABLE IF NOT EXISTS schedule_weeks (
          id TEXT PRIMARY KEY,
          week_start TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'draft',
          published_at INTEGER,
          updated_at INTEGER NOT NULL,
          updated_by TEXT,
          business_id TEXT NOT NULL DEFAULT '',
          UNIQUE (business_id, week_start),
          FOREIGN KEY (updated_by) REFERENCES users(id) ON DELETE SET NULL
        )
        `
        )
      .run();

    await ensureOptionalColumn(db, 'schedule_weeks', 'draft_initialized', 'INTEGER NOT NULL DEFAULT 0');
    await ensureOptionalColumn(db, 'schedule_weeks', 'draft_version', 'INTEGER NOT NULL DEFAULT 0');
    await ensureOptionalColumn(db, 'schedule_weeks', 'published_version', 'INTEGER NOT NULL DEFAULT 0');
    await ensureOptionalColumn(db, 'schedule_weeks', 'has_unpublished_changes', 'INTEGER NOT NULL DEFAULT 0');
    await ensureOptionalColumn(db, 'schedule_weeks', 'draft_updated_at', 'INTEGER');
    await ensureOptionalColumn(db, 'schedule_weeks', 'draft_updated_by', 'TEXT');
    await ensureOptionalColumn(db, 'schedule_weeks', 'draft_write_token', 'TEXT');

    await db
      .prepare(
        `
        CREATE TABLE IF NOT EXISTS schedule_shift_offers (
          id TEXT PRIMARY KEY,
          shift_id TEXT NOT NULL UNIQUE,
          offered_by_user_id TEXT NOT NULL,
          target_user_id TEXT,
          requested_by_user_id TEXT,
          manager_note TEXT NOT NULL DEFAULT '',
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          FOREIGN KEY (shift_id) REFERENCES schedule_shifts(id) ON DELETE CASCADE,
          FOREIGN KEY (offered_by_user_id) REFERENCES users(id) ON DELETE CASCADE,
          FOREIGN KEY (target_user_id) REFERENCES users(id) ON DELETE SET NULL,
          FOREIGN KEY (requested_by_user_id) REFERENCES users(id) ON DELETE SET NULL
        )
        `
      )
      .run();

    await ensureOptionalColumn(db, 'schedule_shift_offers', 'target_user_id', 'TEXT');

    await db
      .prepare(
        `
        CREATE TABLE IF NOT EXISTS schedule_shifts (
          id TEXT PRIMARY KEY,
          week_id TEXT NOT NULL,
          shift_date TEXT NOT NULL,
          user_id TEXT NOT NULL,
          department TEXT NOT NULL,
          role TEXT NOT NULL,
          detail TEXT NOT NULL DEFAULT '',
          start_time TEXT NOT NULL,
          end_label TEXT NOT NULL DEFAULT '',
          break_minutes INTEGER NOT NULL DEFAULT 0,
          notes TEXT NOT NULL DEFAULT '',
          sort_order INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          FOREIGN KEY (week_id) REFERENCES schedule_weeks(id) ON DELETE CASCADE,
          FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
        )
        `
      )
      .run();

    await ensureOptionalColumn(db, 'schedule_shifts', 'break_minutes', 'INTEGER NOT NULL DEFAULT 0');

    await db
      .prepare(
        `
        CREATE TABLE IF NOT EXISTS schedule_draft_shifts (
          id TEXT PRIMARY KEY,
          week_id TEXT NOT NULL,
          shift_date TEXT NOT NULL,
          user_id TEXT NOT NULL,
          department TEXT NOT NULL,
          role TEXT NOT NULL,
          detail TEXT NOT NULL DEFAULT '',
          start_time TEXT NOT NULL,
          end_label TEXT NOT NULL DEFAULT '',
          break_minutes INTEGER NOT NULL DEFAULT 0,
          notes TEXT NOT NULL DEFAULT '',
          sort_order INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          business_id TEXT NOT NULL,
          FOREIGN KEY (week_id) REFERENCES schedule_weeks(id) ON DELETE CASCADE,
          FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
        )
        `
      )
      .run();

    await db
      .prepare(
        `
        CREATE TABLE IF NOT EXISTS schedule_open_shifts (
          id TEXT PRIMARY KEY,
          week_id TEXT NOT NULL,
          shift_date TEXT NOT NULL,
          department TEXT NOT NULL,
          role TEXT NOT NULL,
          detail TEXT NOT NULL DEFAULT '',
          start_time TEXT NOT NULL,
          end_label TEXT NOT NULL DEFAULT '',
          break_minutes INTEGER NOT NULL DEFAULT 0,
          notes TEXT NOT NULL DEFAULT '',
          sort_order INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          business_id TEXT NOT NULL DEFAULT '',
          FOREIGN KEY (week_id) REFERENCES schedule_weeks(id) ON DELETE CASCADE
        )
        `
      )
      .run();

    await db
      .prepare(
        `
        CREATE TABLE IF NOT EXISTS schedule_draft_open_shifts (
          id TEXT PRIMARY KEY,
          week_id TEXT NOT NULL,
          shift_date TEXT NOT NULL,
          department TEXT NOT NULL,
          role TEXT NOT NULL,
          detail TEXT NOT NULL DEFAULT '',
          start_time TEXT NOT NULL,
          end_label TEXT NOT NULL DEFAULT '',
          break_minutes INTEGER NOT NULL DEFAULT 0,
          notes TEXT NOT NULL DEFAULT '',
          sort_order INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          business_id TEXT NOT NULL,
          FOREIGN KEY (week_id) REFERENCES schedule_weeks(id) ON DELETE CASCADE
        )
        `
      )
      .run();

    await db
      .prepare(
        `
        CREATE TABLE IF NOT EXISTS schedule_open_shift_requests (
          id TEXT PRIMARY KEY,
          open_shift_id TEXT NOT NULL,
          requested_by_user_id TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'pending',
          manager_note TEXT NOT NULL DEFAULT '',
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          resolved_at INTEGER,
          resolved_by_user_id TEXT,
          business_id TEXT NOT NULL DEFAULT '',
          UNIQUE (open_shift_id, requested_by_user_id),
          FOREIGN KEY (open_shift_id) REFERENCES schedule_open_shifts(id) ON DELETE CASCADE,
          FOREIGN KEY (requested_by_user_id) REFERENCES users(id) ON DELETE CASCADE,
          FOREIGN KEY (resolved_by_user_id) REFERENCES users(id) ON DELETE SET NULL
        )
        `
      )
      .run();

    await db
      .prepare(
        `
        CREATE TABLE IF NOT EXISTS schedule_draft_week_team (
          week_id TEXT NOT NULL,
          user_id TEXT NOT NULL,
          sort_order INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          business_id TEXT NOT NULL,
          PRIMARY KEY (business_id, week_id, user_id),
          FOREIGN KEY (week_id) REFERENCES schedule_weeks(id) ON DELETE CASCADE,
          FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
        )
        `
      )
      .run();

    await db
      .prepare(
        `
        CREATE TABLE IF NOT EXISTS schedule_templates (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          department TEXT NOT NULL DEFAULT '',
          labor_target_percent REAL NOT NULL DEFAULT 0,
          projected_sales REAL NOT NULL DEFAULT 0,
          average_hourly_rate REAL NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          created_by TEXT,
          business_id TEXT NOT NULL DEFAULT '',
          UNIQUE (business_id, name),
          FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL
        )
        `
      )
      .run();

    await db
      .prepare(
        `
        CREATE INDEX IF NOT EXISTS idx_schedule_draft_shifts_business_week_date
        ON schedule_draft_shifts(business_id, week_id, shift_date, start_time, sort_order)
        `
      )
      .run();

    await db
      .prepare(
        `
        CREATE INDEX IF NOT EXISTS idx_schedule_draft_shifts_business_user_date
        ON schedule_draft_shifts(business_id, user_id, shift_date, start_time)
        `
      )
      .run();

    await db
      .prepare(
        `
        CREATE INDEX IF NOT EXISTS idx_schedule_draft_week_team_week_sort
        ON schedule_draft_week_team(business_id, week_id, sort_order, user_id)
        `
      )
      .run();

    await db
      .prepare(
        `
        CREATE INDEX IF NOT EXISTS idx_schedule_draft_open_shifts_business_week_date
        ON schedule_draft_open_shifts(business_id, week_id, shift_date, start_time, sort_order)
        `
      )
      .run();

    await db
      .prepare(
        `
        CREATE TABLE IF NOT EXISTS schedule_template_shifts (
          id TEXT PRIMARY KEY,
          template_id TEXT NOT NULL,
          weekday INTEGER NOT NULL,
          user_id TEXT,
          is_open INTEGER NOT NULL DEFAULT 0,
          department TEXT NOT NULL,
          role TEXT NOT NULL,
          detail TEXT NOT NULL DEFAULT '',
          start_time TEXT NOT NULL,
          end_label TEXT NOT NULL DEFAULT '',
          break_minutes INTEGER NOT NULL DEFAULT 0,
          notes TEXT NOT NULL DEFAULT '',
          sort_order INTEGER NOT NULL DEFAULT 0,
          business_id TEXT NOT NULL DEFAULT '',
          FOREIGN KEY (template_id) REFERENCES schedule_templates(id) ON DELETE CASCADE,
          FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL
        )
        `
      )
      .run();

    await db
      .prepare(
        `
        CREATE TABLE IF NOT EXISTS schedule_labor_targets (
          business_id TEXT NOT NULL,
          day_date TEXT NOT NULL,
          week_start TEXT NOT NULL,
          projected_sales REAL NOT NULL DEFAULT 0,
          target_labor_percent REAL NOT NULL DEFAULT 0,
          average_hourly_rate REAL NOT NULL DEFAULT 0,
          updated_at INTEGER NOT NULL,
          updated_by TEXT,
          PRIMARY KEY (business_id, day_date),
          FOREIGN KEY (updated_by) REFERENCES users(id) ON DELETE SET NULL
        )
        `
      )
      .run();

    await db
      .prepare(
        `
        CREATE TABLE IF NOT EXISTS schedule_week_team (
          week_id TEXT NOT NULL,
          user_id TEXT NOT NULL,
          sort_order INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (week_id, user_id),
          FOREIGN KEY (week_id) REFERENCES schedule_weeks(id) ON DELETE CASCADE,
          FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
        )
        `
      )
      .run();

    await db
      .prepare(
        `
        CREATE TABLE IF NOT EXISTS user_schedule_departments (
          business_id TEXT NOT NULL DEFAULT '',
          user_id TEXT NOT NULL,
          department TEXT NOT NULL,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (business_id, user_id, department),
          FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
        )
        `
      )
      .run();

    await db
      .prepare(
        `
        CREATE TABLE IF NOT EXISTS schedule_departments (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          sort_order INTEGER NOT NULL DEFAULT 0,
          is_active INTEGER NOT NULL DEFAULT 1,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          business_id TEXT NOT NULL DEFAULT '',
          UNIQUE (business_id, name)
        )
        `
      )
      .run();

    await db
      .prepare(
        `
        CREATE TABLE IF NOT EXISTS schedule_role_definitions (
          id TEXT PRIMARY KEY,
          department TEXT NOT NULL,
          role_name TEXT NOT NULL,
          sort_order INTEGER NOT NULL DEFAULT 0,
          is_active INTEGER NOT NULL DEFAULT 1,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          business_id TEXT NOT NULL DEFAULT '',
          UNIQUE (business_id, department, role_name)
        )
        `
      )
      .run();

    await db
      .prepare(
        `
        CREATE TABLE IF NOT EXISTS schedule_preferences (
          id TEXT PRIMARY KEY,
          autofill_new_weeks INTEGER NOT NULL DEFAULT 0,
          updated_at INTEGER NOT NULL,
          updated_by TEXT,
          FOREIGN KEY (updated_by) REFERENCES users(id) ON DELETE SET NULL
        )
        `
      )
      .run();

    await db
      .prepare(
        `
        CREATE TABLE IF NOT EXISTS user_schedule_availability (
          business_id TEXT NOT NULL DEFAULT '',
          user_id TEXT NOT NULL,
          weekday INTEGER NOT NULL,
          is_available INTEGER NOT NULL DEFAULT 0,
          start_time TEXT NOT NULL DEFAULT '',
          end_time TEXT NOT NULL DEFAULT '',
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (business_id, user_id, weekday),
          FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
        )
        `
      )
      .run();

    await db
      .prepare(
        `
        CREATE TABLE IF NOT EXISTS user_schedule_role_settings (
          business_id TEXT NOT NULL,
          user_id TEXT NOT NULL,
          restrict_to_selected INTEGER NOT NULL DEFAULT 0,
          updated_at INTEGER NOT NULL,
          updated_by TEXT,
          PRIMARY KEY (business_id, user_id),
          FOREIGN KEY (business_id) REFERENCES businesses(id) ON DELETE CASCADE,
          FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
          FOREIGN KEY (updated_by) REFERENCES users(id) ON DELETE SET NULL
        )
        `
      )
      .run();

    await db
      .prepare(
        `
        CREATE TABLE IF NOT EXISTS user_schedule_roles (
          business_id TEXT NOT NULL,
          user_id TEXT NOT NULL,
          role_definition_id TEXT NOT NULL,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (business_id, user_id, role_definition_id),
          FOREIGN KEY (business_id) REFERENCES businesses(id) ON DELETE CASCADE,
          FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
          FOREIGN KEY (role_definition_id) REFERENCES schedule_role_definitions(id) ON DELETE CASCADE
        )
        `
      )
      .run();

    await db
      .prepare(
        `
        CREATE TABLE IF NOT EXISTS user_schedule_availability_requests (
          id TEXT PRIMARY KEY,
          business_id TEXT NOT NULL,
          user_id TEXT NOT NULL,
          availability_json TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'declined')),
          manager_note TEXT NOT NULL DEFAULT '',
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          resolved_at INTEGER,
          resolved_by_user_id TEXT,
          FOREIGN KEY (business_id) REFERENCES businesses(id) ON DELETE CASCADE,
          FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
          FOREIGN KEY (resolved_by_user_id) REFERENCES users(id) ON DELETE SET NULL
        )
        `
      )
      .run();

    await db
      .prepare(
        `
        CREATE TABLE IF NOT EXISTS user_schedule_time_off_requests (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          start_date TEXT NOT NULL,
          end_date TEXT NOT NULL,
          note TEXT NOT NULL DEFAULT '',
          status TEXT NOT NULL DEFAULT 'pending',
          manager_note TEXT NOT NULL DEFAULT '',
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          resolved_at INTEGER,
          resolved_by_user_id TEXT,
          FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
          FOREIGN KEY (resolved_by_user_id) REFERENCES users(id) ON DELETE SET NULL
        )
        `
      )
      .run();

    await db
      .prepare(
        `
        CREATE INDEX IF NOT EXISTS idx_schedule_weeks_week_start
        ON schedule_weeks(business_id, week_start, status)
        `
      )
      .run();

    await db
      .prepare(
        `
        CREATE INDEX IF NOT EXISTS idx_schedule_shifts_week_date
        ON schedule_shifts(week_id, shift_date, start_time, sort_order)
        `
      )
      .run();

    await db
      .prepare(
        `
        CREATE INDEX IF NOT EXISTS idx_schedule_shifts_user_date
        ON schedule_shifts(user_id, shift_date, start_time)
        `
      )
      .run();

    await db
      .prepare(
        `
        CREATE INDEX IF NOT EXISTS idx_schedule_week_team_week_sort
        ON schedule_week_team(week_id, sort_order, user_id)
        `
      )
      .run();

    await db
      .prepare(
        `
        CREATE INDEX IF NOT EXISTS idx_schedule_open_shifts_week_date
        ON schedule_open_shifts(business_id, week_id, shift_date, start_time, sort_order)
        `
      )
      .run();

    await db
      .prepare(
        `
        CREATE INDEX IF NOT EXISTS idx_schedule_open_shift_requests_status
        ON schedule_open_shift_requests(business_id, status, updated_at)
        `
      )
      .run();

    await db
      .prepare(
        `
        CREATE INDEX IF NOT EXISTS idx_schedule_template_shifts_template
        ON schedule_template_shifts(template_id, weekday, sort_order)
        `
      )
      .run();

    await db
      .prepare(
        `
        CREATE INDEX IF NOT EXISTS idx_schedule_labor_targets_week
        ON schedule_labor_targets(business_id, week_start, day_date)
        `
      )
      .run();

    await db
      .prepare(
        `
        CREATE INDEX IF NOT EXISTS idx_schedule_shift_offers_week_request
        ON schedule_shift_offers(shift_id, target_user_id, requested_by_user_id, updated_at)
        `
      )
      .run();

    await db
      .prepare(
        `
        CREATE INDEX IF NOT EXISTS idx_user_schedule_departments_department
        ON user_schedule_departments(business_id, department, user_id)
        `
      )
      .run();

    await db
      .prepare(
        `
        CREATE INDEX IF NOT EXISTS idx_schedule_departments_order
        ON schedule_departments(business_id, sort_order, name)
        `
      )
      .run();

    await db
      .prepare(
        `
        CREATE INDEX IF NOT EXISTS idx_schedule_role_definitions_department
        ON schedule_role_definitions(business_id, department, sort_order, role_name)
        `
      )
      .run();

    await db
      .prepare(
        `
        CREATE INDEX IF NOT EXISTS idx_user_schedule_availability_user
        ON user_schedule_availability(business_id, user_id, weekday)
        `
      )
      .run();

    await db
      .prepare(
        `
        CREATE INDEX IF NOT EXISTS idx_schedule_availability_requests_business_status
        ON user_schedule_availability_requests(business_id, status, updated_at DESC)
        `
      )
      .run();

    await db
      .prepare(
        `
        CREATE INDEX IF NOT EXISTS idx_schedule_availability_requests_business_user
        ON user_schedule_availability_requests(business_id, user_id, status, updated_at DESC)
        `
      )
      .run();

    await db
      .prepare(
        `
        CREATE UNIQUE INDEX IF NOT EXISTS idx_schedule_availability_requests_one_pending
        ON user_schedule_availability_requests(business_id, user_id)
        WHERE status = 'pending'
        `
      )
      .run();

    await db
      .prepare(
        `
        CREATE INDEX IF NOT EXISTS idx_user_schedule_time_off_requests_user
        ON user_schedule_time_off_requests(user_id, start_date, end_date, status)
        `
      )
      .run();

    scheduleSchemaEnsured = true;
  })();

  try {
    await scheduleSchemaPromise;
  } catch (error) {
    scheduleSchemaPromise = null;
    throw error;
  }
}

export function getOrCreateScheduleWeek(
  db: DB,
  weekStart: string,
  userId?: string | null,
  businessId?: string
): Promise<ScheduleWeek & { created: boolean }>;
export function getOrCreateScheduleWeek(
  db: DB,
  weekStart: string,
  userId: string | null | undefined,
  businessId: string,
  context: ScheduleWriteContext
): Promise<(ScheduleWeek & { created: boolean }) | null>;
export async function getOrCreateScheduleWeek(
  db: DB,
  weekStart: string,
  userId?: string | null,
  businessId = '',
  context?: ScheduleWriteContext
) {
  await ensureScheduleSchema(db);
  await ensureTenantSchema(db, true);

  const readWeek = () => db
    .prepare(
      `
      SELECT id, week_start, status, published_at, updated_at,
        draft_version, published_version, has_unpublished_changes, draft_updated_at
      FROM schedule_weeks
      WHERE week_start = ? AND business_id = ?
      LIMIT 1
      `
    )
    .bind(weekStart, businessId)
    .first<{
      id: string;
      week_start: string;
      status: 'draft' | 'published';
      published_at: number | null;
      updated_at: number;
      draft_version: number;
      published_version: number;
      has_unpublished_changes: number;
      draft_updated_at: number | null;
    }>();

  let week = await readWeek();

  let created = false;
  if (!week) {
    const now = Math.floor(Date.now() / 1000);
    const id = crypto.randomUUID();
    const guard = context ? scheduleWriteGuard(context) : null;
    const inserted = await db.prepare(`
      INSERT INTO schedule_weeks (id, week_start, status, published_at, updated_at, updated_by, business_id)
      SELECT ?, ?, 'draft', NULL, ?, ?, ? WHERE ${guard?.sql ?? '1 = 1'}
      ON CONFLICT(business_id, week_start) DO NOTHING
    `).bind(id, weekStart, now, userId ?? null, businessId, ...(guard?.values ?? [])).run();
    created = Number(inserted.meta?.changes ?? 0) === 1;

    week = await readWeek();
    if (!week) return null;
  }

  return {
    id: week.id,
    weekStart: week.week_start,
    status: week.status,
    publishedAt: week.published_at,
    updatedAt: week.updated_at,
    draftVersion: week.draft_version ?? 0,
    publishedVersion: week.published_version ?? 0,
    hasUnpublishedChanges: (week.has_unpublished_changes ?? 0) === 1,
    draftUpdatedAt: week.draft_updated_at ?? null,
    created
  } satisfies ScheduleWeek & { created: boolean };
}

async function ensureScheduleDraftInitialized(db: DB, weekId: string, businessId: string, context: ScheduleWriteContext) {
  const week = await db
    .prepare(`SELECT draft_initialized FROM schedule_weeks WHERE id = ? AND business_id = ? LIMIT 1`)
    .bind(weekId, businessId)
    .first<{ draft_initialized: number }>();
  if (!week) throw new Error('Schedule week not found.');
  if (week.draft_initialized === 1) return true;
  const guard = scheduleWriteGuard(context);

  const results = await db.batch([
    db
      .prepare(
        `
        INSERT OR IGNORE INTO schedule_draft_shifts (
          id, week_id, shift_date, user_id, department, role, detail,
          start_time, end_label, break_minutes, notes, sort_order,
          created_at, updated_at, business_id
        )
        SELECT
          id, week_id, shift_date, user_id, department, role, detail,
          start_time, end_label, COALESCE(break_minutes, 0), notes, sort_order,
          created_at, updated_at, business_id
        FROM schedule_shifts
        WHERE week_id = ? AND business_id = ? AND ${guard.sql}
        `
      )
      .bind(weekId, businessId, ...guard.values),
    db
      .prepare(
        `
        INSERT OR IGNORE INTO schedule_draft_open_shifts (
          id, week_id, shift_date, department, role, detail, start_time,
          end_label, break_minutes, notes, sort_order, created_at, updated_at, business_id
        )
        SELECT
          id, week_id, shift_date, department, role, detail, start_time,
          end_label, COALESCE(break_minutes, 0), notes, sort_order, created_at, updated_at, business_id
        FROM schedule_open_shifts
        WHERE week_id = ? AND business_id = ? AND ${guard.sql}
        `
      )
      .bind(weekId, businessId, ...guard.values),
    db
      .prepare(
        `
        INSERT OR IGNORE INTO schedule_draft_week_team (
          week_id, user_id, sort_order, created_at, updated_at, business_id
        )
        SELECT week_id, user_id, sort_order, created_at, updated_at, business_id
        FROM schedule_week_team
        WHERE week_id = ? AND business_id = ? AND ${guard.sql}
        `
      )
      .bind(weekId, businessId, ...guard.values),
    db
      .prepare(
        `UPDATE schedule_weeks SET draft_initialized = 1 WHERE id = ? AND business_id = ? AND draft_initialized = 0 AND ${guard.sql}`
      )
      .bind(weekId, businessId, ...guard.values)
  ]);
  return Number(results[3]?.meta?.changes ?? 0) === 1;
}

async function removeUnusedCreatedScheduleWeek(db: DB, week: ScheduleWeek & { created: boolean }, businessId: string) {
  if (!week.created) return;
  await db.prepare(`DELETE FROM schedule_weeks
    WHERE id = ? AND business_id = ? AND status = 'draft' AND draft_version = 0 AND published_version = 0
      AND NOT EXISTS (SELECT 1 FROM schedule_shifts WHERE week_id = ? AND business_id = ?)
      AND NOT EXISTS (SELECT 1 FROM schedule_open_shifts WHERE week_id = ? AND business_id = ?)
      AND NOT EXISTS (SELECT 1 FROM schedule_week_team WHERE week_id = ?)
      AND NOT EXISTS (SELECT 1 FROM schedule_draft_shifts WHERE week_id = ? AND business_id = ?)
      AND NOT EXISTS (SELECT 1 FROM schedule_draft_open_shifts WHERE week_id = ? AND business_id = ?)
      AND NOT EXISTS (SELECT 1 FROM schedule_draft_week_team WHERE week_id = ? AND business_id = ?)
      AND NOT EXISTS (SELECT 1 FROM schedule_publish_history WHERE schedule_week_id = ? AND business_id = ?)`)
    .bind(week.id, businessId, week.id, businessId, week.id, businessId, week.id, week.id, businessId,
      week.id, businessId, week.id, businessId, week.id, businessId).run();
}

export async function loadScheduleRoleOptionsByDepartment(
  db: DB,
  businessId?: string | null
): Promise<ScheduleRoleOptionsByDepartment> {
  await ensureScheduleSchema(db);

  const departments = await loadScheduleDepartments(db, businessId);
  const businessFilter = businessId ? `AND business_id = ?` : `AND business_id IS NOT NULL`;
  const rows = await db
    .prepare(
      `
      SELECT department, role_name
      FROM schedule_role_definitions
      WHERE is_active = 1
        ${businessFilter}
      ORDER BY department ASC, sort_order ASC, role_name ASC
      `
    )
    .bind(...(businessId ? [businessId] : []))
    .all<{ department: string; role_name: string }>();

  const configured: ScheduleRoleOptionsByDepartment = Object.fromEntries(
    departments.map((department) => [department, [] as string[]])
  );

  for (const row of rows.results ?? []) {
    if (!configured[row.department]) {
      configured[row.department] = [];
    }
    if (!configured[row.department].includes(row.role_name)) configured[row.department].push(row.role_name);
  }

  return Object.fromEntries(departments.map((department) => [department, configured[department] ?? []]));
}

export async function loadScheduleSettings(db: DB, businessId?: string | null): Promise<ScheduleSettings> {
  await ensureScheduleSchema(db);

  const [roleOptionsByDepartment, preferences] = await Promise.all([
    loadScheduleRoleOptionsByDepartment(db, businessId),
    db
      .prepare(
        `
        SELECT autofill_new_weeks
        FROM schedule_preferences
        WHERE id IN (?, 'default') AND (business_id = ? OR business_id IS NULL)
        ORDER BY CASE WHEN business_id = ? THEN 0 ELSE 1 END
        LIMIT 1
        `
      )
      .bind(businessId ? `default:${businessId}` : 'default', businessId ?? '', businessId ?? '')
      .first<{ autofill_new_weeks: number }>()
  ]);

  return {
    autofillNewWeeks: (preferences?.autofill_new_weeks ?? 0) === 1,
    departments: await loadScheduleDepartments(db, businessId),
    roleOptionsByDepartment
  };
}

export async function loadScheduleRoleDefinitions(db: DB, businessId?: string | null): Promise<ScheduleRoleDefinition[]> {
  await ensureScheduleSchema(db);
  const businessFilter = businessId ? `AND business_id = ?` : `AND business_id IS NOT NULL`;

  const rows = await db
    .prepare(
      `
      SELECT id, department, role_name, sort_order
      FROM schedule_role_definitions
      WHERE is_active = 1
        ${businessFilter}
      ORDER BY department ASC, sort_order ASC, role_name ASC
      `
    )
    .bind(...(businessId ? [businessId] : []))
    .all<{ id: string; department: string; role_name: string; sort_order: number }>();

  return (rows.results ?? []).map((row) => ({
    id: row.id,
    department: row.department,
    roleName: row.role_name,
    sortOrder: row.sort_order
  }));
}

export async function loadScheduleRoleAccessByUser(
  db: DB,
  businessId: string,
  userIds?: string[]
): Promise<Map<string, UserScheduleRoleAccess>> {
  await ensureScheduleSchema(db);
  const requestedUserIds = userIds ? Array.from(new Set(userIds.filter(Boolean))) : null;
  if (requestedUserIds && requestedUserIds.length === 0) return new Map();

  const [settings, selectedRoles] = await Promise.all([
    db
      .prepare(
        `
        SELECT user_id, restrict_to_selected
        FROM user_schedule_role_settings
        WHERE business_id = ? ${requestedUserIds ? `AND user_id IN (SELECT value FROM json_each(?))` : ''}
        `
      )
      .bind(businessId, ...(requestedUserIds ? [JSON.stringify(requestedUserIds)] : []))
      .all<{ user_id: string; restrict_to_selected: number }>(),
    db
      .prepare(
        `
        SELECT access.user_id, access.role_definition_id
        FROM user_schedule_roles access
        JOIN schedule_role_definitions roles
          ON roles.id = access.role_definition_id
         AND roles.business_id = access.business_id
         AND roles.is_active = 1
        WHERE access.business_id = ?
          ${requestedUserIds ? `AND access.user_id IN (SELECT value FROM json_each(?))` : ''}
        ORDER BY roles.department ASC, roles.sort_order ASC, roles.role_name ASC
        `
      )
      .bind(businessId, ...(requestedUserIds ? [JSON.stringify(requestedUserIds)] : []))
      .all<{ user_id: string; role_definition_id: string }>()
  ]);

  const access = new Map<string, UserScheduleRoleAccess>();
  for (const userId of requestedUserIds ?? []) {
    access.set(userId, { restrictToSelected: false, roleDefinitionIds: [] });
  }
  for (const row of settings.results ?? []) {
    access.set(row.user_id, {
      restrictToSelected: row.restrict_to_selected === 1,
      roleDefinitionIds: access.get(row.user_id)?.roleDefinitionIds ?? []
    });
  }
  for (const row of selectedRoles.results ?? []) {
    const current = access.get(row.user_id) ?? { restrictToSelected: false, roleDefinitionIds: [] };
    current.roleDefinitionIds.push(row.role_definition_id);
    access.set(row.user_id, current);
  }
  return access;
}

function roleIsAllowed(
  roleOptionsByDepartment: ScheduleRoleOptionsByDepartment,
  department: ScheduleDepartment,
  role: string
) {
  return (roleOptionsByDepartment[department] ?? []).includes(role);
}

export async function loadScheduleWeek(
  db: DB,
  weekStart: string,
  options?: {
    publishedOnly?: boolean;
    userId?: string | null;
    ensureWeek?: boolean;
    businessId?: string | null;
    shiftUserId?: string;
    shiftDate?: string;
  }
) {
  await ensureScheduleSchema(db);
  await ensureTenantSchema(db, true);
  const businessId = options?.businessId ?? '';

  const publishedClause = options?.publishedOnly ? `AND status = 'published'` : '';
  let week = await db
    .prepare(
      `
      SELECT id, week_start, status, published_at, updated_at,
        draft_initialized, draft_version, published_version,
        has_unpublished_changes, draft_updated_at
      FROM schedule_weeks
      WHERE week_start = ? AND business_id = ?
      ${publishedClause}
      LIMIT 1
      `
    )
    .bind(weekStart, businessId)
    .first<{
      id: string;
      week_start: string;
      status: 'draft' | 'published';
      published_at: number | null;
      updated_at: number;
      draft_initialized: number;
      draft_version: number;
      published_version: number;
      has_unpublished_changes: number;
      draft_updated_at: number | null;
    }>();

  if (!week && !options?.publishedOnly && options?.ensureWeek) {
    const created = await getOrCreateScheduleWeek(db, weekStart, options.userId ?? null, businessId);
    week = {
      id: created.id,
      week_start: created.weekStart,
      status: created.status,
      published_at: created.publishedAt,
      updated_at: created.updatedAt,
      draft_initialized: 0,
      draft_version: created.draftVersion,
      published_version: created.publishedVersion,
      has_unpublished_changes: created.hasUnpublishedChanges ? 1 : 0,
      draft_updated_at: created.draftUpdatedAt
    };
  }

  if (!week) {
    return {
      week: null,
      shifts: [] as ScheduleShift[],
      days: buildWeekDays(weekStart, []),
      rosterUserIds: [] as string[]
    };
  }

  const useDraft = !options?.publishedOnly && week.draft_initialized === 1;
  const shiftTable = useDraft ? 'schedule_draft_shifts' : 'schedule_shifts';
  const teamTable = useDraft ? 'schedule_draft_week_team' : 'schedule_week_team';
  // The employee read filter is separate from userId, the actor creating a manager's week.
  const shiftUserId = options?.shiftUserId;
  const personalSchedule = shiftUserId !== undefined;
  const shiftFilters: string[] = [];
  const shiftFilterBindings: string[] = [];
  if (shiftUserId !== undefined) {
    shiftFilters.push('AND s.user_id = ?');
    shiftFilterBindings.push(shiftUserId);
  }
  if (options?.shiftDate !== undefined) {
    shiftFilters.push('AND s.shift_date = ?');
    shiftFilterBindings.push(options.shiftDate);
  }
  const rows = await db
    .prepare(
      `
      SELECT
        s.id,
        s.week_id,
        s.shift_date,
        s.user_id,
        u.display_name AS user_name,
        u.email AS user_email,
        s.department,
        s.role,
        s.detail,
        s.start_time,
        s.end_label,
        COALESCE(s.break_minutes, 0) AS break_minutes,
        s.notes,
        s.sort_order
      FROM ${shiftTable} s
      JOIN business_users member
        ON member.business_id = s.business_id
       AND member.user_id = s.user_id
      JOIN users u ON u.id = member.user_id
      WHERE s.week_id = ? AND s.business_id = ?
        AND s.shift_date >= ? AND s.shift_date <= ?
        ${shiftFilters.join('\n')}
      ORDER BY s.shift_date ASC, s.start_time ASC, s.sort_order ASC, COALESCE(u.display_name, u.email) ASC
      `
    )
    .bind(week.id, businessId, week.week_start, addDays(week.week_start, 6), ...shiftFilterBindings)
    .all<{
      id: string;
      week_id: string;
      shift_date: string;
      user_id: string;
      user_name: string | null;
      user_email: string;
      department: string;
      role: string;
      detail: string | null;
      start_time: string;
      end_label: string | null;
      break_minutes: number | null;
      notes: string | null;
      sort_order: number | null;
    }>();

  const shifts = (rows.results ?? []).map((row) => ({
    id: row.id,
    weekId: row.week_id,
    shiftDate: row.shift_date,
    userId: row.user_id,
    userName: row.user_name,
    userEmail: row.user_email,
    department: row.department,
    role: row.role,
    detail: row.detail ?? '',
    startTime: row.start_time,
    endLabel: row.end_label ?? '',
    breakMinutes: row.break_minutes ?? 0,
    notes: row.notes ?? '',
    sortOrder: row.sort_order ?? 0
  })) satisfies ScheduleShift[];

  const teamRows = personalSchedule ? { results: [] } : await db
    .prepare(
      `
      SELECT user_id
      FROM ${teamTable}
      WHERE week_id = ? AND business_id = ?
      ORDER BY sort_order ASC, user_id ASC
      `
    )
    .bind(week.id, businessId)
    .all<{ user_id: string }>();

  const rosterUserIds = (teamRows.results ?? []).map((row) => String(row.user_id ?? '').trim()).filter(Boolean);
  const shiftUserIds = Array.from(new Set(shifts.map((shift) => shift.userId).filter(Boolean)));
  const mergedRosterUserIds = Array.from(new Set([...rosterUserIds, ...shiftUserIds]));

  return {
    week: {
      id: week.id,
      weekStart: week.week_start,
      status: week.status,
      publishedAt: week.published_at,
      updatedAt: week.updated_at,
      draftVersion: week.draft_version ?? 0,
      publishedVersion: week.published_version ?? 0,
      hasUnpublishedChanges: (week.has_unpublished_changes ?? 0) === 1,
      draftUpdatedAt: week.draft_updated_at ?? null
    } satisfies ScheduleWeek,
    shifts,
    days: buildWeekDays(week.week_start, shifts),
    rosterUserIds: mergedRosterUserIds
  };
}

async function loadScheduleWeekIdentity(db: DB, weekStart: string, businessId?: string | null) {
  return db
    .prepare(
      `
      SELECT id, status
      FROM schedule_weeks
      WHERE week_start = ? AND business_id = ?
      LIMIT 1
      `
    )
    .bind(weekStart, businessId ?? '')
    .first<{ id: string; status: 'draft' | 'published' }>();
}

export async function loadMyWeekSchedule(
  db: DB,
  weekStart: string,
  userId: string,
  businessId?: string | null,
  options: { publishedOnly?: boolean; shiftDate?: string } = {}
) {
  const result = await loadScheduleWeek(db, weekStart, {
    publishedOnly: options.publishedOnly ?? true,
    businessId,
    shiftUserId: userId,
    shiftDate: options.shiftDate
  });
  return {
    week: result.week,
    shifts: result.shifts.filter((shift) => shift.userId === userId),
    days: buildWeekDays(weekStart, result.shifts.filter((shift) => shift.userId === userId))
  };
}

export async function loadTodayShifts(
  db: DB,
  userId: string,
  date: string | undefined = undefined,
  businessId?: string | null,
  options: { publishedOnly?: boolean; timeZone?: string } = {}
) {
  await ensureScheduleSchema(db);
  date ??= getBusinessDate(options.timeZone);
  const weekStart = getWeekStart(new Date(`${date}T00:00:00`));
  const schedule = await loadMyWeekSchedule(db, weekStart, userId, businessId, {
    publishedOnly: options.publishedOnly ?? true,
    shiftDate: date
  });
  return schedule.shifts
    .filter((shift) => shift.shiftDate === date)
    .sort((a, b) => a.startTime.localeCompare(b.startTime));
}

export async function loadScheduleShiftOffersForWeek(db: DB, weekStart: string, businessId?: string | null) {
  await ensureScheduleSchema(db);
  const week = await loadScheduleWeekIdentity(db, weekStart, businessId);
  if (!week) return [];

  const rows = await db
    .prepare(
      `
      SELECT
        o.id,
        o.shift_id,
        o.offered_by_user_id,
        o.target_user_id,
        o.requested_by_user_id,
        o.manager_note,
        o.created_at,
        o.updated_at,
        s.week_id,
        s.shift_date,
        s.user_id,
        s.department,
        s.role,
        s.detail,
        s.start_time,
        s.end_label,
        COALESCE(s.break_minutes, 0) AS break_minutes,
        s.notes,
        u.display_name AS user_name,
        u.email AS user_email,
        offered.display_name AS offered_by_user_name,
        offered.email AS offered_by_user_email,
        targeted.display_name AS target_user_name,
        targeted.email AS target_user_email,
        requested.display_name AS requested_by_user_name,
        requested.email AS requested_by_user_email
      FROM schedule_shift_offers o
      JOIN schedule_shifts s ON s.id = o.shift_id AND s.business_id = o.business_id
      JOIN business_users scheduled_member
        ON scheduled_member.business_id = o.business_id
       AND scheduled_member.user_id = s.user_id
      JOIN users u ON u.id = scheduled_member.user_id
      JOIN business_users offering_member
        ON offering_member.business_id = o.business_id
       AND offering_member.user_id = o.offered_by_user_id
      JOIN users offered ON offered.id = offering_member.user_id
      LEFT JOIN business_users targeted_member
        ON targeted_member.business_id = o.business_id
       AND targeted_member.user_id = o.target_user_id
      LEFT JOIN users targeted ON targeted.id = targeted_member.user_id
      LEFT JOIN business_users requesting_member
        ON requesting_member.business_id = o.business_id
       AND requesting_member.user_id = o.requested_by_user_id
      LEFT JOIN users requested ON requested.id = requesting_member.user_id
      WHERE s.week_id = ? AND o.business_id = ?
      ORDER BY s.shift_date ASC, s.start_time ASC, COALESCE(u.display_name, u.email) ASC
      `
    )
    .bind(week.id, businessId ?? '')
    .all<{
      id: string;
      shift_id: string;
      offered_by_user_id: string;
      target_user_id: string | null;
      requested_by_user_id: string | null;
      manager_note: string | null;
      created_at: number;
      updated_at: number;
      week_id: string;
      shift_date: string;
      user_id: string;
      department: string;
      role: string;
      detail: string | null;
      start_time: string;
      end_label: string | null;
      break_minutes: number | null;
      notes: string | null;
      user_name: string | null;
      user_email: string;
      offered_by_user_name: string | null;
      offered_by_user_email: string;
      target_user_name: string | null;
      target_user_email: string | null;
      requested_by_user_name: string | null;
      requested_by_user_email: string | null;
    }>();

  return (rows.results ?? []).map((row) => ({
    id: row.id,
    shiftId: row.shift_id,
    weekId: row.week_id,
    shiftDate: row.shift_date,
    userId: row.user_id,
    userName: row.user_name,
    userEmail: row.user_email,
    department: row.department,
    role: row.role,
    detail: row.detail ?? '',
    startTime: row.start_time,
    endLabel: row.end_label ?? '',
    breakMinutes: row.break_minutes ?? 0,
    notes: row.notes ?? '',
    offeredByUserId: row.offered_by_user_id,
    offeredByUserName: row.offered_by_user_name,
    offeredByUserEmail: row.offered_by_user_email,
    targetUserId: row.target_user_id,
    targetUserName: row.target_user_name,
    targetUserEmail: row.target_user_email,
    requestedByUserId: row.requested_by_user_id,
    requestedByUserName: row.requested_by_user_name,
    requestedByUserEmail: row.requested_by_user_email,
    managerNote: row.manager_note ?? '',
    createdAt: row.created_at,
    updatedAt: row.updated_at
  })) satisfies ScheduleShiftOffer[];
}

export async function loadScheduleOpenShiftsForWeek(
  db: DB,
  weekStart: string,
  businessId?: string | null,
  options: { draft?: boolean } = {}
) {
  await ensureScheduleSchema(db);
  const week = await loadScheduleWeekIdentity(db, weekStart, businessId);
  if (!week) return [] as ScheduleOpenShift[];
  if (!options.draft && week.status !== 'published') return [] as ScheduleOpenShift[];
  const source = options.draft ? 'schedule_draft_open_shifts' : 'schedule_open_shifts';

  const rows = await db
    .prepare(
      `
      SELECT
        id,
        week_id,
        shift_date,
        department,
        role,
        detail,
        start_time,
        end_label,
        break_minutes,
        notes,
        sort_order
      FROM ${source}
      WHERE week_id = ? AND business_id = ?
      ORDER BY shift_date ASC, start_time ASC, sort_order ASC
      `
    )
    .bind(week.id, businessId ?? '')
    .all<{
      id: string;
      week_id: string;
      shift_date: string;
      department: string;
      role: string;
      detail: string | null;
      start_time: string;
      end_label: string | null;
      break_minutes: number | null;
      notes: string | null;
      sort_order: number | null;
    }>();

  return (rows.results ?? []).map((row) => ({
    id: row.id,
    weekId: row.week_id,
    shiftDate: row.shift_date,
    department: row.department,
    role: row.role,
    detail: row.detail ?? '',
    startTime: row.start_time,
    endLabel: row.end_label ?? '',
    breakMinutes: row.break_minutes ?? 0,
    notes: row.notes ?? '',
    sortOrder: row.sort_order ?? 0
  })) satisfies ScheduleOpenShift[];
}

export async function loadScheduleOpenShiftRequestsForWeek(db: DB, weekStart: string, businessId?: string | null) {
  await ensureScheduleSchema(db);
  const week = await loadScheduleWeekIdentity(db, weekStart, businessId);
  if (!week) return [] as ScheduleOpenShiftRequest[];

  const rows = await db
    .prepare(
      `
      SELECT
        r.id AS request_id,
        r.requested_by_user_id,
        r.status,
        r.manager_note,
        r.created_at,
        r.updated_at,
        u.display_name AS requested_by_user_name,
        u.email AS requested_by_user_email,
        o.id,
        o.week_id,
        o.shift_date,
        o.department,
        o.role,
        o.detail,
        o.start_time,
        o.end_label,
        o.break_minutes,
        o.notes,
        o.sort_order
      FROM schedule_open_shift_requests r
      JOIN schedule_open_shifts o ON o.id = r.open_shift_id AND o.business_id = r.business_id
      JOIN business_users member
        ON member.business_id = r.business_id
       AND member.user_id = r.requested_by_user_id
      JOIN users u ON u.id = member.user_id
      WHERE o.week_id = ?
        AND r.business_id = ?
        AND o.business_id = ?
      ORDER BY
        CASE r.status WHEN 'pending' THEN 0 WHEN 'approved' THEN 1 ELSE 2 END,
        o.shift_date ASC,
        o.start_time ASC,
        COALESCE(u.display_name, u.email) ASC
      `
    )
    .bind(week.id, businessId ?? '', businessId ?? '')
    .all<{
      request_id: string;
      requested_by_user_id: string;
      status: 'pending' | 'approved' | 'declined';
      manager_note: string | null;
      created_at: number;
      updated_at: number;
      requested_by_user_name: string | null;
      requested_by_user_email: string;
      id: string;
      week_id: string;
      shift_date: string;
      department: string;
      role: string;
      detail: string | null;
      start_time: string;
      end_label: string | null;
      break_minutes: number | null;
      notes: string | null;
      sort_order: number | null;
    }>();

  return (rows.results ?? []).map((row) => ({
    requestId: row.request_id,
    requestedByUserId: row.requested_by_user_id,
    requestedByUserName: row.requested_by_user_name,
    requestedByUserEmail: row.requested_by_user_email,
    status: row.status,
    managerNote: row.manager_note ?? '',
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    id: row.id,
    weekId: row.week_id,
    shiftDate: row.shift_date,
    department: row.department,
    role: row.role,
    detail: row.detail ?? '',
    startTime: row.start_time,
    endLabel: row.end_label ?? '',
    breakMinutes: row.break_minutes ?? 0,
    notes: row.notes ?? '',
    sortOrder: row.sort_order ?? 0
  })) satisfies ScheduleOpenShiftRequest[];
}

export async function loadScheduleTemplates(db: DB, businessId?: string | null) {
  await ensureScheduleSchema(db);
  const rows = await db
    .prepare(
      `
      SELECT
        t.id,
        t.name,
        t.department,
        t.labor_target_percent,
        t.projected_sales,
        t.average_hourly_rate,
        t.updated_at,
        COUNT(s.id) AS shift_count
      FROM schedule_templates t
      LEFT JOIN schedule_template_shifts s ON s.template_id = t.id AND s.business_id = t.business_id
      WHERE t.business_id = ?
      GROUP BY t.id
      ORDER BY t.updated_at DESC, t.name ASC
      `
    )
    .bind(businessId ?? '')
    .all<{
      id: string;
      name: string;
      department: string | null;
      labor_target_percent: number | null;
      projected_sales: number | null;
      average_hourly_rate: number | null;
      updated_at: number;
      shift_count: number;
    }>();

  return (rows.results ?? []).map((row) => ({
    id: row.id,
    name: row.name,
    department: row.department ?? '',
    laborTargetPercent: row.labor_target_percent ?? 0,
    projectedSales: row.projected_sales ?? 0,
    averageHourlyRate: row.average_hourly_rate ?? 0,
    shiftCount: row.shift_count ?? 0,
    updatedAt: row.updated_at
  })) satisfies ScheduleTemplate[];
}

export async function loadScheduleLaborTargets(db: DB, weekStart: string, businessId?: string | null) {
  await ensureScheduleSchema(db);
  const weekEnd = addDays(weekStart, 6);
  const rows = await db
    .prepare(
      `
      SELECT day_date, week_start, projected_sales, target_labor_percent, average_hourly_rate
      FROM schedule_labor_targets
      WHERE business_id = ?
        AND day_date BETWEEN ? AND ?
      ORDER BY day_date ASC
      `
    )
    .bind(businessId ?? '', weekStart, weekEnd)
    .all<{
      day_date: string;
      week_start: string;
      projected_sales: number | null;
      target_labor_percent: number | null;
      average_hourly_rate: number | null;
    }>();

  const byDate = new Map((rows.results ?? []).map((row) => [row.day_date, row]));
  return Array.from({ length: 7 }, (_, index) => {
    const dayDate = addDays(weekStart, index);
    const row = byDate.get(dayDate);
    return {
      dayDate,
      weekStart,
      projectedSales: row?.projected_sales ?? 0,
      targetLaborPercent: row?.target_labor_percent ?? 0,
      averageHourlyRate: row?.average_hourly_rate ?? 0
    };
  }) satisfies ScheduleLaborTarget[];
}

export async function loadScheduleAssignableUsers(db: DB, businessId?: string | null) {
  await ensureScheduleSchema(db);
  await ensureBusinessSchema(db);
  const rows = await db
    .prepare(
      `
      SELECT u.id, u.display_name, u.email, bu.role
      FROM business_users bu
      JOIN users u ON u.id = bu.user_id
      WHERE bu.business_id = ?
        AND COALESCE(u.is_active, 1) = 1
        AND COALESCE(bu.is_active, 1) = 1
      ORDER BY COALESCE(display_name, email) ASC
      `
    )
    .bind(businessId ?? '')
    .all<{ id: string; display_name: string | null; email: string; role: string | null }>();

  const userIds = (rows.results ?? []).map((row) => row.id);
  const [approvalsByUser, departments] = await Promise.all([
    loadScheduleDepartmentApprovalsByUser(db, userIds, businessId),
    loadScheduleDepartments(db, businessId)
  ]);

  return (rows.results ?? []).map((row) => {
    const approvedDepartments = approvalsByUser.get(row.id) ?? [];
    const role = normalizeBusinessRole(row.role);
    return {
      id: row.id,
      displayName: row.display_name,
      email: row.email,
      approvedDepartments:
        approvedDepartments.length > 0 || (role !== 'owner' && role !== 'manager')
          ? approvedDepartments
          : departments
    };
  });
}

export async function loadUserScheduleAvailability(db: DB, userId: string, businessId?: string | null) {
  const availability = await loadScheduleAvailabilityByUser(db, [userId], businessId);
  const rows = availability.get(userId) ?? [];
  return Array.from({ length: 7 }, (_, weekday) => {
    const existing = rows.find((entry) => entry.weekday === weekday);
    return (
      existing ?? {
        weekday,
        isAvailable: false,
        startTime: '09:00',
        endTime: '17:00'
      }
    );
  });
}

export async function loadUserScheduleTimeOffRequests(db: DB, userId: string, businessId?: string | null) {
  await ensureScheduleSchema(db);
  await ensureTenantSchema(db, true);

  const rows = await db
    .prepare(
      `
      SELECT
        r.id,
        r.user_id,
        u.display_name AS user_name,
        u.email AS user_email,
        r.start_date,
        r.end_date,
        r.note,
        r.status,
        r.manager_note,
        r.created_at,
        r.updated_at,
        r.resolved_at,
        r.resolved_by_user_id
      FROM user_schedule_time_off_requests r
      JOIN business_users member
        ON member.business_id = r.business_id
       AND member.user_id = r.user_id
      JOIN users u ON u.id = member.user_id
      WHERE r.user_id = ?
        AND r.business_id = ?
      ORDER BY
        CASE r.status WHEN 'pending' THEN 0 WHEN 'approved' THEN 1 ELSE 2 END,
        r.start_date ASC,
        r.created_at DESC
      `
    )
    .bind(userId, businessId ?? '')
    .all<{
      id: string;
      user_id: string;
      user_name: string | null;
      user_email: string;
      start_date: string;
      end_date: string;
      note: string | null;
      status: 'pending' | 'approved' | 'declined';
      manager_note: string | null;
      created_at: number;
      updated_at: number;
      resolved_at: number | null;
      resolved_by_user_id: string | null;
    }>();

  return (rows.results ?? []).map((row) => ({
    id: row.id,
    userId: row.user_id,
    userName: row.user_name,
    userEmail: row.user_email,
    startDate: row.start_date,
    endDate: row.end_date,
    note: row.note ?? '',
    status: row.status,
    managerNote: row.manager_note ?? '',
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    resolvedAt: row.resolved_at,
    resolvedByUserId: row.resolved_by_user_id
  })) satisfies ScheduleTimeOffRequest[];
}

export async function loadScheduleTimeOffRequestsForRange(
  db: DB,
  startDate: string,
  endDate: string,
  businessId?: string | null
) {
  await ensureScheduleSchema(db);
  await ensureTenantSchema(db, true);

  const rows = await db
    .prepare(
      `
      SELECT
        r.id,
        r.user_id,
        u.display_name AS user_name,
        u.email AS user_email,
        r.start_date,
        r.end_date,
        r.note,
        r.status,
        r.manager_note,
        r.created_at,
        r.updated_at,
        r.resolved_at,
        r.resolved_by_user_id
      FROM user_schedule_time_off_requests r
      JOIN business_users member
        ON member.business_id = r.business_id
       AND member.user_id = r.user_id
      JOIN users u ON u.id = member.user_id
      WHERE r.start_date <= ?
        AND r.end_date >= ?
        AND r.business_id = ?
      ORDER BY
        CASE r.status WHEN 'pending' THEN 0 WHEN 'approved' THEN 1 ELSE 2 END,
        r.start_date ASC,
        COALESCE(u.display_name, u.email) ASC
      `
    )
    .bind(endDate, startDate, businessId ?? '')
    .all<{
      id: string;
      user_id: string;
      user_name: string | null;
      user_email: string;
      start_date: string;
      end_date: string;
      note: string | null;
      status: 'pending' | 'approved' | 'declined';
      manager_note: string | null;
      created_at: number;
      updated_at: number;
      resolved_at: number | null;
      resolved_by_user_id: string | null;
    }>();

  return (rows.results ?? []).map((row) => ({
    id: row.id,
    userId: row.user_id,
    userName: row.user_name,
    userEmail: row.user_email,
    startDate: row.start_date,
    endDate: row.end_date,
    note: row.note ?? '',
    status: row.status,
    managerNote: row.manager_note ?? '',
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    resolvedAt: row.resolved_at,
    resolvedByUserId: row.resolved_by_user_id
  })) satisfies ScheduleTimeOffRequest[];
}

export async function loadPendingScheduleTimeOffRequests(
  db: DB,
  businessId: string,
  userIds?: string[]
) {
  await ensureScheduleSchema(db);
  await ensureTenantSchema(db, true);

  const requestedUserIds = userIds ? Array.from(new Set(userIds.filter(Boolean))) : null;
  if (requestedUserIds && requestedUserIds.length === 0) return [];
  const rows = await db
    .prepare(
      `
      SELECT
        r.id,
        r.user_id,
        u.display_name AS user_name,
        u.email AS user_email,
        r.start_date,
        r.end_date,
        r.note,
        r.status,
        r.manager_note,
        r.created_at,
        r.updated_at,
        r.resolved_at,
        r.resolved_by_user_id
      FROM user_schedule_time_off_requests r
      JOIN business_users member
        ON member.business_id = r.business_id
       AND member.user_id = r.user_id
      JOIN users u ON u.id = member.user_id
      WHERE r.business_id = ?
        AND r.status = 'pending'
        ${requestedUserIds ? `AND r.user_id IN (SELECT value FROM json_each(?))` : ''}
      ORDER BY r.start_date ASC, r.created_at ASC
      LIMIT 100
      `
    )
    .bind(businessId, ...(requestedUserIds ? [JSON.stringify(requestedUserIds)] : []))
    .all<{
      id: string;
      user_id: string;
      user_name: string | null;
      user_email: string;
      start_date: string;
      end_date: string;
      note: string | null;
      status: 'pending' | 'approved' | 'declined';
      manager_note: string | null;
      created_at: number;
      updated_at: number;
      resolved_at: number | null;
      resolved_by_user_id: string | null;
    }>();

  return (rows.results ?? []).map((row) => ({
    id: row.id,
    userId: row.user_id,
    userName: row.user_name,
    userEmail: row.user_email,
    startDate: row.start_date,
    endDate: row.end_date,
    note: row.note ?? '',
    status: row.status,
    managerNote: row.manager_note ?? '',
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    resolvedAt: row.resolved_at,
    resolvedByUserId: row.resolved_by_user_id
  })) satisfies ScheduleTimeOffRequest[];
}

async function loadOwnedShift(db: DB, shiftId: string, businessId?: string | null) {
  return db
    .prepare(
      `
      SELECT
        s.id,
        s.week_id,
        s.shift_date,
        s.user_id,
        s.department,
        s.role,
        s.start_time,
        w.week_start
      FROM schedule_shifts s
      JOIN schedule_weeks w ON w.id = s.week_id AND w.business_id = s.business_id
      WHERE s.id = ? AND s.business_id = ?
        AND w.business_id = ?
        AND w.status = 'published'
      LIMIT 1
      `
    )
    .bind(shiftId, businessId ?? '', businessId ?? '')
    .first<{
      id: string;
      week_id: string;
      shift_date: string;
      user_id: string;
      department: string;
      role: string;
      start_time: string;
      week_start: string;
    }>();
}

function dedupeShiftInsertRows(rows: ShiftInsertRow[]) {
  const uniqueRows = new Map<string, ShiftInsertRow>();

  for (const row of rows) {
    const key = JSON.stringify([
      row.shiftDate,
      row.userId,
      row.department,
      row.role,
      row.detail,
      row.startTime,
      row.endLabel,
      row.breakMinutes,
      row.notes
    ]);
    if (!uniqueRows.has(key)) uniqueRows.set(key, row);
  }

  return Array.from(uniqueRows.values()).map((row, sortOrder) => ({ ...row, sortOrder }));
}

function prepareScheduleDraftScopeDelete(
  db: DB,
  table: 'schedule_draft_shifts' | 'schedule_draft_open_shifts',
  weekId: string,
  businessId: string,
  allowedDepartments: ScheduleDepartment[],
  hasAllAccess: boolean,
  writeToken: string
) {
  if (hasAllAccess) {
    return db
      .prepare(
        `DELETE FROM ${table}
         WHERE week_id = ? AND business_id = ?
           AND EXISTS (
             SELECT 1 FROM schedule_weeks
             WHERE id = ? AND business_id = ? AND draft_write_token = ?
           )`
      )
      .bind(weekId, businessId, weekId, businessId, writeToken);
  }
  if (allowedDepartments.length === 0) {
    return db.prepare(`DELETE FROM ${table} WHERE 1 = 0`);
  }
  return db
    .prepare(
      `DELETE FROM ${table}
       WHERE week_id = ? AND business_id = ? AND department IN (SELECT value FROM json_each(?))
         AND EXISTS (
           SELECT 1 FROM schedule_weeks
           WHERE id = ? AND business_id = ? AND draft_write_token = ?
         )`
    )
    .bind(weekId, businessId, JSON.stringify(allowedDepartments), weekId, businessId, writeToken);
}

async function replaceScheduleDraftWeekDataAtomic(
  db: DB,
  options: {
    weekId: string;
    businessId: string;
    rows: ShiftInsertRow[];
    rosterUserIds: string[];
    allowedDepartments: ScheduleDepartment[];
    hasAllAccess: boolean;
    updatedBy: string | null | undefined;
    now: number;
    expectedDraftVersion: number;
    context: ScheduleWriteContext;
  }
) {
  const rows = dedupeShiftInsertRows(options.rows);
  const rosterUserIds = Array.from(new Set(options.rosterUserIds));
  const writeToken = crypto.randomUUID();
  const guard = scheduleWriteGuard(options.context);

  const results = await db.batch([
    db
      .prepare(
        `
        UPDATE schedule_weeks
        SET draft_write_token = ?
        WHERE id = ? AND business_id = ?
          AND draft_version = ?
          AND draft_write_token IS NULL
          AND ${guard.sql}
        `
      )
      .bind(writeToken, options.weekId, options.businessId, options.expectedDraftVersion, ...guard.values),
    db
      .prepare(
        `
        INSERT OR IGNORE INTO schedule_draft_shifts (
          id, week_id, shift_date, user_id, department, role, detail,
          start_time, end_label, break_minutes, notes, sort_order,
          created_at, updated_at, business_id
        )
        SELECT
          id, week_id, shift_date, user_id, department, role, detail,
          start_time, end_label, COALESCE(break_minutes, 0), notes, sort_order,
          created_at, updated_at, business_id
        FROM schedule_shifts
        WHERE week_id = ? AND business_id = ?
          AND EXISTS (
            SELECT 1 FROM schedule_weeks
            WHERE id = ? AND business_id = ? AND draft_initialized = 0 AND draft_write_token = ?
          )
        `
      )
      .bind(options.weekId, options.businessId, options.weekId, options.businessId, writeToken),
    db
      .prepare(
        `
        INSERT OR IGNORE INTO schedule_draft_open_shifts (
          id, week_id, shift_date, department, role, detail, start_time,
          end_label, break_minutes, notes, sort_order, created_at, updated_at, business_id
        )
        SELECT
          id, week_id, shift_date, department, role, detail, start_time,
          end_label, COALESCE(break_minutes, 0), notes, sort_order, created_at, updated_at, business_id
        FROM schedule_open_shifts
        WHERE week_id = ? AND business_id = ?
          AND EXISTS (
            SELECT 1 FROM schedule_weeks
            WHERE id = ? AND business_id = ? AND draft_initialized = 0 AND draft_write_token = ?
          )
        `
      )
      .bind(options.weekId, options.businessId, options.weekId, options.businessId, writeToken),
    db
      .prepare(
        `
        INSERT OR IGNORE INTO schedule_draft_week_team (
          week_id, user_id, sort_order, created_at, updated_at, business_id
        )
        SELECT week_id, user_id, sort_order, created_at, updated_at, business_id
        FROM schedule_week_team
        WHERE week_id = ? AND business_id = ?
          AND EXISTS (
            SELECT 1 FROM schedule_weeks
            WHERE id = ? AND business_id = ? AND draft_initialized = 0 AND draft_write_token = ?
          )
        `
      )
      .bind(options.weekId, options.businessId, options.weekId, options.businessId, writeToken),
    prepareScheduleDraftScopeDelete(
      db,
      'schedule_draft_shifts',
      options.weekId,
      options.businessId,
      options.allowedDepartments,
      options.hasAllAccess,
      writeToken
    ),
    db
      .prepare(
        `
        INSERT INTO schedule_draft_shifts (
          id, week_id, shift_date, user_id, department, role, detail,
          start_time, end_label, break_minutes, notes, sort_order, created_at, updated_at, business_id
        )
        SELECT
          json_extract(item.value, '$.id'),
          ?,
          json_extract(item.value, '$.shiftDate'),
          json_extract(item.value, '$.userId'),
          json_extract(item.value, '$.department'),
          json_extract(item.value, '$.role'),
          json_extract(item.value, '$.detail'),
          json_extract(item.value, '$.startTime'),
          json_extract(item.value, '$.endLabel'),
          CAST(json_extract(item.value, '$.breakMinutes') AS INTEGER),
          json_extract(item.value, '$.notes'),
          CAST(json_extract(item.value, '$.sortOrder') AS INTEGER),
          ?,
          ?,
          ?
        FROM json_each(?) AS item
        WHERE EXISTS (
          SELECT 1 FROM schedule_weeks
          WHERE id = ? AND business_id = ? AND draft_write_token = ?
        )
        `
      )
      .bind(
        options.weekId,
        options.now,
        options.now,
        options.businessId,
        JSON.stringify(rows),
        options.weekId,
        options.businessId,
        writeToken
      ),
    db
      .prepare(
        `DELETE FROM schedule_draft_week_team
         WHERE week_id = ? AND business_id = ?
           AND EXISTS (
             SELECT 1 FROM schedule_weeks
             WHERE id = ? AND business_id = ? AND draft_write_token = ?
           )`
      )
      .bind(options.weekId, options.businessId, options.weekId, options.businessId, writeToken),
    db
      .prepare(
        `
        INSERT INTO schedule_draft_week_team (week_id, user_id, sort_order, created_at, updated_at, business_id)
        SELECT ?, CAST(item.value AS TEXT), CAST(item.key AS INTEGER), ?, ?, ?
        FROM json_each(?) AS item
        WHERE EXISTS (
          SELECT 1 FROM schedule_weeks
          WHERE id = ? AND business_id = ? AND draft_write_token = ?
        )
        `
      )
      .bind(
        options.weekId,
        options.now,
        options.now,
        options.businessId,
        JSON.stringify(rosterUserIds),
        options.weekId,
        options.businessId,
        writeToken
      ),
    db
      .prepare(
        `
        UPDATE schedule_weeks
        SET draft_initialized = 1,
          draft_version = draft_version + 1,
          has_unpublished_changes = 1,
          draft_updated_at = ?,
          draft_updated_by = ?,
          updated_at = ?,
          updated_by = ?,
          draft_write_token = NULL
        WHERE id = ? AND business_id = ? AND draft_write_token = ?
        `
      )
      .bind(
        options.now,
        options.updatedBy ?? null,
        options.now,
        options.updatedBy ?? null,
        options.weekId,
        options.businessId,
        writeToken
      )
  ]);

  const claimed = Number(results[0]?.meta?.changes ?? 0) === 1;
  return claimed ? { rowCount: rows.length, draftVersion: options.expectedDraftVersion + 1 } : null;
}

function toShiftInsertRows(rows: ScheduleDraftRow[]): ShiftInsertRow[] {
  return rows.map((row, index) => ({
    id: row.id,
    shiftDate: row.shiftDate,
    userId: row.userId,
    department: row.department,
    role: row.role,
    detail: row.detail ?? '',
    startTime: row.startTime,
    endLabel: row.endLabel ?? '',
    breakMinutes: row.breakMinutes ?? 0,
    notes: row.notes ?? '',
    sortOrder: index
  }));
}

function toCopiedShiftInsertRows(
  sourceShifts: ScheduleShift[],
  previousWeekStart: string,
  weekStart: string
): ShiftInsertRow[] {
  return sourceShifts.map((shift) => {
    const dayOffset = Math.round(
      (new Date(`${shift.shiftDate}T00:00:00`).getTime() - new Date(`${previousWeekStart}T00:00:00`).getTime()) /
        86400000
    );
    return {
      id: crypto.randomUUID(),
      shiftDate: addDays(weekStart, dayOffset),
      userId: shift.userId,
      department: shift.department,
      role: shift.role,
      detail: shift.detail,
      startTime: shift.startTime,
      endLabel: shift.endLabel,
      breakMinutes: shift.breakMinutes,
      notes: shift.notes,
      sortOrder: shift.sortOrder
    };
  });
}

function parseTimeToMinutes(value: string): number | null {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value.trim());
  if (!match) return null;
  return Number(match[1]) * 60 + Number(match[2]);
}

function isTimeLabel(value: string) {
  return parseTimeToMinutes(value) !== null;
}

function isDateInWeek(date: string, weekStart: string) {
  return isCalendarDate(date) && isCalendarDate(weekStart) && date >= weekStart && date <= addDays(weekStart, 6);
}

function normalizeScheduleShiftId(value: unknown) {
  const id = String(value ?? '').trim();
  return /^[A-Za-z0-9:_-]{1,128}$/.test(id) ? id : crypto.randomUUID();
}

function parseScheduleDraftVersion(form: FormData) {
  const raw = String(form.get('draft_version') ?? '').trim();
  if (!/^\d+$/.test(raw)) return null;
  const version = Number(raw);
  return Number.isSafeInteger(version) ? version : null;
}

function summarizePublishIssues(prefix: string, issues: string[]) {
  if (issues.length === 0) return '';
  if (issues.length === 1) return `${prefix}${issues[0]}`;
  return `${prefix}${issues[0]} (+${issues.length - 1} more)`;
}

type ScheduleShiftSource = 'schedule_shifts' | 'schedule_draft_shifts';
type ScheduleOpenShiftSource = 'schedule_open_shifts' | 'schedule_draft_open_shifts';

async function loadPublishShifts(
  db: DB,
  weekId: string,
  businessId?: string | null,
  source: ScheduleShiftSource = 'schedule_shifts',
  departmentScope: string | null = null
) {
  return db
    .prepare(
      `
      SELECT
        s.id,
        s.shift_date,
        s.user_id,
        s.department,
        s.role,
        s.start_time,
        s.end_label,
        COALESCE(s.break_minutes, 0) AS break_minutes,
        u.display_name AS user_name,
        u.email AS user_email
      FROM ${source} s
      JOIN business_users member
        ON member.business_id = s.business_id
       AND member.user_id = s.user_id
      JOIN users u ON u.id = member.user_id
      WHERE s.week_id = ? AND s.business_id = ?
        AND (? IS NULL OR s.department IN (SELECT value FROM json_each(?)))
      ORDER BY s.shift_date ASC, s.user_id ASC, s.start_time ASC, s.sort_order ASC
      `
    )
    .bind(weekId, businessId ?? '', departmentScope, departmentScope)
    .all<PublishShiftRow>();
}

async function validatePublishWeek(
  db: DB,
  weekId: string,
  weekStart: string,
  businessId?: string | null,
  shiftSource: ScheduleShiftSource = 'schedule_shifts',
  openShiftSource: ScheduleOpenShiftSource = 'schedule_open_shifts',
  departmentScope: string | null = null
) {
  const [rowsResult, departments, roleOptionsByDepartment] = await Promise.all([
    loadPublishShifts(db, weekId, businessId, shiftSource, departmentScope),
    loadScheduleDepartments(db, businessId),
    loadScheduleRoleOptionsByDepartment(db, businessId)
  ]);

  const shifts = rowsResult.results ?? [];
  const errors: string[] = [];
  const warnings: string[] = [];

  const publishedContext = await db.prepare(`
    SELECT s.id, s.shift_date, s.user_id, s.department, s.role, s.start_time, s.end_label,
      COALESCE(s.break_minutes, 0) AS break_minutes, u.display_name AS user_name, u.email AS user_email
    FROM schedule_shifts s
    JOIN schedule_weeks w ON w.id = s.week_id AND w.business_id = s.business_id AND w.status = 'published'
    JOIN users u ON u.id = s.user_id
    WHERE s.business_id = ? AND s.shift_date BETWEEN ? AND ?
      AND (? = '[]' OR s.user_id IN (SELECT value FROM json_each(?)))
      AND (s.week_id <> ? OR (? IS NOT NULL AND s.department NOT IN (SELECT value FROM json_each(?))))
  `).bind(businessId ?? '', addDays(weekStart, -1), addDays(weekStart, 7),
    JSON.stringify(Array.from(new Set(shifts.map(shift => shift.user_id)))),
    JSON.stringify(Array.from(new Set(shifts.map(shift => shift.user_id)))),
    weekId, departmentScope, departmentScope).all<PublishShiftRow>();
  const retainedThisWeek = publishedContext.results.filter(shift => isDateInWeek(shift.shift_date, weekStart));
  if (shifts.length === 0 && retainedThisWeek.length === 0) {
    errors.push('Cannot publish an empty schedule.');
    return { errors, warnings };
  }

  const assignmentError = await validateScheduleAssignments(
    db,
    shifts.map((shift) => ({
      userId: shift.user_id,
      department: shift.department as ScheduleDepartment,
      role: shift.role,
      shiftDate: shift.shift_date
    })),
    businessId
  );
  if (assignmentError) {
    errors.push(assignmentError);
  }

  for (const shift of shifts) {
    const employee = shift.user_name ?? shift.user_email;
    const onDate = ` on ${shift.shift_date}`;

    if (!isValidScheduleDepartment(shift.department, departments)) {
      errors.push(`${employee} has an invalid department${onDate}.`);
    }

    if (!roleIsAllowed(roleOptionsByDepartment, shift.department, shift.role)) {
      errors.push(`${employee} has an invalid role for ${shift.department}${onDate}.`);
    }

    if (!isTimeLabel(shift.start_time)) {
      errors.push(`${employee} has an invalid start time${onDate}.`);
    }

    const endLabel = shift.end_label.trim();
    if (endLabel && !isTimeLabel(endLabel) && !scheduleEndLabels.includes(endLabel as (typeof scheduleEndLabels)[number])) {
      errors.push(`${employee} has an invalid shift end label${onDate}.`);
    }
  }

  const availabilityByUser = await loadScheduleAvailabilityByUser(
    db,
    shifts.map((shift) => shift.user_id),
    businessId
  );
  const availabilityConflicts = shifts.filter((shift) => {
    const availability = (availabilityByUser.get(shift.user_id) ?? []).find(
      (entry) => entry.weekday === weekdayIndexFromDate(shift.shift_date)
    );
    if (!availability) return false;
    if (!availability.isAvailable) return true;
    if (shift.start_time < availability.startTime) return true;
    return isTimeLabel(shift.end_label) && shift.end_label > availability.endTime;
  });
  if (availabilityConflicts.length > 0) {
    warnings.push(
      `${availabilityConflicts.length} shift${availabilityConflicts.length === 1 ? '' : 's'} fall outside employee availability.`
    );
  }

  const selectedShiftIds = new Set(shifts.map(shift => shift.id));
  const byEmployee = new Map<string, PublishShiftRow[]>();
  for (const shift of [...shifts, ...publishedContext.results]) {
    byEmployee.set(shift.user_id, [...(byEmployee.get(shift.user_id) ?? []), shift]);
  }

  for (const dayShifts of byEmployee.values()) {
    if (dayShifts.length < 2) continue;

    const withRanges = dayShifts
      .map((shift) => {
        const start = parseTimeToMinutes(shift.start_time);
        const end = parseTimeToMinutes(shift.end_label);
        if (start === null || end === null) return null;
        const day = Date.parse(`${shift.shift_date}T00:00:00Z`) / 60000;
        const normalizedEnd = end <= start ? end + 24 * 60 : end;
        return { shift, start: day + start, end: day + normalizedEnd };
      })
      .filter((value): value is { shift: PublishShiftRow; start: number; end: number } => Boolean(value))
      .sort((a, b) => a.start - b.start);

    for (let index = 1; index < withRanges.length; index += 1) {
      const previous = withRanges[index - 1];
      const current = withRanges[index];
      if (current.start < previous.end &&
          (selectedShiftIds.has(current.shift.id) || selectedShiftIds.has(previous.shift.id))) {
        const employee = current.shift.user_name ?? current.shift.user_email;
        errors.push(`${employee} has overlapping shifts on ${current.shift.shift_date}.`);
        break;
      }
    }
  }

  const weekEnd = addDays(weekStart, 6);

  const approvedTimeOffConflicts = await db
    .prepare(
      `
      SELECT COUNT(*) AS count
      FROM ${shiftSource} s
      JOIN user_schedule_time_off_requests r
        ON r.user_id = s.user_id
       AND r.status = 'approved'
       AND r.start_date <= s.shift_date
       AND r.end_date >= s.shift_date
      WHERE s.week_id = ?
        AND s.shift_date BETWEEN ? AND ?
        AND s.business_id = ?
        AND r.business_id = ?
        AND (? IS NULL OR s.department IN (SELECT value FROM json_each(?)))
      `
    )
    .bind(weekId, weekStart, weekEnd, businessId ?? '', businessId ?? '', departmentScope, departmentScope)
    .first<{ count: number }>();

  if ((approvedTimeOffConflicts?.count ?? 0) > 0) {
    errors.push(
      `${approvedTimeOffConflicts?.count} shift${approvedTimeOffConflicts?.count === 1 ? '' : 's'} conflict with approved time off.`
    );
  }

  const pendingTimeOffConflicts = await db
    .prepare(
      `
      SELECT COUNT(*) AS count
      FROM ${shiftSource} s
      JOIN user_schedule_time_off_requests r
        ON r.user_id = s.user_id
       AND r.status = 'pending'
       AND r.start_date <= s.shift_date
       AND r.end_date >= s.shift_date
      WHERE s.week_id = ?
        AND s.shift_date BETWEEN ? AND ?
        AND s.business_id = ?
        AND r.business_id = ?
        AND (? IS NULL OR s.department IN (SELECT value FROM json_each(?)))
      `
    )
    .bind(weekId, weekStart, weekEnd, businessId ?? '', businessId ?? '', departmentScope, departmentScope)
    .first<{ count: number }>();

  if ((pendingTimeOffConflicts?.count ?? 0) > 0) {
    warnings.push(
      `${pendingTimeOffConflicts?.count} shift${pendingTimeOffConflicts?.count === 1 ? '' : 's'} overlap pending time off requests.`
    );
  }

  const openShiftCount = await db
    .prepare(
      `
      SELECT COUNT(*) AS count
      FROM ${openShiftSource}
      WHERE week_id = ? AND business_id = ?
        AND (? IS NULL OR department IN (SELECT value FROM json_each(?)))
      `
    )
    .bind(weekId, businessId ?? '', departmentScope, departmentScope)
    .first<{ count: number }>();

  if ((openShiftCount?.count ?? 0) > 0) {
    warnings.push(
      `${openShiftCount?.count} open shift${openShiftCount?.count === 1 ? '' : 's'} still need coverage.`
    );
  }

  return { errors, warnings };
}

function parseScheduleAvailabilityPayload(parsed: unknown): {
  rows: UserScheduleAvailability[];
  error: string | null;
} {
  if (!Array.isArray(parsed) || parsed.length !== 7) {
    return { rows: [], error: 'Availability must include all seven days.' };
  }

  const rows: UserScheduleAvailability[] = [];
  const weekdays = new Set<number>();
  for (const entry of parsed) {
    if (!entry || typeof entry !== 'object') {
      return { rows: [], error: 'Availability entries must be valid objects.' };
    }
    const row = entry as Record<string, unknown>;
    const weekday = Number(row.weekday);
    const isAvailable = Number(row.isAvailable) === 1 || row.isAvailable === true;
    const startTime = String(row.startTime ?? '').trim();
    const endTime = String(row.endTime ?? '').trim();

    if (!Number.isInteger(weekday) || weekday < 0 || weekday > 6 || weekdays.has(weekday)) {
      return { rows: [], error: 'Availability day is invalid.' };
    }
    weekdays.add(weekday);

    if (isAvailable) {
      if (!isTimeLabel(startTime) || !isTimeLabel(endTime)) {
        return { rows: [], error: 'Available days need a start and end time.' };
      }
      if (startTime >= endTime) {
        return { rows: [], error: 'Availability end time must be after the start time.' };
      }
    }

    rows.push({
      weekday,
      isAvailable,
      startTime: isAvailable ? startTime : '',
      endTime: isAvailable ? endTime : ''
    });
  }

  return { rows: rows.sort((a, b) => a.weekday - b.weekday), error: null };
}

function availabilityReplacementStatements(
  db: DB,
  businessId: string,
  userId: string,
  rows: UserScheduleAvailability[],
  now: number,
  guard: ReturnType<typeof scheduleWriteGuard>
) {
  return [
    db
      .prepare(`DELETE FROM user_schedule_availability WHERE user_id = ? AND business_id = ? AND ${guard.sql}`)
      .bind(userId, businessId, ...guard.values),
    ...rows.map((row) =>
      db
        .prepare(
          `
          INSERT INTO user_schedule_availability (
            user_id, weekday, is_available, start_time, end_time, updated_at, business_id
          )
          SELECT ?, ?, ?, ?, ?, ?, ? WHERE ${guard.sql}
          `
        )
        .bind(userId, row.weekday, row.isAvailable ? 1 : 0, row.startTime, row.endTime, now, businessId, ...guard.values)
    )
  ];
}

export async function saveUserScheduleAvailability(request: Request, locals: App.Locals) {
  const db = locals.DB;
  if (!db) return fail(503, { error: 'Database not configured.' });
  if (!locals.userId) return fail(403, { error: 'Sign in required.' });

  await ensureScheduleSchema(db);
  await ensureTenantSchema(db, true);
  const businessId = requireBusinessId(locals);
  const form = await request.formData();
  const payload = String(form.get('availability') ?? '').trim();
  if (!payload) return fail(400, { error: 'No availability data was submitted.' });

  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    return fail(400, { error: 'Availability data could not be read.' });
  }

  const normalized = parseScheduleAvailabilityPayload(parsed);
  if (normalized.error) return fail(400, { error: normalized.error });

  const now = Math.floor(Date.now() / 1000);
  if (requireScheduleManager(locals)) {
    const context = await scheduleWriteContext(db, locals, businessId);
    if (!context) return fail(403, { error: 'Schedule access required.' });
    const guard = scheduleWriteGuard(context);
    const results = await db.batch([
      ...availabilityReplacementStatements(db, businessId, locals.userId, normalized.rows, now, guard),
      db
        .prepare(
          `UPDATE user_schedule_availability_requests
           SET status = 'approved', manager_note = 'Applied directly by schedule manager.',
               updated_at = ?, resolved_at = ?, resolved_by_user_id = ?
           WHERE business_id = ? AND user_id = ? AND status = 'pending' AND ${guard.sql}`
        )
        .bind(now, now, locals.userId, businessId, locals.userId, ...guard.values)
    ]);
    if (results.slice(1, 8).some(result => Number(result?.meta?.changes ?? 0) !== 1)) {
      return fail(409, { error: 'Schedule access changed. Refresh before updating availability.' });
    }
    return { success: true, message: 'Availability updated.' };
  }

  const memberGuard = scheduleMemberWriteGuard(locals, businessId);
  if (!memberGuard) return fail(403, { error: 'Sign in required.' });

  const existing = await db
    .prepare(
      `SELECT id FROM user_schedule_availability_requests
       WHERE business_id = ? AND user_id = ? AND status = 'pending'
       LIMIT 1`
    )
    .bind(businessId, locals.userId)
    .first<{ id: string }>();
  const availabilityJson = JSON.stringify(normalized.rows);

  if (existing) {
    const updated = await db
      .prepare(
        `UPDATE user_schedule_availability_requests
         SET availability_json = ?, manager_note = '', updated_at = ?
         WHERE id = ? AND business_id = ? AND user_id = ? AND status = 'pending' AND ${memberGuard.sql}`
      )
      .bind(availabilityJson, now, existing.id, businessId, locals.userId, ...memberGuard.values)
      .run();
    if (!updated.meta.changes) return fail(409, { error: 'Your schedule access changed. Refresh before submitting availability.' });
  } else {
    const created = await db
      .prepare(
        `INSERT INTO user_schedule_availability_requests (
           id, business_id, user_id, availability_json, status, manager_note,
           created_at, updated_at, resolved_at, resolved_by_user_id
         ) SELECT ?, ?, ?, ?, 'pending', '', ?, ?, NULL, NULL WHERE ${memberGuard.sql}`
      )
      .bind(crypto.randomUUID(), businessId, locals.userId, availabilityJson, now, now, ...memberGuard.values)
      .run();
    if (!created.meta.changes) return fail(409, { error: 'Your schedule access changed. Refresh before submitting availability.' });
  }

  await recordOperationalEventBestEffort(
    db,
    {
      businessId,
      eventType: 'schedule.availability.submitted',
      category: 'schedule',
      actorUserId: locals.userId,
      targetUserId: locals.userId,
      subjectType: 'availability_request',
      subjectId: existing?.id ?? null,
      title: 'Availability change submitted'
    },
    request
  );

  return { success: true, message: 'Availability sent for manager approval.' };
}

export async function createUserScheduleTimeOffRequest(request: Request, locals: App.Locals) {
  const db = locals.DB;
  if (!db) return fail(503, { error: 'Database not configured.' });
  if (!locals.userId) return fail(403, { error: 'Sign in required.' });

  await ensureScheduleSchema(db);
  await ensureTenantSchema(db, true);
  const businessId = requireBusinessId(locals);
  const guard = scheduleMemberWriteGuard(locals, businessId);
  if (!guard) return fail(403, { error: 'Sign in required.' });
  const form = await request.formData();
  const startDate = String(form.get('start_date') ?? '').trim();
  const endDate = String(form.get('end_date') ?? '').trim();
  const note = String(form.get('note') ?? '').trim();

  if (!isCalendarDate(startDate) || !isCalendarDate(endDate)) {
    return fail(400, { error: 'Start and end dates are required.' });
  }
  if (endDate < startDate) {
    return fail(400, { error: 'End date must be on or after the start date.' });
  }

  const existing = await db
    .prepare(
      `
      SELECT id
      FROM user_schedule_time_off_requests
      WHERE user_id = ?
        AND status = 'pending'
        AND start_date = ?
        AND end_date = ?
        AND business_id = ?
      LIMIT 1
      `
    )
    .bind(locals.userId, startDate, endDate, businessId)
    .first<{ id: string }>();
  if (existing) {
    return fail(400, { error: 'That time off request is already pending.' });
  }

  const now = Math.floor(Date.now() / 1000);
  const timeOffRequestId = crypto.randomUUID();
  const created = await db
    .prepare(
      `
      INSERT INTO user_schedule_time_off_requests (
        id, user_id, start_date, end_date, note, status, manager_note,
        created_at, updated_at, resolved_at, resolved_by_user_id, business_id
      )
      SELECT ?, ?, ?, ?, ?, 'pending', '', ?, ?, NULL, NULL, ? WHERE ${guard.sql}
      `
    )
    .bind(timeOffRequestId, locals.userId, startDate, endDate, note, now, now, businessId, ...guard.values)
    .run();
  if (!created.meta.changes) return fail(409, { error: 'Your schedule access changed. Refresh before submitting time off.' });
  await recordOperationalEventBestEffort(
    db,
    {
      businessId,
      eventType: 'schedule.time_off.requested',
      category: 'schedule',
      actorUserId: locals.userId,
      targetUserId: locals.userId,
      subjectType: 'time_off_request',
      subjectId: timeOffRequestId,
      title: 'Time off requested',
      payload: { startDate, endDate }
    },
    request
  );

  return { success: true, message: 'Time off request submitted.' };
}

export async function cancelUserScheduleTimeOffRequest(request: Request, locals: App.Locals) {
  const db = locals.DB;
  if (!db) return fail(503, { error: 'Database not configured.' });
  if (!locals.userId) return fail(403, { error: 'Sign in required.' });

  await ensureScheduleSchema(db);
  await ensureTenantSchema(db, true);
  const businessId = requireBusinessId(locals);
  const guard = scheduleMemberWriteGuard(locals, businessId);
  if (!guard) return fail(403, { error: 'Sign in required.' });
  const form = await request.formData();
  const requestId = String(form.get('request_id') ?? '').trim();
  if (!requestId) return fail(400, { error: 'Missing request id.' });

  const existing = await db
    .prepare(
      `
      SELECT id
      FROM user_schedule_time_off_requests
      WHERE id = ?
        AND user_id = ?
        AND status = 'pending'
        AND business_id = ?
      LIMIT 1
      `
    )
    .bind(requestId, locals.userId, businessId)
    .first<{ id: string }>();

  if (!existing) {
    return fail(404, { error: 'That pending time off request could not be found.' });
  }

  const removed = await db
    .prepare(`DELETE FROM user_schedule_time_off_requests
      WHERE id = ? AND business_id = ? AND user_id = ? AND status = 'pending' AND ${guard.sql}`)
    .bind(requestId, businessId, locals.userId, ...guard.values)
    .run();
  if (!removed.meta.changes) return fail(409, { error: 'That request changed or your schedule access was revoked. Refresh and try again.' });
  return { success: true, message: 'Pending time off request removed.' };
}

export async function offerScheduleShift(request: Request, locals: App.Locals) {
  const db = locals.DB;
  if (!db) return fail(503, { error: 'Database not configured.' });
  if (!locals.userId) return fail(403, { error: 'Sign in required.' });

  await ensureScheduleSchema(db);
  await ensureTenantSchema(db, true);
  const businessId = requireBusinessId(locals);
  const guard = scheduleMemberWriteGuard(locals, businessId);
  if (!guard) return fail(403, { error: 'Sign in required.' });
  const form = await request.formData();
  const shiftId = String(form.get('shift_id') ?? '').trim();
  const targetUserId = String(form.get('target_user_id') ?? '').trim();
  if (!shiftId) return fail(400, { error: 'Missing shift id.' });

  const shift = await loadOwnedShift(db, shiftId, businessId);
  if (!shift || shift.user_id !== locals.userId) {
    return fail(404, { error: 'That shift could not be offered.' });
  }

  if (targetUserId) {
    if (targetUserId === locals.userId) {
      return fail(400, { error: 'You cannot offer a shift to yourself.' });
    }

    const assignmentError = await validateScheduleAssignments(
      db,
      [{ userId: targetUserId, department: shift.department, role: shift.role }],
      businessId
    );
    if (assignmentError) return fail(400, { error: assignmentError });
  }

  const existing = await db
    .prepare(`SELECT id FROM schedule_shift_offers WHERE shift_id = ? AND business_id = ? LIMIT 1`)
    .bind(shiftId, businessId)
    .first<{ id: string }>();
  if (existing) return fail(400, { error: 'That shift is already up for grabs.' });

  const now = Math.floor(Date.now() / 1000);
  const offerId = crypto.randomUUID();
  const created = await db
    .prepare(
      `
      INSERT INTO schedule_shift_offers (
        id, shift_id, offered_by_user_id, target_user_id, requested_by_user_id, manager_note, created_at, updated_at, business_id
      )
      SELECT ?, ?, ?, ?, NULL, '', ?, ?, ? WHERE ${guard.sql}
      `
    )
    .bind(offerId, shiftId, locals.userId, targetUserId || null, now, now, businessId, ...guard.values)
    .run();
  if (!created.meta.changes) return fail(409, { error: 'Your schedule access changed. Refresh before offering this shift.' });
  await recordOperationalEventBestEffort(
    db,
    {
      businessId,
      eventType: 'schedule.shift.offered',
      category: 'schedule',
      actorUserId: locals.userId,
      targetUserId: targetUserId || null,
      subjectType: 'shift_offer',
      subjectId: offerId,
      title: 'Shift offered',
      payload: { shiftId, targetUserId: targetUserId || null, department: shift.department }
    },
    request
  );

  return { success: true };
}

export async function cancelScheduleShiftOffer(request: Request, locals: App.Locals) {
  const db = locals.DB;
  if (!db) return fail(503, { error: 'Database not configured.' });
  if (!locals.userId) return fail(403, { error: 'Sign in required.' });

  await ensureScheduleSchema(db);
  await ensureTenantSchema(db, true);
  const businessId = requireBusinessId(locals);
  const guard = scheduleMemberWriteGuard(locals, businessId);
  if (!guard) return fail(403, { error: 'Sign in required.' });
  const form = await request.formData();
  const shiftId = String(form.get('shift_id') ?? '').trim();
  if (!shiftId) return fail(400, { error: 'Missing shift id.' });

  const offer = await db
    .prepare(`SELECT offered_by_user_id FROM schedule_shift_offers WHERE shift_id = ? AND business_id = ? LIMIT 1`)
    .bind(shiftId, businessId)
    .first<{ offered_by_user_id: string }>();
  if (!offer || offer.offered_by_user_id !== locals.userId) {
    return fail(404, { error: 'That shift offer could not be cancelled.' });
  }

  const cancelled = await db.prepare(`DELETE FROM schedule_shift_offers WHERE shift_id = ? AND business_id = ? AND ${guard.sql}`)
    .bind(shiftId, businessId, ...guard.values).run();
  if (!cancelled.meta.changes) return fail(409, { error: 'That shift offer changed or your schedule access was revoked. Refresh and try again.' });
  return { success: true };
}

export async function requestScheduleShiftOffer(request: Request, locals: App.Locals) {
  const db = locals.DB;
  if (!db) return fail(503, { error: 'Database not configured.' });
  if (!locals.userId) return fail(403, { error: 'Sign in required.' });

  await ensureScheduleSchema(db);
  await ensureTenantSchema(db, true);
  const businessId = requireBusinessId(locals);
  const guard = scheduleMemberWriteGuard(locals, businessId);
  if (!guard) return fail(403, { error: 'Sign in required.' });
  const form = await request.formData();
  const shiftId = String(form.get('shift_id') ?? '').trim();
  if (!shiftId) return fail(400, { error: 'Missing shift id.' });

  const offer = await db
    .prepare(
      `
      SELECT
        o.offered_by_user_id,
        o.target_user_id,
        o.requested_by_user_id,
        s.user_id,
        s.department,
        s.role
      FROM schedule_shift_offers o
      JOIN schedule_shifts s ON s.id = o.shift_id AND s.business_id = o.business_id
      JOIN schedule_weeks w ON w.id = s.week_id AND w.business_id = s.business_id
      WHERE o.shift_id = ?
        AND o.business_id = ?
        AND s.business_id = ?
        AND w.business_id = ?
        AND w.status = 'published'
      LIMIT 1
      `
    )
    .bind(shiftId, businessId, businessId, businessId)
    .first<{
      offered_by_user_id: string;
      target_user_id: string | null;
      requested_by_user_id: string | null;
      user_id: string;
      department: string;
      role: string;
    }>();

  if (!offer) return fail(404, { error: 'That shift is no longer available.' });
  if (offer.offered_by_user_id === locals.userId || offer.user_id === locals.userId) {
    return fail(400, { error: 'You cannot claim your own shift.' });
  }
  if (offer.target_user_id && offer.target_user_id !== locals.userId) {
    return fail(400, { error: 'That shift was offered to someone else.' });
  }
  if (offer.requested_by_user_id && offer.requested_by_user_id !== locals.userId) {
    return fail(400, { error: 'That shift already has a pending request.' });
  }
  if (offer.requested_by_user_id === locals.userId) return { success: true };
  const departments = await loadScheduleDepartments(db, businessId);
  if (!isValidScheduleDepartment(offer.department, departments)) {
    return fail(400, { error: 'That shift has an invalid department.' });
  }

  const assignmentError = await validateScheduleAssignments(
    db,
    [{ userId: locals.userId, department: offer.department, role: offer.role }],
    businessId
  );
  if (assignmentError) return fail(400, { error: assignmentError });

  const claimed = await db
    .prepare(`UPDATE schedule_shift_offers SET requested_by_user_id = ?, updated_at = ?
      WHERE shift_id = ? AND business_id = ? AND requested_by_user_id IS NULL AND ${guard.sql}`)
    .bind(locals.userId, Math.floor(Date.now() / 1000), shiftId, businessId, ...guard.values)
    .run();
  if (!claimed.meta.changes) return fail(409, { error: 'That shift request changed. Refresh and try again.' });
  await recordOperationalEventBestEffort(
    db,
    {
      businessId,
      eventType: 'schedule.shift.requested',
      category: 'schedule',
      actorUserId: locals.userId,
      targetUserId: offer.offered_by_user_id,
      subjectType: 'shift',
      subjectId: shiftId,
      title: 'Shift requested',
      payload: { shiftId, department: offer.department }
    },
    request
  );

  return { success: true };
}

export async function withdrawScheduleShiftRequest(request: Request, locals: App.Locals) {
  const db = locals.DB;
  if (!db) return fail(503, { error: 'Database not configured.' });
  if (!locals.userId) return fail(403, { error: 'Sign in required.' });

  await ensureScheduleSchema(db);
  await ensureTenantSchema(db, true);
  const businessId = requireBusinessId(locals);
  const guard = scheduleMemberWriteGuard(locals, businessId);
  if (!guard) return fail(403, { error: 'Sign in required.' });
  const form = await request.formData();
  const shiftId = String(form.get('shift_id') ?? '').trim();
  if (!shiftId) return fail(400, { error: 'Missing shift id.' });

  const offer = await db
    .prepare(`SELECT requested_by_user_id FROM schedule_shift_offers WHERE shift_id = ? AND business_id = ? LIMIT 1`)
    .bind(shiftId, businessId)
    .first<{ requested_by_user_id: string | null }>();
  if (!offer || offer.requested_by_user_id !== locals.userId) {
    return fail(404, { error: 'That shift request could not be withdrawn.' });
  }

  const withdrawn = await db
    .prepare(`UPDATE schedule_shift_offers SET requested_by_user_id = NULL, updated_at = ?
      WHERE shift_id = ? AND business_id = ? AND requested_by_user_id = ? AND ${guard.sql}`)
    .bind(Math.floor(Date.now() / 1000), shiftId, businessId, locals.userId, ...guard.values)
    .run();
  if (!withdrawn.meta.changes) return fail(409, { error: 'That shift request changed or your schedule access was revoked. Refresh and try again.' });

  return { success: true };
}

export async function requestScheduleOpenShift(request: Request, locals: App.Locals) {
  const db = locals.DB;
  if (!db) return fail(503, { error: 'Database not configured.' });
  if (!locals.userId) return fail(403, { error: 'Sign in required.' });

  await ensureScheduleSchema(db);
  await ensureTenantSchema(db, true);
  const businessId = requireBusinessId(locals);
  const guard = scheduleMemberWriteGuard(locals, businessId);
  if (!guard) return fail(403, { error: 'Sign in required.' });
  const form = await request.formData();
  const openShiftId = String(form.get('open_shift_id') ?? '').trim();
  if (!openShiftId) return fail(400, { error: 'Missing open shift id.' });

  const openShift = await db
    .prepare(
      `
      SELECT o.id, o.department, o.role
      FROM schedule_open_shifts o
      JOIN schedule_weeks w ON w.id = o.week_id AND w.business_id = o.business_id
      WHERE o.id = ?
        AND o.business_id = ?
        AND w.business_id = ?
        AND w.status = 'published'
      LIMIT 1
      `
    )
    .bind(openShiftId, businessId, businessId)
    .first<{ id: string; department: string; role: string }>();
  if (!openShift) return fail(404, { error: 'That open shift is no longer available.' });

  const assignmentError = await validateScheduleAssignments(
    db,
    [{ userId: locals.userId, department: openShift.department, role: openShift.role }],
    businessId
  );
  if (assignmentError) return fail(400, { error: assignmentError });

  const now = Math.floor(Date.now() / 1000);
  const openShiftRequestId = crypto.randomUUID();
  const created = await db
    .prepare(
      `
      INSERT INTO schedule_open_shift_requests (
        id, open_shift_id, requested_by_user_id, status, manager_note, created_at, updated_at, business_id
      )
      SELECT ?, ?, ?, 'pending', '', ?, ?, ? WHERE ${guard.sql}
      ON CONFLICT(open_shift_id, requested_by_user_id) DO UPDATE SET
        status = 'pending',
        updated_at = excluded.updated_at,
        business_id = excluded.business_id
      `
    )
    .bind(openShiftRequestId, openShiftId, locals.userId, now, now, businessId, ...guard.values)
    .run();
  if (!created.meta.changes) return fail(409, { error: 'Your schedule access changed. Refresh before requesting this shift.' });
  await recordOperationalEventBestEffort(
    db,
    {
      businessId,
      eventType: 'schedule.open_shift.requested',
      category: 'schedule',
      actorUserId: locals.userId,
      targetUserId: locals.userId,
      subjectType: 'open_shift_request',
      subjectId: openShiftRequestId,
      title: 'Open shift requested',
      payload: { openShiftId, department: openShift.department }
    },
    request
  );

  return { success: true, message: 'Open shift requested.' };
}

export async function withdrawScheduleOpenShiftRequest(request: Request, locals: App.Locals) {
  const db = locals.DB;
  if (!db) return fail(503, { error: 'Database not configured.' });
  if (!locals.userId) return fail(403, { error: 'Sign in required.' });

  await ensureScheduleSchema(db);
  const businessId = requireBusinessId(locals);
  const guard = scheduleMemberWriteGuard(locals, businessId);
  if (!guard) return fail(403, { error: 'Sign in required.' });
  const form = await request.formData();
  const openShiftId = String(form.get('open_shift_id') ?? '').trim();
  if (!openShiftId) return fail(400, { error: 'Missing open shift id.' });

  const removed = await db
    .prepare(
      `
      DELETE FROM schedule_open_shift_requests
      WHERE open_shift_id = ? AND requested_by_user_id = ? AND business_id = ? AND status = 'pending' AND ${guard.sql}
      `
    )
    .bind(openShiftId, locals.userId, businessId, ...guard.values)
    .run();
  if (!removed.meta.changes) {
    const stillAuthorized = await db.prepare(`SELECT 1 AS allowed WHERE ${guard.sql}`).bind(...guard.values).first<{ allowed: number }>();
    if (!stillAuthorized?.allowed) return fail(409, { error: 'Your schedule access changed. Refresh before withdrawing that request.' });
  }

  return { success: true, message: 'Open shift request withdrawn.' };
}

async function commitScheduleApproval(
  db: DB,
  input: { businessId: string; weekId: string; weekStart: string; userId: string | undefined;
    now: number; writeToken: string; note: string },
  statements: ReturnType<DB['prepare']>[]
) {
  const completion = statements.pop();
  if (!completion) throw new Error('Schedule approval statements are missing.');
  return recordSchedulePublishSnapshot(db, input.businessId, input.weekId, input.weekStart,
    input.userId, input.now, input.writeToken, input.note, [completion], statements);
}

function scheduleAssignmentGuard(businessId: string, userId: string, date: string, startTime: string, endLabel: string) {
  const start = parseTimeToMinutes(startTime);
  const end = parseTimeToMinutes(endLabel);
  const day = Date.parse(`${date}T00:00:00Z`) / 1000;
  const startsAt = start === null ? null : day + start * 60;
  const endsAt = start === null || end === null ? null : day + (end <= start ? end + 1440 : end) * 60;
  return {
    sql: `NOT EXISTS (
      SELECT 1 FROM user_schedule_time_off_requests
      WHERE business_id = ? AND user_id = ? AND status = 'approved' AND start_date <= ? AND end_date >= ?
    ) AND (? IS NULL OR NOT EXISTS (
      SELECT 1 FROM schedule_shifts s
      JOIN schedule_weeks w ON w.id = s.week_id AND w.business_id = s.business_id AND w.status = 'published'
      WHERE s.business_id = ? AND s.user_id = ? AND s.shift_date BETWEEN ? AND ?
        AND unixepoch(s.shift_date || 'T' || s.start_time || ':00') < ?
        AND unixepoch(s.shift_date || 'T' || s.end_label || ':00') +
          CASE WHEN s.end_label <= s.start_time THEN 86400 ELSE 0 END > ?
    ))`,
    bindings: [businessId, userId, date, date, endsAt, businessId, userId, addDays(date, -1), addDays(date, 1), endsAt, startsAt]
  };
}

export async function approveScheduleShiftOffer(request: Request, locals: App.Locals) {
  const db = locals.DB;
  if (!db) return fail(503, { error: 'Database not configured.' });
  if (!requireScheduleManager(locals)) return fail(403, { error: 'Admin access required.' });

  await ensureScheduleSchema(db);
  await ensureTenantSchema(db, true);
  const businessId = requireBusinessId(locals);
  const context = await scheduleWriteContext(db, locals, businessId);
  if (!context) return fail(403, { error: 'Schedule access required.' });
  const form = await request.formData();
  const shiftId = String(form.get('shift_id') ?? '').trim();
  if (!shiftId) return fail(400, { error: 'Missing shift id.' });

  const offer = await db
    .prepare(
      `
      SELECT o.requested_by_user_id, s.week_id, s.department, s.role, s.shift_date, s.start_time, s.end_label
      FROM schedule_shift_offers o
      JOIN schedule_shifts s ON s.id = o.shift_id AND s.business_id = o.business_id
      WHERE o.shift_id = ? AND o.business_id = ? AND s.business_id = ?
      LIMIT 1
      `
    )
    .bind(shiftId, businessId, businessId)
    .first<{ requested_by_user_id: string | null; week_id: string; department: string; role: string;
      shift_date: string; start_time: string; end_label: string }>();

  if (!offer?.requested_by_user_id) {
    return fail(400, { error: 'That shift does not have a pending taker yet.' });
  }
  const departmentAccessFailure = await scheduleDepartmentAccessFailure(
    db,
    locals,
    businessId,
    offer.department
  );
  if (departmentAccessFailure) return departmentAccessFailure;
  const departments = await loadScheduleDepartments(db, businessId);
  if (!isValidScheduleDepartment(offer.department, departments)) {
    return fail(400, { error: 'That shift has an invalid department.' });
  }

  const assignmentError = await validateScheduleAssignments(
    db,
    [{ userId: offer.requested_by_user_id, department: offer.department, role: offer.role }],
    businessId
  );
  if (assignmentError) return fail(400, { error: assignmentError });

  const assignmentGuard = scheduleAssignmentGuard(businessId, offer.requested_by_user_id, offer.shift_date, offer.start_time, offer.end_label);
  const eligible = await db.prepare(`SELECT (${assignmentGuard.sql}) AS allowed`)
    .bind(...assignmentGuard.bindings).first<{ allowed: number }>();
  if (!eligible?.allowed) return fail(400, { error: 'That employee has a conflicting shift or approved time off.' });

  if (!await ensureScheduleDraftInitialized(db, offer.week_id, businessId, context)) {
    return fail(409, { error: 'Schedule access changed. Reload before approving this request.' });
  }
  const draftState = await db
    .prepare(
      `
      SELECT
        w.draft_version,
        w.week_start,
        live.user_id AS live_user_id,
        draft.user_id AS draft_user_id,
        draft.shift_date AS draft_shift_date,
        draft.department AS draft_department,
        draft.role AS draft_role
      FROM schedule_weeks w
      JOIN schedule_shifts live
        ON live.week_id = w.id AND live.id = ? AND live.business_id = w.business_id
      LEFT JOIN schedule_draft_shifts draft
        ON draft.week_id = w.id AND draft.id = live.id AND draft.business_id = w.business_id
      WHERE w.id = ? AND w.business_id = ?
      LIMIT 1
      `
    )
    .bind(shiftId, offer.week_id, businessId)
    .first<{
      draft_version: number;
      week_start: string;
      live_user_id: string;
      draft_user_id: string | null;
      draft_shift_date: string | null;
      draft_department: string | null;
      draft_role: string | null;
    }>();
  if (!draftState || !draftState.draft_user_id || draftState.draft_user_id !== draftState.live_user_id) {
    return fail(409, { error: 'This shift changed in the schedule draft. Review it before approving the request.' });
  }
  const draftAssignmentError = await validateScheduleAssignments(
    db,
    [
      {
        userId: offer.requested_by_user_id,
        department: draftState.draft_department ?? offer.department,
        role: draftState.draft_role ?? offer.role,
        shiftDate: draftState.draft_shift_date ?? undefined
      }
    ],
    businessId
  );
  if (draftAssignmentError) return fail(400, { error: draftAssignmentError });

  const now = Math.floor(Date.now() / 1000);
  const writeToken = crypto.randomUUID();
  const accessGuard = scheduleWriteGuard(context);
  const departmentGuard = scheduleDepartmentWriteGuard(context, 'live.department');
  const targetGuard = scheduleEmployeeWriteGuard(context, 'offer_scope.requested_by_user_id');
  const results = await commitScheduleApproval(db, {
    businessId, weekId: offer.week_id, weekStart: draftState.week_start,
    userId: locals.userId, now, writeToken, note: 'Shift transfer approved'
  }, [
    db
      .prepare(
        `
        UPDATE schedule_weeks
        SET draft_write_token = ?
        WHERE id = ? AND business_id = ?
          AND draft_version = ?
          AND draft_write_token IS NULL
           AND ${accessGuard.sql}
          AND EXISTS (
            SELECT 1
            FROM schedule_shifts live
            JOIN schedule_draft_shifts draft
              ON draft.id = live.id
             AND draft.week_id = live.week_id
             AND draft.business_id = live.business_id
            WHERE live.id = ? AND live.week_id = ? AND live.business_id = ?
              AND draft.user_id = live.user_id
              AND ${departmentGuard.sql}
          )
          AND EXISTS (
            SELECT 1 FROM schedule_shift_offers offer_scope
            WHERE offer_scope.shift_id = ? AND offer_scope.business_id = ?
              AND offer_scope.requested_by_user_id = ? AND ${targetGuard.sql}
          )
          AND (${assignmentGuard.sql})
        `
      )
      .bind(
        writeToken,
        offer.week_id,
        businessId,
        draftState.draft_version,
        ...accessGuard.values,
        shiftId,
        offer.week_id,
        businessId,
        ...departmentGuard.values,
        shiftId,
        businessId,
        offer.requested_by_user_id,
        ...targetGuard.values,
        ...assignmentGuard.bindings
      ),
    db
      .prepare(
        `
        UPDATE schedule_shifts
        SET user_id = ?, updated_at = ?
        WHERE id = ? AND week_id = ? AND business_id = ?
          AND EXISTS (
            SELECT 1 FROM schedule_weeks
            WHERE id = ? AND business_id = ? AND draft_write_token = ?
          )
        `
      )
      .bind(
        offer.requested_by_user_id,
        now,
        shiftId,
        offer.week_id,
        businessId,
        offer.week_id,
        businessId,
        writeToken
      ),
    db
      .prepare(
        `
        UPDATE schedule_draft_shifts
        SET user_id = ?, updated_at = ?
        WHERE id = ? AND week_id = ? AND business_id = ?
          AND EXISTS (
            SELECT 1 FROM schedule_weeks
            WHERE id = ? AND business_id = ? AND draft_write_token = ?
          )
        `
      )
      .bind(
        offer.requested_by_user_id,
        now,
        shiftId,
        offer.week_id,
        businessId,
        offer.week_id,
        businessId,
        writeToken
      ),
    db
      .prepare(
        `
        INSERT OR IGNORE INTO schedule_week_team (
          week_id, user_id, sort_order, created_at, updated_at, business_id
        )
        SELECT ?, ?, COALESCE((
          SELECT MAX(sort_order) FROM schedule_week_team
          WHERE week_id = ? AND business_id = ?
        ), -1) + 1, ?, ?, ?
        FROM schedule_weeks
        WHERE id = ? AND business_id = ? AND draft_write_token = ?
        `
      )
      .bind(
        offer.week_id,
        offer.requested_by_user_id,
        offer.week_id,
        businessId,
        now,
        now,
        businessId,
        offer.week_id,
        businessId,
        writeToken
      ),
    db
      .prepare(
        `
        INSERT OR IGNORE INTO schedule_draft_week_team (
          week_id, user_id, sort_order, created_at, updated_at, business_id
        )
        SELECT ?, ?, COALESCE((
          SELECT MAX(sort_order) FROM schedule_draft_week_team
          WHERE week_id = ? AND business_id = ?
        ), -1) + 1, ?, ?, ?
        FROM schedule_weeks
        WHERE id = ? AND business_id = ? AND draft_write_token = ?
        `
      )
      .bind(
        offer.week_id,
        offer.requested_by_user_id,
        offer.week_id,
        businessId,
        now,
        now,
        businessId,
        offer.week_id,
        businessId,
        writeToken
      ),
    db
      .prepare(
        `
        DELETE FROM schedule_shift_offers
        WHERE shift_id = ? AND business_id = ?
          AND EXISTS (
            SELECT 1 FROM schedule_weeks
            WHERE id = ? AND business_id = ? AND draft_write_token = ?
          )
        `
      )
      .bind(shiftId, businessId, offer.week_id, businessId, writeToken),
    db
      .prepare(
        `
        UPDATE schedule_weeks
        SET draft_version = draft_version + 1,
          published_version = published_version + 1,
          draft_updated_at = ?,
          draft_updated_by = ?,
          updated_at = ?,
          updated_by = ?,
          draft_write_token = NULL
        WHERE id = ? AND business_id = ? AND draft_write_token = ?
        `
      )
      .bind(now, locals.userId, now, locals.userId, offer.week_id, businessId, writeToken)
  ]);
  if (Number(results[0]?.meta?.changes ?? 0) !== 1) {
    return fail(409, { error: 'This schedule changed while the request was being approved. Reload and try again.' });
  }
  await recordOperationalEventBestEffort(
    db,
    {
      businessId,
      eventType: 'schedule.shift_request.approved',
      category: 'schedule',
      actorUserId: locals.userId,
      targetUserId: offer.requested_by_user_id,
      subjectType: 'shift',
      subjectId: shiftId,
      title: 'Shift request approved',
      payload: { shiftId, department: offer.department, weekId: offer.week_id }
    },
    request
  );

  return { success: true, message: 'Shift request approved.' };
}

export async function declineScheduleShiftOffer(request: Request, locals: App.Locals) {
  const db = locals.DB;
  if (!db) return fail(503, { error: 'Database not configured.' });
  if (!requireScheduleManager(locals)) return fail(403, { error: 'Admin access required.' });

  await ensureScheduleSchema(db);
  await ensureTenantSchema(db, true);
  const businessId = requireBusinessId(locals);
  const context = await scheduleWriteContext(db, locals, businessId);
  if (!context) return fail(403, { error: 'Schedule access required.' });
  const form = await request.formData();
  const shiftId = String(form.get('shift_id') ?? '').trim();
  if (!shiftId) return fail(400, { error: 'Missing shift id.' });

  const existing = await db
    .prepare(
      `
      SELECT o.id, o.requested_by_user_id, s.department
      FROM schedule_shift_offers o
      JOIN schedule_shifts s ON s.id = o.shift_id AND s.business_id = o.business_id
      WHERE o.shift_id = ? AND o.business_id = ? AND o.requested_by_user_id IS NOT NULL
      LIMIT 1
      `
    )
    .bind(shiftId, businessId)
    .first<{ id: string; requested_by_user_id: string; department: string }>();
  if (!existing) return fail(404, { error: 'That pending request could not be found.' });
  const departmentAccessFailure = await scheduleDepartmentAccessFailure(
    db,
    locals,
    businessId,
    existing.department
  );
  if (departmentAccessFailure) return departmentAccessFailure;

  const guard = scheduleWriteGuard(context);
  const departmentGuard = scheduleDepartmentWriteGuard(context, 'shift_scope.department');
  const declined = await db
    .prepare(`UPDATE schedule_shift_offers SET requested_by_user_id = NULL, updated_at = ?
      WHERE shift_id = ? AND business_id = ? AND requested_by_user_id IS NOT NULL AND ${guard.sql}
        AND EXISTS (SELECT 1 FROM schedule_shifts shift_scope WHERE shift_scope.id = ?
          AND shift_scope.business_id = ? AND ${departmentGuard.sql})`)
    .bind(Math.floor(Date.now() / 1000), shiftId, businessId, ...guard.values, shiftId, businessId, ...departmentGuard.values)
    .run();
  if (!declined.meta.changes) return fail(409, { error: 'That request changed or schedule access was revoked. Refresh and try again.' });
  await recordOperationalEventBestEffort(
    db,
    {
      businessId,
      eventType: 'schedule.shift_request.declined',
      category: 'schedule',
      actorUserId: locals.userId,
      targetUserId: existing.requested_by_user_id,
      subjectType: 'shift',
      subjectId: shiftId,
      title: 'Shift request declined',
      payload: { shiftId, department: existing.department }
    },
    request
  );

  return { success: true, message: 'Shift request declined.' };
}

export async function approveScheduleOpenShiftRequest(request: Request, locals: App.Locals) {
  const db = locals.DB;
  if (!db) return fail(503, { error: 'Database not configured.' });
  if (!requireScheduleManager(locals)) return fail(403, { error: 'Admin access required.' });

  await ensureScheduleSchema(db);
  await ensureTenantSchema(db, true);
  const businessId = requireBusinessId(locals);
  const context = await scheduleWriteContext(db, locals, businessId);
  if (!context) return fail(403, { error: 'Schedule access required.' });
  const form = await request.formData();
  const requestId = String(form.get('request_id') ?? '').trim();
  if (!requestId) return fail(400, { error: 'Missing request id.' });

  const row = await db
    .prepare(
      `
      SELECT
        r.id,
        r.requested_by_user_id,
        o.id AS open_shift_id,
        o.week_id,
        o.shift_date,
        o.department,
        o.role,
        o.detail,
        o.start_time,
        o.end_label,
        o.break_minutes,
        o.notes,
        o.sort_order
      FROM schedule_open_shift_requests r
      JOIN schedule_open_shifts o ON o.id = r.open_shift_id AND o.business_id = r.business_id
      WHERE r.id = ?
        AND r.status = 'pending'
        AND r.business_id = ?
        AND o.business_id = ?
      LIMIT 1
      `
    )
    .bind(requestId, businessId, businessId)
    .first<{
      id: string;
      requested_by_user_id: string;
      open_shift_id: string;
      week_id: string;
      shift_date: string;
      department: string;
      role: string;
      detail: string | null;
      start_time: string;
      end_label: string | null;
      break_minutes: number | null;
      notes: string | null;
      sort_order: number | null;
  }>();
  if (!row) return fail(404, { error: 'That open shift request could not be found.' });
  const departmentAccessFailure = await scheduleDepartmentAccessFailure(db, locals, businessId, row.department);
  if (departmentAccessFailure) return departmentAccessFailure;

  const assignmentError = await validateScheduleAssignments(
    db,
    [{ userId: row.requested_by_user_id, department: row.department, role: row.role, shiftDate: row.shift_date }],
    businessId
  );
  if (assignmentError) return fail(400, { error: assignmentError });

  const assignmentGuard = scheduleAssignmentGuard(businessId, row.requested_by_user_id, row.shift_date, row.start_time, row.end_label ?? '');
  const eligible = await db.prepare(`SELECT (${assignmentGuard.sql}) AS allowed`)
    .bind(...assignmentGuard.bindings).first<{ allowed: number }>();
  if (!eligible?.allowed) return fail(400, { error: 'That employee has a conflicting shift or approved time off.' });

  if (!await ensureScheduleDraftInitialized(db, row.week_id, businessId, context)) {
    return fail(409, { error: 'Schedule access changed. Reload before approving this request.' });
  }
  const draftState = await db
    .prepare(
      `
      SELECT w.draft_version, w.week_start
      FROM schedule_weeks w
      JOIN schedule_open_shifts live
        ON live.week_id = w.id AND live.id = ? AND live.business_id = w.business_id
      JOIN schedule_draft_open_shifts draft
        ON draft.week_id = w.id AND draft.id = live.id AND draft.business_id = w.business_id
      WHERE w.id = ? AND w.business_id = ?
        AND draft.shift_date = live.shift_date
        AND draft.department = live.department
        AND draft.role = live.role
        AND draft.start_time = live.start_time
        AND draft.end_label = live.end_label
      LIMIT 1
      `
    )
    .bind(row.open_shift_id, row.week_id, businessId)
    .first<{ draft_version: number; week_start: string }>();
  if (!draftState) {
    return fail(409, { error: 'This open shift changed in the schedule draft. Review it before approving the request.' });
  }

  const now = Math.floor(Date.now() / 1000);
  const assignedShiftId = crypto.randomUUID();
  const writeToken = crypto.randomUUID();
  const accessGuard = scheduleWriteGuard(context);
  const departmentGuard = scheduleDepartmentWriteGuard(context, 'live.department');
  const targetGuard = scheduleEmployeeWriteGuard(context, 'request_scope.requested_by_user_id');
  const results = await commitScheduleApproval(db, {
    businessId, weekId: row.week_id, weekStart: draftState.week_start,
    userId: locals.userId, now, writeToken, note: 'Open shift assigned'
  }, [
    db
      .prepare(
        `
        UPDATE schedule_weeks
        SET draft_write_token = ?
        WHERE id = ? AND business_id = ?
          AND draft_version = ?
          AND draft_write_token IS NULL
          AND ${accessGuard.sql}
          AND EXISTS (
            SELECT 1
            FROM schedule_open_shifts live
            JOIN schedule_draft_open_shifts draft
              ON draft.id = live.id
             AND draft.week_id = live.week_id
             AND draft.business_id = live.business_id
            WHERE live.id = ? AND live.week_id = ? AND live.business_id = ?
              AND draft.shift_date = live.shift_date
              AND draft.department = live.department
              AND draft.role = live.role
              AND draft.start_time = live.start_time
              AND draft.end_label = live.end_label
              AND ${departmentGuard.sql}
          )
          AND EXISTS (
            SELECT 1 FROM schedule_open_shift_requests request_scope
            WHERE request_scope.id = ? AND request_scope.open_shift_id = ? AND request_scope.requested_by_user_id = ?
              AND request_scope.business_id = ? AND request_scope.status = 'pending'
              AND ${targetGuard.sql}
          )
          AND (${assignmentGuard.sql})
        `
      )
      .bind(
        writeToken,
        row.week_id,
        businessId,
        draftState.draft_version,
        ...accessGuard.values,
        row.open_shift_id,
        row.week_id,
        businessId,
        ...departmentGuard.values,
        requestId,
        row.open_shift_id,
        row.requested_by_user_id,
        businessId,
        ...targetGuard.values,
        ...assignmentGuard.bindings
      ),
    db
      .prepare(
        `
        INSERT INTO schedule_shifts (
          id, week_id, shift_date, user_id, department, role, detail,
          start_time, end_label, break_minutes, notes, sort_order, created_at, updated_at, business_id
        )
        SELECT ?, week_id, shift_date, ?, department, role, detail,
          start_time, end_label, break_minutes, notes, sort_order, ?, ?, business_id
        FROM schedule_open_shifts
        WHERE id = ? AND week_id = ? AND business_id = ?
          AND EXISTS (
            SELECT 1 FROM schedule_weeks
            WHERE id = ? AND business_id = ? AND draft_write_token = ?
          )
        `
      )
      .bind(
        assignedShiftId,
        row.requested_by_user_id,
        now,
        now,
        row.open_shift_id,
        row.week_id,
        businessId,
        row.week_id,
        businessId,
        writeToken
      ),
    db
      .prepare(
        `
        INSERT INTO schedule_draft_shifts (
          id, week_id, shift_date, user_id, department, role, detail,
          start_time, end_label, break_minutes, notes, sort_order, created_at, updated_at, business_id
        )
        SELECT ?, week_id, shift_date, ?, department, role, detail,
          start_time, end_label, break_minutes, notes, sort_order, ?, ?, business_id
        FROM schedule_draft_open_shifts
        WHERE id = ? AND week_id = ? AND business_id = ?
          AND EXISTS (
            SELECT 1 FROM schedule_weeks
            WHERE id = ? AND business_id = ? AND draft_write_token = ?
          )
        `
      )
      .bind(
        assignedShiftId,
        row.requested_by_user_id,
        now,
        now,
        row.open_shift_id,
        row.week_id,
        businessId,
        row.week_id,
        businessId,
        writeToken
      ),
    db
      .prepare(
        `
        INSERT OR IGNORE INTO schedule_week_team (
          week_id, user_id, sort_order, created_at, updated_at, business_id
        )
        SELECT ?, ?, COALESCE((
          SELECT MAX(sort_order) FROM schedule_week_team
          WHERE week_id = ? AND business_id = ?
        ), -1) + 1, ?, ?, ?
        FROM schedule_weeks
        WHERE id = ? AND business_id = ? AND draft_write_token = ?
        `
      )
      .bind(
        row.week_id,
        row.requested_by_user_id,
        row.week_id,
        businessId,
        now,
        now,
        businessId,
        row.week_id,
        businessId,
        writeToken
      ),
    db
      .prepare(
        `
        INSERT OR IGNORE INTO schedule_draft_week_team (
          week_id, user_id, sort_order, created_at, updated_at, business_id
        )
        SELECT ?, ?, COALESCE((
          SELECT MAX(sort_order) FROM schedule_draft_week_team
          WHERE week_id = ? AND business_id = ?
        ), -1) + 1, ?, ?, ?
        FROM schedule_weeks
        WHERE id = ? AND business_id = ? AND draft_write_token = ?
        `
      )
      .bind(
        row.week_id,
        row.requested_by_user_id,
        row.week_id,
        businessId,
        now,
        now,
        businessId,
        row.week_id,
        businessId,
        writeToken
      ),
    db
      .prepare(
        `
        DELETE FROM schedule_open_shifts
        WHERE id = ? AND week_id = ? AND business_id = ?
          AND EXISTS (
            SELECT 1 FROM schedule_weeks
            WHERE id = ? AND business_id = ? AND draft_write_token = ?
          )
        `
      )
      .bind(row.open_shift_id, row.week_id, businessId, row.week_id, businessId, writeToken),
    db
      .prepare(
        `
        DELETE FROM schedule_draft_open_shifts
        WHERE id = ? AND week_id = ? AND business_id = ?
          AND EXISTS (
            SELECT 1 FROM schedule_weeks
            WHERE id = ? AND business_id = ? AND draft_write_token = ?
          )
        `
      )
      .bind(row.open_shift_id, row.week_id, businessId, row.week_id, businessId, writeToken),
    db
      .prepare(
        `
        UPDATE schedule_weeks
        SET draft_version = draft_version + 1,
          published_version = published_version + 1,
          draft_updated_at = ?,
          draft_updated_by = ?,
          updated_at = ?,
          updated_by = ?,
          draft_write_token = NULL
        WHERE id = ? AND business_id = ? AND draft_write_token = ?
        `
      )
      .bind(now, locals.userId, now, locals.userId, row.week_id, businessId, writeToken)
  ]);
  if (Number(results[0]?.meta?.changes ?? 0) !== 1) {
    return fail(409, { error: 'This schedule changed while the request was being approved. Reload and try again.' });
  }
  await recordOperationalEventBestEffort(
    db,
    {
      businessId,
      eventType: 'schedule.open_shift_request.approved',
      category: 'schedule',
      actorUserId: locals.userId,
      targetUserId: row.requested_by_user_id,
      subjectType: 'open_shift_request',
      subjectId: requestId,
      title: 'Open shift assigned',
      payload: { openShiftId: row.open_shift_id, department: row.department, weekId: row.week_id }
    },
    request
  );

  return { success: true, message: 'Open shift assigned.' };
}

export async function declineScheduleOpenShiftRequest(request: Request, locals: App.Locals) {
  const db = locals.DB;
  if (!db) return fail(503, { error: 'Database not configured.' });
  if (!requireScheduleManager(locals)) return fail(403, { error: 'Admin access required.' });

  await ensureScheduleSchema(db);
  const businessId = requireBusinessId(locals);
  const context = await scheduleWriteContext(db, locals, businessId);
  if (!context) return fail(403, { error: 'Schedule access required.' });
  const form = await request.formData();
  const requestId = String(form.get('request_id') ?? '').trim();
  if (!requestId) return fail(400, { error: 'Missing request id.' });

  const existing = await db
    .prepare(
      `
      SELECT r.requested_by_user_id, o.department
      FROM schedule_open_shift_requests r
      JOIN schedule_open_shifts o ON o.id = r.open_shift_id AND o.business_id = r.business_id
      WHERE r.id = ? AND r.business_id = ?
      LIMIT 1
      `
    )
    .bind(requestId, businessId)
    .first<{ requested_by_user_id: string; department: string }>();
  if (!existing) return fail(404, { error: 'That open shift request could not be found.' });
  const departmentAccessFailure = await scheduleDepartmentAccessFailure(
    db,
    locals,
    businessId,
    existing.department
  );
  if (departmentAccessFailure) return departmentAccessFailure;

  const guard = scheduleWriteGuard(context);
  const departmentGuard = scheduleDepartmentWriteGuard(context, 'open_shift_scope.department');
  const declined = await db
    .prepare(
      `
      UPDATE schedule_open_shift_requests AS request_row
      SET status = 'declined', updated_at = ?, resolved_at = ?, resolved_by_user_id = ?
      WHERE id = ? AND business_id = ? AND status = 'pending'
        AND ${guard.sql}
        AND EXISTS (SELECT 1 FROM schedule_open_shifts open_shift_scope
          WHERE open_shift_scope.id = request_row.open_shift_id AND open_shift_scope.business_id = request_row.business_id
            AND ${departmentGuard.sql})
      `
    )
    .bind(Math.floor(Date.now() / 1000), Math.floor(Date.now() / 1000), locals.userId, requestId, businessId,
      ...guard.values, ...departmentGuard.values)
    .run();
  if (!declined.meta.changes) return fail(409, { error: 'That request changed or schedule access was revoked. Refresh and try again.' });
  await recordOperationalEventBestEffort(
    db,
    {
      businessId,
      eventType: 'schedule.open_shift_request.declined',
      category: 'schedule',
      actorUserId: locals.userId,
      targetUserId: existing.requested_by_user_id,
      subjectType: 'open_shift_request',
      subjectId: requestId,
      title: 'Open shift request declined',
      payload: { department: existing.department }
    },
    request
  );

  return { success: true, message: 'Open shift request declined.' };
}

export async function approveScheduleTimeOffRequest(request: Request, locals: App.Locals) {
  const db = locals.DB;
  if (!db) return fail(503, { error: 'Database not configured.' });
  if (!requireScheduleManager(locals)) return fail(403, { error: 'Admin access required.' });

  await ensureScheduleSchema(db);
  await ensureTenantSchema(db, true);
  const businessId = requireBusinessId(locals);
  const context = await scheduleWriteContext(db, locals, businessId);
  if (!context) return fail(403, { error: 'Schedule access required.' });
  const form = await request.formData();
  const requestId = String(form.get('request_id') ?? '').trim();
  const managerNote = String(form.get('manager_note') ?? '').trim();
  if (!requestId) return fail(400, { error: 'Missing request id.' });

  const existing = await db
    .prepare(`SELECT id, user_id FROM user_schedule_time_off_requests WHERE id = ? AND business_id = ? AND status = 'pending' LIMIT 1`)
    .bind(requestId, businessId)
    .first<{ id: string; user_id: string }>();
  if (!existing) return fail(404, { error: 'That time off request could not be found.' });
  const userAccessFailure = await scheduleUserAccessFailure(db, locals, businessId, existing.user_id);
  if (userAccessFailure) return userAccessFailure;

  const now = Math.floor(Date.now() / 1000);
  const guard = scheduleWriteGuard(context);
  const employeeGuard = scheduleEmployeeWriteGuard(context, 'request_row.user_id');
  const resolved = await db
    .prepare(
      `
      UPDATE user_schedule_time_off_requests AS request_row
      SET status = 'approved',
          manager_note = ?,
          updated_at = ?,
          resolved_at = ?,
          resolved_by_user_id = ?
      WHERE id = ? AND business_id = ? AND status = 'pending'
        AND ${guard.sql} AND ${employeeGuard.sql}
      `
    )
    .bind(managerNote, now, now, locals.userId, requestId, businessId, ...guard.values, ...employeeGuard.values)
    .run();
  if (!resolved.meta.changes) return fail(409, { error: 'That request changed. Refresh and try again.' });
  await recordOperationalEventBestEffort(
    db,
    {
      businessId,
      eventType: 'schedule.time_off.approved',
      category: 'schedule',
      actorUserId: locals.userId,
      targetUserId: existing.user_id,
      subjectType: 'time_off_request',
      subjectId: requestId,
      title: 'Time off approved'
    },
    request
  );

  return { success: true, message: 'Time off approved.' };
}

export async function declineScheduleTimeOffRequest(request: Request, locals: App.Locals) {
  const db = locals.DB;
  if (!db) return fail(503, { error: 'Database not configured.' });
  if (!requireScheduleManager(locals)) return fail(403, { error: 'Admin access required.' });

  await ensureScheduleSchema(db);
  await ensureTenantSchema(db, true);
  const businessId = requireBusinessId(locals);
  const context = await scheduleWriteContext(db, locals, businessId);
  if (!context) return fail(403, { error: 'Schedule access required.' });
  const form = await request.formData();
  const requestId = String(form.get('request_id') ?? '').trim();
  const managerNote = String(form.get('manager_note') ?? '').trim();
  if (!requestId) return fail(400, { error: 'Missing request id.' });

  const existing = await db
    .prepare(`SELECT id, user_id FROM user_schedule_time_off_requests WHERE id = ? AND business_id = ? AND status = 'pending' LIMIT 1`)
    .bind(requestId, businessId)
    .first<{ id: string; user_id: string }>();
  if (!existing) return fail(404, { error: 'That time off request could not be found.' });
  const userAccessFailure = await scheduleUserAccessFailure(db, locals, businessId, existing.user_id);
  if (userAccessFailure) return userAccessFailure;

  const now = Math.floor(Date.now() / 1000);
  const guard = scheduleWriteGuard(context);
  const employeeGuard = scheduleEmployeeWriteGuard(context, 'request_row.user_id');
  const resolved = await db
    .prepare(
      `
      UPDATE user_schedule_time_off_requests AS request_row
      SET status = 'declined',
          manager_note = ?,
          updated_at = ?,
          resolved_at = ?,
          resolved_by_user_id = ?
      WHERE id = ? AND business_id = ? AND status = 'pending'
        AND ${guard.sql} AND ${employeeGuard.sql}
      `
    )
    .bind(managerNote, now, now, locals.userId, requestId, businessId, ...guard.values, ...employeeGuard.values)
    .run();
  if (!resolved.meta.changes) return fail(409, { error: 'That request changed. Refresh and try again.' });
  await recordOperationalEventBestEffort(
    db,
    {
      businessId,
      eventType: 'schedule.time_off.declined',
      category: 'schedule',
      actorUserId: locals.userId,
      targetUserId: existing.user_id,
      subjectType: 'time_off_request',
      subjectId: requestId,
      title: 'Time off declined'
    },
    request
  );

  return { success: true, message: 'Time off declined.' };
}

export async function approveScheduleAvailabilityRequest(request: Request, locals: App.Locals) {
  const db = locals.DB;
  if (!db) return fail(503, { error: 'Database not configured.' });
  if (!requireScheduleManager(locals)) return fail(403, { error: 'Scheduling access required.' });

  await ensureScheduleSchema(db);
  await ensureTenantSchema(db, true);
  const businessId = requireBusinessId(locals);
  const context = await scheduleWriteContext(db, locals, businessId);
  if (!context) return fail(403, { error: 'Schedule access required.' });
  const form = await request.formData();
  const requestId = String(form.get('request_id') ?? '').trim();
  const managerNote = String(form.get('manager_note') ?? '').trim().slice(0, 500);
  if (!requestId) return fail(400, { error: 'Missing request id.' });

  const existing = await db
    .prepare(
      `SELECT id, user_id, availability_json
       FROM user_schedule_availability_requests
       WHERE id = ? AND business_id = ? AND status = 'pending'
       LIMIT 1`
    )
    .bind(requestId, businessId)
    .first<{ id: string; user_id: string; availability_json: string }>();
  if (!existing) return fail(404, { error: 'That availability request could not be found.' });
  const userAccessFailure = await scheduleUserAccessFailure(db, locals, businessId, existing.user_id);
  if (userAccessFailure) return userAccessFailure;

  let parsed: unknown;
  try {
    parsed = JSON.parse(existing.availability_json);
  } catch {
    return fail(400, { error: 'That availability request is invalid.' });
  }
  const normalized = parseScheduleAvailabilityPayload(parsed);
  if (normalized.error) return fail(400, { error: normalized.error });

  const now = Math.floor(Date.now() / 1000);
  const guard = scheduleWriteGuard(context);
  const employeeGuard = scheduleEmployeeWriteGuard(context, 'request_row.user_id');
  const results = await db.batch([
    db
      .prepare(
        `UPDATE user_schedule_availability_requests AS request_row
         SET status = 'approved', manager_note = ?, updated_at = ?, resolved_at = ?, resolved_by_user_id = ?
         WHERE id = ? AND business_id = ? AND status = 'pending' AND availability_json = ?
           AND ${guard.sql} AND ${employeeGuard.sql}`
      )
      .bind(managerNote, now, now, locals.userId, requestId, businessId, existing.availability_json,
        ...guard.values, ...employeeGuard.values),
    // All seven days are supplied; one guarded upsert keeps the review and applied rows atomic.
    db.prepare(`
      INSERT INTO user_schedule_availability (business_id, user_id, weekday, is_available, start_time, end_time, updated_at)
      SELECT ?, ?, CAST(json_extract(day.value, '$.weekday') AS INTEGER),
        CAST(json_extract(day.value, '$.isAvailable') AS INTEGER),
        json_extract(day.value, '$.startTime'), json_extract(day.value, '$.endTime'), ?
      FROM json_each(?) day WHERE changes() = 1
      ON CONFLICT(business_id, user_id, weekday) DO UPDATE SET
        is_available = excluded.is_available, start_time = excluded.start_time,
        end_time = excluded.end_time, updated_at = excluded.updated_at
    `).bind(businessId, existing.user_id, now, JSON.stringify(normalized.rows))
  ]);
  if (!results[0]?.meta?.changes) return fail(409, { error: 'That request changed. Refresh and review it again.' });

  await recordOperationalEventBestEffort(
    db,
    {
      businessId,
      eventType: 'schedule.availability.approved',
      category: 'schedule',
      actorUserId: locals.userId,
      targetUserId: existing.user_id,
      subjectType: 'availability_request',
      subjectId: requestId,
      title: 'Availability change approved'
    },
    request
  );
  return { success: true, message: 'Availability approved.' };
}

export async function declineScheduleAvailabilityRequest(request: Request, locals: App.Locals) {
  const db = locals.DB;
  if (!db) return fail(503, { error: 'Database not configured.' });
  if (!requireScheduleManager(locals)) return fail(403, { error: 'Scheduling access required.' });

  await ensureScheduleSchema(db);
  await ensureTenantSchema(db, true);
  const businessId = requireBusinessId(locals);
  const context = await scheduleWriteContext(db, locals, businessId);
  if (!context) return fail(403, { error: 'Schedule access required.' });
  const form = await request.formData();
  const requestId = String(form.get('request_id') ?? '').trim();
  const managerNote = String(form.get('manager_note') ?? '').trim().slice(0, 500);
  if (!requestId) return fail(400, { error: 'Missing request id.' });

  const existing = await db
    .prepare(
      `SELECT id, user_id
       FROM user_schedule_availability_requests
       WHERE id = ? AND business_id = ? AND status = 'pending'
       LIMIT 1`
    )
    .bind(requestId, businessId)
    .first<{ id: string; user_id: string }>();
  if (!existing) return fail(404, { error: 'That availability request could not be found.' });
  const userAccessFailure = await scheduleUserAccessFailure(db, locals, businessId, existing.user_id);
  if (userAccessFailure) return userAccessFailure;

  const now = Math.floor(Date.now() / 1000);
  const guard = scheduleWriteGuard(context);
  const employeeGuard = scheduleEmployeeWriteGuard(context, 'request_row.user_id');
  const declined = await db
    .prepare(
      `UPDATE user_schedule_availability_requests AS request_row
       SET status = 'declined', manager_note = ?, updated_at = ?, resolved_at = ?, resolved_by_user_id = ?
       WHERE id = ? AND business_id = ? AND status = 'pending'
         AND ${guard.sql} AND ${employeeGuard.sql}`
    )
    .bind(managerNote, now, now, locals.userId, requestId, businessId, ...guard.values, ...employeeGuard.values)
    .run();
  if (!declined.meta.changes) return fail(409, { error: 'That request changed or schedule access was revoked. Refresh and review it again.' });

  await recordOperationalEventBestEffort(
    db,
    {
      businessId,
      eventType: 'schedule.availability.declined',
      category: 'schedule',
      actorUserId: locals.userId,
      targetUserId: existing.user_id,
      subjectType: 'availability_request',
      subjectId: requestId,
      title: 'Availability change declined'
    },
    request
  );
  return { success: true, message: 'Availability declined.' };
}

export async function saveScheduleWeekDraft(request: Request, locals: App.Locals) {
  const db = locals.DB;
  if (!db) return fail(503, { error: 'Database not configured.' });
  if (!requireScheduleManager(locals)) return fail(403, { error: 'Admin access required.' });

  await ensureScheduleSchema(db);
  await ensureTenantSchema(db, true);
  const businessId = requireBusinessId(locals);
  const context = await scheduleWriteContext(db, locals, businessId);
  if (!context) return fail(403, { error: 'Schedule access required.' });

  const form = await request.formData();
  const weekStart = String(form.get('week_start') ?? '').trim() || getBusinessWeekStart(locals.businessTimeZone);
  if (!isCalendarDate(weekStart)) return fail(400, { error: 'Select a valid schedule week.' });
  const submittedDraftVersion = parseScheduleDraftVersion(form);
  const payload = String(form.get('payload') ?? '').trim();
  if (!payload) return fail(400, { error: 'No schedule data was submitted.' });
  const teamPayload = String(form.get('team_payload') ?? '').trim();

  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    return fail(400, { error: 'Schedule data could not be read.' });
  }

  if (!Array.isArray(parsed)) {
    return fail(400, { error: 'Schedule data must be a list of shifts.' });
  }

  const rows: ScheduleDraftRow[] = [];
  const rosterUserIdsFromPayload: string[] = [];
  const departmentScope = context.scope;
  const departments = departmentScope.allDepartments;
  const roleOptionsByDepartment = await loadScheduleRoleOptionsByDepartment(db, businessId);
  for (const entry of parsed) {
    if (!entry || typeof entry !== 'object') continue;
    const row = entry as Record<string, unknown>;
    const id = normalizeScheduleShiftId(row.id);
    const shiftDate = String(row.shiftDate ?? '').trim();
    const userId = String(row.userId ?? '').trim();
    const department = String(row.department ?? '').trim();
    const role = String(row.role ?? '').trim();
    const detail = String(row.detail ?? '').trim();
    const startTime = String(row.startTime ?? '').trim();
    const endLabel = String(row.endLabel ?? '').trim();
    const breakMinutes = Math.max(0, Math.round(Number(row.breakMinutes ?? 0) || 0));
    const notes = String(row.notes ?? '').trim();

    if (!shiftDate && !userId && !department && !role && !startTime && !detail && !endLabel && !notes) {
      continue;
    }

    if (!shiftDate || !userId || !department || !role || !startTime) {
      return fail(400, { error: 'Every shift needs a date, employee, department, role, and start time.' });
    }
    if (!isDateInWeek(shiftDate, weekStart)) {
      return fail(400, { error: 'Every shift must stay inside the selected week.' });
    }

    if (!isValidScheduleDepartment(department, departments)) {
      return fail(400, { error: `Invalid department on ${shiftDate}.` });
    }
    if (!departmentScope.allowedSet.has(department)) {
      return fail(403, { error: `${department} is outside your schedule access.` });
    }

    if (!roleIsAllowed(roleOptionsByDepartment, department, role)) {
      return fail(400, { error: `Invalid role for ${department} on ${shiftDate}.` });
    }

    rows.push({
      id,
      shiftDate,
      userId,
      department,
      role,
      detail,
      startTime,
      endLabel,
      breakMinutes,
      notes
    });
  }

  const assignmentError = await validateScheduleAssignments(
    db,
    rows.map((row) => ({
      userId: row.userId,
      department: row.department as ScheduleDepartment,
      role: row.role,
      shiftDate: row.shiftDate
    })),
    businessId
  );
  if (assignmentError) {
    return fail(400, { error: assignmentError });
  }

  if (teamPayload) {
    let parsedTeam: unknown;
    try {
      parsedTeam = JSON.parse(teamPayload);
    } catch {
      return fail(400, { error: 'Team data could not be read.' });
    }
    if (!Array.isArray(parsedTeam)) {
      return fail(400, { error: 'Team data must be a list of employees.' });
    }
    for (const value of parsedTeam) {
      const userId = String(value ?? '').trim();
      if (userId) rosterUserIdsFromPayload.push(userId);
    }
  }

  const week = await getOrCreateScheduleWeek(db, weekStart, locals.userId, businessId, context);
  if (!week) return fail(409, { error: 'Schedule access changed. Reload before editing this week.' });
  const expectedDraftVersion = submittedDraftVersion ?? week.draftVersion;
  const now = Math.floor(Date.now() / 1000);
  const shiftUserIds = rows.map((row) => row.userId);
  const rosterUserIds = Array.from(new Set([...rosterUserIdsFromPayload, ...shiftUserIds]));
  if (rosterUserIds.length > 0) {
    const assignableById = await loadScheduleAssignableUsersById(db, rosterUserIds, businessId);
    for (const userId of rosterUserIds) {
      if (!assignableById.has(userId)) {
        return fail(400, { error: 'One or more scheduled employees are no longer active.' });
      }
    }
  }

  const existingRosterUserIds = departmentScope.hasAllAccess
    ? []
    : (
        await db
          .prepare(`SELECT user_id FROM schedule_draft_week_team WHERE week_id = ? AND business_id = ?`)
          .bind(week.id, businessId)
          .all<{ user_id: string }>()
      ).results ?? [];
  const saved = await replaceScheduleDraftWeekDataAtomic(
    db,
    {
      weekId: week.id,
      businessId,
      rows: toShiftInsertRows(rows),
      rosterUserIds: departmentScope.hasAllAccess
        ? rosterUserIds
        : Array.from(new Set([...existingRosterUserIds.map((row) => row.user_id), ...rosterUserIds])),
      allowedDepartments: departmentScope.allowedDepartments,
      hasAllAccess: departmentScope.hasAllAccess,
      updatedBy: locals.userId,
      now,
      expectedDraftVersion,
      context
    }
  );

  if (!saved) {
    await removeUnusedCreatedScheduleWeek(db, week, businessId);
    return fail(409, { error: 'This schedule changed in another session. Reload before editing it again.' });
  }

  return { success: true, draftVersion: saved.draftVersion };
}

async function saveScheduleWeekDraftFromForm(
  db: DB,
  form: FormData,
  locals: App.Locals,
  businessId: string,
  context: ScheduleWriteContext
) {
  const weekStart = String(form.get('week_start') ?? '').trim() || getBusinessWeekStart(locals.businessTimeZone);
  if (!isCalendarDate(weekStart)) return { ok: false as const, failure: fail(400, { error: 'Select a valid schedule week.' }) };
  const submittedDraftVersion = parseScheduleDraftVersion(form);
  const payload = String(form.get('payload') ?? '').trim();
  if (!payload) return { ok: false as const, failure: fail(400, { error: 'No schedule data was submitted.' }) };
  const teamPayload = String(form.get('team_payload') ?? '').trim();

  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    return { ok: false as const, failure: fail(400, { error: 'Schedule data could not be read.' }) };
  }

  if (!Array.isArray(parsed)) {
    return { ok: false as const, failure: fail(400, { error: 'Schedule data must be a list of shifts.' }) };
  }

  const rows: ScheduleDraftRow[] = [];
  const rosterUserIdsFromPayload: string[] = [];
  const departmentScope = context.scope;
  const departments = departmentScope.allDepartments;
  const roleOptionsByDepartment = await loadScheduleRoleOptionsByDepartment(db, businessId);
  for (const entry of parsed) {
    if (!entry || typeof entry !== 'object') continue;
    const row = entry as Record<string, unknown>;
    const id = normalizeScheduleShiftId(row.id);
    const shiftDate = String(row.shiftDate ?? '').trim();
    const userId = String(row.userId ?? '').trim();
    const department = String(row.department ?? '').trim();
    const role = String(row.role ?? '').trim();
    const detail = String(row.detail ?? '').trim();
    const startTime = String(row.startTime ?? '').trim();
    const endLabel = String(row.endLabel ?? '').trim();
    const breakMinutes = Math.max(0, Math.round(Number(row.breakMinutes ?? 0) || 0));
    const notes = String(row.notes ?? '').trim();

    if (!shiftDate && !userId && !department && !role && !startTime && !detail && !endLabel && !notes) {
      continue;
    }

    if (!shiftDate || !userId || !department || !role || !startTime) {
      return {
        ok: false as const,
        failure: fail(400, { error: 'Every shift needs a date, employee, department, role, and start time.' })
      };
    }
    if (!isDateInWeek(shiftDate, weekStart)) {
      return {
        ok: false as const,
        failure: fail(400, { error: 'Every shift must stay inside the selected week.' })
      };
    }

    if (!isValidScheduleDepartment(department, departments)) {
      return { ok: false as const, failure: fail(400, { error: `Invalid department on ${shiftDate}.` }) };
    }
    if (!departmentScope.allowedSet.has(department)) {
      return {
        ok: false as const,
        failure: fail(403, { error: `${department} is outside your schedule access.` })
      };
    }

    if (!roleIsAllowed(roleOptionsByDepartment, department, role)) {
      return { ok: false as const, failure: fail(400, { error: `Invalid role for ${department} on ${shiftDate}.` }) };
    }

    rows.push({
      id,
      shiftDate,
      userId,
      department,
      role,
      detail,
      startTime,
      endLabel,
      breakMinutes,
      notes
    });
  }

  const assignmentError = await validateScheduleAssignments(
    db,
    rows.map((row) => ({
      userId: row.userId,
      department: row.department as ScheduleDepartment,
      role: row.role,
      shiftDate: row.shiftDate
    })),
    businessId
  );
  if (assignmentError) {
    return { ok: false as const, failure: fail(400, { error: assignmentError }) };
  }

  if (teamPayload) {
    let parsedTeam: unknown;
    try {
      parsedTeam = JSON.parse(teamPayload);
    } catch {
      return { ok: false as const, failure: fail(400, { error: 'Team data could not be read.' }) };
    }
    if (!Array.isArray(parsedTeam)) {
      return { ok: false as const, failure: fail(400, { error: 'Team data must be a list of employees.' }) };
    }
    for (const value of parsedTeam) {
      const userId = String(value ?? '').trim();
      if (userId) rosterUserIdsFromPayload.push(userId);
    }
  }

  const week = await getOrCreateScheduleWeek(db, weekStart, locals.userId ?? null, businessId, context);
  if (!week) return { ok: false as const, failure: fail(409, { error: 'Schedule access changed. Reload before publishing.' }) };
  const expectedDraftVersion = submittedDraftVersion ?? week.draftVersion;
  const now = Math.floor(Date.now() / 1000);
  const shiftUserIds = rows.map((row) => row.userId);
  const rosterUserIds = Array.from(new Set([...rosterUserIdsFromPayload, ...shiftUserIds]));
  if (rosterUserIds.length > 0) {
    const assignableById = await loadScheduleAssignableUsersById(db, rosterUserIds, businessId);
    for (const userId of rosterUserIds) {
      if (!assignableById.has(userId)) {
        return { ok: false as const, failure: fail(400, { error: 'One or more scheduled employees are no longer active.' }) };
      }
    }
  }

  const existingRosterUserIds = departmentScope.hasAllAccess
    ? []
    : (
        await db
          .prepare(`SELECT user_id FROM schedule_draft_week_team WHERE week_id = ? AND business_id = ?`)
          .bind(week.id, businessId)
          .all<{ user_id: string }>()
      ).results ?? [];
  const saved = await replaceScheduleDraftWeekDataAtomic(
    db,
    {
      weekId: week.id,
      businessId,
      rows: toShiftInsertRows(rows),
      rosterUserIds: departmentScope.hasAllAccess
        ? rosterUserIds
        : Array.from(new Set([...existingRosterUserIds.map((row) => row.user_id), ...rosterUserIds])),
      allowedDepartments: departmentScope.allowedDepartments,
      hasAllAccess: departmentScope.hasAllAccess,
      updatedBy: locals.userId,
      now,
      expectedDraftVersion,
      context
    }
  );

  if (!saved) {
    await removeUnusedCreatedScheduleWeek(db, week, businessId);
    return {
      ok: false as const,
      failure: fail(409, { error: 'This schedule changed in another session. Reload before editing it again.' })
    };
  }

  return {
    ok: true as const,
    week: {
      ...week,
      draftVersion: saved.draftVersion,
      hasUnpublishedChanges: true,
      draftUpdatedAt: now
    }
  };
}

export async function createScheduleOpenShift(request: Request, locals: App.Locals) {
  const db = locals.DB;
  if (!db) return fail(503, { error: 'Database not configured.' });
  if (!requireScheduleManager(locals)) return fail(403, { error: 'Admin access required.' });

  await ensureScheduleSchema(db);
  await ensureTenantSchema(db, true);
  const businessId = requireBusinessId(locals);
  const context = await scheduleWriteContext(db, locals, businessId);
  if (!context) return fail(403, { error: 'Schedule access required.' });
  const form = await request.formData();
  const weekStart = String(form.get('week_start') ?? '').trim() || getBusinessWeekStart(locals.businessTimeZone);
  if (!isCalendarDate(weekStart)) return fail(400, { error: 'Select a valid schedule week.' });
  const submittedDraftVersion = parseScheduleDraftVersion(form);
  const shiftDate = String(form.get('shift_date') ?? '').trim();
  const department = String(form.get('department') ?? '').trim() as ScheduleDepartment;
  const role = String(form.get('role') ?? '').trim();
  const detail = String(form.get('detail') ?? '').trim();
  const startTime = String(form.get('start_time') ?? '').trim();
  const endLabel = String(form.get('end_label') ?? '').trim();
  const breakMinutes = Math.max(0, Math.round(Number(form.get('break_minutes') ?? 0) || 0));
  const notes = String(form.get('notes') ?? '').trim();

  if (!shiftDate || !department || !role || !startTime) {
    return fail(400, { error: 'Date, department, role, and start time are required.' });
  }
  if (!isDateInWeek(shiftDate, weekStart)) {
    return fail(400, { error: 'Open shift date must be inside the selected week.' });
  }
  if (!isTimeLabel(startTime)) {
    return fail(400, { error: 'Open shift start time must be a valid time.' });
  }
  if (endLabel && !isTimeLabel(endLabel) && !scheduleEndLabels.includes(endLabel as (typeof scheduleEndLabels)[number])) {
    return fail(400, { error: 'Open shift end must be a valid time, BD, or Close.' });
  }

  const departments = await loadScheduleDepartments(db, businessId);
  if (!isValidScheduleDepartment(department, departments)) {
    return fail(400, { error: 'Invalid department.' });
  }
  const departmentAccessFailure = await scheduleDepartmentAccessFailure(db, locals, businessId, department);
  if (departmentAccessFailure) return departmentAccessFailure;
  const roleOptionsByDepartment = await loadScheduleRoleOptionsByDepartment(db, businessId);
  if (!roleIsAllowed(roleOptionsByDepartment, department, role)) {
    return fail(400, { error: 'Invalid role for that department.' });
  }

  const week = await getOrCreateScheduleWeek(db, weekStart, locals.userId, businessId, context);
  if (!week) return fail(409, { error: 'Schedule access changed. Reload before adding the open shift.' });
  if (submittedDraftVersion !== null && submittedDraftVersion !== week.draftVersion) {
    return fail(409, { error: 'This schedule changed in another session. Reload before adding the open shift.' });
  }
  if (!await ensureScheduleDraftInitialized(db, week.id, businessId, context)) {
    await removeUnusedCreatedScheduleWeek(db, week, businessId);
    return fail(409, { error: 'Schedule access changed. Reload before adding the open shift.' });
  }
  const maxSort = await db
    .prepare(
      `SELECT COALESCE(MAX(sort_order), -1) AS max_sort FROM schedule_draft_open_shifts WHERE week_id = ? AND shift_date = ? AND business_id = ?`
    )
    .bind(week.id, shiftDate, businessId)
    .first<{ max_sort: number }>();
  const now = Math.floor(Date.now() / 1000);
  const writeToken = crypto.randomUUID();
  const guard = scheduleWriteGuard(context);
  const results = await db.batch([
    db
      .prepare(
        `UPDATE schedule_weeks
         SET draft_write_token = ?
         WHERE id = ? AND business_id = ? AND draft_version = ? AND draft_write_token IS NULL AND ${guard.sql}`
      )
      .bind(writeToken, week.id, businessId, week.draftVersion, ...guard.values),
    db
      .prepare(
        `
        INSERT INTO schedule_draft_open_shifts (
          id, week_id, shift_date, department, role, detail, start_time, end_label,
          break_minutes, notes, sort_order, created_at, updated_at, business_id
        )
        SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
        FROM schedule_weeks
        WHERE id = ? AND business_id = ? AND draft_write_token = ?
        `
      )
      .bind(
        crypto.randomUUID(),
        week.id,
        shiftDate,
        department,
        role,
        detail,
        startTime,
        endLabel,
        breakMinutes,
        notes,
        (maxSort?.max_sort ?? -1) + 1,
        now,
        now,
        businessId,
        week.id,
        businessId,
        writeToken
      ),
    db
      .prepare(
        `
        UPDATE schedule_weeks
        SET draft_version = draft_version + 1,
          has_unpublished_changes = 1,
          draft_updated_at = ?,
          draft_updated_by = ?,
          updated_at = ?,
          updated_by = ?,
          draft_write_token = NULL
        WHERE id = ? AND business_id = ? AND draft_write_token = ?
        `
      )
      .bind(now, locals.userId, now, locals.userId, week.id, businessId, writeToken)
  ]);
  if (Number(results[0]?.meta?.changes ?? 0) !== 1) {
    await removeUnusedCreatedScheduleWeek(db, week, businessId);
    return fail(409, { error: 'This schedule changed in another session. Reload before adding the open shift.' });
  }

  return { success: true, message: 'Open shift added.' };
}

export async function deleteScheduleOpenShift(request: Request, locals: App.Locals) {
  const db = locals.DB;
  if (!db) return fail(503, { error: 'Database not configured.' });
  if (!requireScheduleManager(locals)) return fail(403, { error: 'Admin access required.' });

  await ensureScheduleSchema(db);
  const businessId = requireBusinessId(locals);
  const context = await scheduleWriteContext(db, locals, businessId);
  if (!context) return fail(403, { error: 'Schedule access required.' });
  const form = await request.formData();
  const id = String(form.get('open_shift_id') ?? '').trim();
  const submittedDraftVersion = parseScheduleDraftVersion(form);
  if (!id) return fail(400, { error: 'Missing open shift id.' });

  const shift = await db
    .prepare(
      `
      SELECT shift.week_id, shift.department, week.draft_version
      FROM schedule_draft_open_shifts shift
      JOIN schedule_weeks week ON week.id = shift.week_id AND week.business_id = shift.business_id
      WHERE shift.id = ? AND shift.business_id = ?
      LIMIT 1
      `
    )
    .bind(id, businessId)
    .first<{ week_id: string; department: string; draft_version: number }>();
  if (!shift) return fail(404, { error: 'That open shift could not be found.' });
  if (submittedDraftVersion !== null && submittedDraftVersion !== shift.draft_version) {
    return fail(409, { error: 'This schedule changed in another session. Reload before removing the open shift.' });
  }
  const departmentAccessFailure = await scheduleDepartmentAccessFailure(db, locals, businessId, shift.department);
  if (departmentAccessFailure) return departmentAccessFailure;

  const now = Math.floor(Date.now() / 1000);
  const writeToken = crypto.randomUUID();
  const guard = scheduleWriteGuard(context);
  const departmentGuard = scheduleDepartmentWriteGuard(context, 'shift_scope.department');
  const results = await db.batch([
    db
      .prepare(
        `UPDATE schedule_weeks
         SET draft_write_token = ?
         WHERE id = ? AND business_id = ? AND draft_version = ? AND draft_write_token IS NULL AND ${guard.sql}
           AND EXISTS (SELECT 1 FROM schedule_draft_open_shifts shift_scope
             WHERE shift_scope.id = ? AND shift_scope.week_id = ? AND shift_scope.business_id = ?
               AND ${departmentGuard.sql})`
      )
      .bind(writeToken, shift.week_id, businessId, shift.draft_version, ...guard.values,
        id, shift.week_id, businessId, ...departmentGuard.values),
    db
      .prepare(
        `
        DELETE FROM schedule_draft_open_shifts
        WHERE id = ? AND week_id = ? AND business_id = ?
          AND EXISTS (
            SELECT 1 FROM schedule_weeks
            WHERE id = ? AND business_id = ? AND draft_write_token = ?
          )
        `
      )
      .bind(id, shift.week_id, businessId, shift.week_id, businessId, writeToken),
    db
      .prepare(
        `
        UPDATE schedule_weeks
        SET draft_version = draft_version + 1,
          has_unpublished_changes = 1,
          draft_updated_at = ?,
          draft_updated_by = ?,
          updated_at = ?,
          updated_by = ?,
          draft_write_token = NULL
        WHERE id = ? AND business_id = ? AND draft_write_token = ?
        `
      )
      .bind(now, locals.userId, now, locals.userId, shift.week_id, businessId, writeToken)
  ]);
  if (Number(results[0]?.meta?.changes ?? 0) !== 1) {
    return fail(409, { error: 'This schedule changed in another session. Reload before removing the open shift.' });
  }
  return { success: true, message: 'Open shift removed.' };
}

function publicationTeamScope(departments: string | null, alias: string) {
  if (departments === null) return { sql: '', bindings: [] as string[] };
  return {
    sql: ` AND ${alias}.user_id IN (
      SELECT user_id FROM user_schedule_departments
      WHERE business_id = schedule_weeks.business_id AND department IN (SELECT value FROM json_each(?))
      UNION SELECT user_id FROM schedule_draft_shifts
      WHERE week_id = schedule_weeks.id AND business_id = schedule_weeks.business_id
        AND department IN (SELECT value FROM json_each(?))
    )`,
    bindings: [departments, departments]
  };
}

function schedulePublicationDifference(departments: string | null = null) {
  const bindings: string[] = [];
  const pairs = [
    ['schedule_draft_shifts', 'schedule_shifts', 'id, shift_date, user_id, department, role, detail, start_time, end_label, break_minutes, notes, sort_order'],
    ['schedule_draft_open_shifts', 'schedule_open_shifts', 'id, shift_date, department, role, detail, start_time, end_label, break_minutes, notes, sort_order'],
    ['schedule_draft_week_team', 'schedule_week_team', 'user_id, sort_order']
  ];
  const select = (table: string, columns: string) => {
    let filter = '';
    if (departments !== null) {
      if (table.endsWith('week_team')) {
        const scope = publicationTeamScope(departments, 'entry');
        filter = scope.sql; bindings.push(...scope.bindings);
      } else {
        filter = ' AND department IN (SELECT value FROM json_each(?))'; bindings.push(departments);
      }
    }
    return `SELECT ${columns} FROM ${table} entry
      WHERE week_id = schedule_weeks.id AND business_id = schedule_weeks.business_id${filter}`;
  };
  const differences = pairs.flatMap(([draft, live, columns]) => [
    `EXISTS (${select(draft, columns)} EXCEPT ${select(live, columns)})`,
    `EXISTS (${select(live, columns)} EXCEPT ${select(draft, columns)})`
  ]);
  return { sql: differences.join(' OR '), bindings };
}

export async function publishScheduleWeek(request: Request, locals: App.Locals) {
  const db = locals.DB;
  if (!db) return fail(503, { error: 'Database not configured.' });
  if (!requireScheduleManager(locals)) return fail(403, { error: 'Admin access required.' });

  await ensureScheduleSchema(db);
  await ensureTenantSchema(db, true);
  const businessId = requireBusinessId(locals);
  const context = await scheduleWriteContext(db, locals, businessId);
  if (!context) return fail(403, { error: 'Schedule access required.' });
  const departmentAccess = context.scope;
  if (departmentAccess.allowedDepartments.length === 0) return fail(403, { error: 'Scheduling department access required.' });
  const departments = departmentAccess.hasAllAccess ? null : JSON.stringify(departmentAccess.allowedDepartments);
  const form = await request.formData();
  const weekStart = String(form.get('week_start') ?? '').trim();
  if (!isCalendarDate(weekStart)) return fail(400, { error: 'Select a valid schedule week.' });
  const payload = String(form.get('payload') ?? '').trim();
  const submittedDraftVersion = parseScheduleDraftVersion(form);
  const week = payload
    ? await saveScheduleWeekDraftFromForm(db, form, locals, businessId, context)
    : await (async () => {
        const existing = await getOrCreateScheduleWeek(db, weekStart, locals.userId, businessId, context);
        if (!existing) {
          return { ok: false as const, failure: fail(409, { error: 'Schedule access changed. Reload before publishing.' }) };
        }
        if (
          submittedDraftVersion !== null &&
          submittedDraftVersion !== existing.draftVersion
        ) {
          return {
            ok: false as const,
            failure: fail(409, { error: 'This schedule changed in another session. Reload before publishing.' })
          };
        }
        if (!await ensureScheduleDraftInitialized(db, existing.id, businessId, context)) {
          await removeUnusedCreatedScheduleWeek(db, existing, businessId);
          return { ok: false as const, failure: fail(409, { error: 'Schedule access changed. Reload before publishing.' }) };
        }
        return { ok: true as const, week: existing };
      })();
  if (!week.ok) return week.failure;

  // Compare business fields, not write timestamps, so retrying Publish cannot create a new version.
  const difference = schedulePublicationDifference(departments);
  const pending = await db.prepare(`SELECT (${difference.sql}) AS changed FROM schedule_weeks WHERE id = ? AND business_id = ?`)
    .bind(...difference.bindings, week.week.id, businessId).first<{ changed: number }>();
  if (week.week.status === 'published' && pending?.changed === 0) {
    return { success: true, draftVersion: week.week.draftVersion, publishedVersion: week.week.publishedVersion,
      hasUnpublishedChanges: week.week.hasUnpublishedChanges, message: 'Already published.' };
  }

  const publishValidation = await validatePublishWeek(
    db,
    week.week.id,
    weekStart,
    businessId,
    'schedule_draft_shifts',
    'schedule_draft_open_shifts',
    departments
  );
  if (publishValidation.errors.length > 0) {
    await removeUnusedCreatedScheduleWeek(db, week.week, businessId);
    return fail(400, {
      error: summarizePublishIssues('Cannot publish schedule: ', publishValidation.errors)
    });
  }

  const now = Math.floor(Date.now() / 1000);
  const publishWriteToken = crypto.randomUUID();
  const accessGuard = scheduleWriteGuard(context);
  const publishPreparationStatements = [
    db
      .prepare(
        `
        UPDATE schedule_weeks
        SET draft_write_token = ?
        WHERE id = ? AND business_id = ?
          AND draft_version = ?
          AND draft_write_token IS NULL
          AND (status <> 'published' OR (${difference.sql}))
          AND ${accessGuard.sql}
        `
      )
      .bind(publishWriteToken, week.week.id, businessId, week.week.draftVersion, ...difference.bindings, ...accessGuard.values),
    db
      .prepare(
        `
        DELETE FROM schedule_shift_offers
        WHERE business_id = ?
          AND shift_id IN (
            SELECT live.id
            FROM schedule_shifts live
            JOIN schedule_draft_shifts draft
              ON draft.id = live.id
             AND draft.week_id = live.week_id
             AND draft.business_id = live.business_id
            WHERE live.week_id = ? AND live.business_id = ?
              AND (? IS NULL OR live.department IN (SELECT value FROM json_each(?)))
              AND (
                live.shift_date <> draft.shift_date OR
                live.user_id <> draft.user_id OR
                live.department <> draft.department OR
                live.role <> draft.role OR
                live.start_time <> draft.start_time OR
                live.end_label <> draft.end_label
              )
          )
          AND EXISTS (
            SELECT 1 FROM schedule_weeks
            WHERE id = ? AND business_id = ? AND draft_write_token = ?
          )
        `
      )
      .bind(businessId, week.week.id, businessId, departments, departments, week.week.id, businessId, publishWriteToken),
    db
      .prepare(
        `
        DELETE FROM schedule_shifts
        WHERE week_id = ? AND business_id = ?
          AND (? IS NULL OR department IN (SELECT value FROM json_each(?)))
          AND id NOT IN (
            SELECT id FROM schedule_draft_shifts
            WHERE week_id = ? AND business_id = ?
          )
          AND EXISTS (
            SELECT 1 FROM schedule_weeks
            WHERE id = ? AND business_id = ? AND draft_write_token = ?
          )
        `
      )
      .bind(week.week.id, businessId, departments, departments, week.week.id, businessId, week.week.id, businessId, publishWriteToken),
    db
      .prepare(
        `
        INSERT INTO schedule_shifts (
          id, week_id, shift_date, user_id, department, role, detail,
          start_time, end_label, break_minutes, notes, sort_order,
          created_at, updated_at, business_id
        )
        SELECT
          id, week_id, shift_date, user_id, department, role, detail,
          start_time, end_label, break_minutes, notes, sort_order,
          created_at, ?, business_id
        FROM schedule_draft_shifts
        WHERE week_id = ? AND business_id = ?
          AND (? IS NULL OR department IN (SELECT value FROM json_each(?)))
          AND EXISTS (
            SELECT 1 FROM schedule_weeks
            WHERE id = ? AND business_id = ? AND draft_write_token = ?
          )
        ON CONFLICT(id) DO UPDATE SET
          shift_date = excluded.shift_date,
          user_id = excluded.user_id,
          department = excluded.department,
          role = excluded.role,
          detail = excluded.detail,
          start_time = excluded.start_time,
          end_label = excluded.end_label,
          break_minutes = excluded.break_minutes,
          notes = excluded.notes,
          sort_order = excluded.sort_order,
          updated_at = excluded.updated_at
        WHERE schedule_shifts.week_id = excluded.week_id
          AND schedule_shifts.business_id = excluded.business_id
        `
      )
      .bind(now, week.week.id, businessId, departments, departments, week.week.id, businessId, publishWriteToken),
    db
      .prepare(
        `
        DELETE FROM schedule_open_shift_requests
        WHERE business_id = ?
          AND open_shift_id IN (
            SELECT live.id
            FROM schedule_open_shifts live
            JOIN schedule_draft_open_shifts draft
              ON draft.id = live.id
             AND draft.week_id = live.week_id
             AND draft.business_id = live.business_id
            WHERE live.week_id = ? AND live.business_id = ?
              AND (? IS NULL OR live.department IN (SELECT value FROM json_each(?)))
              AND (
                live.shift_date <> draft.shift_date OR
                live.department <> draft.department OR
                live.role <> draft.role OR
                live.start_time <> draft.start_time OR
                live.end_label <> draft.end_label
              )
          )
          AND EXISTS (
            SELECT 1 FROM schedule_weeks
            WHERE id = ? AND business_id = ? AND draft_write_token = ?
          )
        `
      )
      .bind(businessId, week.week.id, businessId, departments, departments, week.week.id, businessId, publishWriteToken),
    db
      .prepare(
        `
        DELETE FROM schedule_open_shifts
        WHERE week_id = ? AND business_id = ?
          AND (? IS NULL OR department IN (SELECT value FROM json_each(?)))
          AND id NOT IN (
            SELECT id FROM schedule_draft_open_shifts
            WHERE week_id = ? AND business_id = ?
          )
          AND EXISTS (
            SELECT 1 FROM schedule_weeks
            WHERE id = ? AND business_id = ? AND draft_write_token = ?
          )
        `
      )
      .bind(week.week.id, businessId, departments, departments, week.week.id, businessId, week.week.id, businessId, publishWriteToken),
    db
      .prepare(
        `
        INSERT INTO schedule_open_shifts (
          id, week_id, shift_date, department, role, detail, start_time,
          end_label, break_minutes, notes, sort_order, created_at, updated_at, business_id
        )
        SELECT
          id, week_id, shift_date, department, role, detail, start_time,
          end_label, break_minutes, notes, sort_order, created_at, ?, business_id
        FROM schedule_draft_open_shifts
        WHERE week_id = ? AND business_id = ?
          AND (? IS NULL OR department IN (SELECT value FROM json_each(?)))
          AND EXISTS (
            SELECT 1 FROM schedule_weeks
            WHERE id = ? AND business_id = ? AND draft_write_token = ?
          )
        ON CONFLICT(id) DO UPDATE SET
          shift_date = excluded.shift_date,
          department = excluded.department,
          role = excluded.role,
          detail = excluded.detail,
          start_time = excluded.start_time,
          end_label = excluded.end_label,
          break_minutes = excluded.break_minutes,
          notes = excluded.notes,
          sort_order = excluded.sort_order,
          updated_at = excluded.updated_at
        WHERE schedule_open_shifts.week_id = excluded.week_id
          AND schedule_open_shifts.business_id = excluded.business_id
        `
      )
      .bind(now, week.week.id, businessId, departments, departments, week.week.id, businessId, publishWriteToken),
    db
      .prepare(
        `
        DELETE FROM schedule_week_team
        WHERE week_id = ? AND business_id = ?
          AND EXISTS (
            SELECT 1 FROM schedule_weeks
            WHERE id = ? AND business_id = ? AND draft_write_token = ?
              ${publicationTeamScope(departments, 'schedule_week_team').sql}
          )
        `
      )
      .bind(week.week.id, businessId, week.week.id, businessId, publishWriteToken,
        ...publicationTeamScope(departments, 'schedule_week_team').bindings),
    db
      .prepare(
        `
        INSERT INTO schedule_week_team (week_id, user_id, sort_order, created_at, updated_at, business_id)
        SELECT week_id, user_id, sort_order, created_at, ?, business_id
        FROM schedule_draft_week_team
        WHERE week_id = ? AND business_id = ?
          AND EXISTS (
            SELECT 1 FROM schedule_weeks
            WHERE id = ? AND business_id = ? AND draft_write_token = ?
              ${publicationTeamScope(departments, 'schedule_draft_week_team').sql}
          )
        `
      )
      .bind(now, week.week.id, businessId, week.week.id, businessId, publishWriteToken,
        ...publicationTeamScope(departments, 'schedule_draft_week_team').bindings)
  ];
  const publishStatement = db
    .prepare(
      `
      UPDATE schedule_weeks
      SET status = 'published',
        published_at = ?,
        published_version = published_version + 1,
        has_unpublished_changes = CASE WHEN ${schedulePublicationDifference().sql} THEN 1 ELSE 0 END,
        updated_at = ?,
        updated_by = ?,
        draft_write_token = NULL
      WHERE id = ? AND business_id = ? AND draft_write_token = ?
      `
    )
    .bind(now, now, locals.userId, week.week.id, businessId, publishWriteToken);

  const publishResults = await recordSchedulePublishSnapshot(
    db,
    businessId,
    week.week.id,
    weekStart,
    locals.userId,
    now,
    publishWriteToken,
    '',
    [publishStatement],
    publishPreparationStatements
  );
  if (Number(publishResults[0]?.meta?.changes ?? 0) !== 1) {
    await removeUnusedCreatedScheduleWeek(db, week.week, businessId);
    return fail(409, { error: 'This schedule changed while it was being published. Reload and try again.' });
  }
  const publishedState = await db.prepare(`SELECT published_version, has_unpublished_changes FROM schedule_weeks WHERE id = ? AND business_id = ?`)
    .bind(week.week.id, businessId).first<{ published_version: number; has_unpublished_changes: number }>();
  await recordOperationalEventBestEffort(
    db,
    {
      businessId,
      eventType: 'schedule.published',
      category: 'schedule',
      actorUserId: locals.userId,
      subjectType: 'schedule_week',
      subjectId: week.week.id,
      title: 'Schedule published',
      dedupeKey: `schedule.published:${week.week.id}:${publishWriteToken}`,
      payload: {
        weekStart,
        ...(departments === null ? {} : { departments: departmentAccess.allowedDepartments }),
        warningCount: publishValidation.warnings.length
      }
    },
    request
  );

  const warningSummary = summarizePublishIssues('Published with warning: ', publishValidation.warnings);
  return {
    success: true,
    draftVersion: week.week.draftVersion,
    publishedVersion: publishedState?.published_version ?? week.week.publishedVersion + 1,
    hasUnpublishedChanges: publishedState?.has_unpublished_changes === 1,
    message: warningSummary || 'Schedule published.'
  };
}

export async function copyPreviousScheduleWeek(request: Request, locals: App.Locals) {
  const db = locals.DB;
  if (!db) return fail(503, { error: 'Database not configured.' });
  if (!requireScheduleManager(locals)) return fail(403, { error: 'Admin access required.' });
  const businessId = requireBusinessId(locals);

  await ensureScheduleSchema(db);
  const context = await scheduleWriteContext(db, locals, businessId);
  if (!context) return fail(403, { error: 'Schedule access required.' });

  const form = await request.formData();
  const weekStart = String(form.get('week_start') ?? '').trim();
  const submittedDraftVersion = parseScheduleDraftVersion(form);
  if (!isCalendarDate(weekStart)) return fail(400, { error: 'Select a valid schedule week.' });

  const previousWeekStart = addDays(weekStart, -7);
  const source = await loadScheduleWeek(db, previousWeekStart, { publishedOnly: true, businessId });
  if (!source.week || source.shifts.length === 0) {
    return fail(400, { error: 'No previous week schedule was found to paste into this week.' });
  }
  const departmentScope = context.scope;
  const scopedSourceShifts = source.shifts.filter((shift) => departmentScope.allowedSet.has(shift.department));
  if (scopedSourceShifts.length === 0) {
    return fail(400, { error: 'No previous week shifts were found in your departments.' });
  }
  const departments = await loadScheduleDepartments(db, businessId);
  if (scopedSourceShifts.some((shift) => !isValidScheduleDepartment(shift.department, departments))) {
    return fail(400, { error: 'The previous week has a shift with an invalid department.' });
  }

  const copiedAssignments = scopedSourceShifts.map((shift) => {
      const dayOffset = Math.round(
        (new Date(`${shift.shiftDate}T00:00:00`).getTime() -
          new Date(`${previousWeekStart}T00:00:00`).getTime()) /
          86400000
      );

      return {
        userId: shift.userId,
        department: shift.department as ScheduleDepartment,
        role: shift.role,
        shiftDate: addDays(weekStart, dayOffset)
      };
    });

  const copyError = await validateScheduleAssignments(db, copiedAssignments, businessId);
  if (copyError) {
    return fail(400, { error: copyError });
  }

  const targetWeek = await getOrCreateScheduleWeek(db, weekStart, locals.userId, businessId, context);
  if (!targetWeek) return fail(409, { error: 'Schedule access changed. Reload before copying the week again.' });
  if (submittedDraftVersion !== null && submittedDraftVersion !== targetWeek.draftVersion) {
    return fail(409, { error: 'This schedule changed in another session. Reload before copying the week again.' });
  }
  if (!await ensureScheduleDraftInitialized(db, targetWeek.id, businessId, context)) {
    await removeUnusedCreatedScheduleWeek(db, targetWeek, businessId);
    return fail(409, { error: 'Schedule access changed. Reload before copying the week again.' });
  }
  const now = Math.floor(Date.now() / 1000);
  const copiedRows = toCopiedShiftInsertRows(scopedSourceShifts, previousWeekStart, weekStart);

  const currentRoster = await db
    .prepare(`SELECT user_id FROM schedule_draft_week_team WHERE week_id = ? AND business_id = ?`)
    .bind(targetWeek.id, businessId)
    .all<{ user_id: string }>();
  const copied = await replaceScheduleDraftWeekDataAtomic(
    db,
    {
      weekId: targetWeek.id,
      businessId,
      rows: copiedRows,
      rosterUserIds: departmentScope.hasAllAccess
        ? scopedSourceShifts.map((shift) => shift.userId)
        : Array.from(
            new Set([
              ...(currentRoster.results ?? []).map((row) => row.user_id),
              ...scopedSourceShifts.map((shift) => shift.userId)
            ])
          ),
      allowedDepartments: departmentScope.allowedDepartments,
      hasAllAccess: departmentScope.hasAllAccess,
      updatedBy: locals.userId,
      now,
      expectedDraftVersion: targetWeek.draftVersion,
      context
    }
  );

  if (!copied) {
    await removeUnusedCreatedScheduleWeek(db, targetWeek, businessId);
    return fail(409, { error: 'This schedule changed in another session. Reload before copying the week again.' });
  }

  return { success: true, message: 'Last week pasted into this schedule.' };
}

export async function saveScheduleAutofillPreference(request: Request, locals: App.Locals) {
  const db = locals.DB;
  if (!db) return fail(503, { error: 'Database not configured.' });
  if (!requireScheduleManager(locals)) return fail(403, { error: 'Admin access required.' });

  await ensureScheduleSchema(db);
  await ensureTenantSchema(db, true);
  const businessId = requireBusinessId(locals);
  const context = await scheduleWriteContext(db, locals, businessId);
  if (!context) return fail(403, { error: 'Schedule access required.' });
  if (!context.scope.hasAllAccess) return fail(403, { error: 'All schedule departments are required for that change.' });
  const form = await request.formData();
  const enabled = String(form.get('autofill_new_weeks') ?? '').trim() === '1' ? 1 : 0;
  const now = Math.floor(Date.now() / 1000);
  const preferenceId = `default:${businessId}`;
  const guard = scheduleWriteGuard(context);

  const saved = await db
    .prepare(
      `
      INSERT INTO schedule_preferences (id, autofill_new_weeks, updated_at, updated_by, business_id)
      SELECT ?, ?, ?, ?, ? WHERE ${guard.sql}
      ON CONFLICT(id) DO UPDATE SET
        autofill_new_weeks = excluded.autofill_new_weeks,
        updated_at = excluded.updated_at,
        updated_by = excluded.updated_by,
        business_id = excluded.business_id
      `
    )
    .bind(preferenceId, enabled, now, locals.userId, businessId, ...guard.values)
    .run();
  if (!saved.meta.changes) return fail(409, { error: 'Schedule access changed. Refresh before updating schedule settings.' });

  return { success: true, message: enabled ? 'Autofill enabled.' : 'Autofill disabled.' };
}

export async function saveScheduleLaborTargets(request: Request, locals: App.Locals) {
  const db = locals.DB;
  if (!db) return fail(503, { error: 'Database not configured.' });
  if (!requireScheduleManager(locals)) return fail(403, { error: 'Admin access required.' });

  await ensureScheduleSchema(db);
  const businessId = requireBusinessId(locals);
  const context = await scheduleWriteContext(db, locals, businessId);
  if (!context) return fail(403, { error: 'Schedule access required.' });
  if (!context.scope.hasAllAccess) return fail(403, { error: 'All schedule departments are required for that change.' });
  const form = await request.formData();
  const weekStart = String(form.get('week_start') ?? '').trim() || getBusinessWeekStart(locals.businessTimeZone);
  if (!isCalendarDate(weekStart)) return fail(400, { error: 'Select a valid schedule week.' });
  const payload = String(form.get('labor_targets') ?? '').trim();
  if (!payload) return fail(400, { error: 'No labor target data was submitted.' });

  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    return fail(400, { error: 'Labor target data could not be read.' });
  }
  if (!Array.isArray(parsed) || parsed.length > 7) {
    return fail(400, { error: 'Labor target data must be a list.' });
  }

  const now = Math.floor(Date.now() / 1000);
  const guard = scheduleWriteGuard(context);
  const statements: ReturnType<DB['prepare']>[] = [];
  const days = new Set<string>();
  for (const entry of parsed) {
    if (!entry || typeof entry !== 'object') return fail(400, { error: 'Invalid labor target.' });
    const row = entry as Record<string, unknown>;
    const dayDate = String(row.dayDate ?? '').trim();
    if (!isDateInWeek(dayDate, weekStart) || days.has(dayDate)) return fail(400, { error: 'Labor dates must be unique and within the selected week.' });
    days.add(dayDate);
    const values = [row.projectedSales ?? 0, row.targetLaborPercent ?? 0, row.averageHourlyRate ?? 0]
      .map(value => typeof value === 'number' || (typeof value === 'string' && value.trim() !== '') ? Number(value) : NaN);
    if (!values.every(Number.isFinite)) return fail(400, { error: 'Enter valid labor amounts.' });
    const [projectedSales, targetLaborPercent, averageHourlyRate] = values.map(value => Math.max(0, value));

    statements.push(db
      .prepare(
        `
        INSERT INTO schedule_labor_targets (
          business_id, day_date, week_start, projected_sales, target_labor_percent,
          average_hourly_rate, updated_at, updated_by
        )
        SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE ${guard.sql}
        ON CONFLICT(business_id, day_date) DO UPDATE SET
          week_start = excluded.week_start,
          projected_sales = excluded.projected_sales,
          target_labor_percent = excluded.target_labor_percent,
          average_hourly_rate = excluded.average_hourly_rate,
          updated_at = excluded.updated_at,
          updated_by = excluded.updated_by
        `
      )
      .bind(
        businessId,
        dayDate,
        weekStart,
        projectedSales,
        targetLaborPercent,
        averageHourlyRate,
        now,
        locals.userId,
        ...guard.values
      )
    );
  }
  if (statements.length > 0) {
    const results = await db.batch(statements);
    if (results.some(result => Number(result?.meta?.changes ?? 0) !== 1)) {
      return fail(409, { error: 'Schedule access changed. Refresh before updating labor targets.' });
    }
  }

  return { success: true, message: 'Labor targets saved.' };
}

function weekdayOffset(weekStart: string, date: string) {
  return Math.round(
    (new Date(`${date}T00:00:00`).getTime() - new Date(`${weekStart}T00:00:00`).getTime()) / 86400000
  );
}

export async function saveScheduleTemplateFromWeek(request: Request, locals: App.Locals) {
  const db = locals.DB;
  if (!db) return fail(503, { error: 'Database not configured.' });
  if (!requireScheduleManager(locals)) return fail(403, { error: 'Admin access required.' });

  await ensureScheduleSchema(db);
  const businessId = requireBusinessId(locals);
  const context = await scheduleWriteContext(db, locals, businessId);
  if (!context) return fail(403, { error: 'Schedule access required.' });
  const form = await request.formData();
  const weekStart = String(form.get('week_start') ?? '').trim() || getBusinessWeekStart(locals.businessTimeZone);
  if (!isCalendarDate(weekStart)) return fail(400, { error: 'Select a valid schedule week.' });
  const name = String(form.get('template_name') ?? '').trim();
  if (!name) return fail(400, { error: 'Template name is required.' });

  const [schedule, openShifts, laborTargets] = await Promise.all([
    loadScheduleWeek(db, weekStart, { businessId }),
    loadScheduleOpenShiftsForWeek(db, weekStart, businessId, { draft: true }),
    loadScheduleLaborTargets(db, weekStart, businessId)
  ]);
  const departmentScope = context.scope;
  const scopedShifts = schedule.shifts.filter((shift) => departmentScope.allowedSet.has(shift.department));
  const scopedOpenShifts = openShifts.filter((shift) => departmentScope.allowedSet.has(shift.department));
  if (scopedShifts.length === 0 && scopedOpenShifts.length === 0) {
    return fail(400, { error: 'Add at least one shift before saving a template.' });
  }

  const now = Math.floor(Date.now() / 1000);
  const firstTarget = laborTargets.find(
    (target) => target.projectedSales > 0 || target.targetLaborPercent > 0 || target.averageHourlyRate > 0
  );
  const templateDepartments = Array.from(
    new Set([...scopedShifts, ...scopedOpenShifts].map((shift) => shift.department))
  );
  const templateDepartment = templateDepartments.length === 1 ? templateDepartments[0] : '';

  const existingTemplate = await db
    .prepare(`SELECT id FROM schedule_templates WHERE business_id = ? AND LOWER(name) = LOWER(?) LIMIT 1`)
    .bind(businessId, name)
    .first<{ id: string }>();
  const templateId = existingTemplate?.id ?? crypto.randomUUID();

  const assignedRows = scopedShifts.map((shift, index) => ({
    weekday: weekdayOffset(weekStart, shift.shiftDate),
    userId: shift.userId,
    isOpen: 0,
    department: shift.department,
    role: shift.role,
    detail: shift.detail,
    startTime: shift.startTime,
    endLabel: shift.endLabel,
    breakMinutes: shift.breakMinutes,
    notes: shift.notes,
    sortOrder: index
  }));
  const openRows = scopedOpenShifts.map((shift, index) => ({
    weekday: weekdayOffset(weekStart, shift.shiftDate),
    userId: null as string | null,
    isOpen: 1,
    department: shift.department,
    role: shift.role,
    detail: shift.detail,
    startTime: shift.startTime,
    endLabel: shift.endLabel,
    breakMinutes: shift.breakMinutes,
    notes: shift.notes,
    sortOrder: assignedRows.length + index
  }));

  const templateRows = [...assignedRows, ...openRows].map((row) => ({
    id: crypto.randomUUID(),
    ...row
  }));
  const guard = scheduleWriteGuard(context);
  const templateStatement = existingTemplate
    ? db
        .prepare(
          `
          UPDATE schedule_templates
          SET name = ?,
              department = ?,
              labor_target_percent = ?,
              projected_sales = ?,
              average_hourly_rate = ?,
              updated_at = ?,
              created_by = ?
          WHERE id = ? AND business_id = ? AND ${guard.sql}
          `
        )
        .bind(
          name,
          templateDepartment,
          firstTarget?.targetLaborPercent ?? 0,
          firstTarget?.projectedSales ?? 0,
          firstTarget?.averageHourlyRate ?? 0,
          now,
          locals.userId,
          templateId,
          businessId,
          ...guard.values
        )
    : db
        .prepare(
          `
          INSERT INTO schedule_templates (
            id, name, department, labor_target_percent, projected_sales, average_hourly_rate,
            created_at, updated_at, created_by, business_id
          )
          SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${guard.sql}
          `
        )
        .bind(
          templateId,
          name,
          templateDepartment,
          firstTarget?.targetLaborPercent ?? 0,
          firstTarget?.projectedSales ?? 0,
          firstTarget?.averageHourlyRate ?? 0,
          now,
          now,
          locals.userId,
          businessId,
          ...guard.values
        );

  const results = await db.batch([
    templateStatement,
    db
      .prepare(`DELETE FROM schedule_template_shifts WHERE template_id = ? AND business_id = ? AND ${guard.sql}`)
      .bind(templateId, businessId, ...guard.values),
    db
      .prepare(
        `
        INSERT INTO schedule_template_shifts (
          id, template_id, weekday, user_id, is_open, department, role, detail,
          start_time, end_label, break_minutes, notes, sort_order, business_id
        )
        SELECT
          json_extract(item.value, '$.id'), ?,
          CAST(json_extract(item.value, '$.weekday') AS INTEGER),
          json_extract(item.value, '$.userId'),
          CAST(json_extract(item.value, '$.isOpen') AS INTEGER),
          json_extract(item.value, '$.department'),
          json_extract(item.value, '$.role'),
          json_extract(item.value, '$.detail'),
          json_extract(item.value, '$.startTime'),
          json_extract(item.value, '$.endLabel'),
          CAST(json_extract(item.value, '$.breakMinutes') AS INTEGER),
          json_extract(item.value, '$.notes'),
          CAST(json_extract(item.value, '$.sortOrder') AS INTEGER), ?
        FROM json_each(?) AS item
        WHERE ${guard.sql}
        `
      )
      .bind(templateId, businessId, JSON.stringify(templateRows), ...guard.values)
  ]);
  if (!results[0]?.meta?.changes) return fail(409, { error: 'Schedule access changed. Refresh before saving this template.' });

  return { success: true, message: 'Schedule template saved.' };
}

export async function applyScheduleTemplateToWeek(request: Request, locals: App.Locals) {
  const db = locals.DB;
  if (!db) return fail(503, { error: 'Database not configured.' });
  if (!requireScheduleManager(locals)) return fail(403, { error: 'Admin access required.' });

  await ensureScheduleSchema(db);
  const businessId = requireBusinessId(locals);
  const context = await scheduleWriteContext(db, locals, businessId);
  if (!context) return fail(403, { error: 'Schedule access required.' });
  const form = await request.formData();
  const weekStart = String(form.get('week_start') ?? '').trim() || getBusinessWeekStart(locals.businessTimeZone);
  if (!isCalendarDate(weekStart)) return fail(400, { error: 'Select a valid schedule week.' });
  const submittedDraftVersion = parseScheduleDraftVersion(form);
  const templateId = String(form.get('template_id') ?? '').trim();
  const mode = String(form.get('template_mode') ?? 'merge').trim() === 'replace' ? 'replace' : 'merge';
  if (!templateId) return fail(400, { error: 'Choose a template to apply.' });

  const template = await db
    .prepare(`SELECT id FROM schedule_templates WHERE id = ? AND business_id = ? LIMIT 1`)
    .bind(templateId, businessId)
    .first<{ id: string }>();
  if (!template) return fail(404, { error: 'That schedule template could not be found.' });

  const rows = await db
    .prepare(
      `
      SELECT weekday, user_id, is_open, department, role, detail, start_time, end_label,
        break_minutes, notes, sort_order
      FROM schedule_template_shifts
      WHERE template_id = ? AND business_id = ?
      ORDER BY weekday ASC, sort_order ASC
      `
    )
    .bind(templateId, businessId)
    .all<{
      weekday: number;
      user_id: string | null;
      is_open: number;
      department: string;
      role: string;
      detail: string | null;
      start_time: string;
      end_label: string | null;
      break_minutes: number | null;
      notes: string | null;
      sort_order: number | null;
    }>();

  const templateRows = rows.results ?? [];
  if (templateRows.length === 0) return fail(400, { error: 'That template has no shifts.' });
  const departmentScope = await loadScheduleManagerDepartmentScope(db, locals, businessId);

  const [departments, roleOptionsByDepartment] = await Promise.all([
    loadScheduleDepartments(db, businessId),
    loadScheduleRoleOptionsByDepartment(db, businessId)
  ]);
  for (const row of templateRows) {
    const shiftDate = addDays(weekStart, row.weekday);
    if (row.weekday < 0 || row.weekday > 6 || !isDateInWeek(shiftDate, weekStart)) {
      return fail(400, { error: 'That template contains a shift outside the selected week.' });
    }
    if (!isValidScheduleDepartment(row.department, departments)) {
      return fail(400, { error: `That template contains an invalid ${row.department} department.` });
    }
    if (!departmentScope.allowedSet.has(row.department)) {
      return fail(403, { error: `${row.department} is outside your schedule access.` });
    }
    if (!roleIsAllowed(roleOptionsByDepartment, row.department, row.role)) {
      return fail(400, { error: `That template contains an invalid ${row.role} role for ${row.department}.` });
    }
    if (!isTimeLabel(row.start_time)) {
      return fail(400, { error: 'That template contains an invalid start time.' });
    }
    const endLabel = (row.end_label ?? '').trim();
    if (endLabel && !isTimeLabel(endLabel) && !scheduleEndLabels.includes(endLabel as (typeof scheduleEndLabels)[number])) {
      return fail(400, { error: 'That template contains an invalid end time.' });
    }
  }

  const assignedRows = templateRows
    .filter((row) => row.is_open !== 1 && row.user_id)
    .map((row) => ({
      shiftDate: addDays(weekStart, row.weekday),
      userId: row.user_id as string,
      department: row.department as ScheduleDepartment,
      role: row.role
    }));
  const assignmentError = await validateScheduleAssignments(db, assignedRows, businessId);
  if (assignmentError) return fail(400, { error: assignmentError });

  const week = await getOrCreateScheduleWeek(db, weekStart, locals.userId, businessId, context);
  if (!week) return fail(409, { error: 'Schedule access changed. Reload before applying the template.' });
  if (submittedDraftVersion !== null && submittedDraftVersion !== week.draftVersion) {
    return fail(409, { error: 'This schedule changed in another session. Reload before applying the template.' });
  }
  if (!await ensureScheduleDraftInitialized(db, week.id, businessId, context)) {
    await removeUnusedCreatedScheduleWeek(db, week, businessId);
    return fail(409, { error: 'Schedule access changed. Reload before applying the template.' });
  }
  const now = Math.floor(Date.now() / 1000);
  const assignedInsertRows = templateRows
    .filter((row) => row.is_open !== 1 && row.user_id)
    .map((row, index) => ({
      id: crypto.randomUUID(),
      shiftDate: addDays(weekStart, row.weekday),
      userId: row.user_id as string,
      department: row.department,
      role: row.role,
      detail: row.detail ?? '',
      startTime: row.start_time,
      endLabel: row.end_label ?? '',
      breakMinutes: row.break_minutes ?? 0,
      notes: row.notes ?? '',
      sortOrder: row.sort_order ?? index
    }));
  const openInsertRows = templateRows
    .filter((row) => row.is_open === 1 || !row.user_id)
    .map((row, index) => ({
      id: crypto.randomUUID(),
      shiftDate: addDays(weekStart, row.weekday),
      department: row.department,
      role: row.role,
      detail: row.detail ?? '',
      startTime: row.start_time,
      endLabel: row.end_label ?? '',
      breakMinutes: row.break_minutes ?? 0,
      notes: row.notes ?? '',
      sortOrder: row.sort_order ?? assignedInsertRows.length + index
    }));
  const rosterUserIds = Array.from(new Set(assignedInsertRows.map((row) => row.userId)));
  const writeToken = crypto.randomUUID();
  const guard = scheduleWriteGuard(context);
  const statements: ReturnType<DB['prepare']>[] = [
    db
      .prepare(
        `UPDATE schedule_weeks
         SET draft_write_token = ?
         WHERE id = ? AND business_id = ? AND draft_version = ? AND draft_write_token IS NULL AND ${guard.sql}`
      )
      .bind(writeToken, week.id, businessId, week.draftVersion, ...guard.values)
  ];

  if (mode === 'replace') {
    statements.push(
      prepareScheduleDraftScopeDelete(
        db,
        'schedule_draft_shifts',
        week.id,
        businessId,
        departmentScope.allowedDepartments,
        departmentScope.hasAllAccess,
        writeToken
      ),
      prepareScheduleDraftScopeDelete(
        db,
        'schedule_draft_open_shifts',
        week.id,
        businessId,
        departmentScope.allowedDepartments,
        departmentScope.hasAllAccess,
        writeToken
      )
    );
    if (departmentScope.hasAllAccess) {
      statements.push(
        db
          .prepare(
            `DELETE FROM schedule_draft_week_team
             WHERE week_id = ? AND business_id = ?
               AND EXISTS (
                 SELECT 1 FROM schedule_weeks
                 WHERE id = ? AND business_id = ? AND draft_write_token = ?
               )`
          )
          .bind(week.id, businessId, week.id, businessId, writeToken)
      );
    }
  }

  statements.push(
    db
      .prepare(
        `
        INSERT INTO schedule_draft_shifts (
          id, week_id, shift_date, user_id, department, role, detail,
          start_time, end_label, break_minutes, notes, sort_order, created_at, updated_at, business_id
        )
        SELECT
          json_extract(item.value, '$.id'), ?, json_extract(item.value, '$.shiftDate'),
          json_extract(item.value, '$.userId'), json_extract(item.value, '$.department'),
          json_extract(item.value, '$.role'), json_extract(item.value, '$.detail'),
          json_extract(item.value, '$.startTime'), json_extract(item.value, '$.endLabel'),
          CAST(json_extract(item.value, '$.breakMinutes') AS INTEGER),
          json_extract(item.value, '$.notes'), CAST(json_extract(item.value, '$.sortOrder') AS INTEGER),
          ?, ?, ?
        FROM json_each(?) AS item
        WHERE EXISTS (
          SELECT 1 FROM schedule_weeks
          WHERE id = ? AND business_id = ? AND draft_write_token = ?
        )
        `
      )
      .bind(
        week.id,
        now,
        now,
        businessId,
        JSON.stringify(assignedInsertRows),
        week.id,
        businessId,
        writeToken
      ),
    db
      .prepare(
        `
        INSERT INTO schedule_draft_open_shifts (
          id, week_id, shift_date, department, role, detail, start_time, end_label,
          break_minutes, notes, sort_order, created_at, updated_at, business_id
        )
        SELECT
          json_extract(item.value, '$.id'), ?, json_extract(item.value, '$.shiftDate'),
          json_extract(item.value, '$.department'), json_extract(item.value, '$.role'),
          json_extract(item.value, '$.detail'), json_extract(item.value, '$.startTime'),
          json_extract(item.value, '$.endLabel'),
          CAST(json_extract(item.value, '$.breakMinutes') AS INTEGER),
          json_extract(item.value, '$.notes'), CAST(json_extract(item.value, '$.sortOrder') AS INTEGER),
          ?, ?, ?
        FROM json_each(?) AS item
        WHERE EXISTS (
          SELECT 1 FROM schedule_weeks
          WHERE id = ? AND business_id = ? AND draft_write_token = ?
        )
        `
      )
      .bind(
        week.id,
        now,
        now,
        businessId,
        JSON.stringify(openInsertRows),
        week.id,
        businessId,
        writeToken
      ),
    db
      .prepare(
        `
        INSERT OR IGNORE INTO schedule_draft_week_team (
          week_id, user_id, sort_order, created_at, updated_at, business_id
        )
        SELECT ?, CAST(item.value AS TEXT),
          COALESCE((
            SELECT MAX(sort_order) FROM schedule_draft_week_team
            WHERE week_id = ? AND business_id = ?
          ), -1) + CAST(item.key AS INTEGER) + 1,
          ?, ?, ?
        FROM json_each(?) AS item
        WHERE EXISTS (
          SELECT 1 FROM schedule_weeks
          WHERE id = ? AND business_id = ? AND draft_write_token = ?
        )
        `
      )
      .bind(
        week.id,
        week.id,
        businessId,
        now,
        now,
        businessId,
        JSON.stringify(rosterUserIds),
        week.id,
        businessId,
        writeToken
      ),
    db
      .prepare(
        `
        UPDATE schedule_weeks
        SET draft_version = draft_version + 1,
          has_unpublished_changes = 1,
          draft_updated_at = ?,
          draft_updated_by = ?,
          updated_at = ?,
          updated_by = ?,
          draft_write_token = NULL
        WHERE id = ? AND business_id = ? AND draft_write_token = ?
        `
      )
      .bind(now, locals.userId, now, locals.userId, week.id, businessId, writeToken)
  );

  const results = await db.batch(statements);
  if (Number(results[0]?.meta?.changes ?? 0) !== 1) {
    await removeUnusedCreatedScheduleWeek(db, week, businessId);
    return fail(409, { error: 'This schedule changed in another session. Reload before applying the template.' });
  }

  return { success: true, message: mode === 'replace' ? 'Template replaced this week.' : 'Template merged into this week.' };
}

// Capture the target's membership, selections and referenced definitions together so
// a stale editor cannot overwrite another manager's changes at commit time.
const scheduleRoleTargetSnapshotSql = `SELECT json_object(
  'role', bu.role,
  'departments', json((SELECT json_group_array(department) FROM
    (SELECT department FROM user_schedule_departments
     WHERE business_id = bu.business_id AND user_id = bu.user_id ORDER BY department))),
  'settings', json((SELECT json_array(restrict_to_selected, updated_at, updated_by)
    FROM user_schedule_role_settings WHERE business_id = bu.business_id AND user_id = bu.user_id)),
  'roles', json((SELECT json_group_array(json_array(role_id, selected_at, department, role_name, active, definition_updated)) FROM
    (SELECT r.role_definition_id AS role_id, r.updated_at AS selected_at, d.department, d.role_name,
       d.is_active AS active, d.updated_at AS definition_updated
     FROM user_schedule_roles r LEFT JOIN schedule_role_definitions d
       ON d.id = r.role_definition_id AND d.business_id = r.business_id
     WHERE r.business_id = bu.business_id AND r.user_id = bu.user_id ORDER BY r.role_definition_id))),
  'definitions', json((SELECT json_group_array(json_array(id, department, role_name, is_active, updated_at)) FROM
    (SELECT id, department, role_name, is_active, updated_at FROM schedule_role_definitions
     WHERE business_id = bu.business_id AND id IN (SELECT value FROM json_each(?)) ORDER BY id)))
) AS proof FROM business_users bu JOIN users u ON u.id = bu.user_id
WHERE bu.business_id = ? AND bu.user_id = ? AND COALESCE(bu.is_active, 1) = 1
  AND COALESCE(u.is_active, 1) = 1 AND u.deleted_at IS NULL`;

export async function saveUserScheduleRoleAccess(request: Request, locals: App.Locals) {
  requireFeatureAccess(locals, 'scheduling');
  const db = locals.DB;
  if (!db) return fail(503, { error: 'Database not configured.' });
  if (!requireScheduleManager(locals)) return fail(403, { error: 'Schedule access required.' });

  await ensureScheduleSchema(db);
  await ensureTenantSchema(db, true);
  const businessId = requireBusinessId(locals);
  const form = await request.formData();
  const userId = String(form.get('user_id') ?? '').trim();
  const restrictToSelected = String(form.get('restrict_to_selected') ?? '0') === '1';
  const selectedRoleIds = Array.from(
    new Set(form.getAll('role_ids').map((value) => String(value ?? '').trim()).filter(Boolean))
  );
  if (!userId) return fail(400, { error: 'Select an employee.' });

  const context = await scheduleWriteContext(db, locals, businessId);
  if (!context) return fail(403, { error: 'Schedule access required.' });
  const selectedJson = JSON.stringify(selectedRoleIds);
  const snapshotValues = [selectedJson, businessId, userId];
  const target = await db.prepare(scheduleRoleTargetSnapshotSql).bind(...snapshotValues).first<{ proof: string }>();
  if (!target) return fail(404, { error: 'That employee is not active in this business.' });
  const state = JSON.parse(target.proof) as {
    role: string; departments: string[]; settings: [number, number, string | null] | null;
    definitions: [string, string, string, number, number][];
  };
  const actorRole = normalizeBusinessRole(context.authority.role);
  const targetRole = normalizeBusinessRole(state.role);
  if (targetRole === 'owner' && actorRole !== 'owner') {
    return fail(403, { error: 'Only the owner can change owner schedule roles.' });
  }
  if (targetRole === 'manager' && actorRole !== 'owner' && !context.authority.capabilities.includes('manage_managers')) {
    return fail(403, { error: 'Manage Managers access is required to change manager schedule roles.' });
  }
  const targetDepartments = state.departments.length > 0 || (targetRole !== 'owner' && targetRole !== 'manager')
    ? state.departments : context.scope.allDepartments;
  if (!context.scope.canManageRoleMode) {
    if (!targetDepartments.some((department) => context.scope.allowedSet.has(department))) {
      return fail(403, { error: 'This employee has no departments within your schedule access.' });
    }
    if (Number(state.settings?.[0] ?? 0) !== 1 || !restrictToSelected) {
      return fail(403, { error: 'A full-access manager must change role availability.' });
    }
  }
  if (state.definitions.length !== selectedRoleIds.length || state.definitions.some((definition) => definition[3] !== 1)) {
    return fail(400, { error: 'One or more selected schedule roles are no longer available.' });
  }
  const invalidRole = state.definitions.find(([, department]) =>
    !context.scope.allowedSet.has(department) || !targetDepartments.includes(department));
  if (invalidRole) {
    return fail(403, { error: `${invalidRole[2]} is outside the employee or manager department scope.` });
  }

  const now = Math.floor(Date.now() / 1000);
  const scope = scheduleWriteGuard(context);
  const result = await commitHrFileWrite(db, request, context.authority, {
    sessionId: context.sessionId, action: 'employee_schedule_roles_updated', targetUserId: userId,
    metadata: { restrictToSelected, departments: context.scope.allowedDepartments, selectedRoleIds },
    condition: `(${scope.sql}) AND (${scheduleRoleTargetSnapshotSql}) IS ?`,
    values: [...scope.values, ...snapshotValues, target.proof],
    writes: (auditId) => {
      const statements = [db.prepare(`DELETE FROM user_schedule_roles WHERE business_id = ? AND user_id = ?
        AND (? = 1 OR role_definition_id IN (SELECT id FROM schedule_role_definitions
          WHERE business_id = ? AND department IN (SELECT value FROM json_each(?))))
        AND ${hrFileWriteGuard}`).bind(businessId, userId, context.scope.canManageRoleMode ? 1 : 0,
          businessId, JSON.stringify(context.scope.allowedDepartments), auditId)];
      if (context.scope.canManageRoleMode) {
        statements.push(db.prepare(`INSERT INTO user_schedule_role_settings
          (business_id, user_id, restrict_to_selected, updated_at, updated_by)
          SELECT ?, ?, ?, ?, ? WHERE ${hrFileWriteGuard}
          ON CONFLICT(business_id, user_id) DO UPDATE SET restrict_to_selected = excluded.restrict_to_selected,
            updated_at = excluded.updated_at, updated_by = excluded.updated_by`)
          .bind(businessId, userId, restrictToSelected ? 1 : 0, now, context.authority.actor, auditId));
      }
      if (restrictToSelected && selectedRoleIds.length > 0) {
        statements.push(db.prepare(`INSERT INTO user_schedule_roles (business_id, user_id, role_definition_id, updated_at)
          SELECT ?, ?, d.id, ? FROM schedule_role_definitions d
          WHERE d.business_id = ? AND d.is_active = 1 AND d.id IN (SELECT value FROM json_each(?))
            AND ${hrFileWriteGuard}`).bind(businessId, userId, now, businessId, selectedJson, auditId));
      }
      return statements;
    }
  });
  if (result === 'changed') return fail(409, { error: 'Schedule access changed. Refresh and try again.' });
  if (result !== 'saved') return fail(503, { error: 'Schedule access could not be saved. Please try again.' });

  await recordOperationalEventBestEffort(db, {
    businessId, actorUserId: context.authority.actor, eventType: 'schedule.role_access.updated',
    category: 'schedule', targetUserId: userId, subjectType: 'user', subjectId: userId,
    title: 'Schedule role access updated',
    body: restrictToSelected
      ? `${selectedRoleIds.length} schedule role${selectedRoleIds.length === 1 ? '' : 's'} selected.`
      : 'All roles in assigned departments allowed.'
  }, request);
  return { success: true, message: 'Schedule role access updated.' };
}
export async function createScheduleRoleDefinition(request: Request, locals: App.Locals) {
  const db = locals.DB;
  if (!db) return fail(503, { error: 'Database not configured.' });
  if (!requireScheduleManager(locals)) return fail(403, { error: 'Admin access required.' });

  await ensureScheduleSchema(db);
  await ensureTenantSchema(db, true);
  const businessId = requireBusinessId(locals);
  const context = await scheduleWriteContext(db, locals, businessId);
  if (!context) return fail(403, { error: 'Schedule access required.' });
  const form = await request.formData();
  const department = String(form.get('department') ?? '').trim();
  const roleName = String(form.get('role_name') ?? '').trim();
  const departments = await loadScheduleDepartments(db, businessId);

  if (!isValidScheduleDepartment(department, departments)) {
    return fail(400, { error: 'Invalid schedule department.' });
  }
  if (!context.scope.allowedSet.has(department)) return fail(403, { error: 'That schedule department is outside your access.' });
  if (!roleName) {
    return fail(400, { error: 'Role name is required.' });
  }

  const existing = await db
    .prepare(
      `
      SELECT id
      FROM schedule_role_definitions
      WHERE department = ? AND LOWER(role_name) = LOWER(?) AND business_id = ?
      LIMIT 1
      `
    )
    .bind(department, roleName, businessId)
    .first<{ id: string }>();
  if (existing) {
    return fail(400, { error: 'That role already exists in this department.' });
  }

  const maxSort = await db
    .prepare(
      `
      SELECT COALESCE(MAX(sort_order), -1) AS max_sort
      FROM schedule_role_definitions
      WHERE department = ?
        AND business_id = ?
      `
    )
    .bind(department, businessId)
    .first<{ max_sort: number }>();
  const now = Math.floor(Date.now() / 1000);
  const guard = scheduleWriteGuard(context);
  const departmentGuard = scheduleDepartmentValueWriteGuard(context, department);
  const created = await db
    .prepare(
      `
      INSERT INTO schedule_role_definitions (
        id, department, role_name, sort_order, is_active, created_at, updated_at
        , business_id
      )
      SELECT ?, ?, ?, ?, 1, ?, ?, ? WHERE ${guard.sql} AND ${departmentGuard.sql}
      `
    )
    .bind(crypto.randomUUID(), department, roleName, (maxSort?.max_sort ?? -1) + 1, now, now, businessId,
      ...guard.values, ...departmentGuard.values)
    .run();
  if (!created.meta.changes) return fail(409, { error: 'Schedule access changed. Refresh before adding that role.' });

  return { success: true, message: 'Schedule role added.' };
}

export async function createScheduleDepartment(request: Request, locals: App.Locals) {
  const db = locals.DB;
  if (!db) return fail(503, { error: 'Database not configured.' });
  if (!requireScheduleManager(locals)) return fail(403, { error: 'Admin access required.' });

  await ensureScheduleSchema(db);
  await ensureTenantSchema(db, true);
  const businessId = requireBusinessId(locals);
  const context = await scheduleWriteContext(db, locals, businessId);
  if (!context) return fail(403, { error: 'Schedule access required.' });
  if (!context.scope.hasAllAccess) return fail(403, { error: 'All schedule departments are required for that change.' });
  const form = await request.formData();
  const departmentName = String(form.get('department_name') ?? '').trim();

  if (!departmentName) {
    return fail(400, { error: 'Department name is required.' });
  }

  const existing = await db
    .prepare(
      `
      SELECT id, is_active
      FROM schedule_departments
      WHERE LOWER(name) = LOWER(?) AND business_id = ?
      LIMIT 1
      `
    )
    .bind(departmentName, businessId)
    .first<{ id: string; is_active: number }>();

  if (existing) {
    if (existing.is_active === 1) {
      return fail(400, { error: 'That department already exists.' });
    }

    const guard = scheduleWriteGuard(context);
    const restored = await db
      .prepare(
        `
        UPDATE schedule_departments
        SET is_active = 1, updated_at = ?, business_id = ?
        WHERE id = ? AND business_id = ? AND ${guard.sql}
        `
      )
      .bind(Math.floor(Date.now() / 1000), businessId, existing.id, businessId, ...guard.values)
      .run();
    if (!restored.meta.changes) return fail(409, { error: 'Schedule access changed. Refresh before restoring that department.' });

    return { success: true, message: 'Department restored.' };
  }

  const maxSort = await db
    .prepare(
      `
      SELECT COALESCE(MAX(sort_order), -1) AS max_sort
      FROM schedule_departments
      WHERE business_id = ?
      `
    )
    .bind(businessId)
    .first<{ max_sort: number }>();
  const now = Math.floor(Date.now() / 1000);
  const guard = scheduleWriteGuard(context);
  const created = await db
    .prepare(
      `
      INSERT INTO schedule_departments (
        id, name, sort_order, is_active, created_at, updated_at, business_id
      )
      SELECT ?, ?, ?, 1, ?, ?, ? WHERE ${guard.sql}
      `
    )
    .bind(crypto.randomUUID(), departmentName, (maxSort?.max_sort ?? -1) + 1, now, now, businessId, ...guard.values)
    .run();
  if (!created.meta.changes) return fail(409, { error: 'Schedule access changed. Refresh before adding that department.' });

  return { success: true, message: 'Department added.' };
}

export async function deleteScheduleDepartment(request: Request, locals: App.Locals) {
  const db = locals.DB;
  if (!db) return fail(503, { error: 'Database not configured.' });
  if (!requireScheduleManager(locals)) return fail(403, { error: 'Admin access required.' });

  await ensureScheduleSchema(db);
  await ensureTenantSchema(db, true);
  const businessId = requireBusinessId(locals);
  const context = await scheduleWriteContext(db, locals, businessId);
  if (!context) return fail(403, { error: 'Schedule access required.' });
  if (!context.scope.hasAllAccess) return fail(403, { error: 'All schedule departments are required for that change.' });
  const form = await request.formData();
  const departmentName = String(form.get('department_name') ?? '').trim();
  if (!departmentName) return fail(400, { error: 'Missing department.' });

  const departments = await loadScheduleDepartments(db, businessId);
  if (!isValidScheduleDepartment(departmentName, departments)) {
    return fail(404, { error: 'That department could not be found.' });
  }
  if (departments.length <= 1) {
    return fail(400, { error: 'At least one schedule department must remain.' });
  }

  const activeUsageChecks = await Promise.all([
    db
      .prepare(`SELECT COUNT(*) AS count FROM schedule_shifts WHERE department = ? AND business_id = ?`)
      .bind(departmentName, businessId)
      .first<{ count: number }>(),
    db
      .prepare(`SELECT COUNT(*) AS count FROM schedule_draft_shifts WHERE department = ? AND business_id = ?`)
      .bind(departmentName, businessId)
      .first<{ count: number }>(),
    db
      .prepare(`SELECT COUNT(*) AS count FROM schedule_open_shifts WHERE department = ? AND business_id = ?`)
      .bind(departmentName, businessId)
      .first<{ count: number }>(),
    db
      .prepare(`SELECT COUNT(*) AS count FROM schedule_draft_open_shifts WHERE department = ? AND business_id = ?`)
      .bind(departmentName, businessId)
      .first<{ count: number }>(),
    db
      .prepare(`SELECT COUNT(*) AS count FROM schedule_template_shifts WHERE department = ? AND business_id = ?`)
      .bind(departmentName, businessId)
      .first<{ count: number }>(),
    db
      .prepare(`SELECT COUNT(*) AS count FROM schedule_templates WHERE department = ? AND business_id = ?`)
      .bind(departmentName, businessId)
      .first<{ count: number }>()
  ]);

  const usageCount = activeUsageChecks.reduce((total, row) => total + (row?.count ?? 0), 0);
  if (usageCount > 0) {
    return fail(400, {
      error: 'That department is still used by schedules, open shifts, or templates. Clear those first.'
    });
  }

  const now = Math.floor(Date.now() / 1000);
  const existing = await db
    .prepare(
      `
      SELECT id
      FROM schedule_departments
      WHERE LOWER(name) = LOWER(?)
        AND business_id = ?
      LIMIT 1
      `
    )
    .bind(departmentName, businessId)
    .first<{ id: string }>();

  const scopeGuard = scheduleWriteGuard(context);
  const noUsageGuard = `NOT EXISTS (SELECT 1 FROM schedule_shifts WHERE department = ? AND business_id = ?)
    AND NOT EXISTS (SELECT 1 FROM schedule_draft_shifts WHERE department = ? AND business_id = ?)
    AND NOT EXISTS (SELECT 1 FROM schedule_open_shifts WHERE department = ? AND business_id = ?)
    AND NOT EXISTS (SELECT 1 FROM schedule_draft_open_shifts WHERE department = ? AND business_id = ?)
    AND NOT EXISTS (SELECT 1 FROM schedule_template_shifts WHERE department = ? AND business_id = ?)
    AND NOT EXISTS (SELECT 1 FROM schedule_templates WHERE department = ? AND business_id = ?)`;
  const removed = await commitHrFileWrite(db, request, context.authority, {
    sessionId: context.sessionId,
    action: 'schedule_department_deleted',
    createdAt: now,
    metadata: { department: departmentName },
    condition: `(${scopeGuard.sql})
      AND EXISTS (SELECT 1 FROM schedule_departments WHERE id = ? AND business_id = ? AND is_active = 1)
      AND ${noUsageGuard}`,
    values: [...scopeGuard.values, existing?.id ?? '', businessId,
      departmentName, businessId, departmentName, businessId, departmentName, businessId,
      departmentName, businessId, departmentName, businessId, departmentName, businessId],
    writes: (auditId) => [
      ...(existing
        ? [db.prepare(`UPDATE schedule_departments SET is_active = 0, updated_at = ?, business_id = ?
            WHERE id = ? AND business_id = ? AND ${hrFileWriteGuard}`)
            .bind(now, businessId, existing.id, businessId, auditId)]
        : [db.prepare(`INSERT INTO schedule_departments
            (id, name, sort_order, is_active, created_at, updated_at, business_id)
            SELECT ?, ?, 999, 0, ?, ?, ? WHERE ${hrFileWriteGuard}`)
            .bind(crypto.randomUUID(), departmentName, now, now, businessId, auditId)]),
      db.prepare(`DELETE FROM schedule_role_definitions WHERE department = ? AND business_id = ? AND ${hrFileWriteGuard}`)
        .bind(departmentName, businessId, auditId),
      db.prepare(`DELETE FROM user_schedule_departments WHERE department = ? AND business_id = ? AND ${hrFileWriteGuard}`)
        .bind(departmentName, businessId, auditId)
    ]
  });
  if (removed === 'changed') return fail(409, { error: 'Schedule access or department data changed. Refresh before removing it.' });
  if (removed !== 'saved') return fail(503, { error: 'The department change could not be saved.' });

  return { success: true, message: 'Department deleted.' };
}

export async function deleteScheduleRoleDefinition(request: Request, locals: App.Locals) {
  const db = locals.DB;
  if (!db) return fail(503, { error: 'Database not configured.' });
  if (!requireScheduleManager(locals)) return fail(403, { error: 'Admin access required.' });

  await ensureScheduleSchema(db);
  await ensureTenantSchema(db, true);
  const businessId = requireBusinessId(locals);
  const context = await scheduleWriteContext(db, locals, businessId);
  if (!context) return fail(403, { error: 'Schedule access required.' });
  const form = await request.formData();
  const roleId = String(form.get('role_id') ?? '').trim();
  if (!roleId) return fail(400, { error: 'Missing role id.' });

  const role = await db
    .prepare(
      `
      SELECT id, department, role_name, business_id
      FROM schedule_role_definitions
      WHERE id = ? AND business_id = ?
      LIMIT 1
      `
    )
    .bind(roleId, businessId)
    .first<{ id: string; department: string; role_name: string; business_id: string | null }>();

  const departments = await loadScheduleDepartments(db, businessId);
  if (!role || !isValidScheduleDepartment(role.department, departments)) {
    return fail(404, { error: 'That schedule role could not be found.' });
  }
  if (!context.scope.allowedSet.has(role.department)) return fail(403, { error: 'That schedule department is outside your access.' });

  const usageChecks = await Promise.all([
    db
      .prepare(`SELECT COUNT(*) AS count FROM schedule_shifts WHERE department = ? AND role = ? AND business_id = ?`)
      .bind(role.department, role.role_name, businessId)
      .first<{ count: number }>(),
    db
      .prepare(
        `SELECT COUNT(*) AS count FROM schedule_draft_shifts WHERE department = ? AND role = ? AND business_id = ?`
      )
      .bind(role.department, role.role_name, businessId)
      .first<{ count: number }>(),
    db
      .prepare(`SELECT COUNT(*) AS count FROM schedule_open_shifts WHERE department = ? AND role = ? AND business_id = ?`)
      .bind(role.department, role.role_name, businessId)
      .first<{ count: number }>(),
    db
      .prepare(
        `SELECT COUNT(*) AS count FROM schedule_draft_open_shifts WHERE department = ? AND role = ? AND business_id = ?`
      )
      .bind(role.department, role.role_name, businessId)
      .first<{ count: number }>(),
    db
      .prepare(`SELECT COUNT(*) AS count FROM schedule_template_shifts WHERE department = ? AND role = ? AND business_id = ?`)
      .bind(role.department, role.role_name, businessId)
      .first<{ count: number }>()
  ]);

  if (usageChecks.some((row) => (row?.count ?? 0) > 0)) {
    return fail(400, { error: 'That role is still used by a schedule, open shift, or template. Reassign those entries first.' });
  }

  const roleCount = await db
    .prepare(
      `
      SELECT COUNT(*) AS count
      FROM schedule_role_definitions
      WHERE department = ? AND is_active = 1
        AND business_id = ?
      `
    )
    .bind(role.department, businessId)
    .first<{ count: number }>();
  if ((roleCount?.count ?? 0) <= 1) {
    return fail(400, { error: `At least one ${role.department} role must remain.` });
  }

  const guard = scheduleWriteGuard(context);
  const departmentGuard = scheduleDepartmentValueWriteGuard(context, role.department);
  const deleted = await db
    .prepare(`DELETE FROM schedule_role_definitions WHERE id = ? AND business_id = ? AND ${guard.sql} AND ${departmentGuard.sql}`)
    .bind(roleId, businessId, ...guard.values, ...departmentGuard.values)
    .run();
  if (!deleted.meta.changes) return fail(409, { error: 'Schedule access changed. Refresh before deleting that role.' });
  return { success: true, message: 'Schedule role deleted.' };
}
