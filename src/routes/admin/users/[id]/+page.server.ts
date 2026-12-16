import type { Actions, PageServerLoad } from './$types';
import { error } from '@sveltejs/kit';
import { listEmployeeHrPackets, readEmployeeHrPacket, hrRecordPageOffset } from '#lib/server/hrPacketRecords.ts';
import { confirmHrMediaRead, readHrFileAuthority } from '#lib/server/hrFileWrites.ts';
import { i9RetentionGuide } from '#lib/server/i9Retention.ts';
import { featureAccessForLocals } from '#lib/server/featureAccess.ts';
import {
	approveEmployeeOnboardingPackage,
	addEmployeeCertification,
	addEmployeeVerificationCheck,
	deleteEmployeeCertification,
	deleteUser,
	loadAdminEmployeeProfile,
	loadAdminUsers,
	loadEmployeeEmploymentRecord,
	loadEmployeeHrPosAccess,
	loadEmployeeOnboarding,
	returnEmployeeOnboardingPackage,
	saveEmployeePosPermissions,
	sendEmployeeOnboardingPackage,
	toggleEmployeeHrAccess,
	toggleScheduleDepartmentApproval,
	updateEmployeeEmploymentRecord,
	updateEmployeeVerificationCheck,
	updateUserBusinessPermissions,
	updateUserCapabilityOverrides,
	uploadCompletedI9
} from '#lib/server/admin.ts';
import { ensureDefaultBusinessPositions, loadBusinessPositions } from '#lib/server/business.ts';
import {
	loadScheduleDepartments,
	loadScheduleRoleAccessByUser,
	loadScheduleRoleDefinitions,
	saveUserScheduleRoleAccess,
	scheduleWriteContext
} from '#lib/server/schedules.ts';
import { canAccessEmployeeSensitiveData } from '#lib/server/sensitive.ts';
import { readI9ActivityPage } from '#lib/server/i9Activity.ts';
import {
	ALL_BUSINESS_CAPABILITIES,
	hasBusinessCapability,
	normalizeBusinessRole
} from '#lib/server/permissions.ts';

const employeeSections = [
	'profile',
	'employment',
	'onboarding',
	'documents',
	'access',
	'activity'
] as const;
type EmployeeSection = (typeof employeeSections)[number];

