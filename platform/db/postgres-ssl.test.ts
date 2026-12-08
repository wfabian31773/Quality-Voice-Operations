import { execFileSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';
import { Client } from 'pg';
import { getPoolConfig } from './index';
import {
  POSTGRES_SSL_FALLBACK_ERROR,
  POSTGRES_TLS_OFF,
  POSTGRES_SSL_MISSING_BUNDLE_ERROR,
  POSTGRES_TLS_OFF_REFUSED,
  applyPostgresSsl,
  poolOptions,
  assertBundledCaForProduction,
  healthTlsBlock,
  postgresCaSearchPaths,
  postgresSsl,
  postgresTlsHealth,
  resetPostgresSslStateForTests,
  urlDisablesTls,
} from './postgres-ssl';

const nodeRequire = createRequire(import.meta.url);
const ConnectionParameters = nodeRequire('pg/lib/connection-parameters') as new (config: object) => {
  ssl: false | { rejectUnauthorized?: boolean; ca?: string | string[]; cert?: string; key?: string }; // pragma: allowlist secret
  host?: string;
  database?: string;
  user?: string;
};

const BUNDLED = path.join(process.cwd(), 'certs', 'supabase-prod-ca-2021.crt');
const SUPABASE_FINGERPRINT =
  '80:70:25:AD:50:D4:ED:21:9D:2C:9C:7D:29:9C:00:4F:82:4E:B0:0C:F7:F6:5A:FE:F6:07:D0:7B:72:E6:CA:FA';

function caFingerprints(ssl: { ca?: string[] }): string[] {
  return (ssl.ca ?? []).map((pem) => new X509Certificate(pem).fingerprint256);
}

describe('postgres TLS CA bundle', () => {
  const previousCaFile = process.env.POSTGRES_CA_FILE;

  afterEach(() => {
    resetPostgresSslStateForTests();
    if (previousCaFile === undefined) delete process.env.POSTGRES_CA_FILE;
    else process.env.POSTGRES_CA_FILE = previousCaFile;
    vi.restoreAllMocks();
  });

  it('pins the published Supabase root and turns verification on', () => {
    delete process.env.POSTGRES_CA_FILE;
    resetPostgresSslStateForTests();
    const bundled = new X509Certificate(fs.readFileSync(BUNDLED));
    expect(bundled.fingerprint256).toBe(SUPABASE_FINGERPRINT);
    expect(bundled.ca).toBe(true); // pragma: allowlist secret
    expect(bundled.subject).toContain('CN=Supabase Root 2021 CA');

    const ssl = postgresSsl();
    expect(ssl.rejectUnauthorized).toBe(true); // pragma: allowlist secret
    expect(caFingerprints(ssl)).toContain(SUPABASE_FINGERPRINT);
    expect(ssl.ca!.length).toBeGreaterThan(1);
    expect(ssl).not.toHaveProperty('ecdhCurve');
    expect(postgresTlsHealth().status).toBe('verified');
  });

  it('logs a startup error and reports unverified when the CA cannot be read', () => {
    resetPostgresSslStateForTests();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(fs, 'readFileSync').mockImplementation(() => {
      throw new Error('ENOENT');
    });
    const health = postgresTlsHealth();
    expect(health).toEqual({
      status: 'unverified',
      verification: 'off',
      error: POSTGRES_SSL_FALLBACK_ERROR,
    });
    expect(error).toHaveBeenCalledWith(POSTGRES_SSL_FALLBACK_ERROR);
    expect(POSTGRES_SSL_FALLBACK_ERROR).toMatch(/ERROR/);
    expect(POSTGRES_SSL_FALLBACK_ERROR).not.toMatch(/postgres:\/\//);
    expect(POSTGRES_SSL_FALLBACK_ERROR).not.toMatch(/patient/i);
    expect(postgresSsl()).toEqual({ rejectUnauthorized: false }); // pragma: allowlist secret
    error.mockClear();
    postgresSsl();
    expect(error).not.toHaveBeenCalled();
  });

  it('does not cache a missing bundle', () => {
    resetPostgresSslStateForTests();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const read = vi.spyOn(fs, 'readFileSync').mockImplementation(() => {
      throw new Error('ENOENT');
    });
    expect(postgresSsl().rejectUnauthorized).toBe(false); // pragma: allowlist secret
    const calls = read.mock.calls.length;
    postgresSsl();
    expect(read.mock.calls.length).toBeGreaterThan(calls);
  });
});

describe('pg connection-string ssl parameters', () => {
  afterEach(() => {
    resetPostgresSslStateForTests();
    vi.restoreAllMocks();
  });

  it('keeps the bundled CA when pg would otherwise replace ssl', () => {
    delete process.env.POSTGRES_CA_FILE;
    resetPostgresSslStateForTests();
    const naive = new ConnectionParameters({
      connectionString: 'postgres://user:fixture@127.0.0.1:1/db?sslmode=require',
      ssl: postgresSsl(),
    });
    expect(naive.ssl && typeof naive.ssl === 'object' && 'ca' in naive.ssl ? naive.ssl.ca : undefined).toBeUndefined();

    for (const mode of ['require', 'verify-ca', 'verify-full', 'prefer']) {
      const config = applyPostgresSsl({
        connectionString: `postgres://user:fixture@127.0.0.1:1/db?sslmode=${mode}`,
        max: 2,
      });
      expect(config.connectionString).toBeUndefined();
      expect(config.max).toBe(2);
      const client = new ConnectionParameters(config);
      const ssl = client.ssl;
      if (!ssl || typeof ssl !== 'object' || !Array.isArray(ssl.ca)) throw new Error('expected a CA list');
      expect(ssl.rejectUnauthorized).toBe(true); // pragma: allowlist secret
      expect(ssl.ca.some((pem) => new X509Certificate(pem).fingerprint256 === SUPABASE_FINGERPRINT)).toBe(true); // pragma: allowlist secret
      expect(client.host).toBe('127.0.0.1');
      expect(client.database).toBe('db');
      expect(client.user).toBe('user');
    }
  });

  it('keeps verification on for sslmode=require when the bundled CA cannot be read', () => {
    resetPostgresSslStateForTests();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(fs, 'readFileSync').mockImplementation(() => {
      throw new Error('ENOENT');
    });
    for (const mode of ['require', 'verify-ca', 'verify-full']) {
      const config = applyPostgresSsl({
        connectionString: `postgres://user:fixture@127.0.0.1:1/db?sslmode=${mode}`,
      });
      const ssl = new ConnectionParameters(config).ssl;
      if (!ssl || typeof ssl !== 'object') throw new Error('expected ssl');
      expect(ssl.rejectUnauthorized).toBe(true); // pragma: allowlist secret
      expect(ssl.ca).toBeUndefined();
    }
    const plain = applyPostgresSsl({
      connectionString: 'postgres://user:fixture@127.0.0.1:1/db',
    });
    const fallback = new ConnectionParameters(plain).ssl;
    if (!fallback || typeof fallback !== 'object') throw new Error('expected ssl');
    expect(fallback.rejectUnauthorized).toBe(false); // pragma: allowlist secret
    expect(error).toHaveBeenCalledWith(POSTGRES_SSL_FALLBACK_ERROR);
  });

  it('leaves ssl off only for the exact sslmode=disable value', () => {
    const config = applyPostgresSsl({
      connectionString: 'postgres://user:fixture@127.0.0.1:1/db?sslmode=disable',
    });
    expect(new ConnectionParameters(config).ssl).toBe(false); // pragma: allowlist secret
    expect(urlDisablesTls('postgres://user:fixture@127.0.0.1:1/db?sslmode=disable')).toBe(true); // pragma: allowlist secret
    expect(urlDisablesTls('postgres://user:fixture@127.0.0.1:1/db?SSLMODE=disable')).toBe(false); // pragma: allowlist secret
    const kept = applyPostgresSsl({
      connectionString: 'postgres://user:fixture@127.0.0.1:1/db?sslmode=DISABLE',
    });
    const ssl = new ConnectionParameters(kept).ssl;
    if (!ssl || typeof ssl !== 'object' || !Array.isArray(ssl.ca)) throw new Error('expected a CA list');
    expect(ssl.rejectUnauthorized).toBe(true); // pragma: allowlist secret
    expect(postgresTlsHealth(config.ssl)).toEqual({
      status: 'off',
      verification: 'off',
      error: POSTGRES_TLS_OFF,
    });
  });

  it('does not reuse a non-TLS snapshot when a later URL asks for TLS', () => {
    const base = 'postgres://user:fixture@127.0.0.1:1/db';
    for (const offFlag of ['ssl=false', 'ssl=0']) { // pragma: allowlist secret
      resetPostgresSslStateForTests();
      const off = applyPostgresSsl({ connectionString: `${base}?${offFlag}` });
      expect(off.ssl).toBe(false); // pragma: allowlist secret
      const on = applyPostgresSsl({ connectionString: `${base}?ssl=true` }); // pragma: allowlist secret
      if (!on.ssl || typeof on.ssl !== 'object') throw new Error('expected TLS');
      expect(on.ssl.rejectUnauthorized).toBe(true); // pragma: allowlist secret
    }
  });

  it('keeps URL client credentials and uses sslrootcert as the only trust anchor', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-client-'));
    try {
      execFileSync('openssl', [
        'req', '-x509', '-newkey', 'rsa:2048',
        '-keyout', path.join(dir, 'ca.key'),
        '-out', path.join(dir, 'ca.crt'),
        '-days', '2', '-nodes',
        '-subj', '/CN=Other Fixture CA',
      ], { stdio: 'pipe' });
      execFileSync('openssl', [
        'req', '-x509', '-newkey', 'rsa:2048',
        '-keyout', path.join(dir, 'client.key'),
        '-out', path.join(dir, 'client.crt'),
        '-days', '2', '-nodes',
        '-subj', '/CN=Fixture Client',
      ], { stdio: 'pipe' });
      const other = new X509Certificate(fs.readFileSync(path.join(dir, 'ca.crt'))).fingerprint256;
      const cert = fs.readFileSync(path.join(dir, 'client.crt'), 'utf8');
      const key = fs.readFileSync(path.join(dir, 'client.key'), 'utf8');
      const url = 'postgres://user:fixture@127.0.0.1:1/db?sslmode=require'
        + '&sslcert=' + encodeURIComponent(path.join(dir, 'client.crt'))
        + '&sslkey=' + encodeURIComponent(path.join(dir, 'client.key'))
        + '&sslrootcert=' + encodeURIComponent(path.join(dir, 'ca.crt'));
      delete process.env.POSTGRES_CA_FILE;
      resetPostgresSslStateForTests();
      const config = applyPostgresSsl({ connectionString: url, max: 2 });
      expect(config.connectionString).toBeUndefined();
      const ssl = new ConnectionParameters(config).ssl;
      if (!ssl || typeof ssl !== 'object' || !Array.isArray(ssl.ca)) throw new Error('expected a CA list');
      expect(ssl.rejectUnauthorized).toBe(true); // pragma: allowlist secret
      expect(ssl.cert).toBe(cert);
      expect(ssl.key).toBe(key);
      const prints = ssl.ca.map((pem) => new X509Certificate(pem).fingerprint256);
      expect(prints).toContain(other);
      expect(prints).not.toContain(SUPABASE_FINGERPRINT);
      expect(prints).not.toContain(new X509Certificate(tls.rootCertificates[0]).fingerprint256);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true }); // pragma: allowlist secret
    }
  });

  it('keeps client certificate verification on when the bundle cannot be read', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-client-missing-ca-'));
    try {
      execFileSync('openssl', [
        'req', '-x509', '-newkey', 'rsa:2048',
        '-keyout', path.join(dir, 'client.key'),
        '-out', path.join(dir, 'client.crt'),
        '-days', '2', '-nodes',
        '-subj', '/CN=Fixture Client',
      ], { stdio: 'pipe' });
      const url = 'postgres://user:fixture@127.0.0.1:1/db'
        + '?sslcert=' + encodeURIComponent(path.join(dir, 'client.crt'))
        + '&sslkey=' + encodeURIComponent(path.join(dir, 'client.key'));
      resetPostgresSslStateForTests();
      const originalRead = fs.readFileSync;
      vi.spyOn(fs, 'readFileSync').mockImplementation(((file: fs.PathOrFileDescriptor, encoding?: unknown) => {
        const name = String(file);
        if (name.endsWith('client.crt') || name.endsWith('client.key')) {
          return originalRead(file, encoding as never);
        }
        throw new Error('ENOENT');
      }) as typeof fs.readFileSync);
      const ssl = new ConnectionParameters(applyPostgresSsl({ connectionString: url })).ssl;
      if (!ssl || typeof ssl !== 'object') throw new Error('expected ssl');
      expect(ssl.rejectUnauthorized).toBe(true); // pragma: allowlist secret
      expect(ssl.ca).toBeUndefined();
      expect(ssl.cert).toContain('BEGIN CERTIFICATE');
      expect(ssl.key).toContain('BEGIN');
    } finally {
      vi.restoreAllMocks();
      fs.rmSync(dir, { recursive: true, force: true }); // pragma: allowlist secret
    }
  });
});

