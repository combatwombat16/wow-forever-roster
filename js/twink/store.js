// store.js — local (pre-sync) persistence for twink plans.
//
// Plans live under their own key, `wow_twink_plans`, deliberately separate
// from the roster's `wow_forever_roster` and the GitHub config
// `wow_gh_config` (pi-warden.md): a twink plan is authoring state, not
// roster data, and must survive roster pulls untouched. Phase 2's sync
// publishes this same plan shape to data/twink-plans.json through the
// shared GitHub client; nothing in this module talks to the network.
//
// A plan is the identity plus the author's inputs:
//
//   { id, version, ownerRosterId, title, faction, race, classId, buildId,
//     selections, checks, notes, createdAt, updatedAt }
//
// `ownerRosterId` is null until a plan is attached to a roster character
// (Phase 2). `selections` maps slot id -> option id; `checks` maps
// canonical task keys (plan-view.js) -> true. Everything else is derived
// at render time, exactly as in the source wizard.
//
// Storage is injected (`createPlanStore(storage)`) so the verify_twink
// harness can exercise it with a Map; the default singleton uses
// localStorage, guarded so a storage-less environment degrades to
// in-memory state instead of throwing.

export const PLAN_STORAGE_KEY = 'wow_twink_plans';
export const PLAN_VERSION = 1;

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function stringMap(value) {
  if (!isPlainObject(value)) return {};
  const out = {};
  for (const [key, val] of Object.entries(value)) {
    if (typeof key === 'string' && typeof val === 'string') out[key] = val;
  }
  return out;
}

function checkMap(value) {
  if (!isPlainObject(value)) return {};
  const out = {};
  for (const [key, val] of Object.entries(value)) {
    if (typeof key === 'string' && val === true) out[key] = true;
  }
  return out;
}

function optionalString(value) {
  return typeof value === 'string' && value !== '' ? value : null;
}

// Coerce an untrusted value into a valid plan, or return null when the
// identity fields are unusable. Unknown fields are dropped.
export function normalizePlan(raw) {
  if (!isPlainObject(raw)) return null;
  const { faction, race, classId, buildId } = raw;
  if (typeof faction !== 'string' || typeof race !== 'string'
    || typeof classId !== 'string' || typeof buildId !== 'string') {
    return null;
  }
  return {
    id: typeof raw.id === 'string' && raw.id !== '' ? raw.id : planBaseId(race, classId, buildId),
    version: PLAN_VERSION,
    ownerRosterId: optionalString(raw.ownerRosterId),
    title: typeof raw.title === 'string' ? raw.title : '',
    faction,
    race,
    classId,
    buildId,
    selections: stringMap(raw.selections),
    checks: checkMap(raw.checks),
    notes: typeof raw.notes === 'string' ? raw.notes : '',
    createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : null,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : null,
  };
}

export function planBaseId(race, classId, buildId) {
  return `${race}-${classId}-${buildId}`.replace(/[^A-Za-z0-9._-]+/g, '-');
}

export function newPlan(identity, now = new Date().toISOString()) {
  const plan = normalizePlan({ ...identity, createdAt: now, updatedAt: now });
  return plan;
}

function emptyState() {
  return { version: PLAN_VERSION, plans: [] };
}

function readState(storage) {
  try {
    const raw = storage.getItem(PLAN_STORAGE_KEY);
    if (!raw) return emptyState();
    const parsed = JSON.parse(raw);
    if (!isPlainObject(parsed) || !Array.isArray(parsed.plans)) return emptyState();
    const plans = parsed.plans.map(normalizePlan).filter(Boolean);
    return { version: PLAN_VERSION, plans };
  } catch {
    return emptyState();
  }
}

function writeState(storage, state) {
  try {
    storage.setItem(PLAN_STORAGE_KEY, JSON.stringify({ version: PLAN_VERSION, plans: state.plans }));
  } catch {
    // Storage full or unavailable: the in-memory copy in the caller keeps
    // the session usable; the next successful write persists everything.
  }
}

export function createPlanStore(storage) {
  let memory = null;

  function load() {
    if (memory) return structuredClone(memory);
    const state = readState(storage);
    memory = state;
    return structuredClone(state);
  }

  function save(state) {
    const normalized = {
      version: PLAN_VERSION,
      plans: (Array.isArray(state?.plans) ? state.plans : []).map(normalizePlan).filter(Boolean),
    };
    memory = normalized;
    writeState(storage, normalized);
    return structuredClone(normalized);
  }

  function list() {
    return load().plans;
  }

  function get(id) {
    return list().find((plan) => plan.id === id) ?? null;
  }

  // Insert or replace by id. A new plan gets a unique id (the base slug,
  // suffixed -2, -3, ... when the same race/class/build is saved again)
  // and a creation timestamp; an existing plan keeps its id and createdAt.
  function upsert(plan, now = new Date().toISOString()) {
    const state = load();
    const normalized = normalizePlan(plan);
    if (!normalized) return null;
    // Only an id supplied by the caller can update an existing plan;
    // an id-less upsert always creates, with the slug suffixed if needed.
    const existing = typeof plan?.id === 'string' && plan.id !== ''
      ? state.plans.find((p) => p.id === normalized.id)
      : undefined;
    if (existing) {
      normalized.createdAt = existing.createdAt ?? now;
      normalized.updatedAt = now;
      state.plans = state.plans.map((p) => (p.id === normalized.id ? normalized : p));
    } else {
      let id = normalized.id;
      let suffix = 2;
      while (state.plans.some((p) => p.id === id)) {
        id = `${normalized.id}-${suffix}`;
        suffix += 1;
      }
      normalized.id = id;
      normalized.createdAt = normalized.createdAt ?? now;
      normalized.updatedAt = now;
      state.plans.push(normalized);
    }
    save(state);
    return get(normalized.id);
  }

  function remove(id) {
    const state = load();
    state.plans = state.plans.filter((p) => p.id !== id);
    save(state);
  }

  return { load, save, list, get, upsert, remove, PLAN_STORAGE_KEY, PLAN_VERSION };
}

function defaultStorage() {
  try {
    if (typeof localStorage !== 'undefined') return localStorage;
  } catch {
    // Accessing localStorage can throw in sandboxed contexts.
  }
  const backing = new Map();
  return {
    getItem: (key) => (backing.has(key) ? backing.get(key) : null),
    setItem: (key, value) => backing.set(key, String(value)),
    removeItem: (key) => backing.delete(key),
  };
}

// The page's singleton. twink.html imports this; the harness builds its
// own store over a Map instead.
export const planStore = createPlanStore(defaultStorage());
