// Builds the INX script static files in web/pine/ from these sources (this directory is
// the corresponding source of what the portal ships next to PineTS, AGPL-3.0).
//
//   npm ci                     (package.json / package-lock.json here; pinets 0.13.1, zod 4.6.7)
//   node build.mjs [--modules <dir with node_modules>]
//
// Output (committed, served as static files):
//   web/pine/sandbox.html    from sandbox.template.html with the script hashes filled in
//   web/pine/worker-src.js   self.__PINE_WORKER__ = "<IIFE source of worker.js + PineTS browser build>"
//   web/pine/sandbox.js      sandbox page glue (IIFE)
//   web/pine/pine_host.js    tv_chart host (IIFE, defines window.InxPine)
//   web/pine/editor.js       CodeMirror 6 editor page (IIFE)
//   web/pine/licenses/*      license texts of the bundled packages
// SPDX-License-Identifier: AGPL-3.0-only
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { createHash } from 'node:crypto'

const here = dirname(fileURLToPath(import.meta.url))
const out = resolve(here, '..', '..', 'web', 'pine')
const flag = process.argv.indexOf('--modules')
const modules = flag > 0 ? resolve(process.argv[flag + 1]) : join(here, 'node_modules')
const { build } = createRequire(join(modules, 'noop.js'))('esbuild')

const common = {
  bundle: true, format: 'iife', platform: 'browser', target: ['es2020'], minify: true, legalComments: 'eof',
  nodePaths: [modules], conditions: ['browser'], mainFields: ['browser', 'module', 'main'], logLevel: 'warning',
  absWorkingDir: here,
}

const pinets = JSON.parse(readFileSync(join(modules, 'pinets', 'package.json'), 'utf8')).version
if (pinets !== '0.13.1') throw new Error('PineTS must be 0.13.1 (same as the server sandbox), found ' + pinets)

const worker = await build({ ...common, entryPoints: [join(here, 'worker.js')], write: false })
const header = '/* INX script Worker source. Built by tool/pine/build.mjs; PineTS ' + pinets + ' (AGPL-3.0, https://github.com/LuxAlgo/PineTS). */\n'
writeFileSync(join(out, 'worker-src.js'), header + 'self.__PINE_WORKER__ = ' + JSON.stringify(worker.outputFiles[0].text) + ';\n')

for (const [entry, file] of [['sandbox.js', 'sandbox.js'], ['host.js', 'pine_host.js'], ['editor.js', 'editor.js']]) {
  await build({ ...common, entryPoints: [join(here, entry)], outfile: join(out, file),
    banner: { js: '/* INX script ' + file + '. Built by tool/pine/build.mjs from tool/pine/' + entry + ' (AGPL-3.0). */' } })
}

// sandbox.html: CSP script-src by hash + SRI integrity on both script tags (no 'self').
const sri = (file) => 'sha256-' + createHash('sha256').update(readFileSync(join(out, file))).digest('base64')
writeFileSync(join(out, 'sandbox.html'), readFileSync(join(here, 'sandbox.template.html'), 'utf8')
  .replaceAll('{{WORKER_HASH}}', sri('worker-src.js')).replaceAll('{{SANDBOX_HASH}}', sri('sandbox.js')))

mkdirSync(join(out, 'licenses'), { recursive: true })
copyFileSync(join(modules, 'pinets', 'LICENSE'), join(out, 'licenses', 'PineTS-AGPL-3.0.txt'))
copyFileSync(join(modules, 'zod', 'LICENSE'), join(out, 'licenses', 'zod-MIT.txt'))
copyFileSync(join(modules, '@codemirror', 'view', 'LICENSE'), join(out, 'licenses', 'CodeMirror-MIT.txt'))
copyFileSync(join(modules, 'acorn', 'LICENSE'), join(out, 'licenses', 'acorn-MIT.txt'))
copyFileSync(join(modules, 'astring', 'LICENSE'), join(out, 'licenses', 'astring-MIT.txt'))
console.log('built web/pine with PineTS', pinets)
