import { afterEach, describe, expect, it, vi } from 'vitest';
import { lookupPatientSchedule, resetScheduleLookupForTests } from './scheduleLookupService';

const savedSchedule = process.env.SUPABASE_DATABASE_URL;

afterEach(() => {
  resetScheduleLookupForTests();
  vi.restoreAllMocks();
  if (savedSchedule === undefined) delete process.env.SUPABASE_DATABASE_URL;
  else process.env.SUPABASE_DATABASE_URL = savedSchedule;
});

describe('schedule lookup TLS', () => {
  it('does not open a pool when the schedule TLS file cannot be read', async () => {
    process.env.SUPABASE_DATABASE_URL = 'postgres://user:fixture@127.0.0.1:1/schedule?sslrootcert=/tmp/qvo-missing-schedule-ca.crt';
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(lookupPatientSchedule({})).resolves.toBeNull();
    expect(error.mock.calls.some((call) => String(call[0]).includes('Schedule lookup pool was not opened'))).toBe(true); // pragma: allowlist secret
    expect(JSON.stringify(error.mock.calls)).not.toMatch(/postgres:\/\//);
    expect(JSON.stringify(error.mock.calls)).not.toMatch(/patient/i);
  });
});
