// twink-plans.js — read-only plan index for the roster index page.
//
// Fetches data/twink-plans.json over the same origin and hands back the
// validated registry. It is deliberately read-only: no localStorage writes
// (a committed registry in storage would outlive the commit that changed
// it, the same reason data.js never persists sidecars), no GitHub API
// calls, and no draft creation. Phase 4 renders roster-card tags, the
// modal section, and the search provider from loadTwinkPlans() and the
// pure helpers below.
//
// The build display name comes from the record's own `title` (the planner
// saves the build name) with the build-id slug as fallback, so no planner
// data fetch is needed on the index: only this one registry file is read.

import { parseRegistryText, PLANS_PATH, isDeletedPlan, isSafeRosterId, ownPlanRecord } from './twink/plans-repo.js';
import { escapeHtml } from './util.js';

export const TWINK_PLANS_PATH = PLANS_PATH;

// Mirrors js/data.js SIDECAR_FRESH_HOURS (pinned against it in
// verify_twink.mjs, the same discipline as js/twink/match.js). Importing
// data.js here would pull state.js into this module's graph for one
// constant, so the value is duplicated and gated instead.
export const TWINK_PLAN_FRESH_HOURS = 36;

let cached = null;
let cacheLoad = null;
let loadedPlans = null;

// The last loadTwinkPlans() result, or null before the first load. The
// render path reads this so a repaint never has to await the fetch.
export function getLoadedTwinkPlans() {
  return loadedPlans;
}

