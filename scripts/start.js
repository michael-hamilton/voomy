// One-command launcher (`npm start`): installs dependencies and builds the web app when needed, then starts the server.
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const [maj, min] = process.versions.node.split('.').map(Number);
if (maj < 22 || (maj === 22 && min < 13)) {
  console.error(`voomy needs Node 22.13 or newer (you have ${process.versions.node}). Get it at https://nodejs.org`);
  process.exit(1);
}

const win = process.platform === 'win32';
const npm = (args, cwd = root) => {
  const r = spawnSync(win ? 'npm.cmd' : 'npm', args, { cwd, stdio: 'inherit', shell: win });
  if (r.status !== 0) process.exit(r.status || 1);
};

if (!fs.existsSync(path.join(root, 'node_modules/express'))) {
  console.log('First run: installing dependencies (one time)…');
  npm(['install', '--no-audit', '--no-fund']);
}

// Rebuild the web app only when its source changed (content hash, so file dates don't matter)
const fingerprint = () => {
  const h = crypto.createHash('sha1');
  const walk = (p) => {
    if (!fs.existsSync(p)) return;
    if (fs.statSync(p).isDirectory()) fs.readdirSync(p).sort().forEach((f) => walk(path.join(p, f)));
    else { h.update(path.relative(root, p)); h.update(fs.readFileSync(p)); }
  };
  ['web/src', 'web/public', 'web/index.html', 'web/package.json', 'web/vite.config.js'].forEach((x) => walk(path.join(root, x)));
  return h.digest('hex');
};
const stamp = path.join(root, 'web/dist/.src-hash');
const fp = fingerprint();
if (!fs.existsSync(path.join(root, 'web/dist/index.html')) || !fs.existsSync(stamp) || fs.readFileSync(stamp, 'utf8') !== fp) {
  console.log('Building the web app…');
  const web = path.join(root, 'web');
  const pkgStamp = path.join(web, 'node_modules/.pkg-hash'), pkgHash = crypto.createHash('sha1').update(fs.readFileSync(path.join(web, 'package.json'))).digest('hex');
  if (!fs.existsSync(path.join(web, 'node_modules')) || !fs.existsSync(pkgStamp) || fs.readFileSync(pkgStamp, 'utf8') !== pkgHash) { // first run, or a new dependency was added
    npm(['install', '--no-audit', '--no-fund'], web);
    fs.writeFileSync(pkgStamp, pkgHash);
  }
  npm(['run', 'build'], web);
  fs.writeFileSync(stamp, fp);
}

await import('../server/index.js'); // media folder: `npm start -- /path/to/videos`
