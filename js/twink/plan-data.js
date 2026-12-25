// plan-data.js — lazy planner-data loading for the roster modal.
//
// The twink page loads every class file eagerly (its own boot); the
// roster modal needs at most one. This module fetches the shared files
// (core, consumables, match-maps, item-identity) once and a class file
// lazily per classId, memoising successes only — a failed fetch evicts
// itself so a later open retries, the same discipline js/data.js and
// js/twink/character-data.js apply to detail files. No planner data is
// fetched until a modal actually shows a plan that needs evidence.
//
// DOM-free. The roster index does not import this module; detail.js does.

import { TWINK_CLASS_IDS } from './plans-repo.js';

async function fetchTwinkJson(path) {
  const res = await fetch(path, { headers: { 'Accept': 'application/json' } });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${path}`);
  return res.json();
}

const shared = { data: null, load: null };
const classCache = new Map();
const classLoads = new Map();

// { core, consumables, matchMaps, itemIdentity } — itemIdentity degrades
// to null (gear matching falls back to name), the other three are
// required and a failure rejects so the caller shows "unavailable".
export async function loadTwinkPlanData() {
  if (shared.data) return shared.data;
  if (shared.load) return shared.load;
  shared.load = (async () => {
    const [core, consumables, matchMaps] = await Promise.all([
      fetchTwinkJson('data/twink/core.json'),
      fetchTwinkJson('data/twink/consumables.json'),
      fetchTwinkJson('data/twink/match-maps.json'),
    ]);
    let itemIdentity = null;
    try { itemIdentity = await fetchTwinkJson('data/twink/item-identity.json'); } catch { itemIdentity = null; }
    return { core, consumables, matchMaps, itemIdentity };
  })().catch((err) => {
    shared.load = null;
    throw err;
  });
  shared.data = await shared.load;
  return shared.data;
}

// One class file, or null for an unknown class id / a failed fetch.
// A failure is never memoised: the next modal open retries.
export async function loadTwinkClassFile(classId) {
  if (!TWINK_CLASS_IDS.includes(classId)) return null;
  if (classCache.has(classId)) return classCache.get(classId);
  if (classLoads.has(classId)) return classLoads.get(classId);
  const load = fetchTwinkJson(`data/twink/classes/${classId}.json`)
    .catch(() => null)
    .then((doc) => {
      classLoads.delete(classId);
      if (doc && typeof doc === 'object' && !Array.isArray(doc)) classCache.set(classId, doc);
      return doc;
    });
  classLoads.set(classId, load);
  return load;
}

export function resetTwinkPlanDataCache() {
  shared.data = null;
  shared.load = null;
  classCache.clear();
  classLoads.clear();
}
