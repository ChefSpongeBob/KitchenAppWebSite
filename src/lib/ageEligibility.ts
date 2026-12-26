export type RegistrationAgeStatus = 'invalid' | 'underage' | 'eligible';

export function getRegistrationAgeStatus(
	birthday: string,
	today: Date = new Date()
): RegistrationAgeStatus {
	if (!/^\d{4}-\d{2}-\d{2}$/.test(birthday)) return 'invalid';
	if (!Number.isFinite(today.getTime())) return 'invalid';

	const birthDate = new Date(`${birthday}T00:00:00.000Z`);
	if (!Number.isFinite(birthDate.getTime()) || birthDate.toISOString().slice(0, 10) !== birthday) {
		return 'invalid';
	}

	const todayDate = new Date(
		Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate())
	);
	const todayIso = todayDate.toISOString().slice(0, 10);
	if (birthday > todayIso) return 'invalid';

	const cutoff = new Date(
		Date.UTC(todayDate.getUTCFullYear() - 13, todayDate.getUTCMonth(), todayDate.getUTCDate())
	)
		.toISOString()
		.slice(0, 10);

	return birthday <= cutoff ? 'eligible' : 'underage';
}
