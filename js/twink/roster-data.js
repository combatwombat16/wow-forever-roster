// roster-data.js — the planner's authoritative roster read.
//
// The twink page binds a plan to a roster id, so it must read the roster the
// site actually serves: data/characters.json (v2 envelope or bare array) and
// the data/character-data.json manifest. It fetches explicitly and reports
// failure as {ok: false} — it never falls back to localStorage or to
// state.js's DEFAULT_CHARACTERS, which are demo rows, not real characters.
// Nothing here writes anywhere; binding is a local draft decision until an
// explicit Save to roster (plans-repo.js).

import { isSafeRosterId } from './plans-repo.js';

export const ROSTER_INDEX_PATH = 'data/characters.json';
export const MANIFEST_INDEX_PATH = 'data/character-data.json';

async function fetchJson(path) {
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
    fetchJson(ROSTER_INDEX_PATH), fetchJson(MANIFEST_INDEX_PATH),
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

// Minimal hash route for the planner page: `#char=<roster-id>` deep-links
// a binding. Full hash routing (plans, builds) is Phase 4 T4.3; this is
// deliberately narrow — one parameter, validated through the same safe-id
// rule as the registry, malformed hashes return null instead of throwing.
export function charIdFromHash(hash) {
  if (typeof hash !== 'string') return null;
  const m = /^#char=([^&]*)$/.exec(hash.trim());
  if (!m) return null;
  let decoded;
  try { decoded = decodeURIComponent(m[1]); } catch { return null; }
  return isSafeRosterId(decoded) ? decoded : null;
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
