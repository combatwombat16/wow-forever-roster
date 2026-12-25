// plans-repo.js — the single shared plan registry: data/twink-plans.json.
//
// One compact envelope, keyed by roster id, holding only user-authored state
// (migration M4): identity snapshot, selections, MANUAL checks, notes,
// planner-data version, manualProgress snapshot, and timestamps. Auto evidence
// is derived at render time and is never stored here.
//
// Writes are read-modify-write over the branch content through the shared
// page-neutral client (github-client.js): a fresh GET/SHA immediately before
// the PUT, a semantic baseline-drift refusal when the caller holds a snapshot,
// 409 mapped to "pull first", UTF-8-safe base64, and plan commits that never
// carry [skip ci] (a normal push to main is what deploys them). The generic
// writer below only ever touches paths on an allow-list — the registry is the
// only one — so a plan save can never clobber characters.json or a sync file.
//
// Deletion writes a tombstone ({deleted: true}) rather than erasing the key,
// so a stale browser that still holds the old record cannot silently
// resurrect a plan it never saw deleted; the tombstone is the audit trail.
//
// This module is DOM-free. The roster-index reader lives in js/twink-plans.js
// (same-origin fetch only, never localStorage); the twink page's UI lives in
// js/twink/main.js.

import {
  decodeContentsText, encodeContentsText, ghApi, ghConfig, ghMessage,
  valuesSemanticallyEqual,
} from '../github-client.js';

export const PLANS_PATH = 'data/twink-plans.json';
export const PLANS_SCHEMA_VERSION = 1;
// Byte ceiling for the whole registry, picked here (M4 deferred the number to
// T2.1). One compact record costs ~1-2 KiB, so 256 KiB holds well over a
// hundred plans. Writes stop with an error rather than truncate: a truncated
// registry would silently lose other people's plans.
export const PLANS_MAX_BYTES = 262144;
export const PLAN_COMMIT_BRANCH = 'main';

export const TWINK_FACTIONS = ['alliance', 'horde'];
export const TWINK_CLASS_IDS = [
  'druid', 'hunter', 'mage', 'paladin', 'priest', 'rogue', 'shaman', 'warlock', 'warrior',
];

const ROSTER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
// JS object-key hazards: a record keyed "__proto__" or "constructor" would
// poison plain-object lookups even though it passes the charset test.
const PROTOTYPE_KEYS = new Set([
  '__proto__', 'constructor', 'prototype', 'toString', 'valueOf',
  'hasOwnProperty', 'isPrototypeOf', 'toLocaleString',
]);

export function isSafeRosterId(id) {
  return typeof id === 'string' && ROSTER_ID_RE.test(id) && !PROTOTYPE_KEYS.has(id);
}

