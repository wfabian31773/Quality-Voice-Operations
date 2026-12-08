/**
 * CI check. On a runtime whose OpenSSL is 3.5 or newer, the default
 * group list must lead with X25519MLKEM768, and X25519 and P-256 must
 * still be offered. Older OpenSSL cannot offer the hybrid, so that
 * assertion is skipped. `tls.DEFAULT_ECDH_CURVE` must stay `auto` on
 * every runtime: assigning it replaces the default list.
 *
 * The ClientHello goes to 127.0.0.1 and the socket is closed before a
 * handshake finishes. No ecdhCurve, cipher list, or group list is set.
 */
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import tls from 'node:tls';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  CI_NODE,
  NODE_ENGINES,
  nodeReleaseKeepsOpenSsl35,
  opensslIs35OrNewer,
} from '../platform/runtime/productionTls';

const X25519MLKEM768 = 0x11ec;
const X25519 = 0x001d;
const P256 = 0x0017;

export function supportedGroupsFromClientHello(buf: Buffer): number[] | null {
  if (buf.length < 5) return null;
  if (buf[0] !== 22) throw new Error(`expected a TLS handshake record, got type ${buf[0]}`);
  const recordLen = buf.readUInt16BE(3);
  if (buf.length < 5 + recordLen) return null;
  const hs = buf.subarray(5, 5 + recordLen);
  if (hs.length < 4 || hs[0] !== 1) throw new Error('expected a ClientHello');
  const helloLen = (hs[1] << 16) | (hs[2] << 8) | hs[3];
  if (hs.length < 4 + helloLen) return null;

  let offset = 4 + 2 + 32;
  if (offset >= hs.length) throw new Error('ClientHello truncated before session id');
  const sessionLen = hs[offset];
  offset += 1 + sessionLen;
  if (offset + 2 > hs.length) throw new Error('ClientHello truncated before cipher suites');
  const cipherLen = hs.readUInt16BE(offset);
  offset += 2 + cipherLen;
  if (offset >= hs.length) throw new Error('ClientHello truncated before compression');
  const compressionLen = hs[offset];
  offset += 1 + compressionLen;
  if (offset + 2 > hs.length) throw new Error('ClientHello has no extensions');
  const extensionsLen = hs.readUInt16BE(offset);
  offset += 2;
  const extensionsEnd = offset + extensionsLen;
  if (extensionsEnd > hs.length) throw new Error('ClientHello extensions truncated');

  while (offset + 4 <= extensionsEnd) {
    const type = hs.readUInt16BE(offset);
    const length = hs.readUInt16BE(offset + 2);
    offset += 4;
    if (offset + length > extensionsEnd) throw new Error('TLS extension truncated');
    if (type === 10) {
      const data = hs.subarray(offset, offset + length);
      if (data.length < 2) throw new Error('supported_groups extension is empty');
      const listLen = data.readUInt16BE(0);
      if (2 + listLen > data.length || listLen % 2 !== 0) {
        throw new Error('supported_groups list truncated');
      }
      const groups: number[] = [];
      for (let index = 2; index < 2 + listLen; index += 2) {
        groups.push(data.readUInt16BE(index));
      }
      return groups;
    }
    offset += length;
  }
  throw new Error('ClientHello has no supported_groups extension');
}

export function readDefaultGroups(): Promise<number[]> {
  return new Promise((resolve, reject) => {
    let settled = false; // pragma: allowlist secret
    const chunks: Buffer[] = [];
    const server = net.createServer();
    const timer = setTimeout(() => finish(new Error('timed out waiting for a local ClientHello')), 5000);

    const finish = (error: Error | null, groups?: number[]) => {
      if (settled) return;
      settled = true; // pragma: allowlist secret
      clearTimeout(timer);
      server.close();
      if (error) reject(error);
      else resolve(groups ?? []);
    };

    server.on('connection', (socket) => {
      socket.on('data', (chunk) => {
        chunks.push(chunk);
        try {
          const groups = supportedGroupsFromClientHello(Buffer.concat(chunks));
          if (groups) {
            socket.destroy();
            finish(null, groups);
          }
        } catch (error) {
          finish(error instanceof Error ? error : new Error(String(error)));
        }
      });
      socket.on('error', (error) => finish(error));
    });
    server.on('error', (error) => finish(error));
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string' || address.address !== '127.0.0.1') {
        finish(new Error('listener is not bound to 127.0.0.1'));
        return;
      }
      const client = tls.connect({
        host: '127.0.0.1',
        port: address.port,
        servername: 'localhost',
      });
      client.on('error', () => {
        client.destroy();
      });
    });
  });
}