export const load: PageServerLoad = async ({ locals, params, url, request }) => {
	const db = locals.DB;
	const businessId = locals.businessId;
	if (!db) throw error(503, 'Database not configured.');
	if (!businessId) throw error(404, 'Employee not found.');

	const users = await loadAdminUsers(db, businessId);
	const employee = users.find((user) => user.id === params.id);
	if (!employee) throw error(404, 'Employee not found.');

	const canManagePeople = hasBusinessCapability(
		locals.businessRole,
		locals.businessPermissionTemplate,
		'manage_people',
		locals.businessCapabilities
	);
	const canReviewOnboarding = hasBusinessCapability(
		locals.businessRole,
		locals.businessPermissionTemplate,
		'review_onboarding',
		locals.businessCapabilities
	);
	const canManageOnboarding = hasBusinessCapability(
		locals.businessRole,
		locals.businessPermissionTemplate,
		'manage_onboarding',
		locals.businessCapabilities
	);
	const canManagePermissions = hasBusinessCapability(
		locals.businessRole,
		locals.businessPermissionTemplate,
		'manage_permissions',
		locals.businessCapabilities
	);
	const schedulingEnabled = featureAccessForLocals(locals).scheduling;
	const mayManageScheduleAssignments = schedulingEnabled && hasBusinessCapability(
		locals.businessRole,
		locals.businessPermissionTemplate,
		'manage_schedule',
		locals.businessCapabilities
	);
	const actorIsOwner = normalizeBusinessRole(locals.businessRole) === 'owner';
	const canManageManagers =
		actorIsOwner ||
		hasBusinessCapability(
			locals.businessRole,
			locals.businessPermissionTemplate,
			'manage_managers',
			locals.businessCapabilities
		);
	const canReadSensitiveProfile = await canAccessEmployeeSensitiveData(
		db,
		businessId,
		locals.userId,
		locals.businessRole,
		employee.id,
		locals.businessPermissionTemplate,
		locals.businessCapabilities
	);
	const sensitiveAuthority = canReadSensitiveProfile
		? await readHrFileAuthority(db, businessId, locals.userId, 'media', employee.id) : null;
	if (canReadSensitiveProfile && (!sensitiveAuthority || !locals.sessionId)) {
		throw error(403, 'Employee record access required.');
	}
	const permissionAuthority = !sensitiveAuthority && canManagePermissions
		? await readHrFileAuthority(db, businessId, locals.userId, 'permissions') : null;
	if (!sensitiveAuthority && canManagePermissions && (!permissionAuthority || !locals.sessionId)) {
		throw error(403, 'Employee record access required.');
	}

	const requestedSection = (url.searchParams.get('section') ?? 'profile').trim() as EmployeeSection;
	let activeSection: EmployeeSection = employeeSections.includes(requestedSection)
		? requestedSection
		: 'profile';
	if (activeSection === 'onboarding' && !canReviewOnboarding) activeSection = 'profile';
	if ((activeSection === 'documents' || activeSection === 'activity') && !canReadSensitiveProfile) {
		activeSection = 'profile';
	}
	if (activeSection === 'access' && !canManagePermissions) activeSection = 'profile';

	const targetRole = normalizeBusinessRole(employee.role);
	const scheduleContext = mayManageScheduleAssignments
		? await scheduleWriteContext(db, locals, businessId) : null;
	const canManageScheduleAssignments = Boolean(scheduleContext &&
		(targetRole !== 'owner' || actorIsOwner) &&
		(targetRole !== 'manager' || canManageManagers));
	const manageableScheduleDepartments = canManageScheduleAssignments
		? scheduleContext?.scope.allowedDepartments ?? [] : [];
	const targetScheduleDepartments = employee.approved_departments.length > 0 ||
		(targetRole !== 'owner' && targetRole !== 'manager')
		? employee.approved_departments : scheduleContext?.scope.allDepartments ?? [];
	const scheduleRoleDepartments = manageableScheduleDepartments.filter((department) =>
		targetScheduleDepartments.includes(department));
	const canManageTargetHr = targetRole === 'owner'
		? actorIsOwner && employee.id === locals.userId
		: targetRole !== 'manager' || actorIsOwner || canManageManagers;
	const hrEditAuthority = canManagePeople && canManageTargetHr
		? await readHrFileAuthority(db, businessId, locals.userId, 'records_edit') : null;
	const canEditHrRecords = Boolean(hrEditAuthority && canReadSensitiveProfile);
	const canManageHrPos = canManagePermissions && canManageTargetHr &&
		(actorIsOwner || employee.id !== locals.userId);
	const canEditPermissions =
		canManagePermissions &&
		targetRole !== 'owner' &&
		employee.id !== locals.userId &&
		(targetRole !== 'manager' || canManageManagers);
	const canDeleteEmployee =
		canManagePeople &&
		employee.is_active === 1 &&
		targetRole !== 'owner' &&
		employee.id !== locals.userId &&
		(targetRole !== 'manager' || canManageManagers);
	const shouldLoadOnboarding = canReviewOnboarding && activeSection === 'onboarding';
	const shouldLoadHrRecords =
		(canReadSensitiveProfile || canManagePermissions) &&
		['documents', 'access', 'activity'].includes(activeSection);

	if (canManagePermissions) await ensureDefaultBusinessPositions(db, businessId, locals.userId ?? null);
	const [
		profile,
		employment,
		departments,
		roleDefinitions,
		roleAccessMap,
		onboarding,
		hrPos,
		positions
	] = await Promise.all([
		canReadSensitiveProfile
			? loadAdminEmployeeProfile(db, employee.id, businessId)
			: Promise.resolve({
					user_id: employee.id,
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
				}),
		loadEmployeeEmploymentRecord(db, employee.id, businessId),
		schedulingEnabled ? loadScheduleDepartments(db, businessId) : Promise.resolve([]),
		schedulingEnabled ? loadScheduleRoleDefinitions(db, businessId) : Promise.resolve([]),
		schedulingEnabled ? loadScheduleRoleAccessByUser(db, businessId, [employee.id]) : Promise.resolve(new Map()),
		shouldLoadOnboarding
			? loadEmployeeOnboarding(db, employee.id, businessId, {
					env: locals.env,
					actorUserId: locals.userId,
					actorSessionId: locals.sessionId,
					actorBusinessRole: locals.businessRole,
					actorPermissionTemplate: locals.businessPermissionTemplate,
					actorCapabilities: locals.businessCapabilities,
					auditSensitiveRead: true
				})
			: Promise.resolve({ package: null, items: [], i9Verification: null }),
		shouldLoadHrRecords
			? loadEmployeeHrPosAccess(db, employee.id, businessId).catch(() => {
					throw error(503, 'Employee records are temporarily unavailable. Please try again.');
				})
			: Promise.resolve(null),
		canManagePermissions ? loadBusinessPositions(db, businessId, true) : Promise.resolve([])
	]);

	const recordOffset = hrRecordPageOffset(url.searchParams.get('records_page'));
	const correctionOffset = hrRecordPageOffset(url.searchParams.get('corrections_page'));
	if (recordOffset === null || correctionOffset === null) throw error(400, 'Invalid record page.');
	const packetRecords = canReadSensitiveProfile && activeSection === 'documents'
		? await listEmployeeHrPackets(db, businessId, employee.id, recordOffset) : null;
	let i9Activity = null;
	if (activeSection === 'documents' && url.searchParams.has('i9_activity')) {
		if (!canReadSensitiveProfile) throw error(403, 'HR record access required.');
		const result = await readI9ActivityPage(locals, request, employee.id, url.searchParams.get('i9_activity') ?? '');
		if (result.status !== 200) throw error(result.status, result.status === 409
			? 'This record or your access changed. Refresh to continue.' : 'I-9 activity unavailable.');
		i9Activity = { cursor: result.cursor, next: result.next, count: result.count };
	}
	const packageId = url.searchParams.get('packet');
	let packetRecord = null;
	if (packageId && activeSection === 'documents') {
		if (!canReadSensitiveProfile) throw error(403, 'HR record access required.');
		if (packageId.length > 128 || (url.searchParams.get('revision')?.length ?? 0) > 128) throw error(400, 'Invalid record.');
		const result = await readEmployeeHrPacket(locals, request, employee.id, packageId,
			url.searchParams.get('revision') ?? undefined, correctionOffset);
		if (result.status !== 200) throw error(result.status, result.status === 409
			? 'This record or your access changed. Refresh to continue.' : 'HR record unavailable.');
		packetRecord = result;
	}
	if (sensitiveAuthority && locals.sessionId) {
		const access = await confirmHrMediaRead(db, request, sensitiveAuthority, {
			sessionId: locals.sessionId, targetUserId: employee.id, action: 'employee_onboarding_page_read',
			condition: 'EXISTS (SELECT 1 FROM business_users WHERE business_id = ? AND user_id = ?)',
			values: [businessId, employee.id], metadata: { view: 'employee_record', section: activeSection },
			i9Actor: activeSection === 'documents' && hrPos?.complianceDocuments.some((document) => document.document_type === 'i9_direct')
				? { env: locals.env } : undefined
		});
		if (access !== 'saved') throw error(access === 'changed' ? 409 : 503, 'Employee record access changed or is unavailable.');
	} else if (permissionAuthority && locals.sessionId) {
		const access = await confirmHrMediaRead(db, request, permissionAuthority, {
			sessionId: locals.sessionId,
			condition: 'EXISTS (SELECT 1 FROM business_users WHERE business_id = ? AND user_id = ?)',
			values: [businessId, employee.id]
		});
		if (access !== 'saved') throw error(access === 'changed' ? 409 : 503, 'Employee record access changed or is unavailable.');
	}
	return {
		packetRecords,
		i9Activity,
		packetRecord,
		recordPage: recordOffset / 50,
		correctionPage: correctionOffset / 50,
		activeSection,
		employee,
		profile,
		employment,
		i9Retention: i9RetentionGuide(employment),
		onboarding,
		hrPos:
			hrPos && !canReadSensitiveProfile
				? {
						...hrPos,
						certifications: [],
						verificationChecks: [],
						documentAudit: [],
						complianceDocuments: []
					}
				: hrPos,
		canReadSensitiveProfile,
		canManagePeople,
		canReviewOnboarding,
		canManageOnboarding,
		canManageScheduleAssignments,
		canManageAllScheduleDepartments: Boolean(scheduleContext?.scope.canManageRoleMode),
		manageableScheduleDepartments,
		scheduleRoleDepartments,
		canEditHrRecords,
		canManageHrPos,
		canManagePermissions,
		positions: positions.filter((position) => position.is_active === 1 || position.id === employee.position_id),
		departments,
		roleDefinitions,
		scheduleRoleAccess: roleAccessMap.get(employee.id) ?? {
			restrictToSelected: false,
			roleDefinitionIds: []
		},
		managerOptions: users
			.filter((user) => ['owner', 'manager'].includes(normalizeBusinessRole(user.role)))
			.map((user) => ({ id: user.id, displayName: user.display_name, email: user.email })),
		canEditPermissions,
		canDeleteEmployee,
		canManageManagerAccess: canManageManagers,
		actorIsOwner,
		editableCapabilities: actorIsOwner
			? ALL_BUSINESS_CAPABILITIES
			: (locals.businessCapabilities ?? []).filter((capability) => capability !== 'manage_managers')
	};
};

