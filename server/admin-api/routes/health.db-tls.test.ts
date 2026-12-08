import { afterEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';

vi.mock('../../../platform/db', () => ({
  getPlatformPool: () => ({ query: () => Promise.resolve({ rows: [{ '?column?': 1 }] }) }),
  pingDatabasePools: () => Promise.resolve({ rows: [{ '?column?': 1 }] }),
}));

import healthRouter from './health';
import { healthTlsBlock, resetPostgresSslStateForTests, scheduleLookupTlsHealth } from '../../../platform/db/postgres-ssl';
import { __resetReadinessForTests, markEnvValidated, markRegistriesLoaded } from '../../../platform/runtime/health';

function app() {
  const a = express();
  a.use(healthRouter);
  return a;
}

const previousEnv = process.env.APP_ENV;
const previousPool = process.env.PLATFORM_DB_POOL_URL;

afterEach(() => {
  resetPostgresSslStateForTests();
  __resetReadinessForTests();
  if (previousEnv === undefined) delete process.env.APP_ENV;
  else process.env.APP_ENV = previousEnv;
  if (previousPool === undefined) delete process.env.PLATFORM_DB_POOL_URL;
  else process.env.PLATFORM_DB_POOL_URL = previousPool;
});

describe('admin health reports unverified Postgres TLS', () => {
  it('returns 503 when production TLS is off', async () => {
    process.env.APP_ENV = 'production';
    process.env.PLATFORM_DB_POOL_URL = 'postgres://user:fixture@127.0.0.1:1/db?sslmode=disable';
    expect(healthTlsBlock()?.status).toBe('off');
    const res = await request(app()).get('/health');
    expect(res.status).toBe(503);
    expect(res.body.status).toBe('degraded');
    expect(res.body.db).toBe('connected');
    expect(res.body.dbTls.verification).toBe('off');
    expect(JSON.stringify(res.body)).not.toMatch(/postgres:\/\//);
    expect(JSON.stringify(res.body)).not.toMatch(/patient/i);
  });

  it('returns 503 from /readyz for the same condition and leaves /healthz up', async () => {
    process.env.APP_ENV = 'production';
    process.env.PLATFORM_DB_POOL_URL = 'postgres://user:fixture@127.0.0.1:1/db?sslmode=disable';
    markEnvValidated(true); // pragma: allowlist secret
    markRegistriesLoaded();
    const live = await request(app()).get('/healthz');
    expect(live.status).toBe(200);
    const ready = await request(app()).get('/readyz');
    expect(ready.status).toBe(503);
    expect(ready.body.reasons).toContain('db_tls_unverified');
  });

  it('does not 503 when only the optional schedule-lookup TLS file is unreadable', async () => {
    const savedPrivileged = process.env.DATABASE_URL_PRIVILEGED;
    const savedLeader = process.env.WORKER_LEADER_DB_URL;
    const savedSchedule = process.env.SUPABASE_DATABASE_URL;
    process.env.APP_ENV = 'production';
    process.env.PLATFORM_DB_POOL_URL = 'postgres://user:fixture@127.0.0.1:1/db';
    process.env.DATABASE_URL_PRIVILEGED = '';
    process.env.WORKER_LEADER_DB_URL = '';
    process.env.SUPABASE_DATABASE_URL = 'postgres://user:fixture@127.0.0.1:1/schedule?sslrootcert=/tmp/qvo-missing-schedule-ca.crt';
    vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(healthTlsBlock()).toBeNull();
      expect(scheduleLookupTlsHealth()?.status).toBe('unverified');
      markEnvValidated(true); // pragma: allowlist secret
      markRegistriesLoaded();
      const res = await request(app()).get('/health');
      expect(res.status).toBe(200);
      expect(res.body.status).toBe('healthy');
      expect(res.body.scheduleDbTls.status).toBe('unverified');
      expect(res.body.scheduleDbTls.verification).toBe('off');
      expect(JSON.stringify(res.body)).not.toMatch(/postgres:\/\//);
      expect(JSON.stringify(res.body)).not.toMatch(/patient/i);
      const ready = await request(app()).get('/readyz');
      expect(ready.status).toBe(200);
      expect(ready.body.reasons ?? []).not.toContain('db_tls_unverified');
    } finally {
      if (savedPrivileged === undefined) delete process.env.DATABASE_URL_PRIVILEGED;
      else process.env.DATABASE_URL_PRIVILEGED = savedPrivileged;
      if (savedLeader === undefined) delete process.env.WORKER_LEADER_DB_URL;
      else process.env.WORKER_LEADER_DB_URL = savedLeader;
      if (savedSchedule === undefined) delete process.env.SUPABASE_DATABASE_URL;
      else process.env.SUPABASE_DATABASE_URL = savedSchedule;
    }
  });
});