// Drop the memo (harness/test hook; the app itself reloads the page).
export function resetTwinkPlansCache() {
  cached = null;
  cacheLoad = null;
  loadedPlans = null;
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
  loadedPlans = result;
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

// ---------- display helpers (Phase 4) ----------

// Relative deep link to the planner for one roster id, or '' when the id
// is not safe to put in a URL — a link built from an unsafe id is worse
// than no link, because it would open the planner for the wrong target.
export function twinkPlanHref(id) {
  const text = String(id == null ? '' : id);
  return isSafeRosterId(text) ? `twink.html#char=${encodeURIComponent(text)}` : '';
}

// The build's display name: the saved title when present (the planner
// stores the build name; older titles in "Race — Class — Build" form take
// their last segment), else the build-id slug itself, which is honest
// and searchable rather than invented.
export function twinkBuildLabel(record) {
  if (!record || typeof record !== 'object') return '';
  const title = typeof record.title === 'string' ? record.title.trim() : '';
  if (title) {
    const last = title.split(' — ').map((part) => part.trim()).filter(Boolean).pop();
    return last || title;
  }
  return typeof record.buildId === 'string' && record.buildId !== '' ? record.buildId : '';
}

// The stored manual percentage, guarded: a malformed snapshot renders 0%
// rather than a NaN or a value outside 0–100.
export function twinkManualPct(record) {
  const mp = record && typeof record === 'object' ? record.manualProgress : null;
  return mp && Number.isInteger(mp.pct) && mp.pct >= 0 && mp.pct <= 100 ? mp.pct : 0;
}

export function twinkManualProgress(record) {
  const mp = record && typeof record === 'object' ? record.manualProgress : null;
  return mp && Number.isInteger(mp.done) && Number.isInteger(mp.total) && mp.done >= 0 && mp.total >= 0 && mp.done <= mp.total
    ? { done: mp.done, total: mp.total, pct: twinkManualPct(record) }
    : { done: 0, total: 0, pct: twinkManualPct(record) };
}

// `🎯 <build> · manual <n>%` — the card tag's text. '' when there is no
// build to name, so callers render nothing instead of a placeholder.
export function twinkPlanTagText(record) {
  const label = twinkBuildLabel(record);
  return label ? `🎯 ${label} · manual ${twinkManualPct(record)}%` : '';
}

function slugifyPlanValue(value) {
  return String(value ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

function sidecarNamedName(sidecar, key) {
  const block = sidecar && typeof sidecar === 'object' ? sidecar[key] : null;
  return block && typeof block === 'object' && typeof block.name === 'string' ? block.name.trim() : '';
}

// Warnings computable without any planner data fetch (T4.5): level
// bracket, synced-data staleness, and identity disagreement between the
// roster row, Battle.net, and the plan's own snapshot. Evidence, not
// gates — a warned plan still renders its tag and its manual progress.
export function twinkPlanWarnings(record, opts = {}) {
  if (!record || typeof record !== 'object') return [];
  const warnings = [];
  const roster = opts.character ?? opts.rosterRow ?? null;
  const sidecar = opts.sidecar ?? null;
  const level = sidecar && Number.isInteger(sidecar.level) ? sidecar.level : null;
  if (level !== null && level > 19) {
    warnings.push({ code: 'level-above-19', message: `Level ${level} — this is a level-19 reference plan, not a live progression state.` });
  }
  if (sidecar && typeof sidecar.fetchedAt === 'string') {
    const ageMs = (typeof opts.now === 'number' ? opts.now : Date.now()) - Date.parse(sidecar.fetchedAt);
    if (Number.isFinite(ageMs) && ageMs > TWINK_PLAN_FRESH_HOURS * 3600 * 1000) {
      warnings.push({ code: 'stale', message: `Battle.net data is stale (fetched ${sidecar.fetchedAt}).` });
    }
  }
  const rosterRace = typeof roster?.race === 'string' ? roster.race.trim() : '';
  const rosterClass = typeof roster?.class === 'string' ? roster.class.trim() : '';
  const bnetRace = sidecarNamedName(sidecar, 'race');
  const bnetClass = sidecarNamedName(sidecar, 'class');
  if (rosterRace && rosterClass && bnetRace && bnetClass
      && (slugifyPlanValue(rosterRace) !== slugifyPlanValue(bnetRace)
        || rosterClass.toLowerCase() !== bnetClass.toLowerCase())) {
    warnings.push({ code: 'identity-mismatch', message: 'Roster race/class disagrees with Battle.net — auto-matching is disabled until resolved.' });
  } else if (!rosterRace && !rosterClass && !bnetRace && !bnetClass) {
    warnings.push({ code: 'identity-unresolved', message: 'Roster identity is unresolved — auto-matching is unavailable.' });
  }
  if (bnetRace && typeof record.race === 'string' && record.race !== ''
      && slugifyPlanValue(bnetRace) !== slugifyPlanValue(record.race)) {
    warnings.push({ code: 'plan-identity-mismatch', message: 'The saved plan’s race does not match Battle.net.' });
  }
  return warnings;
}

// The card tag: a relative deep link into the planner. The anchor's click
// is stopped by roster.js (it owns the card), so the modal does not open
// behind the navigation. Classes are ones the committed Tailwind build
// already ships, so no regeneration is needed for this markup.
export function twinkPlanTagHtml(loaded, id, opts = {}) {
  const record = twinkPlanFor(loaded, id);
  if (!record) return '';
  const href = twinkPlanHref(id);
  if (href === '') return '';
  const text = twinkPlanTagText(record);
  if (text === '') return '';
  const warnings = twinkPlanWarnings(record, opts);
  const display = warnings.length ? `${text} ⚠` : text;
  const title = warnings.length
    ? warnings.map((w) => w.message).join(' ')
    : `Twink plan: ${twinkBuildLabel(record)} — open in the planner`;
  // Inline max-width/ellipsis (T6.2): a long build name must truncate
  // on a ~360px card instead of wrapping into the micro-action row.
  // Inline, not a new Tailwind arbitrary class, so no tailwind.css
  // regeneration is needed for this markup.
  return `<a href="${escapeHtml(href)}" data-twink-plan="${escapeHtml(String(id))}" title="${escapeHtml(title)}" style="max-width:220px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" class="text-[10px] font-bold px-1 py-0.5 rounded border text-amber-300 border-amber-500/40 bg-amber-500/20 hover:brightness-125">${escapeHtml(display)}</a>`;
}

// Searchable text for one plan record: build name, build-id slug, class
// and race ids, and faction — everything a query like "frost utility"
// should be able to hit without loading planner data. state.js stays the
// sole query owner; this only contributes haystack text.
export function twinkPlanSearchTermsForRecord(record) {
  if (!record || typeof record !== 'object' || isDeletedPlan(record)) return [];
  return [twinkBuildLabel(record), record.buildId, record.classId, record.race, record.faction, record.title]
    .filter((v) => typeof v === 'string' && v.trim() !== '');
}

export function twinkPlanSearchTerms(loaded, id) {
  return twinkPlanSearchTermsForRecord(twinkPlanFor(loaded, id));
}
