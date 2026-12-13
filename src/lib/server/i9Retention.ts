import { isCalendarDate } from '#lib/timeZones.ts';

type EmploymentDates = { employment_status: string; start_date: string; termination_date: string };

// This is a federal minimum guide, not permission to delete or a state-law determination.
export function i9RetentionGuide(record: EmploymentDates) {
  if (record.employment_status === 'active' || record.employment_status === 'onboarding') {
    return { kind: 'current' as const, until: null };
  }
  const { start_date: start, termination_date: end } = record;
  if (record.employment_status !== 'terminated' || !isCalendarDate(start) || !isCalendarDate(end) ||
      end < start || Number(start.slice(0, 4)) > 9996 || Number(end.slice(0, 4)) > 9998) {
    return { kind: 'unknown' as const, until: null };
  }
  const anniversary = (date: string, years: number) => {
    const value = new Date(`${date}T00:00:00Z`);
    value.setUTCFullYear(value.getUTCFullYear() + years);
    return value.toISOString().slice(0, 10);
  };
  const hireMinimum = anniversary(start, 3), endMinimum = anniversary(end, 1);
  return { kind: 'minimum' as const, until: hireMinimum > endMinimum ? hireMinimum : endMinimum };
}
