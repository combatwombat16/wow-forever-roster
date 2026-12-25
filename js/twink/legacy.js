// legacy.js — importers for pre-migration plan data (T5.1, T5.2).
//
// Two portable formats, both plain JSON files the user exported before
// moving origins:
//
//   1. Gulch profiles — `planner/js/state.js` export shape:
//      `{ app: 'gulch', schemaVersion, exportedAt, profile: { name, data:
//      { faction, race, class, build, selections, checks, notes } } }`.
//      Cross-origin `localStorage` (`gulch:*` keys on the old origin) cannot
//      be read from this page, so an export file is the only path.
//
//   2. The archived `tracker.html` — `localStorage` key `wow19hordelock`,
//      exported as a bare flat state map: every `true` value is a completed
//      check id, plus a `picks` sub-object for gear choices and an internal
//      `__celebrated` flag. The tracker is a Horde warlock / Affliction
//      Utility checklist, so imports target that build; the race is not
//      recorded in the tracker and must be supplied by the caller (it is
//      never guessed).
//
// Both importers are pure and DOM-free: they return a store-shaped plan
// candidate plus a report. Unmapped ids are reported, never silently
// dropped; unknown check keys are preserved where the target model
// allows it. Nothing here writes localStorage — the page decides.

import { normalizePlan } from './store.js';

export const GULCH_SCHEMA_VERSION = 1;
export const TWINK_EXPORT_APP = 'wow-twink';
export const TWINK_EXPORT_SCHEMA_VERSION = 1;

// The tracker build: its build section lists the FTW Utility talent
// spread, which is the affliction-utility build in the copied data.
export const LEGACY_WARLOCK_BUILD_ID = 'affliction-utility';

// Old tracker check id -> canonical plan-view key (`kind:id`).
// Enchants were positional in the tracker (e_0..e_8 in DATA order) plus
// choice-derived ids (`e_<slot>_<pick>`); tasks kept their short ids,
// which the warlock class files still use.
export const LEGACY_WARLOCK_CHECK_MAP = {
  // Quest route (short ids -> quest slug ids).
  q1: 'quest:leaders-of-the-fang',
  q2: 'quest:friend-of-the-library',
  q3: 'quest:a-frightened-request',
  q4: 'quest:arugal-must-die',
  q5: 'quest:blackfathom-villainy',
  // Tasks (ids unchanged across the extraction).
  c1: 'task:c1', c2: 'task:c2', f1: 'task:f1', l1: 'task:l1',
  p1: 'task:p1', p2: 'task:p2',
  r1: 'task:r1', r2: 'task:r2', r3: 'task:r3',
  d1: 'task:d1', d2: 'task:d2', d3: 'task:d3', d4: 'task:d4', d5: 'task:d5',
  pr1: 'task:pr1', pr3: 'task:pr3', pr4: 'task:pr4',
  q6: 'task:q6',
  a_head: 'task:a_head', a_head_engi: 'task:a_head_engi', a_neck: 'task:a_neck',
  a_back: 'task:a_back', a_chest: 'task:a_chest', a_wrist: 'task:a_wrist',
  a_legs: 'task:a_legs', a_feet: 'task:a_feet', a_ring: 'task:a_ring',
  // Enchants, positional (DATA order: Head, Legs, Neck, Back, Chest,
  // Wrist, Gloves, Feet, Weapon).
  e_0: 'enchant:head-enchant', e_1: 'enchant:legs-enchant',
  e_2: 'enchant:neck-enchant', e_3: 'enchant:back-enchant',
  e_4: 'enchant:chest-enchant', e_5: 'enchant:wrist-enchant',
  e_6: 'enchant:hands-enchant', e_7: 'enchant:feet-enchant',
  e_8: 'enchant:weapon-enchant',
  // Enchants forced by a non-base gear choice.
  e_head_engi: 'enchant:arcanum-of-focus-enchant',
  e_head_shadow: 'enchant:arcanum-of-focus-enchant',
  e_legs_silk: 'enchant:arcanum-of-focus-enchant',
  e_feet_greenweave: 'enchant:greater-stamina-enchant',
  e_chest_ritual: 'enchant:major-intellect-enchant',
  // Consumables.
  k1: 'consumable:frog-leg-stew',
  k2: 'consumable:discombobulator-ray',
  k3: 'consumable:lesser-spellblasting-potion',
  k4: 'consumable:minor-wizard-oil',
  k5: 'consumable:elixir-of-minor-fortitude',
  k6: 'consumable:rumsey-rum-black-label',
  k9: 'consumable:swiftness-potion',
  k11: 'consumable:really-sticky-glue',
  k12: 'consumable:curiously-tasty-omelet',
  k13: 'consumable:healing-potion',
  k14: 'consumable:lesser-mana-potion',
  k15: 'consumable:magic-dust',
};