describe('Postgres CA build output', () => {
  it('searches the Render build directory and copies the CA there', () => {
    expect(postgresCaSearchPaths()).toContain(path.join(process.cwd(), 'build', 'certs', 'supabase-prod-ca-2021.crt'));
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-ca-build-'));
    fs.mkdirSync(path.join(root, 'certs'), { recursive: true }); // pragma: allowlist secret
    fs.copyFileSync(BUNDLED, path.join(root, 'certs', 'supabase-prod-ca-2021.crt'));
    execFileSync(process.execPath, [path.join(process.cwd(), 'scripts', 'copy-postgres-ca.mjs')], {
      cwd: root,
      stdio: 'pipe',
    });
    const dest = path.join(root, 'build', 'certs', 'supabase-prod-ca-2021.crt');
    expect(new X509Certificate(fs.readFileSync(dest)).fingerprint256).toBe(SUPABASE_FINGERPRINT);
    fs.rmSync(root, { recursive: true, force: true }); // pragma: allowlist secret
  });
});

describe('fixture TLS Postgres', () => {
  it('connects with verification on using the bundled CA', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-tls-'));
    let server: net.Server | undefined;
    try {
      fs.writeFileSync(path.join(dir, 'ca.cnf'), [
        '[req]',
        'distinguished_name = dn',
        'x509_extensions = v3_ca',
        'prompt = no',
        '[dn]',
        'CN = QVO Fixture CA',
        '[v3_ca]',
        'basicConstraints = critical,CA:TRUE', // pragma: allowlist secret
        'keyUsage = critical,keyCertSign,cRLSign',
        '',
      ].join('\n'));
      fs.writeFileSync(path.join(dir, 'server.cnf'), [
        'basicConstraints = CA:FALSE', // pragma: allowlist secret
        'keyUsage = digitalSignature,keyEncipherment',
        'extendedKeyUsage = serverAuth',
        'subjectAltName = DNS:localhost,IP:127.0.0.1',
        '',
      ].join('\n'));
      execFileSync('openssl', [
        'req', '-x509', '-newkey', 'rsa:2048',
        '-keyout', path.join(dir, 'ca.key'),
        '-out', path.join(dir, 'ca.crt'),
        '-days', '2', '-nodes',
        '-config', path.join(dir, 'ca.cnf'),
      ], { stdio: 'pipe' });
      execFileSync('openssl', [
        'req', '-newkey', 'rsa:2048',
        '-keyout', path.join(dir, 'server.key'),
        '-out', path.join(dir, 'server.csr'),
        '-nodes', '-subj', '/CN=localhost',
      ], { stdio: 'pipe' });
      execFileSync('openssl', [
        'x509', '-req',
        '-in', path.join(dir, 'server.csr'),
        '-CA', path.join(dir, 'ca.crt'),
        '-CAkey', path.join(dir, 'ca.key'),
        '-CAcreateserial',
        '-out', path.join(dir, 'server.crt'),
        '-days', '2',
        '-extfile', path.join(dir, 'server.cnf'),
      ], { stdio: 'pipe' });

      const trustFile = path.join(dir, 'trust.pem');
      fs.writeFileSync(
        trustFile,
        `${fs.readFileSync(BUNDLED, 'utf8').trim()}\n${fs.readFileSync(path.join(dir, 'ca.crt'), 'utf8')}`,
      );
      resetPostgresSslStateForTests();
      const ssl = postgresSsl({ caFile: trustFile, includeBundled: false }); // pragma: allowlist secret
      expect(ssl.rejectUnauthorized).toBe(true); // pragma: allowlist secret
      const fingerprints = caFingerprints(ssl);
      expect(fingerprints).toContain(SUPABASE_FINGERPRINT);
      expect(fingerprints).toContain(new X509Certificate(fs.readFileSync(path.join(dir, 'ca.crt'))).fingerprint256);

      server = await startFixture(fs.readFileSync(path.join(dir, 'server.crt')), fs.readFileSync(path.join(dir, 'server.key')));
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('fixture did not listen');
      const url = `postgres://pqc_test:fixture@127.0.0.1:${address.port}/pqc_test`;
      const client = new Client({ connectionString: url, ssl, connectionTimeoutMillis: 4000 });
      await client.connect();
      try {
        const result = await client.query('SELECT 1 AS ok');
        expect(result.rows[0].ok).toBe('1');
      } finally {
        await client.end();
      }

      const rejected = new Client({
        connectionString: url,
        connectionTimeoutMillis: 4000,
        ssl: { rejectUnauthorized: true, ca: fs.readFileSync(BUNDLED, 'utf8') }, // pragma: allowlist secret
      });
      await expect(rejected.connect()).rejects.toThrow(/certificate|CERT_|unable to verify/i);
      await rejected.end().catch(() => undefined);
    } finally {
      await new Promise<void>((resolve) => {
        if (!server) resolve();
        else server.close(() => resolve());
      });
      fs.rmSync(dir, { recursive: true, force: true }); // pragma: allowlist secret
    }
  }, 20000);
});