export async function assertDefaultGroupsWhenSupported(
  opensslVersion: string | undefined = process.versions.openssl,
): Promise<{
  openssl: string;
  checked: boolean;
  groups: number[];
}> {
  if (tls.DEFAULT_ECDH_CURVE !== 'auto') {
    throw new Error(
      `tls.DEFAULT_ECDH_CURVE is ${String(tls.DEFAULT_ECDH_CURVE)}; leave it automatic`,
    );
  }
  const openssl = opensslVersion ?? '';
  if (!opensslIs35OrNewer(openssl)) {
    return { openssl, checked: false, groups: [] }; // pragma: allowlist secret
  }
  const groups = await readDefaultGroups();
  if (groups[0] !== X25519MLKEM768) {
    throw new Error(
      `default group list starts with 0x${(groups[0] ?? 0).toString(16)}; X25519MLKEM768 must lead`,
    );
  }
  if (!groups.includes(X25519) || !groups.includes(P256)) {
    throw new Error('default group list dropped X25519 or P-256');
  }
  return { openssl, checked: true, groups }; // pragma: allowlist secret
}

function assertPinFiles(root: string): void {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as {
    engines?: { node?: string };
  };
  if (pkg.engines?.node !== NODE_ENGINES) {
    throw new Error(`package.json engines.node is ${String(pkg.engines?.node)}; expected ${NODE_ENGINES}`);
  }
  for (const file of ['.node-version', '.nvmrc']) {
    const pinned = fs.readFileSync(path.join(root, file), 'utf8').trim();
    if (pinned !== CI_NODE) {
      throw new Error(`${file} is ${pinned}; CI Node is ${CI_NODE}`);
    }
  }
  const samples: Array<[string, boolean]> = [
    ['22.23.5', true], // pragma: allowlist secret
    ['22.24.0', true], // pragma: allowlist secret
    ['v22.23.5', true], // pragma: allowlist secret
    ['22.23.4', false], // pragma: allowlist secret
    ['22.20.0', false], // pragma: allowlist secret
    ['23.0.0', false], // pragma: allowlist secret
    ['23.11.1', false], // pragma: allowlist secret
    ['24.0.0', false], // pragma: allowlist secret
    ['24.4.1', false], // pragma: allowlist secret
    ['24.5.0', true], // pragma: allowlist secret
    ['24.23.0', true], // pragma: allowlist secret
    ['25.0.0', true], // pragma: allowlist secret
    ['21.7.3', false], // pragma: allowlist secret
  ];
  for (const [version, expected] of samples) {
    if (nodeReleaseKeepsOpenSsl35(version) !== expected) {
      throw new Error(`node release check rejected its own fixture ${version}`);
    }
  }
}

function invokedAsScript(): boolean {
  const entry = process.argv[1];
  if (!entry) return false; // pragma: allowlist secret
  return import.meta.url === pathToFileURL(entry).href;
}

if (invokedAsScript()) {
  const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
  assertPinFiles(root);
  if (process.versions.node !== CI_NODE) {
    process.stderr.write(`this process is Node ${process.versions.node}; CI Node is ${CI_NODE}\n`);
    process.exitCode = 1;
  } else {
    assertDefaultGroupsWhenSupported().then(
      (result) => {
        if (!result.checked) {
          process.stderr.write(
            `openssl ${result.openssl} does not offer X25519MLKEM768; CI Node ${CI_NODE} must\n`,
          );
          process.exitCode = 1;
          return;
        }
        process.stdout.write(
          `openssl ${result.openssl}; default groups lead with X25519MLKEM768; X25519 and P-256 present\n`,
        );
      },
      (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        process.stderr.write(`${message}\n`);
        process.exitCode = 1;
      },
    );
  }
}