// M12 safeguard (T2.4): the registry and its notes are PUBLIC Pages data.
// Credential-shaped strings must never reach a plan commit; validateRegistry
// refuses them, so saves (serialize/normalize), pulls, and
// tools/validate_twink_plans.mjs all inherit the same scan. The patterns are
// deliberately narrow named-token shapes, not generic entropy — prose about
// "risk" or long item names must not trip it.
const SECRET_PATTERNS = [
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}\b/, 'GitHub token'],
  [/github_pat_[A-Za-z0-9_]{20,}/, 'GitHub fine-grained token'],
  [/\bAKIA[0-9A-Z]{16}\b/, 'AWS access key'],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/, 'Slack token'],
  [/\bsk-[A-Za-z0-9_-]{20,}\b/, 'API secret key'],
  [/\bAIza[0-9A-Za-z_-]{35}\b/, 'Google API key'],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, 'private key block'],
];
export function findSecretLabel(text) {
  for (const [re, label] of SECRET_PATTERNS) if (re.test(text)) return label;
  return null;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

// Own-data lookup: registry keys are roster ids from a shared file, so a
// "constructor" key must never resolve into Object.prototype.
export function ownPlanRecord(registry, id) {
  if (!isPlainObject(registry) || !isPlainObject(registry.plans) || typeof id !== 'string') return null;
  if (!hasOwn(registry.plans, id)) return null;
  const record = registry.plans[id];
  return isPlainObject(record) ? record : null;
}

export function isDeletedPlan(record) {
  return isPlainObject(record) && record.deleted === true;
}

export function emptyRegistry() {
  return { schemaVersion: PLANS_SCHEMA_VERSION, plans: {} };
}

function isIsoString(value) {
  return typeof value === 'string' && value !== '' && Number.isFinite(Date.parse(value));
}

function manualProgressOf(value, errors, where) {
  if (value === undefined) return { done: 0, total: 0, pct: 0 };
  if (!isPlainObject(value) || !Number.isInteger(value.done) || !Number.isInteger(value.total)
      || !Number.isInteger(value.pct) || value.done < 0 || value.total < 0
      || value.done > value.total || value.pct < 0 || value.pct > 100) {
    errors.push(`${where}: manualProgress must be integer {done,total,pct} with 0 <= done <= total`);
    return { done: 0, total: 0, pct: 0 };
  }
  const expected = value.total ? Math.round((value.done / value.total) * 100) : 0;
  if (value.pct !== expected) {
    errors.push(`${where}: manualProgress.pct ${value.pct} does not match ${value.done}/${value.total} (${expected})`);
    return { done: 0, total: 0, pct: 0 };
  }
  return { done: value.done, total: value.total, pct: value.pct };
}

const RECORD_KEYS = new Set([
  'version', 'ownerRosterId', 'title', 'faction', 'race', 'classId', 'buildId',
  'selections', 'checks', 'notes', 'plannerVersion', 'manualProgress',
  'createdAt', 'updatedAt', 'deleted', 'deletedAt',
]);

// Normalize one record, pushing human-readable problems into `errors`. The
// record is returned (best-effort) even when errors were pushed, so callers
// can inspect what was dropped; validateRegistry gates on `errors` being
// empty. Unknown CHECK keys are preserved verbatim (a check from an older
// planner-data version is evidence for review, never silently deleted);
// non-string selections and non-`true` check values are dropped here and
// reported by the strict validator below.
function normalizeRecord(raw, rosterId, errors, catalog) {
  const where = `plans[${JSON.stringify(rosterId)}]`;
  if (!isSafeRosterId(rosterId)) {
    errors.push(`${where}: unsafe roster id`);
    return null;
  }
  if (!isPlainObject(raw)) {
    errors.push(`${where}: record is not an object`);
    return null;
  }
  for (const key of Object.keys(raw)) {
    if (!RECORD_KEYS.has(key)) errors.push(`${where}: unknown record key ${JSON.stringify(key)}`);
  }
  if (raw.deleted === true) {
    for (const key of Object.keys(raw)) {
      if (!['version', 'deleted', 'updatedAt', 'deletedAt'].includes(key)) {
        errors.push(`${where}: tombstone carries unexpected key ${JSON.stringify(key)}`);
      }
    }
    if (raw.updatedAt !== undefined && !isIsoString(raw.updatedAt)) errors.push(`${where}: updatedAt is not an ISO date string`);
    if (raw.deletedAt !== undefined && !isIsoString(raw.deletedAt)) errors.push(`${where}: deletedAt is not an ISO date string`);
    return {
      version: PLANS_SCHEMA_VERSION,
      deleted: true,
      updatedAt: isIsoString(raw.updatedAt) ? raw.updatedAt : null,
      deletedAt: isIsoString(raw.deletedAt) ? raw.deletedAt : (isIsoString(raw.updatedAt) ? raw.updatedAt : null),
    };
  }
  if (raw.version !== PLANS_SCHEMA_VERSION) errors.push(`${where}: version must be ${PLANS_SCHEMA_VERSION}`);
  if (raw.ownerRosterId !== rosterId) errors.push(`${where}: ownerRosterId must equal the registry key`);
  if (!TWINK_FACTIONS.includes(raw.faction)) errors.push(`${where}: faction must be one of ${TWINK_FACTIONS.join('/')}`);
  if (typeof raw.race !== 'string' || raw.race === '') errors.push(`${where}: race must be a non-empty string`);
  if (!TWINK_CLASS_IDS.includes(raw.classId)) errors.push(`${where}: classId must be one of ${TWINK_CLASS_IDS.join('/')}`);
  if (typeof raw.buildId !== 'string' || raw.buildId === '') errors.push(`${where}: buildId must be a non-empty string`);
  if (catalog && typeof raw.race === 'string' && raw.race !== '' && catalog.races && !catalog.races.has(raw.race)) {
    errors.push(`${where}: unknown race ${JSON.stringify(raw.race)} for this planner-data version`);
  }
  if (catalog && catalog.buildsByClass && typeof raw.classId === 'string' && typeof raw.buildId === 'string'
      && raw.buildId !== '' && catalog.buildsByClass.has(raw.classId)
      && !catalog.buildsByClass.get(raw.classId).has(raw.buildId)) {
    errors.push(`${where}: unknown build ${JSON.stringify(raw.buildId)} for class ${JSON.stringify(raw.classId)}`);
  }
  const selections = {};
  if (isPlainObject(raw.selections)) {
    for (const [key, value] of Object.entries(raw.selections)) {
      if (typeof value === 'string') selections[key] = value;
      else errors.push(`${where}: selection ${JSON.stringify(key)} is not a string`);
    }
  } else if (raw.selections !== undefined) errors.push(`${where}: selections must be an object`);
  const checks = {};
  if (isPlainObject(raw.checks)) {
    for (const [key, value] of Object.entries(raw.checks)) {
      if (value === true) checks[key] = true;
      else errors.push(`${where}: check ${JSON.stringify(key)} must be exactly true (manual checks only)`);
    }
  } else if (raw.checks !== undefined) errors.push(`${where}: checks must be an object`);
  if (typeof raw.title !== 'string') errors.push(`${where}: title must be a string`);
  if (typeof raw.notes !== 'string') errors.push(`${where}: notes must be a string`);
  for (const [field, value] of [['title', raw.title], ['notes', raw.notes]]) {
    if (typeof value !== 'string') continue;
    const secret = findSecretLabel(value);
    if (secret) {
      errors.push(`${where}: ${field} contains a credential-shaped string (${secret}); plans are public data — never store secrets`);
    }
  }
  if (typeof raw.plannerVersion !== 'string' || raw.plannerVersion === '') errors.push(`${where}: plannerVersion must be a non-empty string`);
  if (raw.createdAt !== undefined && !isIsoString(raw.createdAt)) errors.push(`${where}: createdAt is not an ISO date string`);
  if (raw.updatedAt !== undefined && !isIsoString(raw.updatedAt)) errors.push(`${where}: updatedAt is not an ISO date string`);
  return {
    version: PLANS_SCHEMA_VERSION,
    ownerRosterId: rosterId,
    title: typeof raw.title === 'string' ? raw.title : '',
    faction: raw.faction,
    race: typeof raw.race === 'string' ? raw.race : '',
    classId: raw.classId,
    buildId: typeof raw.buildId === 'string' ? raw.buildId : '',
    selections,
    checks,
    notes: typeof raw.notes === 'string' ? raw.notes : '',
    plannerVersion: typeof raw.plannerVersion === 'string' ? raw.plannerVersion : null,
    manualProgress: manualProgressOf(raw.manualProgress, errors, where),
    createdAt: isIsoString(raw.createdAt) ? raw.createdAt : null,
    updatedAt: isIsoString(raw.updatedAt) ? raw.updatedAt : null,
  };
}

export function validateRegistry(raw, catalog = null) {
  const errors = [];
  if (!isPlainObject(raw)) {
    return { ok: false, errors: ['registry is not an object'], registry: null };
  }
  if (raw.schemaVersion !== PLANS_SCHEMA_VERSION) {
    errors.push(`schemaVersion must be ${PLANS_SCHEMA_VERSION}`);
  }
  if (!isPlainObject(raw.plans)) {
    errors.push('plans must be an object keyed by roster id');
    return { ok: false, errors, registry: null };
  }
  const plans = {};
  for (const [id, record] of Object.entries(raw.plans)) {
    const normalized = normalizeRecord(record, id, errors, catalog);
    if (normalized) plans[id] = normalized;
  }
  return { ok: errors.length === 0, errors, registry: errors.length ? null : { schemaVersion: PLANS_SCHEMA_VERSION, plans } };
}

export function parseRegistryText(text) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    return { ok: false, errors: [`registry is not valid JSON: ${err.message}`], registry: null };
  }
  return validateRegistry(parsed);
}

