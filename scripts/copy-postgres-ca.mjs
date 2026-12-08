import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const BUNDLED_FILE = 'supabase-prod-ca-2021.crt';

/** Copy the Supabase root into the Render build output. The server process reads this path as well as certs/. */
export function copyPostgresCaToBuild(root = process.cwd()) {
  const src = path.join(root, 'certs', BUNDLED_FILE);
  const dest = path.join(root, 'build', 'certs', BUNDLED_FILE);
  fs.mkdirSync(path.dirname(dest), { recursive: true }); // pragma: allowlist secret
  fs.copyFileSync(src, dest);
  if (fs.statSync(dest).size < 100) {
    throw new Error('Postgres CA was not copied into the build output');
  }
  return dest;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dest = copyPostgresCaToBuild();
  console.log(`[render-build] Postgres CA copied to ${dest}`);
}
