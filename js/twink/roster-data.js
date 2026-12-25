// roster-data.js — the planner's authoritative roster read.
//
// The twink page binds a plan to a roster id, so it must read the roster the
// site actually serves: data/characters.json (v2 envelope or bare array) and
// the data/character-data.json manifest. It fetches explicitly and reports
// failure as {ok: false} — it never falls back to localStorage or to
// state.js's DEFAULT_CHARACTERS, which are demo rows, not real characters.
// Nothing here writes anywhere; binding is a local draft decision until an
// explicit Save to roster (plans-repo.js).

import { TWINK_CLASS_IDS, isSafeRosterId } from './plans-repo.js';

export const ROSTER_INDEX_PATH = 'data/characters.json';
export const MANIFEST_INDEX_PATH = 'data/character-data.json';

async function fetchRosterJson(path) {
  const res = await fetch(path, { headers: { 'Accept': 'application/json' } });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${path}`);
  return res.json();
}

function charactersFrom(doc) {
  const list = Array.isArray(doc) ? doc : (doc && doc.characters);
  return Array.isArray(list) ? list : null;
}

// Fetch the roster and manifest in parallel. One failing file degrades to
// null for that half rather than failing the whole read: a missing manifest
// still allows binding by roster row (with the identity-missing flag).
export async function fetchRosterIndex() {
  const [roster, manifest] = await Promise.allSettled([
    fetchRosterJson(ROSTER_INDEX_PATH), fetchRosterJson(MANIFEST_INDEX_PATH),
  ]);
  const characters = roster.status === 'fulfilled' ? charactersFrom(roster.value) : null;
  const manifestDoc = manifest.status === 'fulfilled'
    && manifest.value && typeof manifest.value === 'object' && !Array.isArray(manifest.value)
    ? manifest.value : null;
  if (!characters) {
    return { ok: false, error: 'roster', characters: null, manifest: manifestDoc,
      message: 'Could not read data/characters.json — character binding is unavailable.' };
  }
  return { ok: true, characters, manifest: manifestDoc,
    manifestOk: Boolean(manifestDoc && manifestDoc.characters && typeof manifestDoc.characters === 'object') };
}

// The manifest row for a roster id, own-data lookup only.
export function manifestRowFor(index, id) {
  if (!index?.manifestOk || typeof id !== 'string') return null;
  const rows = index.manifest.characters;
  if (!Object.prototype.hasOwnProperty.call(rows, id)) return null;
  const row = rows[id];
  return row && typeof row === 'object' && !Array.isArray(row) ? row : null;
}

function manifestIdentity(row) {
  if (!row || row.status !== 'ok') return null;
  const race = typeof row.race === 'string' ? row.race
    : (row.race && typeof row.race === 'object' && typeof row.race.name === 'string' ? row.race.name : '');
  const cls = typeof row.class === 'string' ? row.class
    : (row.class && typeof row.class === 'object' && typeof row.class.name === 'string' ? row.class.name : '');
  if (!race || !cls) return null;
  return { race, className: cls, level: typeof row.level === 'number' ? row.level : null, source: 'manifest' };
}

// Authoritative identity for a roster id (M5): the manifest row when it is
// `ok` and carries race/class; the roster row only as a documented fallback.
// A manifest/roster disagreement is reported, not resolved — callers warn
// and disable auto-matching rather than silently picking one side.
export function identityFor(index, id) {
  if (!isSafeRosterId(id)) return { ok: false, reason: 'unsafe-id' };
  const row = (index?.characters ?? []).find((c) => c && String(c.id) === id) ?? null;
  const manifestId = manifestIdentity(manifestRowFor(index, id));
  const rosterId = row && typeof row.race === 'string' && row.race !== ''
    && typeof row.class === 'string' && row.class !== ''
    ? { race: row.race, className: row.class, level: null, source: 'roster' } : null;
  if (manifestId && rosterId) {
    const agrees = manifestId.race.toLowerCase() === rosterId.race.toLowerCase()
      && manifestId.className.toLowerCase() === rosterId.className.toLowerCase();
    return agrees ? { ok: true, ...manifestId, rosterAgrees: true }
      : { ok: false, reason: 'identity-conflict', manifest: manifestId, roster: rosterId };
  }
  if (manifestId) return { ok: true, ...manifestId, rosterAgrees: row ? null : false };
  if (rosterId) return { ok: true, ...rosterId, rosterAgrees: true };
  return { ok: false, reason: 'identity-missing', hasRosterRow: Boolean(row), hasManifestRow: Boolean(manifestRowFor(index, id)) };
}

// Hash routes for the planner page (Phase 4 T4.3). The planner had no
// hash routes before the migration, so these are defined here from
// scratch; the build-id slugs they carry are the class files' own ids,
// unchanged:
//
//   #char=<roster-id>                       bind a roster character
//   #build=<classId>/<buildId>              open a build (needs a race/
//                                           faction in the route or in
//                                           the current draft to render)
//   #char=<id>&build=<classId>/<buildId>    bind and open that build
//   &race=<raceId> &faction=<faction> &tab=<plan-tab>
//
// Parsing is structural only: race/faction/tab values are validated
// against the loaded planner data by the page, not here. Malformed
// values are reported in `problems` instead of throwing, and a bad
// parameter never discards a good one — the page applies what parsed
// and warns about the rest.
const BUILD_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

export function parseTwinkHash(hash) {
  const result = { ok: true, problems: [], charId: null, build: null, race: null, faction: null, tab: null };
  if (typeof hash !== 'string' || hash.trim() === '' || hash.trim() === '#') return result;
  if (!hash.startsWith('#')) {
    result.problems.push('hash must start with #');
    result.ok = false;
    return result;
  }
  const params = new Map();
  for (const pair of hash.slice(1).split('&')) {
    if (pair === '') continue;
    const eq = pair.indexOf('=');
    if (eq < 0) { result.problems.push(`malformed parameter ${JSON.stringify(pair)}`); continue; }
    params.set(pair.slice(0, eq), pair.slice(eq + 1));
  }
  const decode = (value) => {
    try { return decodeURIComponent(value); } catch { return null; }
  };
  if (params.has('char')) {
    const decoded = decode(params.get('char'));
    if (decoded !== null && isSafeRosterId(decoded)) result.charId = decoded;
    else result.problems.push('malformed char id');
  }
  if (params.has('build')) {
    const decoded = decode(params.get('build'));
    const parts = decoded === null ? [] : decoded.split('/');
    if (parts.length === 2 && TWINK_CLASS_IDS.includes(parts[0]) && BUILD_SLUG_RE.test(parts[1])) {
      result.build = { classId: parts[0], buildId: parts[1] };
    } else {
      result.problems.push('malformed build (expected <classId>/<buildId>)');
    }
  }
  for (const key of ['race', 'faction', 'tab']) {
    if (!params.has(key)) continue;
    const decoded = decode(params.get(key));
    if (decoded && decoded.trim() !== '') result[key] = decoded.trim();
    else result.problems.push(`malformed ${key}`);
  }
  result.ok = result.problems.length === 0;
  return result;
}

// Serialise a route back to a hash string ('' for an empty route), the
// inverse of parseTwinkHash for the values the page itself writes.
export function twinkHashFor(route = {}) {
  const parts = [];
  if (typeof route.charId === 'string' && isSafeRosterId(route.charId)) parts.push(`char=${encodeURIComponent(route.charId)}`);
  if (route.build && TWINK_CLASS_IDS.includes(route.build.classId) && BUILD_SLUG_RE.test(route.build.buildId)) {
    parts.push(`build=${route.build.classId}/${route.build.buildId}`);
  }
  for (const key of ['race', 'faction', 'tab']) {
    if (typeof route[key] === 'string' && route[key].trim() !== '') parts.push(`${key}=${encodeURIComponent(route[key].trim())}`);
  }
  return parts.length ? `#${parts.join('&')}` : '';
}

// Back-compat narrow accessor: the #char= binding only, malformed
// hashes return null instead of throwing.
export function charIdFromHash(hash) {
  return parseTwinkHash(hash).charId;
}

export function rosterLabel(index, id) {
  const row = (index?.characters ?? []).find((c) => c && String(c.id) === id) ?? null;
  if (!row) return id;
  const identity = identityFor(index, id);
  const parts = [row.name, row.player].filter((v) => typeof v === 'string' && v !== '');
  if (identity.ok && identity.className) parts.push(`${identity.className} · ${identity.race}`);
  if (identity.ok && typeof identity.level === 'number') parts.push(`Lv ${identity.level}`);
  if (!identity.ok && identity.reason === 'identity-conflict') parts.push('⚠ identity conflict');
  if (!identity.ok && identity.reason === 'identity-missing') parts.push('⚠ identity unresolved');
  return parts.join(' — ') || id;
}