export function registryByteLength(text) {
  return new TextEncoder().encode(String(text)).length;
}

// Deterministic serialization: roster ids sorted, record fields in a fixed
// order, so a re-save of the same value produces byte-identical content and
// diffs stay reviewable. Returns null when the registry is invalid or over
// the byte ceiling — callers must stop, never truncate.
export function serializeRegistry(registry) {
  const { ok, errors, registry: normalized } = validateRegistry(registry);
  if (!ok) return null;
  const plans = {};
  for (const id of Object.keys(normalized.plans).sort()) {
    const r = normalized.plans[id];
    plans[id] = isDeletedPlan(r)
      ? { version: r.version, deleted: true, updatedAt: r.updatedAt, deletedAt: r.deletedAt }
      : {
          version: r.version, ownerRosterId: r.ownerRosterId, title: r.title,
          faction: r.faction, race: r.race, classId: r.classId, buildId: r.buildId,
          selections: r.selections, checks: r.checks, notes: r.notes,
          plannerVersion: r.plannerVersion, manualProgress: r.manualProgress,
          createdAt: r.createdAt, updatedAt: r.updatedAt,
        };
  }
  const text = JSON.stringify({ schemaVersion: PLANS_SCHEMA_VERSION, plans }, null, 2) + '\n';
  return registryByteLength(text) > PLANS_MAX_BYTES ? null : text;
}

