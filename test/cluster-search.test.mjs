// Tests for global search (client/src/lib/clusterSearch.js): building the
// index from the list endpoints and ranking matches.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildIndex, rank, parseQuery } from '../client/src/lib/clusterSearch.js';

const index = buildIndex({
  '/api/resources/all/pods': { pods: [
    { name: 'web-7c5d8f9b6d-4xkzq', namespace: 'shop', status: 'Running' },
    { name: 'checkout-api-0', namespace: 'shop', status: 'Running' },
    { name: 'coredns-589f44dc88-ssbj8', namespace: 'kube-system', status: 'Running' },
  ] },
  '/api/resources/all/deployments': { deployments: [
    { name: 'web', namespace: 'shop' },
    { name: 'checkout', namespace: 'shop' },
  ] },
  '/api/resources/all/services': { services: [{ name: 'web', namespace: 'shop' }] },
  '/api/nodes': { nodes: [{ name: 'worker-web-1', status: 'Ready', roles: 'worker' }] },
  '/api/namespaces': { namespaces: ['shop', 'kube-system', 'web-preview'] },
  '/api/helm/releases': { releases: [{ name: 'web', namespace: 'shop', chart: 'nginx-15.0.0', status: 'deployed' }] },
  '/api/storage': { persistentVolumes: [{ name: 'pv-web-data' }], storageClasses: [{ name: 'standard' }] },
});

const show = (hits) => hits.map((h) => `${h.type}:${h.namespace ? h.namespace + '/' : ''}${h.name}`);

test('builds one entry per resource across every kind, namespaces included', () => {
  assert.equal(index.length, 3 + 2 + 1 + 1 + 3 + 1 + 1 + 1);
  assert.ok(index.some((e) => e.type === 'namespace' && e.name === 'web-preview'));
  assert.equal(index.find((e) => e.type === 'helm').detail, 'nginx-15.0.0');
});

test('exact names come first, then prefixes, then word starts, then anywhere', () => {
  const hits = show(rank(index, 'web'));
  // exact "web" (deployment, service, helm) before the prefix matches
  assert.deepEqual(hits.slice(0, 3), ['deployment:shop/web', 'service:shop/web', 'helm:shop/web']);
  assert.ok(hits.indexOf('pod:shop/web-7c5d8f9b6d-4xkzq') < hits.indexOf('node:worker-web-1'), 'prefix before word start');
  assert.ok(hits.includes('persistentVolume:pv-web-data'));
  // Equal scores order by kind: the common kinds first, PersistentVolume last.
  assert.deepEqual(show(rank(index, 'eb')).slice(-1), ['persistentVolume:pv-web-data']);
});

test('matching is case-insensitive and finds text anywhere in the name', () => {
  assert.deepEqual(show(rank(index, 'DNS')), ['pod:kube-system/coredns-589f44dc88-ssbj8']);
});

test('a kind prefix narrows the results: "po web", "deploy:", "ns kube"', () => {
  assert.deepEqual(show(rank(index, 'po web')), ['pod:shop/web-7c5d8f9b6d-4xkzq']);
  assert.deepEqual(show(rank(index, 'deploy:')).sort(), ['deployment:shop/checkout', 'deployment:shop/web']);
  assert.deepEqual(show(rank(index, 'ns kube')), ['namespace:kube-system']);
});

test('namespace/name narrows by namespace', () => {
  assert.deepEqual(show(rank(index, 'kube-system/core')), ['pod:kube-system/coredns-589f44dc88-ssbj8']);
  assert.deepEqual(show(rank(index, 'shop/checkout')), ['deployment:shop/checkout', 'pod:shop/checkout-api-0']);
});

test('an empty query returns nothing; a non-alias word is a plain search', () => {
  assert.deepEqual(rank(index, '   '), []);
  assert.deepEqual(parseQuery('standard'), { q: 'standard', type: null, ns: null });
  assert.deepEqual(show(rank(index, 'standard')), ['storageClass:standard']);
});

test('missing or failed sources are skipped', () => {
  const partial = buildIndex({ '/api/nodes': { nodes: [{ name: 'n1' }] }, '/api/namespaces': null });
  assert.deepEqual(partial.map((e) => e.name), ['n1']);
});

test('results are capped', () => {
  const many = buildIndex({ '/api/resources/all/pods': { pods: Array.from({ length: 200 }, (_, i) => ({ name: `pod-${i}`, namespace: 'a' })) } });
  assert.equal(rank(many, 'pod', 25).length, 25);
});
