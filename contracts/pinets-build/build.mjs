// Server sandbox (SB) only. The browser does no whitelisting and does not use this kit.
// Output from the pinned PineTS package (AGPL-3.0; source published with this repository):
//   dist/pine-ast.mjs   ESM: export { pineToJS }  -> SB (Node) whitelist check on the native Pine AST (see whitelist.mjs)
//   dist/manifest.json  pinned version, sourcemap hash, output hash
// The SB runtime imports `pinets` directly (same pinned version); nothing else is bundled here.
// pineToJS is not exported by the npm entry, so it is bundled from the sources embedded in the package's own sourcemap.
import fs from 'node:fs'; import path from 'node:path'; import { createHash } from 'node:crypto'; import { build } from 'esbuild';

const PIN = '0.13.1';
const pkg = JSON.parse(fs.readFileSync('node_modules/pinets/package.json', 'utf8'));
if (pkg.version !== PIN) throw new Error(`pinets ${pkg.version} installed, ${PIN} pinned`);

const mapFile = 'node_modules/pinets/dist/pinets.min.es.js.map';
const map = JSON.parse(fs.readFileSync(mapFile, 'utf8'));
fs.rmSync('srcx', { recursive: true, force: true });
let n = 0;
map.sources.forEach((s, i) => {
  const c = map.sourcesContent?.[i]; if (c == null) return;
  const rel = s.replace(/^(\.\.\/)+/, ''); if (rel.includes('node_modules') || rel.includes('..')) return;
  const p = path.join('srcx', rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, c); n++;
});
if (!fs.existsSync('srcx/src/transpiler/pineToJS/pineToJS.index.ts')) throw new Error('pineToJS source missing from sourcemap');

fs.mkdirSync('dist', { recursive: true });
fs.writeFileSync('dist/.ast-entry.ts', "export { pineToJS } from '../srcx/src/transpiler/pineToJS/pineToJS.index';\n");
await build({ entryPoints: ['dist/.ast-entry.ts'], bundle: true, format: 'esm', platform: 'neutral', outfile: 'dist/pine-ast.mjs', logLevel: 'warning' });

const sha = (f) => createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const manifest = { pinets: PIN, sourcemapSha256: sha(mapFile), sourcesExtracted: n, outputs: { 'dist/pine-ast.mjs': sha('dist/pine-ast.mjs') } };
fs.writeFileSync('dist/manifest.json', JSON.stringify(manifest, null, 2) + '\n');
console.log(manifest);