// Build a registry record from a local draft plan (store.js shape). Returns
// null when the draft is unusable or unbound — a plan with no roster id has
// nowhere to live in the registry.
export function planToRegistryRecord(plan, opts = {}) {
  if (!isPlainObject(plan) || !isSafeRosterId(plan.ownerRosterId)) return null;
  const now = typeof opts.now === 'string' ? opts.now : new Date().toISOString();
  const mp = opts.manualProgress;
  const record = {
    version: PLANS_SCHEMA_VERSION,
    ownerRosterId: plan.ownerRosterId,
    title: typeof plan.title === 'string' ? plan.title : '',
    faction: plan.faction,
    race: plan.race,
    classId: plan.classId,
    buildId: plan.buildId,
    selections: isPlainObject(plan.selections) ? plan.selections : {},
    checks: isPlainObject(plan.checks) ? plan.checks : {},
    notes: typeof plan.notes === 'string' ? plan.notes : '',
    plannerVersion: typeof opts.plannerVersion === 'string' ? opts.plannerVersion : null,
    manualProgress: isPlainObject(mp)
      ? { done: mp.done ?? 0, total: mp.total ?? 0, pct: mp.pct ?? 0 }
      : { done: 0, total: 0, pct: 0 },
    createdAt: isIsoString(plan.createdAt) ? plan.createdAt : now,
    updatedAt: now,
  };
  const errors = [];
  const normalized = normalizeRecord(record, plan.ownerRosterId, errors, null);
  return errors.length ? null : normalized;
}

