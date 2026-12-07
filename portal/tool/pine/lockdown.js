// Imported first by worker.js. The sandbox CSP (connect-src 'none') already blocks every
// request; this drops the network APIs from the Worker realm as a second fence, so a script
// that somehow reached them gets "not a function" instead of a CSP report.
// SPDX-License-Identifier: AGPL-3.0-only
const NETWORK = ['fetch', 'XMLHttpRequest', 'WebSocket', 'EventSource', 'WebTransport', 'importScripts', 'Request', 'Response', 'Headers', 'BroadcastChannel', 'indexedDB', 'caches']
for (const name of NETWORK) {
  try { Object.defineProperty(self, name, { value: undefined, configurable: false, writable: false }) } catch (e) {
    try { delete self[name] } catch (e2) { /* not configurable here */ }
  }
}
export const lockedDown = NETWORK.filter((name) => { try { return self[name] === undefined } catch (e) { return true } })