// Old ids that intentionally have no new equivalent, reported as
// dropped (not unmapped): pr2 was the "Alchemy — dropped" profession
// note, which the extraction deliberately omitted.
export const LEGACY_WARLOCK_DROPPED = new Set(['pr2']);

// Consumable ids whose tracker wording names two different items; the
// correct one cannot be recovered from the check alone, so they stay
// unmapped for manual completion. k10 (Explosive Sheep + Big Bronze
// Bombs) has no consumables.json entry at all.
export const LEGACY_WARLOCK_AMBIGUOUS = {
  k7: 'Minor Magic Resistance / Shadow Protection Potion (two items named)',
  k8: 'Anti-Venom / Strong Anti-Venom (two items named)',
  k10: 'Explosive Sheep + Big Bronze Bombs (no consumables.json entry)',
  a_staff: 'Witching Stave chase has no task in the copied data (only the Crescent Staff quest)',
};

// Old gear-check id -> item name. Gear completion in the tracker meant
// "have this item"; the new model stores gear as selections, so a
// checked gear id sets the selection for the slot carrying that item.
export const LEGACY_WARLOCK_GEAR_MAP = {
  g_head: 'Lucky Fishing Hat', g_neck: 'Scholarly Pendant',
  g_shoul: 'Double-Stitched Woolen Shoulders', g_back: 'Feyscale Cloak',
  g_chest: 'Filigreed Shadow Gown', g_wrist: "Tabitha's Cuffs",
  g_hands: 'Shadow Gloves', g_waist: 'Shadow Sash',
  g_legs: 'Ogre Loincloth', g_feet: "Rotmender's Treads",
  g_ring1: 'Seal of Sylvanas', g_ring2: "Advisor's Ring",
  g_trin1: "Lookie's Spyglass", g_trin1b: 'Minor Recombobulator',
  g_trin2: 'Greater Insignia of the Horde', g_mh: 'Crescent Staff',
  g_rng: 'Gravestone Scepter',
  g_head_engi: 'Green Tinted Goggles', g_head_shadow: 'Shadow Goggles',
  g_neck_sorcerer: 'Sorcerer Collar', g_shoul_chestnut: 'Chestnut Mantle',
  g_back_watcher: "Watcher's Cape of Shadow Wrath",
  g_chest_ritual: 'Ritual Shroud of Shadow Wrath',
  g_wrist_greenweave: 'Greenweave Bracers of Shadow Wrath',
  g_legs_silk: 'Silk-threaded Trousers',
  g_feet_greenweave: 'Greenweave Sandals of Shadow Wrath',
  g_ring1_sludge: 'Sludge-Stained Band', g_mh_witching: 'Witching Stave',
};

// Tracker choice id -> planner slot id. Note ring1: the tracker's
// Seal/Sludge choice lives on the planner's Ring 2 slot.
export const LEGACY_WARLOCK_CHOICE_SLOTS = {
  head: 'head', neck: 'neck', shoulders: 'shoulder', back: 'back',
  chest: 'chest', wrist: 'wrist', legs: 'legs', feet: 'feet',
  ring1: 'ring2', mainhand: 'mainhand',
};

// Tracker choice option id (non-base) -> item name, as written in
// tracker.html's CHOICES. Selections are resolved by item name against
// the target build's options; `base` means "no explicit pick" and is
// left to the build's defaults rather than guessed.
export const LEGACY_WARLOCK_PICK_ITEMS = {
  head: { engi: 'Green Tinted Goggles', shadow: 'Shadow Goggles' },
  neck: { sorcerer: 'Sorcerer Collar' },
  shoulders: { chestnut: 'Chestnut Mantle' },
  back: { watcher: "Watcher's Cape of Shadow Wrath" },
  chest: { ritual: 'Ritual Shroud of Shadow Wrath' },
  wrist: { greenweave: 'Greenweave Bracers of Shadow Wrath' },
  legs: { silk: 'Silk-threaded Trousers' },
  feet: { greenweave: 'Greenweave Sandals of Shadow Wrath' },
  ring1: { sludge: 'Sludge-Stained Band' },
  mainhand: { witching: 'Witching Stave' },
};

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function parseJson(text, what) {
  try {
    return { ok: true, parsed: JSON.parse(text) };
  } catch (err) {
    return { ok: false, error: `${what} is not valid JSON: ${err.message}` };
  }
}

