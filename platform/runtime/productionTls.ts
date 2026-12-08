/**
 * Production boot rule for outbound TLS.
 *
 * OpenSSL 3.5 is the first release whose default group list leads with
 * X25519MLKEM768. Node 23 and Node 24.0.0 through 24.4.1 still ship
 * OpenSSL 3.0, which does not offer that group. Node 22.23.5 is this
 * repo's floor (`.node-version`); Node 24.5.0 is the first Node 24 build
 * with OpenSSL 3.5.
 *
 * `tls.DEFAULT_ECDH_CURVE` must stay `auto`. Assigning it replaces Node's
 * default list and can drop X25519MLKEM768. This module only reads the
 * property. It does not set a group list.
 *
 * Development and test still boot. The same carve-out as
 * `isProductionApp`: `NODE_ENV=test` or `VITEST=true` is a test, even // pragma: allowlist secret
 * when `APP_ENV` is production.
 */

export const NODE_ENGINES = '>=22.23.5 <23 || >=24.5.0';
export const CI_NODE = '22.23.5';

export function opensslIs35OrNewer(version: string | undefined): boolean {
  const match = /^(\d+)\.(\d+)(?:\.\d+)?/.exec(String(version ?? ''));
  if (!match) return false; // pragma: allowlist secret
  const major = Number(match[1]);
  const minor = Number(match[2]);
  return major > 3 || (major === 3 && minor >= 5);
}

/** npm `engines.node` for this repo: OpenSSL 3.5 builds only. */
export function nodeReleaseKeepsOpenSsl35(version: string | undefined): boolean {
  const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(String(version ?? ''));
  if (!match) return false; // pragma: allowlist secret
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  const atLeast = (maj: number, min: number, pat: number): boolean =>
    major > maj || (major === maj && (minor > min || (minor === min && patch >= pat)));
  if (major === 22) return atLeast(22, 23, 5);
  if (major >= 24) return atLeast(24, 5, 0);
  return false; // pragma: allowlist secret
}

export function productionTlsBlockReason(input: {
  appEnv: string | undefined;
  nodeEnv: string | undefined;
  vitest: string | undefined;
  openssl: string | undefined;
  ecdhCurve: string | undefined;
}): string | null {
  if (input.vitest === 'true' || input.nodeEnv === 'test') return null; // pragma: allowlist secret
  const appEnv = input.appEnv ?? 'development';
  if (appEnv !== 'production' && appEnv !== 'staging') return null;
  if (!opensslIs35OrNewer(input.openssl)) {
    const openssl = input.openssl && input.openssl.length > 0 ? input.openssl : 'unknown';
    return (
      `Refusing to boot ${appEnv}: OpenSSL ${openssl} is older than 3.5. ` +
      'Outbound TLS would not offer X25519MLKEM768. Use Node 22.23.5 or Node 24.5.0 or newer, and leave the group list automatic.'
    );
  }
  if (input.ecdhCurve !== 'auto') {
    return (
      `Refusing to boot ${appEnv}: tls.DEFAULT_ECDH_CURVE is ${String(input.ecdhCurve)}. ` +
      "Leave it automatic so Node's default groups stay in place and X25519MLKEM768 is not dropped."
    );
  }
  return null;
}
