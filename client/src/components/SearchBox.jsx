import React from 'react';
import Icon from './Icons';

// The one search field every list uses: same look, an × to clear, Esc to
// clear, and `data-view-search` so "/" can focus the search of the view
// you're working in.
export default function SearchBox({ value, onChange, placeholder = 'Search…', width }) {
  return (
    <div className="search-box">
      <input
        type="text"
        className="search-input"
        data-view-search
        placeholder={placeholder}
        aria-label={placeholder.replace(/…|\.\.\.$/, '')}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Escape' && value) { e.stopPropagation(); onChange(''); } }}
        style={width ? { width } : undefined}
      />
      <span className="search-icon"><Icon name="search" size={15} /></span>
      {value && (
        <button type="button" className="search-clear" aria-label="Clear search" onClick={() => onChange('')}>
          <Icon name="close" size={12} strokeWidth={2.2} />
        </button>
      )}
    </div>
  );
}

// Case-insensitive "does any field contain the query" for list filters.
export function matchesQuery(query, ...fields) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return true;
  return fields.some((f) => f != null && String(f).toLowerCase().includes(q));
}

// The row a filtered table shows when nothing matches the search.
export function NoMatchRow({ query, cols }) {
  return (
    <tr className="no-match-row">
      <td colSpan={cols}>Nothing matches “{String(query).trim()}”</td>
    </tr>
  );
}