// Find an option by exact item name in a build's gear, searching every
// slot when `slotId` is omitted. Returns { slotId, optionId } or null.
function optionByItemName(build, item, slotId = null) {
  if (!build || !Array.isArray(build.gear)) return null;
  for (const slot of build.gear) {
    if (slotId && slot.id !== slotId) continue;
    for (const option of slot.options ?? []) {
      if (option.item === item) return { slotId: slot.id, optionId: option.id };
    }
  }
  return null;
}

function fail(error) { return { ok: false, error }; }

// Import a Gulch profile export. `opts.build` (the target class build)
// filters selections to known slot ids; `opts.ownerRosterId` binds the
// imported plan to a roster character when the caller has one selected.
export function importGulchProfile(text, opts = {}) {
  const parsedResult = parseJson(text, 'Gulch export');
  if (!parsedResult.ok) return fail(parsedResult.error);
  const parsed = parsedResult.parsed;
  if (!isPlainObject(parsed)) return fail('Gulch export is not an object.');
  const profile = isPlainObject(parsed.profile) ? parsed.profile : parsed;
  const schemaVersion = profile.schemaVersion ?? parsed.schemaVersion;
  if (typeof schemaVersion === 'number' && schemaVersion > GULCH_SCHEMA_VERSION) {
    return fail(`Schema version ${schemaVersion} is newer than this planner (${GULCH_SCHEMA_VERSION}).`);
  }
  const data = profile.data;
  if (!isPlainObject(data)) return fail('Gulch profile is missing its data object.');
  const missing = ['faction', 'race', 'class', 'build']
    .filter((field) => typeof data[field] !== 'string' || data[field] === '');
  if (missing.length) return fail(`Gulch profile is missing identity field(s): ${missing.join(', ')}.`);
  const selections = isPlainObject(data.selections) ? { ...data.selections } : {};
  const droppedSelections = [];
  if (opts.build && Array.isArray(opts.build.gear)) {
    const knownSlots = new Set(opts.build.gear.map((slot) => slot.id));
    for (const key of Object.keys(selections)) {
      if (!knownSlots.has(key)) { delete selections[key]; droppedSelections.push(key); }
    }
  }
  const plan = normalizePlan({
    faction: data.faction, race: data.race, classId: data.class, buildId: data.build,
    selections, checks: data.checks ?? {}, notes: typeof data.notes === 'string' ? data.notes : '',
    title: typeof profile.name === 'string' ? profile.name : '',
    ownerRosterId: opts.ownerRosterId ?? null,
  });
  if (!plan) return fail('Gulch profile identity could not be normalized.');
  return { ok: true, plan, report: { droppedSelections } };
}

