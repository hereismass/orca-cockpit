// `pnpm plugin:copy`: copies the built plugin (dist/plugin, from `pnpm build`) to
// ~/Library/Application Support/cockpit/plugin/, the folder Orca installs it from. It replaces
// that folder and touches nothing else. Orca keeps its own copy: `orca plugin update
// local.cockpit` makes it take the new one.
import { cpSync, existsSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const from = fileURLToPath(new URL('../dist/plugin', import.meta.url));
const to = join(homedir(), 'Library', 'Application Support', 'cockpit', 'plugin');
if (!existsSync(join(from, 'orca-plugin.json'))) {
  console.error(`no built plugin in ${from}: run pnpm build first`);
  process.exit(1);
}
rmSync(to, { recursive: true, force: true });
cpSync(from, to, { recursive: true });
console.log(`copied ${from} to ${to}`);
