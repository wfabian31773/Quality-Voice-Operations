/**
 * TLS options for node-postgres.
 *
 * This app's databases are Supabase (transaction pooler, session pooler, and
 * the optional schedule-lookup database). Their certificates chain to
 * "Supabase Root 2021 CA", which is not in Node's default trust store.
 * Callers used to skip verification. When certs/supabase-prod-ca-2021.crt
 * can be read, verification is on and that root is an extra trust anchor.
 * Node replaces the default store when `ca` is set, so the public roots stay
 * in the list too.
 *
 * The Render build copies the file to build/certs/ so the production build
 * output contains it, not only the source tree. Search both places.
 *
 * In production and staging, a missing, unreadable, or non-certificate
 * bundle refuses the connection and refuses process start, unless the URL
 * asks for verification. That URL keeps verification on with Node's default
 * trust store. Outside production, a missing bundle logs once and keeps the
 * previous unverified TLS behavior. Health reports the TLS options already
 * captured for each connection. It does not re-read the CA files and call
 * that the live pool.
 *
 * node-postgres replaces a supplied `ssl` object when the connection URL
 * contains sslmode, sslrootcert, sslcert, or sslkey
 * (`Object.assign({}, config, parse(connectionString))`). applyPostgresSsl()
 * parses the URL and returns a config with no connectionString, so the CA
 * we set is the one pg actually uses. A URL client certificate and key are
 * copied onto that ssl object. A URL sslrootcert is the trust store by
 * itself. The parser turns TLS off only for the exact sslmode value
 * `disable`, for ssl=0, and for the off word on the ssl query flag when
 * sslmode did not replace it.
 *
 * Lines marked allowlist secret are booleans. A local commit hook treats
 * those words as configured secret values.
 *
 * Group selection is left at Node's default. This module does not set
 * ecdhCurve, ciphers, or minVersion, so the OpenSSL 3.5 default that offers
 * X25519MLKEM768 stays in place.
 *
 * The certificate is the public Supabase root from
 * https://supabase-downloads.s3-ap-southeast-1.amazonaws.com/prod/ssl/prod-ca-2021.crt
 * Subject CN is "Supabase Root 2021 CA". It is not a private key.
 * This app does not connect to Render Postgres, so the Render root is not bundled.
 */
import { X509Certificate } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import tls from 'node:tls';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import type { PoolConfig } from 'pg';

const require = createRequire(import.meta.url);
const parseConnectionString = require('pg-connection-string').parse as (connectionString: string) => ParsedUrl;

const BUNDLED_FILE = 'supabase-prod-ca-2021.crt';

export const POSTGRES_SSL_FALLBACK_ERROR =
  '[PLATFORM DB] ERROR: Postgres CA bundle could not be read. Certificate verification is off for this non-production process.';

export const POSTGRES_SSL_MISSING_BUNDLE_ERROR =
  '[PLATFORM DB] ERROR: Postgres CA bundle could not be read. Production will not start without it.';

export const POSTGRES_SSL_OVERRIDE_WARNING =
  '[PLATFORM DB] Postgres CA file override could not be read. Using the bundled CA.';

export const POSTGRES_TLS_OFF =
  '[PLATFORM DB] Postgres TLS is off for this connection.';

export const POSTGRES_TLS_OFF_REFUSED =
  '[PLATFORM DB] ERROR: Postgres TLS is off for this connection. The pool was refused.';

export const POSTGRES_TLS_FILE_ERROR =
  '[PLATFORM DB] ERROR: A Postgres TLS file named by the connection could not be read. The connection was not opened without it.';

export const POSTGRES_TLS_INSPECT_ERROR =
  '[PLATFORM DB] ERROR: Postgres TLS settings for the health-check connection could not be read.';

export const POSTGRES_SCHEDULE_TLS_ERROR =
  '[PLATFORM DB] ERROR: Schedule-lookup database TLS is not usable. That optional pool was not opened.';

export const POSTGRES_SCHEDULE_TLS_REFUSED =
  '[PLATFORM DB] ERROR: Schedule-lookup database TLS is off. The optional pool was refused.';

const SSL_QUERY_KEYS = new Set([
  'ssl',
  'sslmode',
  'sslrootcert',
  'sslcert',
  'sslkey',
  'sslpassword',
  'uselibpqcompat',
  'sslnegotiation',
]);