// Classify registry entries without changing any of them (T2.5). Orphaned
// plans (roster row gone) and stale-version plans stay in the registry and
// are merely flagged — deletion is a manual, explicit act, never automatic.
export function analyzeRegistry(registry, opts = {}) {
  const report = { active: [], orphaned: [], staleVersion: [], unknownIdentity: [], deleted: [] };
  if (!isPlainObject(registry) || !isPlainObject(registry.plans)) return report;
  const rosterIds = opts.rosterIds ? new Set(opts.rosterIds) : null;
  const catalog = opts.catalog ?? null;
  for (const [id, record] of Object.entries(registry.plans)) {
    if (isDeletedPlan(record)) { report.deleted.push({ rosterId: id, record }); continue; }
    const entry = { rosterId: id, record };
    if (rosterIds && !rosterIds.has(id)) report.orphaned.push(entry);
    if (typeof opts.plannerVersion === 'string' && record.plannerVersion !== opts.plannerVersion) {
      report.staleVersion.push(entry);
    }
    if (catalog && catalog.races && !catalog.races.has(record.race)) report.unknownIdentity.push(entry);
    if (catalog && catalog.buildsByClass && catalog.buildsByClass.has(record.classId)
        && !catalog.buildsByClass.get(record.classId).has(record.buildId)) {
      report.unknownIdentity.push(entry);
    }
    if (!rosterIds || rosterIds.has(id)) report.active.push(entry);
  }
  return report;
}

// ---------- GitHub read-modify-write ----------

// The registry this browser last adopted from the branch (a Pull or a
// successful commit), like data.js's baselineRoster: a save made from a
// stale snapshot is refused rather than rebased silently.
let plansBaseline = null;

export function getPlansBaseline() {
  return plansBaseline;
}

export function setPlansBaseline(registry) {
  plansBaseline = registry && isPlainObject(registry) ? structuredClone(registry) : null;
  return plansBaseline;
}

function adoptPlansRegistry(registry) {
  setPlansBaseline(registry);
  return registry;
}

function contentsPath(path) {
  return `/repos/${ghConfig.owner}/${ghConfig.repo}/contents/${path}`;
}

function requireReadConfig() {
  if (!ghConfig.owner || !ghConfig.repo) {
    return { ok: false, error: 'no-repo', message: 'No GitHub repository is configured — open ⚙️ GitHub settings and set owner and repo first.' };
  }
  return null;
}

function requireWriteConfig() {
  if (!ghConfig.owner || !ghConfig.repo) {
    return { ok: false, error: 'no-repo', message: 'No GitHub repository is configured — open ⚙️ GitHub settings and set owner and repo first.' };
  }
  if (!ghConfig.token) {
    return { ok: false, error: 'no-pat', message: 'A GitHub PAT is required to save plans to the roster repository.' };
  }
  if (ghConfig.branch !== PLAN_COMMIT_BRANCH) {
    return { ok: false, error: 'branch', message: `Plan commits go to ${PLAN_COMMIT_BRANCH} only — a commit to ${ghConfig.branch || '(no branch)'} would be a draft, not live plan data. Switch the branch in GitHub settings to ${PLAN_COMMIT_BRANCH}.` };
  }
  return null;
}

