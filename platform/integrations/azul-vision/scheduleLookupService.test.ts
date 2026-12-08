import { afterEach, describe, expect, it, vi } from 'vitest';
import { lookupPatientSchedule, resetScheduleLookupForTests } from './scheduleLookupService';

const openedPools = vi.hoisted(() => ({ count: 0 }));

vi.mock('pg', () => ({
  Pool: class Pool {
    constructor() {
      openedPools.count += 1;
    }
    async end(): Promise<void> {}
  },
}));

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

  it('refuses a TLS-off schedule pool in production and health reports the refusal', async () => {
    const saved = {
      VITEST: process.env.VITEST,
      NODE_ENV: process.env.NODE_ENV,
      APP_ENV: process.env.APP_ENV,
    };
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      process.env.VITEST = '';
      process.env.NODE_ENV = 'production';
      process.env.APP_ENV = 'production';
      const {
        scheduleLookupTlsHealth,
        resetPostgresSslStateForTests,
        POSTGRES_TLS_OFF_REFUSED,
      } = await import('../../db/postgres-ssl');
      for (const query of ['sslmode=disable', 'ssl=0']) {
        process.env.SUPABASE_DATABASE_URL = `postgres://user:fixture@127.0.0.1:1/schedule?${query}`;
        resetScheduleLookupForTests();
        resetPostgresSslStateForTests();
        error.mockClear();
        const before = openedPools.count;
        await expect(lookupPatientSchedule({})).resolves.toBeNull();
        expect(openedPools.count).toBe(before);
        const health = scheduleLookupTlsHealth();
        expect(health?.status).toBe('off');
        expect(health?.error).toBe(POSTGRES_TLS_OFF_REFUSED);
        const logged = JSON.stringify(error.mock.calls);
        expect(logged).toMatch(/refused/);
        expect(logged).not.toMatch(/postgres:\/\//);
        expect(logged).not.toMatch(/patient/i);
      }
    } finally {
      const { resetPostgresSslStateForTests } = await import('../../db/postgres-ssl');
      resetPostgresSslStateForTests();
      resetScheduleLookupForTests();
      if (saved.VITEST === undefined) delete process.env.VITEST;
      else process.env.VITEST = saved.VITEST;
      if (saved.NODE_ENV === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = saved.NODE_ENV;
      if (saved.APP_ENV === undefined) delete process.env.APP_ENV;
      else process.env.APP_ENV = saved.APP_ENV;
    }
  });

  it('health keeps a latched schedule refusal after the URL would verify', async () => {
    const saved = {
      VITEST: process.env.VITEST,
      NODE_ENV: process.env.NODE_ENV,
      APP_ENV: process.env.APP_ENV,
    };
    vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      process.env.VITEST = '';
      process.env.NODE_ENV = 'production';
      process.env.APP_ENV = 'production';
      process.env.SUPABASE_DATABASE_URL = 'postgres://user:fixture@127.0.0.1:1/schedule?sslrootcert=/tmp/qvo-missing-schedule-ca.crt';
      const { scheduleLookupTlsHealth } = await import('../../db/postgres-ssl');
      const before = openedPools.count;
      await expect(lookupPatientSchedule({})).resolves.toBeNull();
      process.env.SUPABASE_DATABASE_URL = 'postgres://user:fixture@127.0.0.1:1/schedule';
      const health = scheduleLookupTlsHealth();
      expect(health).not.toBeNull();
      expect(health?.status).not.toBe('verified');
      expect(health?.error).not.toMatch(/postgres:\/\//);
      await expect(lookupPatientSchedule({})).resolves.toBeNull();
      expect(openedPools.count).toBe(before);
    } finally {
      const { resetPostgresSslStateForTests } = await import('../../db/postgres-ssl');
      resetPostgresSslStateForTests();
      resetScheduleLookupForTests();
      if (saved.VITEST === undefined) delete process.env.VITEST;
      else process.env.VITEST = saved.VITEST;
      if (saved.NODE_ENV === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = saved.NODE_ENV;
      if (saved.APP_ENV === undefined) delete process.env.APP_ENV;
      else process.env.APP_ENV = saved.APP_ENV;
    }
  });
});