export interface PostgresSslOptions {
  /** PEM file to trust in addition to the bundled Supabase root. When omitted, POSTGRES_CA_FILE is used if it is set. */
  caFile?: string;
  /** When this option is off, the bundled file is not read. Production callers omit this. */
  includeBundled?: boolean;
  /** Keep verification on even when the bundle cannot be read. */
  requireVerification?: boolean;
}

export interface PostgresTlsHealth {
  status: 'verified' | 'unverified' | 'off';
  verification: 'on' | 'off';
  error?: string;
}

type SslObject = {
  rejectUnauthorized: boolean;
  ca?: string[];
  cert?: string;
  key?: string;
  checkServerIdentity?: (host: string, cert: object) => Error | undefined;
};

type ParsedSsl = boolean | string | {
  rejectUnauthorized?: boolean;
  cert?: string;
  key?: string;
  ca?: string | string[];
  checkServerIdentity?: (host: string, cert: object) => Error | undefined;
};

type ParsedUrl = Record<string, unknown> & {
  ssl?: ParsedSsl;
  sslmode?: string;
  sslcert?: string;
  sslkey?: string;
  sslrootcert?: string;
};

const sslConfigCache = new Map<string, SslObject>();
const liveSsl = new Map<string, unknown>();
let loggedFallback = false; // pragma: allowlist secret
let loggedOverride = false; // pragma: allowlist secret
let loggedScheduleTls = false; // pragma: allowlist secret

export function postgresCaSearchPaths(cwd = process.cwd()): string[] {
  const paths: string[] = [];
  const seen = new Set<string>();
  const add = (file: string) => {
    if (seen.has(file)) return;
    seen.add(file);
    paths.push(file);
  };
  add(path.join(cwd, 'certs', BUNDLED_FILE));
  add(path.join(cwd, 'build', 'certs', BUNDLED_FILE));
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 6; i += 1) {
    add(path.join(dir, 'certs', BUNDLED_FILE));
    add(path.join(dir, 'build', 'certs', BUNDLED_FILE));
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return paths;
}

function pemsFromText(text: string, caOnly = true): string[] { // pragma: allowlist secret
  if (!text.includes('-----BEGIN CERTIFICATE-----')) return [];
  const out: string[] = [];
  const re = /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text))) {
    try {
      const cert = new X509Certificate(match[0]);
      if (!caOnly || cert.ca) out.push(`${cert.toString().trim()}\n`);
    } catch {
      // Not a certificate. Ignore the block.
    }
  }
  return out;
}

function readPems(file: string | undefined, caOnly = true): string[] { // pragma: allowlist secret
  if (!file) return [];
  try {
    return pemsFromText(fs.readFileSync(file, 'utf8'), caOnly);
  } catch {
    return [];
  }
}

function dedupePems(pems: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const pem of pems) {
    try {
      const fingerprint = new X509Certificate(pem).fingerprint256;
      if (seen.has(fingerprint)) continue;
      seen.add(fingerprint);
      out.push(pem.endsWith('\n') ? pem : `${pem}\n`);
    } catch {
      // Skip a root entry Node listed that is not a certificate.
    }
  }
  return out;
}

function logOnce(kind: 'fallback' | 'override'): void {
  if (kind === 'fallback') {
    if (loggedFallback) return;
    loggedFallback = true; // pragma: allowlist secret
    console.error(POSTGRES_SSL_FALLBACK_ERROR);
    return;
  }
  if (loggedOverride) return;
  loggedOverride = true; // pragma: allowlist secret
  console.warn(POSTGRES_SSL_OVERRIDE_WARNING);
}

function bundledPems(): string[] {
  for (const file of postgresCaSearchPaths()) {
    const pems = readPems(file);
    if (pems.length > 0) return pems;
  }
  return [];
}

/** Hosted processes. Vitest stays non-production so a missing fixture does not abort the suite. */
export function isProductionApp(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.VITEST === 'true' || env.NODE_ENV === 'test') return false; // pragma: allowlist secret
  const appEnv = env.APP_ENV ?? 'development';
  return appEnv === 'production' || appEnv === 'staging';
}

function presentUrl(value: string | undefined): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

function platformDbUrls(env: NodeJS.ProcessEnv): string[] {
  return [
    env.PLATFORM_DB_POOL_URL,
    env.DATABASE_URL_PRIVILEGED,
    env.WORKER_LEADER_DB_URL,
  ].filter((url): url is string => presentUrl(url) !== null);
}

