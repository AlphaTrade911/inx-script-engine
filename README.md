# inx-script-engine

AGPL-3.0 corresponding source for the **INX script engine** used by the INXORAI portal and apps
(AI insight chart scripts written in Pine Script v5/v6, executed with PineTS).

The INX script engine runs user Pine scripts in two places:

- **Portal (browser / Android WebView):** an opaque-origin sandbox iframe plus a Blob Worker that runs
  PineTS, a host script that draws results on the chart, and a CodeMirror 6 editor page.
- **Server sandbox (SB):** a Node 24 socket service that compiles and trial-runs scripts with PineTS in a
  locked-down child process, after a whitelist check on the PineTS parser AST.

Both sides link [PineTS](https://github.com/LuxAlgo/PineTS) (AGPL-3.0-only). Per the AGPL, this repository
publishes our code that is combined with PineTS. No other INXORAI code is part of this release.

## Contents

| Directory | Origin | Version |
|---|---|---|
| `portal/tool/pine/` | portal repository, `tool/pine/` | branch `INXORAI`, commit `2a69f2a9d032c604fff01471f81a05d9721132c2` (last change to this directory: `ce4a4673`) |
| `portal/web/pine/editor.html` | portal repository, `web/pine/editor.html` (hand-written page that loads the built `editor.js`) | same commit (last change to this file: `3ed4f3ac`) |
| `aiinsight/sandbox/` | aiinsight repository, `sandbox/` | branch `INXORAI`, commit `00c36bdf8dd4a51b461ac9e3fd5e607678402831` (last change to this directory: `30306b1`) |
| `contracts/pinets-build/` | shared contract kit: PineTS AST build for the SB whitelist | snapshot 2026-12-08 (identical to `aiinsight/sandbox/pinets-build/`) |
| `docs/pine-bridge.md` | message protocol between chart, sandbox iframe, Worker, editor and app (Chinese) | frozen 2026-12-08 |

Files in `portal/` and `aiinsight/` are exported from the commits above. For publication, comments and package
descriptions were reworded to drop internal project references (decision numbers, team labels, internal paths) and
two test names were renamed; no code was changed. Line endings are LF.

### What is in each part

`portal/tool/pine/`
- `protocol.js`: zod schema of the bridge messages (`pine.ready` / `pine.run` / `pine.cancel` / `pine.result`).
- `worker.js`: Worker that runs PineTS on the bars passed in and maps the PineTS context to `pine.result`.
- `lockdown.js`: removes network and storage APIs from the Worker global scope before PineTS loads.
- `extract.js`: maps PineTS plots / shapes / strategy trades to the result format.
- `sandbox.js`, `sandbox.template.html`: sandbox page (CSP by hash, SRI) that hosts the Worker.
- `host.js`: chart-side host (`window.InxPine`): owns the sandbox iframe, validates results, draws them.
- `editor.js`, `pine_language.js`: CodeMirror 6 editor page and Pine highlighting.
- `build.mjs`: esbuild build of the files above; `test/`: protocol, extraction and browser isolation tests.

`aiinsight/sandbox/`
- `server.mjs`: socket server (`pine.run`, `pine.compile`, `pine.ping`), one job at a time.
- `child.mjs`: runner executed in a `node --permission` child with an empty environment and resource caps.
- `policy.mjs`: limits and runner policy; `schema.mjs`: the bridge schema plus SB-only requests.
- `Dockerfile`: image build (Node 24 + pinned PineTS); `test/escape.test.mjs`: sandbox escape tests.
- `pinets-build/`: vendored copy of `contracts/pinets-build/`.

`contracts/pinets-build/`
- `build.mjs`: rebuilds PineTS's own parser (`pineToJS`) from the sources embedded in the PineTS package sourcemap.
- `whitelist.mjs`: rejects `request.*`, `ticker.*`, `alert`, `alertcondition`, `log.*` and `import` on that AST.

## PineTS (upstream, not modified)

We do **not** modify PineTS and this repository does not contain a copy of it. All builds install the
pinned, integrity-checked package from npm:

- npm: [`pinets@0.13.1`](https://www.npmjs.com/package/pinets/v/0.13.1)
  (`https://registry.npmjs.org/pinets/-/pinets-0.13.1.tgz`,
  integrity `sha512-iBIWiuapykqPHHg0EFByRFpuwHX17etDoFN8HNsG7Idqd5fwjawkl7Fxb3Y2dAJSiXniluJHrD+NFLrAdDj2Ow==`)
- upstream source: <https://github.com/LuxAlgo/PineTS>, tag `v0.13.1` (commit `100357e4297209e4693a75b3f56005ce6a73b259`)
- licence: AGPL-3.0-only

The same version is pinned in all three `package-lock.json` files; both build scripts refuse any other version.

### PineTS parser bundle (`pine-ast.mjs`)

The npm entry of PineTS does not export its parser `pineToJS`, which the SB whitelist needs. `contracts/pinets-build/build.mjs`
therefore:

1. reads `node_modules/pinets/dist/pinets.min.es.js.map` from the installed `pinets@0.13.1`;
2. writes every entry of the sourcemap's `sourcesContent` (excluding `node_modules`) back to `srcx/` as the original
   PineTS TypeScript sources;
3. bundles `srcx/src/transpiler/pineToJS/pineToJS.index.ts` with esbuild into `dist/pine-ast.mjs` (ESM, `export { pineToJS }`);
4. writes `dist/manifest.json` with the PineTS version, the sourcemap SHA-256, the number of sources extracted and the output SHA-256.

The PineTS sources are used as they are; nothing is patched. The result is unmodified PineTS code, repackaged.
Expected output hash (checked by the Dockerfile):
`sha256(dist/pine-ast.mjs) = bb14bb45d5b8719696d7965d5256648fd4f7b97a21c6217ca70650e8a0dcc422`.

Reproduce:

```sh
cd contracts/pinets-build          # or aiinsight/sandbox/pinets-build (identical)
npm ci --ignore-scripts            # pinets 0.13.1, zod 4.6.7, esbuild 0.28.2 from package-lock.json
npm run build                      # node build.mjs -> dist/pine-ast.mjs, dist/manifest.json
sha256sum dist/pine-ast.mjs        # bb14bb45...c422
npm run check                      # ma_cross.pine passes, bad.pine is rejected (exit code 1 expected)
```

The extracted files in `srcx/src/` can be compared against `src/` in `LuxAlgo/PineTS` at tag `v0.13.1`.

## Building

Requirements: Node.js 24, npm. Builds fetch packages from the public npm registry only.

### Portal (browser files)

```sh
cd portal/tool/pine
npm ci --ignore-scripts
node build.mjs                     # writes to portal/web/pine/; or: node build.mjs --modules <dir containing node_modules>
npm test                           # protocol + extraction tests; isolation test needs Chrome or Edge (CHROME=<path>)
```

Output in `portal/web/pine/` (next to the hand-written `editor.html`): `sandbox.html` (CSP and SRI hashes filled in), `worker-src.js` (Worker source with the
PineTS browser build), `sandbox.js`, `pine_host.js`, `editor.js`, and `licenses/` (licence texts of the bundled packages).
The portal serves these as static files under `/pine/`. `worker-src.js` and `sandbox.js` must be served with
`Access-Control-Allow-Origin: *` (see `docs/pine-bridge.md` § 5).

### Server sandbox (Docker image)

The Dockerfile expects a `files.sha256` manifest of the build context (our release tooling generates it; it is not
part of the source). To build from this repository:

```sh
cd aiinsight/sandbox
find . -type f ! -name files.sha256 ! -path './node_modules/*' -print0 | sort -z | xargs -0 sha256sum > files.sha256
docker build -t inx-pine-sandbox .
docker run --rm --network none --read-only --tmpfs /tmp -v pine-sock:/run/pine inx-pine-sandbox
```

The image build runs `npm ci` (pinets 0.13.1, zod 4.6.7), builds `pinets-build/dist/pine-ast.mjs`, verifies its hash
and runs the whitelist fixtures. The service listens on the Unix socket `PINE_SOCKET` (default `/run/pine/pine.sock`).
Escape tests: `node --test /opt/pine/test/escape.test.mjs` inside the built image.

## Licence

Copyright 2026 INXORAI.

- Our code in this repository: **AGPL-3.0-only**, see [`LICENSE`](LICENSE).
- PineTS is copyright its original authors (LuxAlgo/PineTS) and is licensed by them under AGPL-3.0-only.
- Third-party components and their licences: see [`NOTICE`](NOTICE).
