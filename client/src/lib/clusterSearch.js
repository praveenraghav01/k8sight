// Global search: find any resource in the cluster by name, from anywhere.
//
// The index is built in the browser from the same list endpoints the views
// use (cached on the server), so it works the same for real and demo
// clusters. `rank` is pure so it can be unit-tested.

// Where each kind comes from. `type` is the page/resource type a result opens.
export const SOURCES = [
  { path: '/api/resources/all/pods', key: 'pods', type: 'pod', kind: 'Pod' },
  { path: '/api/resources/all/deployments', key: 'deployments', type: 'deployment', kind: 'Deployment' },
  { path: '/api/resources/all/statefulSets', key: 'statefulSets', type: 'statefulSet', kind: 'StatefulSet' },
  { path: '/api/resources/all/daemonSets', key: 'daemonSets', type: 'daemonSet', kind: 'DaemonSet' },
  { path: '/api/resources/all/replicaSets', key: 'replicaSets', type: 'replicaSet', kind: 'ReplicaSet' },
  { path: '/api/resources/all/replicationControllers', key: 'replicationControllers', type: 'replicationController', kind: 'ReplicationController' },
  { path: '/api/resources/all/jobs', key: 'jobs', type: 'job', kind: 'Job' },
  { path: '/api/resources/all/cronJobs', key: 'cronJobs', type: 'cronJob', kind: 'CronJob' },
  { path: '/api/resources/all/services', key: 'services', type: 'service', kind: 'Service' },
  { path: '/api/resources/all/ingresses', key: 'ingresses', type: 'ingress', kind: 'Ingress' },
  { path: '/api/resources/all/networkPolicies', key: 'networkPolicies', type: 'networkPolicy', kind: 'NetworkPolicy' },
  { path: '/api/resources/all/configMaps', key: 'configMaps', type: 'configMap', kind: 'ConfigMap' },
  { path: '/api/resources/all/secrets', key: 'secrets', type: 'secret', kind: 'Secret' },
  { path: '/api/resources/all/serviceAccounts', key: 'serviceAccounts', type: 'serviceAccount', kind: 'ServiceAccount' },
  { path: '/api/resources/all/persistentVolumeClaims', key: 'persistentVolumeClaims', type: 'persistentVolumeClaim', kind: 'PersistentVolumeClaim' },
  { path: '/api/storage', key: 'persistentVolumes', type: 'persistentVolume', kind: 'PersistentVolume' },
  { path: '/api/storage', key: 'storageClasses', type: 'storageClass', kind: 'StorageClass' },
  { path: '/api/nodes', key: 'nodes', type: 'node', kind: 'Node' },
  { path: '/api/namespaces', key: 'namespaces', type: 'namespace', kind: 'Namespace' },
  { path: '/api/helm/releases', key: 'releases', type: 'helm', kind: 'Helm release' },
];

// Kinds listed first when scores tie: the ones people look for most.
const KIND_ORDER = ['pod', 'deployment', 'service', 'node', 'namespace', 'helm', 'statefulSet', 'daemonSet', 'job', 'cronJob', 'ingress', 'configMap', 'secret'];
const kindRank = (type) => { const i = KIND_ORDER.indexOf(type); return i < 0 ? KIND_ORDER.length : i; };

// Turn the raw responses ({ path: body }) into flat index entries.
export function buildIndex(responses) {
  const out = [];
  for (const src of SOURCES) {
    const body = responses[src.path];
    const items = body && Array.isArray(body[src.key]) ? body[src.key] : [];
    for (const it of items) {
      if (typeof it === 'string') { out.push({ type: src.type, kind: src.kind, name: it, namespace: '' }); continue; }
      if (!it?.name) continue;
      out.push({
        type: src.type,
        kind: src.kind,
        name: it.name,
        namespace: it.namespace || '',
        status: typeof it.status === 'string' ? it.status : (it.status?.phase || ''),
        detail: it.chart || it.roles || '',
      });
    }
  }
  return out;
}

// Kind filters people can type first: "po web", "deploy api", "svc:", "ns kube".
const ALIASES = {
  po: 'pod', pod: 'pod', pods: 'pod',
  deploy: 'deployment', deployment: 'deployment', deployments: 'deployment',
  sts: 'statefulSet', statefulset: 'statefulSet', ds: 'daemonSet', daemonset: 'daemonSet',
  rs: 'replicaSet', job: 'job', jobs: 'job', cj: 'cronJob', cronjob: 'cronJob',
  svc: 'service', service: 'service', services: 'service', ing: 'ingress', ingress: 'ingress', netpol: 'networkPolicy',
  cm: 'configMap', configmap: 'configMap', secret: 'secret', secrets: 'secret', sa: 'serviceAccount',
  pvc: 'persistentVolumeClaim', pv: 'persistentVolume', sc: 'storageClass',
  no: 'node', node: 'node', nodes: 'node', ns: 'namespace', namespace: 'namespace', helm: 'helm', release: 'helm',
};

export function parseQuery(raw) {
  let q = String(raw || '').trim().toLowerCase();
  let type = null;
  const m = q.match(/^([a-z]+)(?::\s*|\s+)(.*)$/);
  if (m && ALIASES[m[1]]) { type = ALIASES[m[1]]; q = m[2].trim(); }
  else if (/^[a-z]+:$/.test(q) && ALIASES[q.slice(0, -1)]) { type = ALIASES[q.slice(0, -1)]; q = ''; }
  // "namespace/name" narrows by namespace too.
  let ns = null;
  const slash = q.indexOf('/');
  if (slash > 0) { ns = q.slice(0, slash); q = q.slice(slash + 1); }
  return { q, type, ns };
}

// Lower is better: exact name, then prefix, then a word start (after - . _),
// then anywhere in the name. Null when it doesn't match.
function score(name, q) {
  if (!q) return 4;
  const n = name.toLowerCase();
  if (n === q) return 0;
  if (n.startsWith(q)) return 1;
  const i = n.indexOf(q);
  if (i < 0) return null;
  return /[-._/]/.test(n[i - 1]) ? 2 : 3;
}

export function rank(index, raw, limit = 60) {
  const { q, type, ns } = parseQuery(raw);
  if (!q && !type && !ns) return [];
  const hits = [];
  for (const e of index) {
    if (type && e.type !== type) continue;
    if (ns && !(e.namespace || '').toLowerCase().startsWith(ns)) continue;
    const s = score(e.name, q);
    if (s == null) continue;
    hits.push({ e, s });
  }
  hits.sort((a, b) => a.s - b.s || kindRank(a.e.type) - kindRank(b.e.type) || a.e.name.length - b.e.name.length || a.e.name.localeCompare(b.e.name));
  return hits.slice(0, limit).map((h) => h.e);
}