// Import a tracker.html `wow19hordelock` state export. `opts.race` is
// required (the tracker never recorded one); `opts.core` when given is
// used to confirm the race is Horde; `opts.build` (the target warlock
// build) resolves gear/pick item names into selections.
export function importWow19Hordelock(text, opts = {}) {
  const parsedResult = parseJson(text, 'Tracker export');
  if (!parsedResult.ok) return fail(parsedResult.error);
  const state = parsedResult.parsed;
  if (!isPlainObject(state)) return fail('Tracker export is not a state object.');
  if (typeof opts.race !== 'string' || opts.race === '') {
    return fail('race-required: the tracker did not record a race — pick one (Orc, Undead or Troll) before importing.');
  }
  if (opts.core && opts.core.races && opts.core.races[opts.race]?.faction !== 'horde') {
    return fail(`Race ${opts.race} is not Horde; the tracker is a Horde warlock checklist.`);
  }
  const build = opts.build ?? null;
  const buildId = build?.id ?? opts.buildId ?? LEGACY_WARLOCK_BUILD_ID;
  const checks = {};
  const unmapped = [];
  const dropped = [];
  let mapped = 0;
  for (const [key, value] of Object.entries(state)) {
    // Gear ids are selections, not checks — handled below.
    if (key === 'picks' || key === '__celebrated' || value !== true || LEGACY_WARLOCK_GEAR_MAP[key]) continue;
    if (LEGACY_WARLOCK_DROPPED.has(key)) { dropped.push(key); continue; }
    if (LEGACY_WARLOCK_AMBIGUOUS[key]) {
      unmapped.push({ id: key, reason: LEGACY_WARLOCK_AMBIGUOUS[key] });
      continue;
    }
    const target = LEGACY_WARLOCK_CHECK_MAP[key];
    if (target) { checks[target] = true; mapped += 1; }
    else unmapped.push({ id: key, reason: 'no old→new mapping' });
  }
  const selections = {};
  const mappedGear = [];
  const unmappedGear = [];
  // Checked gear ids first, so an explicit gear pick overrides them.
  for (const key of Object.keys(state).filter((k) => state[k] === true)) {
    const item = LEGACY_WARLOCK_GEAR_MAP[key];
    if (!item) continue;
    const found = optionByItemName(build, item);
    if (found) { selections[found.slotId] = found.optionId; mappedGear.push(key); }
    else unmappedGear.push({ id: key, item, reason: build ? 'item not in target build' : 'no target build supplied' });
  }
  const unmappedPicks = [];
  const picks = isPlainObject(state.picks) ? state.picks : {};
  for (const [choiceId, optionId] of Object.entries(picks)) {
    if (optionId === 'base') continue;
    const slotId = LEGACY_WARLOCK_CHOICE_SLOTS[choiceId];
    const item = LEGACY_WARLOCK_PICK_ITEMS[choiceId]?.[optionId];
    if (!slotId || !item) { unmappedPicks.push({ choiceId, optionId, reason: 'unknown choice or option' }); continue; }
    const found = optionByItemName(build, item, slotId);
    if (found) selections[found.slotId] = found.optionId;
    else unmappedPicks.push({ choiceId, optionId, item, reason: build ? 'item not in target build slot' : 'no target build supplied' });
  }
  const plan = normalizePlan({
    faction: 'horde', race: opts.race, classId: 'warlock', buildId,
    selections, checks, title: 'Horde Warlock (legacy tracker)', notes: '',
  });
  if (!plan) return fail('Legacy tracker state could not be normalized.');
  return {
    ok: true, plan,
    report: { mapped, unmapped, dropped, mappedGear, unmappedGear, unmappedPicks },
  };
}

// Export a store plan in the wrapper format importPlanJson accepts.
// Bare plan JSON (as older builds exported) is still importable.
export function exportPlanJson(plan) {
  return JSON.stringify({
    app: TWINK_EXPORT_APP, schemaVersion: TWINK_EXPORT_SCHEMA_VERSION,
    exportedAt: new Date().toISOString(), plan,
  }, null, 2);
}

// Dispatching import: Gulch exports go through importGulchProfile;
// this app's own exports (wrapper or bare plan) go through
// normalizePlan. Returns { ok, plan, error?, report? }.
export function importPlanJson(text, opts = {}) {
  const parsedResult = parseJson(text, 'Plan export');
  if (!parsedResult.ok) return fail(parsedResult.error);
  const parsed = parsedResult.parsed;
  if (!isPlainObject(parsed)) return fail('Plan export is not an object.');
  if (parsed.app === 'gulch') return importGulchProfile(text, opts);
  const wrapperVersion = parsed.schemaVersion;
  if (typeof wrapperVersion === 'number' && wrapperVersion > TWINK_EXPORT_SCHEMA_VERSION) {
    return fail(`Schema version ${wrapperVersion} is newer than this planner (${TWINK_EXPORT_SCHEMA_VERSION}).`);
  }
  const rawPlan = isPlainObject(parsed.plan) ? parsed.plan : parsed;
  const plan = normalizePlan({
    ...rawPlan,
    ownerRosterId: opts.ownerRosterId ?? rawPlan.ownerRosterId ?? null,
  });
  if (!plan) return fail('Not a twink plan: identity fields (faction, race, classId, buildId) are missing or unusable.');
  return { ok: true, plan, report: { source: parsed.plan ? TWINK_EXPORT_APP : 'bare-plan' } };
}
