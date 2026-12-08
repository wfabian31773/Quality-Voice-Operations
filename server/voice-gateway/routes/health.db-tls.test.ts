import { afterEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';

vi.mock('../../../platform/db', () => ({
  getPlatformPool: () => ({ query: () => Promise.resolve({ rows: [{ ok: 1 }] }) }),
  pingDatabasePools: () => Promise.resolve({ rows: [{ ok: 1 }] }),
}));
vi.mock('../services/sessionManager', () => ({
  sessionManager: {
    getActiveCount: () => 0,
    isDraining: () => false, // pragma: allowlist secret
    getMetrics: () => ({}),
    getDrainStatus: () => ({ draining: false, activeSessions: 0, oldestSessionAgeSec: 0, openStreams: 0 }), // pragma: allowlist secret
  },
}));

import healthRouter from './health';
import { resetPostgresSslStateForTests } from '../../../platform/db/postgres-ssl';

function app() {
  const a = express();
  a.use(healthRouter);
  return a;
}

const previousEnv = process.env.APP_ENV;
const previousPool = process.env.PLATFORM_DB_POOL_URL;

afterEach(() => {
  resetPostgresSslStateForTests();
  if (previousEnv === undefined) delete process.env.APP_ENV;
  else process.env.APP_ENV = previousEnv;
  if (previousPool === undefined) delete process.env.PLATFORM_DB_POOL_URL;
  else process.env.PLATFORM_DB_POOL_URL = previousPool;
});

describe('voice health reports unverified Postgres TLS', () => {
  it('returns 503 when production TLS is off and the database still answers', async () => {
    process.env.APP_ENV = 'production';
    process.env.PLATFORM_DB_POOL_URL = 'postgres://user:fixture@127.0.0.1:1/db?sslmode=disable';
    const res = await request(app()).get('/health');
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ status: 'degraded', db: 'connected' });
    expect(res.body.dbTls.verification).toBe('off');
    expect(JSON.stringify(res.body)).not.toMatch(/postgres:\/\//);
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
      const res = await request(app()).get('/health');
      expect(res.status).toBe(200);
      expect(res.body.status).toBe('healthy');
      expect(res.body.scheduleDbTls.status).toBe('unverified');
      expect(JSON.stringify(res.body)).not.toMatch(/postgres:\/\//);
      expect(JSON.stringify(res.body)).not.toMatch(/patient/i);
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
