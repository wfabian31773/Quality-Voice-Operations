/**
 * Side-effect import for process entrypoints. Evaluated before later
 * imports, so a production process refuses to boot before it opens a
 * socket. Call `assertProductionTls` again after imports, in case a
 * loaded module replaced the default curve.
 */
import tls from 'node:tls';
import { productionTlsBlockReason } from './productionTls';

export function assertProductionTls(): void {
  const reason = productionTlsBlockReason({
    appEnv: process.env.APP_ENV,
    nodeEnv: process.env.NODE_ENV,
    vitest: process.env.VITEST,
    openssl: process.versions.openssl,
    ecdhCurve: tls.DEFAULT_ECDH_CURVE,
  });
  if (reason) throw new Error(reason);
}

assertProductionTls();
