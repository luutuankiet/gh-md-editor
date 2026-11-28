// Up / Down recall in a search box, like VS Code's search history. Most recent
// last, deduped, bounded, kept in localStorage so it outlives a reload.
export function makeHistory(key: string, max = 50) {
  const k = `ghmd.searchHistory.${key}`;
  const load = (): string[] => {
    try {
      const v = JSON.parse(localStorage.getItem(k) ?? '[]');
      return Array.isArray(v) ? v.filter((x) => typeof x === 'string') : [];
    } catch {
      return [];
    }
  };
  let items = load();
  // Position while stepping; items.length means "past the newest" (the draft).
  let idx = items.length;
  let draft = '';
  return {
    push(v: string) {
      v = v.trim();
      if (!v) return;
      items = load().filter((x) => x !== v);
      items.push(v);
      if (items.length > max) items = items.slice(items.length - max);
      try { localStorage.setItem(k, JSON.stringify(items)); } catch { /* private mode */ }
      idx = items.length;
    },
    // Older entry, or null when there is none.
    prev(cur: string): string | null {
      if (idx === items.length) draft = cur;
      if (idx <= 0) return null;
      idx--;
      return items[idx];
    },
    // Newer entry; stepping past the newest gives back what was being typed.
    next(): string | null {
      if (idx >= items.length) return null;
      idx++;
      return idx === items.length ? draft : items[idx];
    },
    reset() { idx = items.length; },
  };
}
