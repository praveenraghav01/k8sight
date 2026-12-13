import React, { useEffect, useMemo, useRef, useState } from 'react';
import axios from 'axios';
import Icon from './Icons';
import { SOURCES, buildIndex, rank, parseQuery } from '../lib/clusterSearch';
import { viewIcon } from '../lib/views';

// Global search (⌘/ or Ctrl+/): find any resource in the cluster by name and
// open it. The index is built from the list endpoints the views use (cached
// on the server) and reused for 30s, so typing never waits on the network.

const STALE_MS = 30_000;
const iconFor = (type) => viewIcon(type === 'node' ? 'nodes' : type === 'namespace' ? 'namespaces' : type);

// Module-level so reopening the search (or another tab) reuses the index.
let cache = { ctx: null, at: 0, index: [], failed: 0 };

function Highlight({ text, q }) {
  if (!q) return text;
  const i = text.toLowerCase().indexOf(q);
  if (i < 0) return text;
  return <>{text.slice(0, i)}<mark className="gs-mark">{text.slice(i, i + q.length)}</mark>{text.slice(i + q.length)}</>;
}

export default function GlobalSearch({ open, onClose, contextKey, onOpen, allowBeside = true }) {
  const [query, setQuery] = useState('');
  const [sel, setSel] = useState(0);
  const [index, setIndex] = useState(cache.ctx === contextKey ? cache.index : []);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(0);
  const inputRef = useRef(null);
  const listRef = useRef(null);

  // (Re)build the index when opened, if it's missing, stale or for another cluster.
  useEffect(() => {
    if (!open) return undefined;
    setQuery(''); setSel(0);
    setTimeout(() => inputRef.current?.focus(), 0);
    const fresh = cache.ctx === contextKey && Date.now() - cache.at < STALE_MS;
    if (fresh) { setIndex(cache.index); setFailed(cache.failed); return undefined; }
    let live = true;
    if (cache.ctx === contextKey) setIndex(cache.index); else setIndex([]);
    setLoading(true);
    const paths = [...new Set(SOURCES.map((s) => s.path))];
    Promise.allSettled(paths.map((p) => axios.get(p))).then((results) => {
      if (!live) return;
      const responses = {};
      let bad = 0;
      results.forEach((r, i) => { if (r.status === 'fulfilled') responses[paths[i]] = r.value.data; else bad += 1; });
      const built = buildIndex(responses);
      cache = { ctx: contextKey, at: Date.now(), index: built, failed: bad };
      setIndex(built); setFailed(bad); setLoading(false);
    });
    return () => { live = false; };
  }, [open, contextKey]);

  const results = useMemo(() => rank(index, query), [index, query]);
  const q = parseQuery(query).q;
  useEffect(() => { setSel(0); }, [query]);
  useEffect(() => { listRef.current?.querySelector('.cmdk-item.sel')?.scrollIntoView({ block: 'nearest' }); }, [sel]);

  if (!open) return null;

  const go = (entry, mode) => { if (!entry) return; onClose(); onOpen(entry, mode); };
  const onKeyDown = (e) => {
    if (e.key === 'Escape') { e.preventDefault(); onClose(); }
    else if (e.key === 'ArrowDown') { e.preventDefault(); setSel((s) => Math.min(results.length - 1, s + 1)); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setSel((s) => Math.max(0, s - 1)); }
    else if (e.key === 'Enter') { e.preventDefault(); go(results[sel], allowBeside && (e.metaKey || e.ctrlKey) ? 'beside' : 'here'); }
  };

  return (
    <div className="cmdk-overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="cmdk-panel gs-panel" role="dialog" aria-label="Search the cluster">
        <div className="cmdk-input-row">
          <Icon name="search" size={16} />
          <input
            ref={inputRef}
            className="cmdk-input"
            placeholder="Search pods, deployments, services, nodes, namespaces, Helm releases…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={onKeyDown}
            role="combobox"
            aria-expanded={results.length > 0}
            aria-controls="gs-results"
            aria-activedescendant={results[sel] ? `gs-r-${sel}` : undefined}
          />
          {loading && <span className="gs-status">Indexing…</span>}
          <kbd className="cmdk-kbd">esc</kbd>
        </div>
        <div className="cmdk-list" ref={listRef} id="gs-results" role="listbox">
          {!query.trim() && (
            <div className="gs-hint">
              <p>Type part of a name. Narrow it with a kind or a namespace:</p>
              <p><code>po web</code> <code>deploy api</code> <code>svc:</code> <code>ns kube</code> <code>node</code> <code>helm</code> <code>kube-system/core</code></p>
              {index.length > 0 && <p className="gs-dim">{index.length.toLocaleString()} resources indexed{failed ? ` · ${failed} kinds couldn't be read` : ''}</p>}
            </div>
          )}
          {query.trim() && !results.length && (
            <div className="cmdk-empty">{loading ? 'Indexing the cluster…' : `No resources match “${query.trim()}”`}</div>
          )}
          {results.map((e, i) => (
            <div
              key={`${e.type}|${e.namespace}|${e.name}`}
              id={`gs-r-${i}`}
              role="option"
              aria-selected={i === sel}
              className={`cmdk-item gs-item${i === sel ? ' sel' : ''}`}
              onMouseEnter={() => setSel(i)}
              onMouseDown={(ev) => { ev.preventDefault(); go(e, allowBeside && (ev.metaKey || ev.ctrlKey) ? 'beside' : 'here'); }}
            >
              <Icon name={iconFor(e.type)} size={15} />
              <span className="cmdk-label gs-name"><Highlight text={e.name} q={q} /></span>
              {e.namespace && <span className="gs-ns">{e.namespace}</span>}
              <span className="gs-kind">{e.kind}</span>
            </div>
          ))}
        </div>
        <div className="cmdk-foot">
          <span><kbd className="cmdk-kbd">↑</kbd><kbd className="cmdk-kbd">↓</kbd> navigate</span>
          <span><kbd className="cmdk-kbd">↵</kbd> open</span>
          {allowBeside && <span><kbd className="cmdk-kbd">⌘↵</kbd> open beside</span>}
        </div>
      </div>
    </div>
  );
}