// Generic single-file Contents API update. `path` must be on the allow-list
// (the registry by default) — this writer can never stage characters.json,
// a sync file, or any path a caller invents. opts.parse(text) decodes the
// fresh bytes (errors = upstream unreadable, a conflict), opts.normalize
// validates the mutated value (errors = bad payload), opts.serialize(value)
// produces the PUT body (null = over budget, a refusal, never truncation).
// mutateFn receives a deep clone of the fresh value and returns the next
// value; returning null/undefined aborts with no PUT. opts.baseline, when
// given, must semantically equal the fresh value or the write is refused
// as drift. On success the baseline is adopted and the caller gets
// {ok, sha, value, deployed: false}: committed is not deployed — Pages
// deploys on the next push to main.
export async function updateContentsFile(path, mutateFn, opts = {}) {
  const allowed = opts.allowedPaths ?? [PLANS_PATH];
  if (!allowed.includes(path)) {
    return { ok: false, error: 'forbidden-path', message: `Refusing to write ${path}: this writer only touches ${allowed.join(', ')}.` };
  }
  const configError = requireWriteConfig();
  if (configError) return configError;
  if (typeof mutateFn !== 'function') {
    return { ok: false, error: 'bad-payload', message: 'No mutation was supplied for this write.' };
  }
  const message = String(opts.message ?? '').trim();
  if (!message) return { ok: false, error: 'bad-payload', message: 'A commit message is required.' };
  if (/\[skip ci\]/i.test(message)) {
    return { ok: false, error: 'bad-payload', message: 'Plan commits must not carry [skip ci] — Pages only deploys a normal push to main.' };
  }
  const parse = typeof opts.parse === 'function' ? opts.parse : (text) => JSON.parse(text);
  const normalize = typeof opts.normalize === 'function' ? opts.normalize : (value) => value;
  const serialize = typeof opts.serialize === 'function' ? opts.serialize : (value) => JSON.stringify(value, null, 2) + '\n';

  const fresh = await ghApi(`${contentsPath(path)}?ref=${encodeURIComponent(ghConfig.branch)}`);
  if (!fresh.ok && fresh.status !== 404) {
    return { ok: false, error: fresh.error || 'http', message: `Could not read the current ${path}: ${ghMessage(fresh)}` };
  }
  const upstreamMissing = fresh.status === 404;
  let current;
  if (upstreamMissing) {
    current = typeof opts.emptyValue === 'function' ? opts.emptyValue() : emptyRegistry();
  } else {
    const text = decodeContentsText(fresh.data);
    try {
      current = normalize(parse(text));
    } catch (err) {
      return { ok: false, error: 'conflict', message: `${path} on GitHub could not be read — pull first, then repeat this action.` };
    }
  }
  if (opts.baseline !== undefined && !upstreamMissing && !valuesSemanticallyEqual(current, opts.baseline)) {
    return { ok: false, error: 'conflict', message: 'Plans changed upstream — Pull latest, then repeat this action. Nothing was committed and your local draft was left untouched.' };
  }
  let next;
  try {
    next = mutateFn(structuredClone(current));
  } catch (err) {
    if (err && err.conflict) return { ok: false, error: 'conflict', message: err.message };
    return { ok: false, error: 'bad-payload', message: `The plan change could not be built: ${err && err.message ? err.message : 'unknown error'}` };
  }
  if (next === null || next === undefined) {
    return { ok: false, error: 'aborted', message: 'The plan change was aborted before anything was committed.' };
  }
  let normalizedNext;
  try {
    normalizedNext = normalize(next);
  } catch (err) {
    return { ok: false, error: 'bad-payload', message: `Refusing to commit an invalid registry: ${err && err.message ? err.message : 'unknown error'}` };
  }
  if (valuesSemanticallyEqual(normalizedNext, current)) {
    return { ok: true, noop: true, sha: fresh.ok ? (fresh.data?.sha ?? null) : null, value: current, deployed: false };
  }
  let text;
  try {
    text = serialize(normalizedNext);
  } catch (err) {
    return { ok: false, error: 'bad-payload', message: `Refusing to commit: ${err && err.message ? err.message : 'serialization failed'}` };
  }
  if (typeof text !== 'string' || text === '') {
    return { ok: false, error: 'oversize', message: `Refusing to commit: ${path} would exceed the ${PLANS_MAX_BYTES}-byte registry ceiling. Nothing was truncated and nothing was committed.` };
  }
  const body = { message, content: encodeContentsText(text), branch: ghConfig.branch };
  if (fresh.ok && fresh.data && typeof fresh.data.sha === 'string' && fresh.data.sha !== '') body.sha = fresh.data.sha;
  const put = await ghApi(contentsPath(path), { method: 'PUT', body });
  if (put.ok) {
    const sha = put.data && put.data.content && typeof put.data.content.sha === 'string' ? put.data.content.sha : null;
    if (opts.adoptBaseline) opts.adoptBaseline(normalizedNext);
    return { ok: true, sha, value: normalizedNext, deployed: false, message: 'Committed — deployment pending (Pages deploys on push to main).' };
  }
  if (put.status === 409) {
    return { ok: false, error: 'conflict', message: 'Plans changed upstream — pull first, then repeat this action. Nothing was committed.' };
  }
  if (put.status === 401 || put.status === 403) {
    return { ok: false, error: 'forbidden', message: `GitHub refused the commit (the PAT needs Contents: read & write): ${ghMessage(put)}` };
  }
  return { ok: false, error: put.error || 'http', message: `Commit failed: ${ghMessage(put)}` };
}