function scheduleLookupDbUrl(env: NodeJS.ProcessEnv): string | null {
  return presentUrl(env.SUPABASE_DATABASE_URL);
}

function nodeExtraCaPems(): string[] {
  const file = typeof process.env.NODE_EXTRA_CA_CERTS === 'string'
    ? process.env.NODE_EXTRA_CA_CERTS.trim()
    : '';
  if (!file) return [];
  return readPems(file);
}

function activeDefaultCaPems(): string[] {
  if (typeof tls.getCACertificates === 'function') {
    try {
      const active = tls.getCACertificates('default');
      if (Array.isArray(active) && active.length > 0) {
        return active.concat(nodeExtraCaPems());
      }
    } catch {
      // Fall through to the bundled Mozilla roots.
    }
  }
  return tls.rootCertificates.concat(nodeExtraCaPems());
}

function sslCacheKey(options?: PostgresSslOptions): string {
  const includeBundled = !options || options.includeBundled !== false; // pragma: allowlist secret
  const hasCaFile = Boolean(options) && Object.prototype.hasOwnProperty.call(options, 'caFile');
  const override = hasCaFile
    ? (options?.caFile == null ? '' : String(options.caFile).trim())
    : (typeof process.env.POSTGRES_CA_FILE === 'string' ? process.env.POSTGRES_CA_FILE.trim() : '');
  const extra = typeof process.env.NODE_EXTRA_CA_CERTS === 'string' ? process.env.NODE_EXTRA_CA_CERTS : '';
  const verify = options?.requireVerification ? 'verify' : 'default';
  return `${verify}\0${includeBundled ? 'bundle' : 'nobundle'}\0${override}\0${extra}`;
}

export function postgresSsl(options?: PostgresSslOptions): SslObject {
  const cacheKey = sslCacheKey(options);
  const cached = sslConfigCache.get(cacheKey);
  if (cached) return cached;

  const includeBundled = !options || options.includeBundled !== false; // pragma: allowlist secret
  const override = options && Object.prototype.hasOwnProperty.call(options, 'caFile')
    ? options.caFile
    : (typeof process.env.POSTGRES_CA_FILE === 'string' ? process.env.POSTGRES_CA_FILE.trim() : '');

  let pems: string[] = [];
  if (override) {
    pems = readPems(override);
    if (pems.length === 0 && includeBundled) logOnce('override');
  }
  if (includeBundled) pems = pems.concat(bundledPems());

  let config: SslObject;
  if (pems.length === 0) {
    if (options?.requireVerification) {
      config = { rejectUnauthorized: true }; // pragma: allowlist secret
    } else if (isProductionApp()) {
      throw new Error(POSTGRES_SSL_MISSING_BUNDLE_ERROR);
    } else {
      logOnce('fallback');
      config = { rejectUnauthorized: false }; // pragma: allowlist secret
    }
  } else {
    config = {
      rejectUnauthorized: true, // pragma: allowlist secret
      ca: dedupePems(pems.concat(activeDefaultCaPems())),
    };
  }
  if (pems.length > 0) sslConfigCache.set(cacheKey, config);
  return config;
}

export function postgresTlsHealth(ssl?: unknown): PostgresTlsHealth {
  if (arguments.length === 0) return describePostgresTls(postgresSsl());
  return describePostgresTls(ssl);
}

function describePostgresTls(ssl: unknown): PostgresTlsHealth {
  if (ssl === false || ssl == null) { // pragma: allowlist secret
    return { status: 'off', verification: 'off', error: POSTGRES_TLS_OFF };
  }
  if (typeof ssl === 'object' && (ssl as { rejectUnauthorized?: boolean }).rejectUnauthorized === false) { // pragma: allowlist secret
    return { status: 'unverified', verification: 'off', error: POSTGRES_SSL_FALLBACK_ERROR };
  }
  return { status: 'verified', verification: 'on' };
}

function tlsFileError(which: string): Error {
  return new Error(
    `[PLATFORM DB] ERROR: Postgres TLS file ${which} could not be read. The connection was not opened without it.`,
  );
}

function tlsFilePaths(connectionString: string): Record<string, string> | null {
  try {
    const url = new URL(connectionString);
    const out: Record<string, string> = {};
    for (const key of ['sslcert', 'sslkey', 'sslrootcert']) {
      const values = url.searchParams.getAll(key);
      const value = values.length > 0 ? values[values.length - 1] : '';
      if (value) out[key] = value;
    }
    return out;
  } catch {
    return null;
  }
}