export const actions: Actions = {
	delete_user: ({ request, locals }) => deleteUser(request, locals),
	update_employment: ({ request, locals }) => updateEmployeeEmploymentRecord(request, locals),
	update_permissions: ({ request, locals }) => updateUserBusinessPermissions(request, locals),
	update_capabilities: ({ request, locals }) => updateUserCapabilityOverrides(request, locals),
	toggle_schedule_department: ({ request, locals }) =>
		toggleScheduleDepartmentApproval(request, locals),
	save_schedule_roles: ({ request, locals }) => saveUserScheduleRoleAccess(request, locals),
	save_pos_permissions: ({ request, locals }) => saveEmployeePosPermissions(request, locals),
	toggle_hr_access: ({ request, locals }) => toggleEmployeeHrAccess(request, locals),
	add_certification: ({ request, locals }) => addEmployeeCertification(request, locals),
	delete_certification: ({ request, locals }) => deleteEmployeeCertification(request, locals),
	add_verification_check: ({ request, locals }) => addEmployeeVerificationCheck(request, locals),
	update_verification_check: ({ request, locals }) =>
		updateEmployeeVerificationCheck(request, locals),
	send_onboarding_package: ({ request, locals, url }) =>
		sendEmployeeOnboardingPackage(request, locals, url.origin, locals.env),
	upload_completed_i9: ({ request, locals, params }) => uploadCompletedI9(request, locals, params.id),
	approve_onboarding_packet: ({ request, locals }) =>
		approveEmployeeOnboardingPackage(request, locals),
	return_onboarding_packet: ({ request, locals }) =>
		returnEmployeeOnboardingPackage(request, locals)
};
