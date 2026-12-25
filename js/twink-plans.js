// twink-plans.js — read-only plan index for the roster index page.
//
// Fetches data/twink-plans.json over the same origin and hands back the
// validated registry. It is deliberately read-only: no localStorage writes
// (a committed registry in storage would outlive the commit that changed
// it, the same reason data.js never persists sidecars), no GitHub API
// calls, and no draft creation. Phase 4 renders roster-card tags and the
// modal section from loadTwinkPlans(); Phase 2 only establishes the loader
// and its persistence boundary.

import { parseRegistryText, PLANS_PATH, isDeletedPlan, ownPlanRecord } from './twink/plans-repo.js';

export const TWINK_PLANS_PATH = PLANS_PATH;

let cached = null;
let cacheLoad = null;

// Drop the memo (harness/test hook; the app itself reloads the page).
export function resetTwinkPlansCache() {
  cached = null;
  cacheLoad = null;
}

export async function loadTwinkPlans(opts = {}) {
  if (!opts.force && cached) return cached;
  if (!opts.force && cacheLoad) return cacheLoad;
  const load = (async () => {
    try {
      const res = await fetch(TWINK_PLANS_PATH, { headers: { 'Accept': 'application/json' } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const parsed = parseRegistryText(await res.text());
      if (!parsed.ok) throw new Error(`invalid registry: ${parsed.errors.slice(0, 2).join('; ')}`);
      return { ok: true, registry: parsed.registry };
    } catch (err) {
      // A missing or broken registry degrades to "no plans", never to a
      // broken roster page — the same degrade the sidecars use.
      return { ok: false, error: 'load', message: `Could not read ${TWINK_PLANS_PATH}: ${err.message}`, registry: null };
    }
  })();
  cacheLoad = load;
  const result = await load;
  cacheLoad = null;
  if (result.ok) cached = result;
  return result;
}

// Non-deleted plans as { rosterId, record } pairs. Empty when the loader
// has not succeeded (or not run): callers render no tag, not an error.
export function twinkPlanEntries(loaded) {
  if (!loaded?.ok || !loaded.registry) return [];
  return Object.entries(loaded.registry.plans)
    .map(([rosterId, record]) => ({ rosterId, record }))
    .filter(({ record }) => !isDeletedPlan(record));
}

export function twinkPlanFor(loaded, id) {
  if (!loaded?.ok || !loaded.registry) return null;
  const record = ownPlanRecord(loaded.registry, id);
  return record && !isDeletedPlan(record) ? record : null;
}
