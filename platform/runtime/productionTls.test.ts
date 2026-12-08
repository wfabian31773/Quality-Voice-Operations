import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import tls from 'node:tls';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  CI_NODE,
  NODE_ENGINES,
  nodeReleaseKeepsOpenSsl35,
  opensslIs35OrNewer,
  productionTlsBlockReason,
} from './productionTls';
import { assertDefaultGroupsWhenSupported, supportedGroupsFromClientHello } from '../../scripts/check-tls-default-groups';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

const base = {
  appEnv: 'production' as string | undefined,
  nodeEnv: 'production' as string | undefined,
  vitest: undefined as string | undefined,
  openssl: '3.5.9' as string | undefined,
  ecdhCurve: 'auto' as string | undefined,
};

describe('production TLS boot guard', () => {
  it('treats OpenSSL 3.5 and newer as new enough', () => {
    expect(opensslIs35OrNewer('3.0.16+quic')).toBe(false); // pragma: allowlist secret
    expect(opensslIs35OrNewer('3.4.2')).toBe(false); // pragma: allowlist secret
    expect(opensslIs35OrNewer('3.5.0')).toBe(true); // pragma: allowlist secret
    expect(opensslIs35OrNewer('3.5.9')).toBe(true); // pragma: allowlist secret
    expect(opensslIs35OrNewer('4.0.4')).toBe(true); // pragma: allowlist secret
    expect(opensslIs35OrNewer('')).toBe(false); // pragma: allowlist secret
    expect(opensslIs35OrNewer(undefined)).toBe(false); // pragma: allowlist secret
    expect(opensslIs35OrNewer(process.versions.openssl)).toBe(true); // pragma: allowlist secret
  });

  it('matches the engines range that excludes OpenSSL 3.0 Node', () => {
    expect(nodeReleaseKeepsOpenSsl35('22.23.5')).toBe(true); // pragma: allowlist secret
    expect(nodeReleaseKeepsOpenSsl35('v22.23.5')).toBe(true); // pragma: allowlist secret
    expect(nodeReleaseKeepsOpenSsl35('22.24.0')).toBe(true); // pragma: allowlist secret
    expect(nodeReleaseKeepsOpenSsl35('24.5.0')).toBe(true); // pragma: allowlist secret
    expect(nodeReleaseKeepsOpenSsl35('24.23.0')).toBe(true); // pragma: allowlist secret
    expect(nodeReleaseKeepsOpenSsl35('25.0.0')).toBe(true); // pragma: allowlist secret
    expect(nodeReleaseKeepsOpenSsl35('22.23.4')).toBe(false); // pragma: allowlist secret
    expect(nodeReleaseKeepsOpenSsl35('22.20.0')).toBe(false); // pragma: allowlist secret
    expect(nodeReleaseKeepsOpenSsl35('23.0.0')).toBe(false); // pragma: allowlist secret
    expect(nodeReleaseKeepsOpenSsl35('23.11.1')).toBe(false); // pragma: allowlist secret
    expect(nodeReleaseKeepsOpenSsl35('24.0.0')).toBe(false); // pragma: allowlist secret
    expect(nodeReleaseKeepsOpenSsl35('24.4.1')).toBe(false); // pragma: allowlist secret
    expect(nodeReleaseKeepsOpenSsl35('21.7.3')).toBe(false); // pragma: allowlist secret
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as {
      engines: { node: string };
    };
    expect(pkg.engines.node).toBe(NODE_ENGINES);
    expect(fs.readFileSync(path.join(ROOT, '.node-version'), 'utf8').trim()).toBe(CI_NODE);
    expect(fs.readFileSync(path.join(ROOT, '.nvmrc'), 'utf8').trim()).toBe(CI_NODE);
  });

  it('refuses production and staging when OpenSSL is old or the curve is not automatic', () => {
    expect(productionTlsBlockReason(base)).toBeNull();
    expect(productionTlsBlockReason({ ...base, appEnv: 'staging' })).toBeNull();
    expect(productionTlsBlockReason({ ...base, openssl: '3.0.16+quic' })).toMatch(/older than 3\.5/);
    expect(productionTlsBlockReason({ ...base, openssl: '3.4.2', appEnv: 'staging' })).toMatch(/X25519MLKEM768/);
    expect(productionTlsBlockReason({ ...base, openssl: '' })).toMatch(/unknown/);
    expect(productionTlsBlockReason({ ...base, ecdhCurve: 'prime256v1' })).toMatch(/Leave it automatic/);
    expect(productionTlsBlockReason({ ...base, ecdhCurve: undefined })).toMatch(/DEFAULT_ECDH_CURVE/);
  });

  it('lets development and test boot on an old OpenSSL or a custom curve', () => {
    expect(productionTlsBlockReason({ ...base, appEnv: 'development', openssl: '3.0.2', ecdhCurve: 'X25519' })).toBeNull();
    expect(productionTlsBlockReason({ ...base, appEnv: undefined, openssl: '1.1.1', ecdhCurve: undefined })).toBeNull();
    expect(productionTlsBlockReason({ ...base, appEnv: 'test', openssl: '3.0.2' })).toBeNull();
    expect(productionTlsBlockReason({ ...base, nodeEnv: 'test', openssl: '3.0.2', ecdhCurve: 'P-256' })).toBeNull();
    expect(productionTlsBlockReason({ ...base, vitest: 'true', openssl: '3.0.2', ecdhCurve: 'P-256' })).toBeNull(); // pragma: allowlist secret
  });

  it('does not assign a group list', () => {
    const before = tls.DEFAULT_ECDH_CURVE;
    expect(before).toBe('auto');
    expect(productionTlsBlockReason({
      ...base,
      appEnv: undefined,
      nodeEnv: process.env.NODE_ENV,
      vitest: process.env.VITEST,
      openssl: process.versions.openssl,
      ecdhCurve: tls.DEFAULT_ECDH_CURVE,
    })).toBeNull();
    expect(tls.DEFAULT_ECDH_CURVE).toBe(before);
    const sources = [
      'platform/runtime/productionTls.ts',
      'platform/runtime/productionTlsGuard.ts',
      'scripts/check-tls-default-groups.ts',
    ];
    for (const file of sources) {
      const text = fs.readFileSync(path.join(ROOT, file), 'utf8');
      expect(text, file).not.toMatch(/DEFAULT_ECDH_CURVE\s*=[^=]/);
      expect(text, file).not.toMatch(/ecdhCurve\s*:\s*['"`]/);
    }
  });

  it('wires the guard as the first import of every production entrypoint', () => {
    const entries = [
      'server/admin-api/start.ts',
      'server/voice-gateway/start.ts',
      'server/worker/start.ts',
      'server/jobs/run.ts',
      'scripts/run-migrations.ts',
    ];
    for (const file of entries) {
      const text = fs.readFileSync(path.join(ROOT, file), 'utf8');
      const firstImport = text.split('\n').find((line) => line.startsWith('import '));
      expect(firstImport, file).toContain('productionTlsGuard');
      expect(text, file).toContain('assertProductionTls()');
    }
  });

  it('reads the hybrid and the classical groups from a ClientHello', () => {
    const groups = supportedGroupsFromClientHello(clientHello([0x11ec, 0x001d, 0x0017]));
    expect(groups).toEqual([0x11ec, 0x001d, 0x0017]);
  });

  it('does not require the hybrid group from an OpenSSL older than 3.5', async () => {
    const result = await assertDefaultGroupsWhenSupported('3.0.16+quic');
    expect(result.checked).toBe(false); // pragma: allowlist secret
    expect(result.groups).toEqual([]);
  });

  it('leads with X25519MLKEM768 on this runtime and still offers X25519 and P-256', async () => {
    const result = await assertDefaultGroupsWhenSupported();
    expect(result.checked).toBe(true); // pragma: allowlist secret
    expect(result.groups[0]).toBe(0x11ec);
    expect(result.groups).toContain(0x001d);
    expect(result.groups).toContain(0x0017);
    expect(tls.DEFAULT_ECDH_CURVE).toBe('auto');
  });

  it('boots development and refuses a production process whose curve is not automatic', async () => {
    const dev = await bootProbe({ APP_ENV: 'development', PROBE_ECDH_CURVE: 'prime256v1' });
    expect(dev.code, dev.output).toBe(0);

    const unset = await bootProbe({});
    expect(unset.code, unset.output).toBe(0);

    const testEnv = await bootProbe({ APP_ENV: 'production', NODE_ENV: 'test', PROBE_ECDH_CURVE: 'prime256v1' });
    expect(testEnv.code, testEnv.output).toBe(0);

    const prodOk = await bootProbe({ APP_ENV: 'production', NODE_ENV: 'production' });
    expect(prodOk.code, prodOk.output).toBe(0);

    const prodCurve = await bootProbe({ APP_ENV: 'production', NODE_ENV: 'production', PROBE_ECDH_CURVE: 'prime256v1' });
    expect(prodCurve.code).not.toBe(0);
    expect(prodCurve.output).toMatch(/Leave it automatic/);
  });
});

function clientHello(groupIds: number[]): Buffer {
  const groupBody = Buffer.alloc(2 + groupIds.length * 2);
  groupBody.writeUInt16BE(groupIds.length * 2, 0);
  groupIds.forEach((id, index) => groupBody.writeUInt16BE(id, 2 + index * 2));
  const extension = Buffer.alloc(4 + groupBody.length);
  extension.writeUInt16BE(0x000a, 0);
  extension.writeUInt16BE(groupBody.length, 2);
  groupBody.copy(extension, 4);
  const extensions = Buffer.alloc(2 + extension.length);
  extensions.writeUInt16BE(extension.length, 0);
  extension.copy(extensions, 2);
  const hello = Buffer.concat([
    Buffer.from([0x01, 0x00, 0x00, 0x00]),
    Buffer.from([0x03, 0x03]),
    Buffer.alloc(32),
    Buffer.from([0x00]),
    Buffer.from([0x00, 0x02, 0x13, 0x01]),
    Buffer.from([0x01, 0x00]),
    extensions,
  ]);
  const bodyLen = hello.length - 4;
  hello[1] = (bodyLen >> 16) & 0xff;
  hello[2] = (bodyLen >> 8) & 0xff;
  hello[3] = bodyLen & 0xff;
  const record = Buffer.alloc(5 + hello.length);
  record[0] = 0x16;
  record[1] = 0x03;
  record[2] = 0x01;
  record.writeUInt16BE(hello.length, 3);
  hello.copy(record, 5);
  return record;
}

function bootProbe(env: NodeJS.ProcessEnv): Promise<{ code: number | null; output: string }> {
  const source = [
    "import tls from 'node:tls';",
    'if (process.env.PROBE_ECDH_CURVE) {',
    '  tls.DEFAULT_ECDH_CURVE = process.env.PROBE_ECDH_CURVE;',
    '}',
    "await import('./platform/runtime/productionTlsGuard.ts');",
  ].join('\n');
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', source], {
      cwd: ROOT,
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        ...env,
      },
    });
    const chunks: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => chunks.push(chunk));
    child.on('error', reject);
    child.on('close', (code) => {
      resolve({ code, output: Buffer.concat(chunks).toString('utf8') });
    });
  });
}