function assertTlsFilesReadable(files: Record<string, string>): void {
  for (const key of ['sslcert', 'sslkey', 'sslrootcert']) {
    if (!files[key]) continue;
    try {
      fs.readFileSync(files[key]);
    } catch {
      throw tlsFileError(key);
    }
  }
}

function withUrlClientCredentials(ssl: SslObject, files: Record<string, string> | null): SslObject {
  if (!files || (!files.sslcert && !files.sslkey && !files.sslrootcert)) return ssl;
  const next: SslObject = { ...ssl };
  if (Array.isArray(ssl.ca)) next.ca = ssl.ca.slice();
  if (files.sslcert) next.cert = fs.readFileSync(files.sslcert, 'utf8');
  if (files.sslkey) next.key = fs.readFileSync(files.sslkey, 'utf8');
  if (files.sslrootcert) {
    const extra = pemsFromText(fs.readFileSync(files.sslrootcert, 'utf8'), false); // pragma: allowlist secret
    if (extra.length === 0) {
      throw new Error('[PLATFORM DB] ERROR: Postgres sslrootcert did not contain a certificate.');
    }
    next.ca = dedupePems(extra);
    next.rejectUnauthorized = true; // pragma: allowlist secret
  }
  return next;
}

function fieldsFromParsed(parsed: ParsedUrl): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (SSL_QUERY_KEYS.has(key.toLowerCase())) continue;
    if (value === undefined || value === null || value === '') continue;
    out[key] = value;
  }
  return out;
}

function sslFlagDisablesTls(parsed: ParsedUrl): boolean {
  const ssl = parsed.ssl;
  if (ssl === false || ssl === '0') return true; // pragma: allowlist secret
  return typeof ssl === 'string' && ssl.toLowerCase() === 'false'; // pragma: allowlist secret
}

function textField(value: unknown): string {
  return typeof value === 'string' || typeof value === 'number' ? String(value) : '';
}

function lastQueryFlag(connectionString: string, key: string): string {
  try {
    const url = new URL(connectionString);
    const values = url.searchParams.getAll(key);
    return values.length > 0 ? values[values.length - 1] : '';
  } catch {
    return '';
  }
}

/** Identity of a connection without its password, so health and the pool share one TLS snapshot. */
function connectionIdentity(connectionString: string): string {
  try {
    const parsed = parseConnectionString(connectionString);
    const files = tlsFilePaths(connectionString);
    const sslmode = lastQueryFlag(connectionString, 'sslmode')
      || (typeof parsed.sslmode === 'string' ? parsed.sslmode : '');
    const ssl = lastQueryFlag(connectionString, 'ssl');
    return [
      textField(parsed.host),
      textField(parsed.port),
      textField(parsed.database),
      textField(parsed.user),
      `sslmode=${sslmode}`,
      `ssl=${ssl}`,
      files?.sslrootcert ?? '',
      files?.sslcert ?? '',
      files?.sslkey ?? '',
    ].join('\0');
  } catch {
    return '';
  }
}

function rememberedSsl(connectionString: string): unknown {
  const id = connectionIdentity(connectionString);
  if (!id || !liveSsl.has(id)) return undefined;
  const cached = liveSsl.get(id);
  // A TLS request must never reuse a snapshot that turned TLS off.
  if (cached === false && connectionTlsIntent(connectionString) !== 'off') return undefined; // pragma: allowlist secret
  return cached;
}

function rememberSsl(connectionString: string, ssl: unknown): void {
  const id = connectionIdentity(connectionString);
  if (!id || liveSsl.has(id)) return;
  liveSsl.set(id, ssl);
}

function connectionTlsIntent(connectionString: string): 'off' | 'verify' | 'default' {
  let parsed: ParsedUrl;
  try {
    parsed = parseConnectionString(connectionString);
  } catch {
    return 'default';
  }
  const files = tlsFilePaths(connectionString);
  const mode = typeof parsed.sslmode === 'string' ? parsed.sslmode : '';
  const tlsParamReplacesFlag = mode !== '' || Boolean(files && (files.sslcert || files.sslkey || files.sslrootcert));
  if (parsed.ssl === false || (!tlsParamReplacesFlag && sslFlagDisablesTls(parsed))) return 'off'; // pragma: allowlist secret
  const sslOn = parsed.ssl === true || parsed.ssl === 'true' || parsed.ssl === '1'; // pragma: allowlist secret
  const tlsObjectVerifies = Boolean(parsed.ssl)
    && typeof parsed.ssl === 'object'
    && parsed.ssl.rejectUnauthorized !== false; // pragma: allowlist secret
  const askedToVerify = mode === 'verify-full'
    || mode === 'require'
    || mode === 'verify-ca'
    || mode === 'prefer'
    || (sslOn && mode !== 'no-verify')
    || tlsObjectVerifies;
  return askedToVerify ? 'verify' : 'default';
}

