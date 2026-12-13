#!/usr/bin/env node
// client-node 2.0.0 passes NaN to SOCKS when undici omits a default URL port.
// Patch the installed dependency before packaging; keep this idempotent.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const file = path.join(path.dirname(require.resolve('@kubernetes/client-node')), 'config.js');
const source = fs.readFileSync(file, 'utf8');
const before = 'destination: { host: hostname, port: parseInt(port, 10) },';
const after = "destination: { host: hostname, port: port ? parseInt(port, 10) : (protocol === 'https:' ? 443 : 80) },";
if (source.includes(before)) {
  fs.writeFileSync(file, source.replace(before, after));
  console.log('[fix-kubernetes-socks] restored default HTTP/HTTPS destination ports');
} else if (!source.includes(after)) {
  throw new Error('Kubernetes SOCKS connector changed; review whether the default-port workaround is still needed.');
}