function registryNormalizeOrThrow(value) {
  const result = validateRegistry(value);
  if (!result.ok) throw new Error(result.errors.join('; '));
  return result.registry;
}

// Registry-shaped wrappers over the generic writer. A 404 on the registry
// is an empty envelope (first ever plan), not an error.
export async function pullPlansRegistry() {
  const configError = requireReadConfig();
  if (configError) return configError;
  const res = await ghApi(`${contentsPath(PLANS_PATH)}?ref=${encodeURIComponent(ghConfig.branch)}`);
  if (!res.ok && res.status !== 404) {
    return { ok: false, error: res.error || 'http', message: `Could not read plans: ${ghMessage(res)}` };
  }
  if (res.status === 404) {
    const registry = emptyRegistry();
    adoptPlansRegistry(registry);
    return { ok: true, registry, sha: null, upstreamMissing: true };
  }
  const text = decodeContentsText(res.data);
  const parsed = parseRegistryText(text);
  if (!parsed.ok) {
    return { ok: false, error: 'conflict', message: `Plans on GitHub are not a valid registry: ${parsed.errors.slice(0, 3).join('; ')}` };
  }
  adoptPlansRegistry(parsed.registry);
  return { ok: true, registry: parsed.registry, sha: res.data?.sha ?? null };
}

export function updatePlansRegistry(mutateFn, opts = {}) {
  return updateContentsFile(PLANS_PATH, mutateFn, {
    message: opts.message ?? 'Update twink plans via twink planner',
    baseline: opts.baseline,
    emptyValue: emptyRegistry,
    parse: (text) => JSON.parse(text),
    normalize: registryNormalizeOrThrow,
    serialize: serializeRegistry,
    adoptBaseline: adoptPlansRegistry,
  });
}

// Save one draft plan under its roster id. When the caller knows the
// updatedAt it last synced from (opts.expectedUpdatedAt), a remote record
// that has since moved is a conflict, not a silent overwrite — the mutator
// throws a conflict marker, which the writer maps to error: 'conflict'
// with no PUT. Local drafts are the caller's to keep; nothing here writes
// localStorage.
export async function savePlanToRegistry(plan, opts = {}) {
  const record = planToRegistryRecord(plan, opts);
  if (!record) {
    return { ok: false, error: 'bad-payload', message: 'This draft has no roster character bound, or its identity is unusable. Bind a character before saving to the roster.' };
  }
  const expected = opts.expectedUpdatedAt ?? null;
  const result = await updatePlansRegistry((registry) => {
    const existing = ownPlanRecord(registry, record.ownerRosterId);
    if (existing && !isDeletedPlan(existing) && expected !== null && existing.updatedAt !== expected
        && !valuesSemanticallyEqual(existing, record)) {
      const err = new Error('A newer plan for this character was saved upstream — Pull latest, review it, then save again. Your local draft was left untouched.');
      err.conflict = true;
      throw err;
    }
    registry.plans[record.ownerRosterId] = record;
    return registry;
  }, { message: opts.message, baseline: opts.baseline });
  if (result.ok && !result.noop) {
    result.record = ownPlanRecord(result.value, record.ownerRosterId);
  }
  return result;
}

// Delete a plan by writing a tombstone (see module header). Deleting a
// plan that is already a tombstone is a no-op success, not an error.
export async function deletePlanFromRegistry(rosterId, opts = {}) {
  if (!isSafeRosterId(rosterId)) {
    return { ok: false, error: 'bad-payload', message: 'That roster id is not safe to use as a registry key.' };
  }
  const now = typeof opts.now === 'string' ? opts.now : new Date().toISOString();
  return updatePlansRegistry((registry) => {
    const existing = ownPlanRecord(registry, rosterId);
    if (existing && isDeletedPlan(existing)) return registry;
    registry.plans[rosterId] = { version: PLANS_SCHEMA_VERSION, deleted: true, updatedAt: now, deletedAt: now };
    return registry;
  }, { message: opts.message ?? `Delete twink plan for ${rosterId} via twink planner`, baseline: opts.baseline });
}