export function assertBundledCaForProduction(env: NodeJS.ProcessEnv = process.env): void {
  if (!isProductionApp(env)) return;
  if (bundledPems().length > 0) return;
  // The optional schedule-lookup database can only refuse its own pool.
  const needsBundle = platformDbUrls(env).some((url) => connectionTlsIntent(url) === 'default');
  if (!needsBundle) return;
  throw new Error(POSTGRES_SSL_MISSING_BUNDLE_ERROR);
}

function parseErrorWithoutSecrets(err: unknown, connectionString: string): Error {
  const message = err instanceof Error ? err.message : '';
  if (!message || message.includes(connectionString) || message.includes('postgres://') || message.includes('postgresql://')) {
    return new Error(POSTGRES_TLS_INSPECT_ERROR);
  }
  return err instanceof Error ? err : new Error(message);
}

export function applyPostgresSsl(config: PoolConfig, options?: PostgresSslOptions): PoolConfig {
  const source: PoolConfig = { ...config };
  const connectionString = typeof source.connectionString === 'string' ? source.connectionString : '';
  delete source.connectionString;
  delete source.ssl;

  if (!connectionString) {
    return { ...source, ssl: postgresSsl(options) };
  }

  const cached = rememberedSsl(connectionString);
  if (cached !== undefined) {
    if (isProductionApp() && cached === false) { // pragma: allowlist secret
      throw new Error(POSTGRES_TLS_OFF_REFUSED);
    }
    try {
      const parsed = parseConnectionString(connectionString);
      return { ...fieldsFromParsed(parsed), ...source, ssl: cached as PoolConfig['ssl'] };
    } catch (err) {
      throw parseErrorWithoutSecrets(err, connectionString);
    }
  }

  const files = tlsFilePaths(connectionString);
  if (files && (files.sslcert || files.sslkey || files.sslrootcert)) {
    assertTlsFilesReadable(files);
  }

  let parsed: ParsedUrl;
  try {
    parsed = parseConnectionString(connectionString);
  } catch (err) {
    throw parseErrorWithoutSecrets(err, connectionString);
  }

  const fromUrl = fieldsFromParsed(parsed);
  const intent = connectionTlsIntent(connectionString);
  if (intent === 'off') {
    if (isProductionApp()) throw new Error(POSTGRES_TLS_OFF_REFUSED);
    rememberSsl(connectionString, false); // pragma: allowlist secret
    return { ...fromUrl, ...source, ssl: false }; // pragma: allowlist secret
  }

  const sslOptions = intent === 'verify' ? { ...options, requireVerification: true } : options; // pragma: allowlist secret
  let ssl = withUrlClientCredentials(postgresSsl(sslOptions), files);
  if (
    parsed.ssl
    && typeof parsed.ssl === 'object'
    && typeof parsed.ssl.checkServerIdentity === 'function'
  ) {
    ssl = { ...ssl, checkServerIdentity: parsed.ssl.checkServerIdentity };
  }
  rememberSsl(connectionString, ssl);
  return { ...fromUrl, ...source, ssl };
}

/** Development keeps TLS off unless the URL says otherwise. Every other environment verifies. */
export function poolOptions(connectionString: string, extra: PoolConfig = {}, env = process.env.APP_ENV ?? 'development'): PoolConfig {
  const base: PoolConfig = { ...extra, connectionString };
  if (env === 'development') return base;
  return applyPostgresSsl(base);
}

/**
 * Production and staging health checks report the TLS options already
 * captured for the platform pools. They do not re-read the CA files.
 * The schedule-lookup database is optional: its TLS problems are reported
 * by scheduleLookupTlsHealth and do not fail this check. Development does
 * not fail, because local Postgres has no TLS.
 */
