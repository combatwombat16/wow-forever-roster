// character-data.js — planner-side access to per-character detail files.
//
// js/data.js owns detail loading for the roster index, but it imports
// state.js, whose module top level touches localStorage — importing it
// from the planner would couple the twink page to the index's seed state
// (and break the pure-logic harness). This module reuses the roster's
// discipline instead of its module:
//
//   * the same secure detail path: `data/character-data/<id>.json` built
//     only from roster-id-safe values (isSafeRosterId, plans-repo.js);
//   * the same memoization: one in-flight/loaded promise per roster id,
//     keyed on the exact path, dropped when a cache-bust refresh asks;
//   * the same cache discipline: Accept: application/json, and a
//     cache-busting query only on explicit refresh — never on first load.
//
// Failures degrade to { detailLoaded: false } with the manifest row still
// available: evidence matching then reports unavailable instead of
// inventing evidence from a stale or absent sidecar.

import { isSafeRosterId } from './plans-repo.js';

export function characterDetailPath(id) {
  if (!isSafeRosterId(id)) return null;
  return `data/character-data/${id}.json`;
}

const detailCache = new Map(); // path -> Promise<{ detail, detailLoaded, path }>

export function resetCharacterDetailCache() {
  detailCache.clear();
}

async function fetchDetail(path, cacheBust) {
  const url = cacheBust ? `${path}?t=${Date.now()}` : path;
  const res = await fetch(url, { headers: { 'Accept': 'application/json' } });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${path}`);
  return { detail: await res.json(), detailLoaded: true, path };
}

export function loadCharacterDetail(id, { cacheBust = false, manifestRow = null } = {}) {
  const path = characterDetailPath(id);
  if (!path) return Promise.resolve({ detail: null, detailLoaded: false, path: null, manifestRow });
  if (cacheBust) detailCache.delete(path);
  let pending = detailCache.get(path);
  if (!pending) {
    pending = fetchDetail(path, cacheBust).catch(() => ({ detail: null, detailLoaded: false, path }));
    detailCache.set(path, pending);
  }
  return pending.then((result) => ({ ...result, manifestRow }));
}