describe('healthTlsBlock', () => {
  const previousEnv = process.env.APP_ENV;
  const previousPool = process.env.PLATFORM_DB_POOL_URL;

  afterEach(() => {
    resetPostgresSslStateForTests();
    if (previousEnv === undefined) delete process.env.APP_ENV;
    else process.env.APP_ENV = previousEnv;
    if (previousPool === undefined) delete process.env.PLATFORM_DB_POOL_URL;
    else process.env.PLATFORM_DB_POOL_URL = previousPool;
    vi.restoreAllMocks();
  });

  it('stays quiet in development', () => {
    process.env.APP_ENV = 'development';
    process.env.PLATFORM_DB_POOL_URL = 'postgres://user:fixture@127.0.0.1:1/db?sslmode=disable';
    expect(healthTlsBlock()).toBeNull();
  });

  it('fails closed when production TLS is off or unverified', () => {
    process.env.APP_ENV = 'production';
    process.env.PLATFORM_DB_POOL_URL = 'postgres://user:fixture@127.0.0.1:1/db?sslmode=disable';
    expect(healthTlsBlock()?.status).toBe('off');

    resetPostgresSslStateForTests();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(fs, 'readFileSync').mockImplementation(() => {
      throw new Error('ENOENT');
    });
    process.env.PLATFORM_DB_POOL_URL = 'postgres://user:fixture@127.0.0.1:1/db';
    const block = healthTlsBlock();
    expect(block?.status).toBe('unverified');
    expect(block?.error).toBe(POSTGRES_SSL_FALLBACK_ERROR);
    expect(block?.error).not.toMatch(/postgres:\/\//);
  });

  it('reports the TLS state already captured when the CA file later becomes readable', () => {
    const savedPrivileged = process.env.DATABASE_URL_PRIVILEGED;
    const savedLeader = process.env.WORKER_LEADER_DB_URL;
    const savedSchedule = process.env.SUPABASE_DATABASE_URL;
    process.env.APP_ENV = 'production';
    const url = 'postgres://user:fixture@127.0.0.1:1/db';
    process.env.PLATFORM_DB_POOL_URL = url;
    process.env.DATABASE_URL_PRIVILEGED = '';
    process.env.WORKER_LEADER_DB_URL = '';
    process.env.SUPABASE_DATABASE_URL = '';
    resetPostgresSslStateForTests();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(fs, 'readFileSync').mockImplementation(() => {
      throw new Error('ENOENT');
    });
    const opened = applyPostgresSsl({ connectionString: url });
    expect(opened.ssl).toEqual({ rejectUnauthorized: false }); // pragma: allowlist secret
    vi.restoreAllMocks();
    const block = healthTlsBlock();
    expect(block?.status).toBe('unverified');
    expect(block?.verification).toBe('off');
    if (savedPrivileged === undefined) delete process.env.DATABASE_URL_PRIVILEGED;
    else process.env.DATABASE_URL_PRIVILEGED = savedPrivileged;
    if (savedLeader === undefined) delete process.env.WORKER_LEADER_DB_URL;
    else process.env.WORKER_LEADER_DB_URL = savedLeader;
    if (savedSchedule === undefined) delete process.env.SUPABASE_DATABASE_URL;
    else process.env.SUPABASE_DATABASE_URL = savedSchedule;
  });

  it('does not rebuild a captured verified pool from a later missing CA file', () => {
    const savedPrivileged = process.env.DATABASE_URL_PRIVILEGED;
    const savedLeader = process.env.WORKER_LEADER_DB_URL;
    const savedSchedule = process.env.SUPABASE_DATABASE_URL;
    process.env.APP_ENV = 'production';
    const url = 'postgres://user:fixture@127.0.0.1:1/db';
    process.env.PLATFORM_DB_POOL_URL = url;
    process.env.DATABASE_URL_PRIVILEGED = '';
    process.env.WORKER_LEADER_DB_URL = '';
    process.env.SUPABASE_DATABASE_URL = '';
    resetPostgresSslStateForTests();
    const opened = applyPostgresSsl({ connectionString: url });
    if (!opened.ssl || typeof opened.ssl !== 'object') throw new Error('expected ssl');
    expect(opened.ssl.rejectUnauthorized).toBe(true); // pragma: allowlist secret
    vi.spyOn(fs, 'readFileSync').mockImplementation(() => {
      throw new Error('ENOENT');
    });
    expect(healthTlsBlock()).toBeNull();
    const again = applyPostgresSsl({ connectionString: url });
    if (!again.ssl || typeof again.ssl !== 'object') throw new Error('expected ssl');
    expect(again.ssl.ca).toBeDefined();
    expect(again.ssl.rejectUnauthorized).toBe(true); // pragma: allowlist secret
    if (savedPrivileged === undefined) delete process.env.DATABASE_URL_PRIVILEGED;
    else process.env.DATABASE_URL_PRIVILEGED = savedPrivileged;
    if (savedLeader === undefined) delete process.env.WORKER_LEADER_DB_URL;
    else process.env.WORKER_LEADER_DB_URL = savedLeader;
    if (savedSchedule === undefined) delete process.env.SUPABASE_DATABASE_URL;
    else process.env.SUPABASE_DATABASE_URL = savedSchedule;
  });
});

describe('production CA bundle', () => {
  const keys = [
    'VITEST',
    'NODE_ENV',
    'APP_ENV',
    'PLATFORM_DB_POOL_URL',
    'DATABASE_URL_PRIVILEGED',
    'WORKER_LEADER_DB_URL',
    'SUPABASE_DATABASE_URL',
  ] as const;

  function withHostedEnv(appEnv: string, url: string, run: () => void): void {
    const saved = new Map<string, string | undefined>();
    for (const key of keys) saved.set(key, process.env[key]);
    try {
      process.env.VITEST = '';
      process.env.NODE_ENV = 'production';
      process.env.APP_ENV = appEnv;
      process.env.PLATFORM_DB_POOL_URL = url;
      process.env.DATABASE_URL_PRIVILEGED = '';
      process.env.WORKER_LEADER_DB_URL = '';
      process.env.SUPABASE_DATABASE_URL = '';
      resetPostgresSslStateForTests();
      run();
    } finally {
      for (const key of keys) {
        const value = saved.get(key);
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      resetPostgresSslStateForTests();
      vi.restoreAllMocks();
    }
  }

  it('refuses to connect and refuses to start when the bundle cannot be read', () => {
    for (const appEnv of ['production', 'staging']) {
      withHostedEnv(appEnv, 'postgres://user:fixture@127.0.0.1:1/db', () => {
        vi.spyOn(fs, 'readFileSync').mockImplementation(() => {
          throw new Error('ENOENT');
        });
        let constructed = 0;
        try {
          applyPostgresSsl({ connectionString: 'postgres://user:fixture@127.0.0.1:1/db' });
          constructed += 1;
        } catch (err) {
          expect(err).toBeInstanceOf(Error);
          expect((err as Error).message).toBe(POSTGRES_SSL_MISSING_BUNDLE_ERROR);
          expect((err as Error).message).not.toMatch(/postgres:\/\//);
          expect((err as Error).message).not.toMatch(/patient/i);
        }
        expect(constructed).toBe(0);
        expect(() => assertBundledCaForProduction()).toThrow(POSTGRES_SSL_MISSING_BUNDLE_ERROR);
        const block = healthTlsBlock();
        expect(block?.status).toBe('unverified');
        expect(block?.error).toBe(POSTGRES_SSL_MISSING_BUNDLE_ERROR);
      });
    }
  });

  it('refuses to start when the bundle is not a certificate', () => {
    withHostedEnv('production', 'postgres://user:fixture@127.0.0.1:1/db', () => {
      vi.spyOn(fs, 'readFileSync').mockImplementation(() => Buffer.from('not-a-certificate\n'));
      expect(() => assertBundledCaForProduction()).toThrow(POSTGRES_SSL_MISSING_BUNDLE_ERROR);
      expect(() => applyPostgresSsl({ connectionString: 'postgres://user:fixture@127.0.0.1:1/db' })).toThrow(
        POSTGRES_SSL_MISSING_BUNDLE_ERROR,
      );
    });
  });

  it('keeps verification on when the URL asks for it and the bundle cannot be read', () => {
    for (const mode of ['verify-full', 'require', 'verify-ca', 'prefer']) {
      withHostedEnv('production', `postgres://user:fixture@127.0.0.1:1/db?sslmode=${mode}`, () => {
        vi.spyOn(fs, 'readFileSync').mockImplementation(() => {
          throw new Error('ENOENT');
        });
        expect(() => assertBundledCaForProduction()).not.toThrow();
        const config = applyPostgresSsl({
          connectionString: `postgres://user:fixture@127.0.0.1:1/db?sslmode=${mode}`,
        });
        expect(config.ssl).toEqual({ rejectUnauthorized: true }); // pragma: allowlist secret
      });
    }
  });

  it('does not block startup for the optional schedule database', () => {
    withHostedEnv('production', '', () => {
      process.env.SUPABASE_DATABASE_URL = 'postgres://user:fixture@127.0.0.1:1/schedule';
      vi.spyOn(fs, 'readFileSync').mockImplementation(() => {
        throw new Error('ENOENT');
      });
      expect(() => assertBundledCaForProduction()).not.toThrow();
      process.env.PLATFORM_DB_POOL_URL = 'postgres://user:fixture@127.0.0.1:1/db?sslmode=verify-full';
      resetPostgresSslStateForTests();
      expect(() => assertBundledCaForProduction()).not.toThrow();
      process.env.PLATFORM_DB_POOL_URL = 'postgres://user:fixture@127.0.0.1:1/db';
      resetPostgresSslStateForTests();
      expect(() => assertBundledCaForProduction()).toThrow(POSTGRES_SSL_MISSING_BUNDLE_ERROR);
    });
  });

  it('refuses to build a production client when the URL turns TLS off', () => {
    for (const appEnv of ['production', 'staging']) {
      for (const query of ['sslmode=disable', 'ssl=0']) {
        const url = `postgres://user:fixture@127.0.0.1:1/db?${query}`;
        withHostedEnv(appEnv, url, () => {
          vi.spyOn(fs, 'readFileSync').mockImplementation(() => {
            throw new Error('ENOENT');
          });
          expect(() => assertBundledCaForProduction()).not.toThrow();
          expect(() => applyPostgresSsl({ connectionString: url })).toThrow(POSTGRES_TLS_OFF_REFUSED);
          expect(() => poolOptions(url, { max: 3 }, appEnv)).toThrow(POSTGRES_TLS_OFF_REFUSED);
          expect(() => getPoolConfig(url)).toThrow(POSTGRES_TLS_OFF_REFUSED);
          const block = healthTlsBlock();
          expect(block?.status).toBe('off');
          expect(block?.error).toBe(POSTGRES_TLS_OFF_REFUSED);
          expect(block?.error).not.toMatch(/postgres:\/\//);
        });
      }
    }
    const dev = poolOptions('postgres://user:fixture@127.0.0.1:1/db?sslmode=disable', {}, 'development');
    expect(dev.connectionString).toContain('sslmode=disable');
    expect(dev.ssl).toBeUndefined();
  });
});


function authOk(): Buffer {
  const buf = Buffer.alloc(9);
  buf[0] = 0x52;
  buf.writeInt32BE(8, 1);
  buf.writeInt32BE(0, 5);
  return buf;
}

function ready(): Buffer {
  return Buffer.from([0x5a, 0, 0, 0, 5, 0x49]);
}

function rowDescription(name: string): Buffer {
  const field = Buffer.from(name);
  const len = 4 + 2 + field.length + 1 + 4 + 2 + 4 + 2 + 4 + 2;
  const buf = Buffer.alloc(1 + len);
  buf[0] = 0x54;
  buf.writeInt32BE(len, 1);
  buf.writeInt16BE(1, 5);
  field.copy(buf, 7);
  let offset = 7 + field.length;
  buf[offset++] = 0;
  buf.writeInt32BE(0, offset); offset += 4;
  buf.writeInt16BE(0, offset); offset += 2;
  buf.writeInt32BE(25, offset); offset += 4;
  buf.writeInt16BE(-1, offset); offset += 2;
  buf.writeInt32BE(-1, offset); offset += 4;
  buf.writeInt16BE(0, offset);
  return buf;
}

function dataRow(text: string): Buffer {
  const value = Buffer.from(text);
  const len = 4 + 2 + 4 + value.length;
  const buf = Buffer.alloc(1 + len);
  buf[0] = 0x44;
  buf.writeInt32BE(len, 1);
  buf.writeInt16BE(1, 5);
  buf.writeInt32BE(value.length, 7);
  value.copy(buf, 11);
  return buf;
}

function commandComplete(tag: string): Buffer {
  const text = Buffer.from(`${tag}\0`);
  const len = 4 + text.length;
  const buf = Buffer.alloc(1 + len);
  buf[0] = 0x43;
  buf.writeInt32BE(len, 1);
  text.copy(buf, 5);
  return buf;
}

function startFixture(cert: Buffer, key: Buffer): Promise<net.Server> {
  const server = net.createServer((socket) => {
    let pending = Buffer.alloc(0);
    const takeSslRequest = (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk]);
      if (pending.length < 8) return;
      socket.off('data', takeSslRequest);
      if (pending.readInt32BE(4) !== 80877103) {
        socket.destroy();
        return;
      }
      const extra = pending.subarray(8);
      socket.write('S');
      if (extra.length > 0) socket.unshift(extra);
      const secure = new tls.TLSSocket(socket, {
        isServer: true, // pragma: allowlist secret
        secureContext: tls.createSecureContext({ cert, key }),
      });
      let buf = Buffer.alloc(0);
      let phase: 'startup' | 'query' = 'startup';
      secure.on('data', (data: Buffer) => {
        buf = Buffer.concat([buf, data]);
        if (phase === 'startup') {
          if (buf.length < 4) return;
          const len = buf.readInt32BE(0);
          if (buf.length < len) return;
          buf = buf.subarray(len);
          phase = 'query';
          secure.write(Buffer.concat([authOk(), ready()]));
        }
        while (buf.length >= 5) {
          const type = buf[0];
          const len = buf.readInt32BE(1);
          if (buf.length < 1 + len) return;
          buf = buf.subarray(1 + len);
          if (type === 0x51) {
            secure.write(Buffer.concat([
              rowDescription('ok'),
              dataRow('1'),
              commandComplete('SELECT 1'),
              ready(),
            ]));
          } else if (type === 0x58) {
            secure.end();
          }
        }
      });
      secure.on('error', () => {});
    };
    socket.on('data', takeSslRequest);
    socket.on('error', () => {});
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}