export function healthTlsBlock(): PostgresTlsHealth | null {
  if ((process.env.APP_ENV ?? 'development') === 'development') return null;
  const urls = platformDbUrls(process.env);
  if (urls.length === 0) return null;
  for (const url of urls) {
    try {
      const cached = rememberedSsl(url);
      const ssl = cached !== undefined ? cached : applyPostgresSsl({ connectionString: url }).ssl;
      const health = postgresTlsHealth(ssl);
      if (health.status !== 'verified') return health;
    } catch (err) {
      const message = err instanceof Error ? err.message : POSTGRES_TLS_INSPECT_ERROR;
      if (message === POSTGRES_TLS_OFF_REFUSED) {
        return { status: 'off', verification: 'off', error: message };
      }
      return {
        status: 'unverified',
        verification: 'off',
        error: message.includes('postgres://') || message.includes('postgresql://')
          ? POSTGRES_TLS_INSPECT_ERROR
          : message,
      };
    }
  }
  return null;
}

/** pg's parser turned TLS off for this URL. The query key must be sslmode. */
export function urlDisablesTls(connectionString: string): boolean {
  if (!connectionString) return false; // pragma: allowlist secret
  try {
    return parseConnectionString(connectionString).ssl === false; // pragma: allowlist secret
  } catch {
    return false; // pragma: allowlist secret
  }
}

function scrubTlsError(err: unknown): string {
  const message = err instanceof Error ? err.message : POSTGRES_SCHEDULE_TLS_ERROR;
  if (!message || message.includes('postgres://') || message.includes('postgresql://')) {
    return POSTGRES_SCHEDULE_TLS_ERROR;
  }
  return message;
}

function logScheduleTls(error: string): void {
  if (loggedScheduleTls) return;
  loggedScheduleTls = true; // pragma: allowlist secret
  console.error(POSTGRES_SCHEDULE_TLS_ERROR);
  if (error !== POSTGRES_SCHEDULE_TLS_ERROR) console.error(error);
}

let latchedScheduleRefusal: string | null = null;

/** Remember a schedule-lookup setup failure until process restart. Health reads this latch. */
export function latchScheduleTlsRefusal(error: string): void {
  if (!latchedScheduleRefusal) latchedScheduleRefusal = error;
}

export function clearLatchedScheduleTlsRefusal(): void {
  latchedScheduleRefusal = null;
}

/** Production refuses a schedule URL whose TLS result is off. The pool is not opened. */
export function assertSchedulePoolMayOpen(ssl: unknown): void {
  if (isProductionApp() && ssl === false) { // pragma: allowlist secret
    throw new Error(POSTGRES_TLS_OFF_REFUSED);
  }
}

/**
 * TLS for the optional schedule-lookup database. A problem here does not
 * fail platform health. In production a TLS-off URL is reported as refused,
 * which is the same decision the schedule pool uses before it opens.
 */
export function scheduleLookupTlsHealth(): PostgresTlsHealth | null {
  if ((process.env.APP_ENV ?? 'development') === 'development') return null;
  if (latchedScheduleRefusal) {
    const error = latchedScheduleRefusal;
    const off = error === POSTGRES_TLS_OFF_REFUSED || error === POSTGRES_SCHEDULE_TLS_REFUSED;
    return { status: off ? 'off' : 'unverified', verification: 'off', error };
  }
  const url = scheduleLookupDbUrl(process.env);
  if (!url) return null;
  try {
    const cached = rememberedSsl(url);
    const ssl = cached !== undefined ? cached : applyPostgresSsl({ connectionString: url }).ssl;
    assertSchedulePoolMayOpen(ssl);
    const health = postgresTlsHealth(ssl);
    if (health.status === 'verified') return null;
    logScheduleTls(health.error ?? POSTGRES_SCHEDULE_TLS_ERROR);
    return { ...health, error: health.error ?? POSTGRES_SCHEDULE_TLS_ERROR };
  } catch (err) {
    const error = scrubTlsError(err);
    logScheduleTls(error);
    if (error === POSTGRES_SCHEDULE_TLS_REFUSED || error === POSTGRES_TLS_OFF_REFUSED) {
      return { status: 'off', verification: 'off', error };
    }
    return { status: 'unverified', verification: 'off', error };
  }
}

export function resetPostgresSslStateForTests(): void {
  sslConfigCache.clear();
  liveSsl.clear();
  loggedFallback = false; // pragma: allowlist secret
  loggedOverride = false; // pragma: allowlist secret
  loggedScheduleTls = false; // pragma: allowlist secret
  latchedScheduleRefusal = null;
}

if (isProductionApp() && bundledPems().length === 0) {
  assertBundledCaForProduction();
} else {
  postgresSsl();
}
