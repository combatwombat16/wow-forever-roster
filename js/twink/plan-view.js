// plan-view.js — the single canonical view of a twink plan.
//
// Pure: no DOM, no fetch. Given a class-file build, the user's gear selections,
// a faction, and the shared data (core + consumables), it returns the one shape
// every consumer renders from — twink.html today, the roster detail view in
// Phase 2. The derivation itself is the ported gear-choice engine
// (choices.js: deriveBuildView); this module only normalizes its output into
// stable, checkable tasks:
//
//   * every checklist entry is { key, kind, section, id, ...display fields }
//     with key = `${kind}:${id}`, so a plan's `checks` map is
//     representation-independent of how the entry is rendered;
//   * gear slots carry the faction-filtered options and the selected option,
//     so a saved selection that is faction-invalid renders as "no selection"
//     instead of a phantom pick;
//   * enchants, quests, tasks, dungeons, reps and crafts all flow through
//     here, in a fixed order, so two renders of the same inputs are
//     deep-equal (the verify_twink harness asserts exactly that).
//
// Nothing here invents data: display fields are copied from the class files,
// and XP risk is whatever xp.js assesses from the same entities.

import { deriveBuildView, factionOptions } from './choices.js';
import { assess, XP_RISK_VALUES } from './xp.js';

// Copy only the display-relevant fields, in a fixed order. Unknown extra
// fields in the source data are dropped on purpose: the view is a contract,
// not a dump of the class file.
function pick(entity, fields) {
  const out = {};
  for (const field of fields) {
    if (entity[field] !== undefined) out[field] = entity[field];
  }
  return out;
}

const QUEST_FIELDS = [
  'name', 'zone', 'start', 'starts', 'minLevel', 'xpRisk', 'xpEvent',
  'mitigation', 'reward', 'rewards', 'gainsNote', 'rewardNote', 'detail',
  'chooseOneOf', 'faction', 'ftwMinLevel',
];
const TASK_FIELDS = ['tags', 'xpRisk', 'xpEvent', 'mitigation'];
const DUNGEON_FIELDS = ['name', 'purposes', 'purpose', 'xpEvent', 'xpRule'];
const REP_FIELDS = ['name', 'minRank', 'minRep', 'rewards', 'contact', 'xpNote', 'faction'];
const CRAFT_FIELDS = ['name', 'requires', 'alternateRequires', 'bop', 'factions'];
const CONSUMABLE_FIELDS = ['name', 'detail', 'classRestriction', 'factionRestriction', 'xpRisk', 'xpEvent', 'mitigation'];
const PREP_FIELDS = ['title', 'detail', 'xpRisk', 'xpEvent'];

function normalizeTask(task, section) {
  // Source tasks carry their wording in `t`/`s`; the view normalizes to
  // `text`/`sub` so renderers never have to know the source shorthand.
  return {
    key: `task:${task.id}`,
    kind: 'task',
    section: task.section ?? section,
    id: task.id,
    text: task.t ?? '',
    ...(task.s !== undefined ? { sub: task.s } : {}),
    ...pick(task, TASK_FIELDS),
  };
}

// Build the canonical plan view. `shared` is { core, consumables } (the two
// files fetched once per page load). Returns null when the inputs are not
// usable — a missing build or faction — rather than a half-built view.
export function buildPlanView(build, selections, faction, shared) {
  if (!build || typeof build.id !== 'string' || !faction || !shared?.core || !shared?.consumables) {
    return null;
  }
  const view = deriveBuildView(build, selections, faction);

  const slots = view.gear.map(({ slot, option, enchant }) => ({
    id: slot.id,
    slot: slot.slot,
    options: factionOptions(slot, faction),
    selected: option?.id ?? null,
    selectedOption: option ?? null,
    enchant: enchant ?? null,
  }));

  const tasks = [];
  const seen = new Set();
  const add = (entry) => {
    if (entry && !seen.has(entry.key)) {
      seen.add(entry.key);
      tasks.push(entry);
    }
  };

  for (const e of build.enchants ?? []) {
    add({
      key: `enchant:${e.id}`,
      kind: 'enchant',
      section: 'enchant',
      id: e.id,
      slot: e.slot,
      text: e.text,
      slug: e.slug,
    });
  }
  for (const q of view.quests) {
    add({ key: `quest:${q.id}`, kind: 'quest', section: 'quest', id: q.id, ...pick(q, QUEST_FIELDS) });
  }
  // extraTasks first, then tasks added by gear effects — the same order
  // the source wizard checked them. (view.tasks re-wraps quests as tasks
  // too, which is why it is not used here.)
  for (const t of [...view.extraTasks, ...view.effects.added]) {
    add(normalizeTask(t, 'now'));
  }
  for (const d of build.dungeons ?? []) {
    add({ key: `dungeon:${d.id}`, kind: 'dungeon', section: 'dungeon', id: d.id, ...pick(d, DUNGEON_FIELDS) });
  }
  for (const r of (build.reps ?? []).filter((x) => !x.faction || x.faction === faction)) {
    add({ key: `rep:${r.id}`, kind: 'rep', section: 'rep', id: r.id, ...pick(r, REP_FIELDS) });
  }
  for (const c of (build.professions?.crafts ?? []).filter((x) => !x.factions?.length || x.factions.includes(faction))) {
    add({ key: `craft:${c.item}`, kind: 'craft', section: 'craft', id: c.item, ...pick(c, CRAFT_FIELDS) });
  }
  for (const c of shared.consumables.items ?? []) {
    add({
      key: `consumable:${c.id}`,
      kind: 'consumable',
      section: 'wsg',
      id: c.id,
      ...pick(c, CONSUMABLE_FIELDS),
    });
  }
  for (const p of shared.core.preparation ?? []) {
    add({ key: `prep:${p.id}`, kind: 'prep', section: 'prep', id: p.id, ...pick(p, PREP_FIELDS) });
  }

  // Assess every entry at the twink level so a rendered badge never has to
  // re-derive risk from raw fields.
  for (const task of tasks) {
    task.risk = assess(task, { level: 19 }, shared.core).risk;
  }
  // The plan's overall risk is the worst single-task risk, in the order
  // xp.js lists the values (none < accept < turnin < kill < discovery
  // < marks < consumable).
  const risk = tasks.reduce(
    (worst, task) => XP_RISK_VALUES.indexOf(task.risk) > XP_RISK_VALUES.indexOf(worst) ? task.risk : worst,
    'none',
  );

  const talents = build.talents ?? {};
  return {
    buildId: build.id,
    classId: build.classId ?? null,
    faction,
    title: build.name,
    source: build.source ?? null,
    mapsTo: build.mapsTo ?? null,
    coverage: build.coverage ?? null,
    playstyle: build.playstyle ?? '',
    statPriority: build.statPriority ?? '',
    focusOn: build.focusOn ?? [],
    keyAbilities: build.keyAbilities ?? [],
    talents: {
      summary: talents.summaries?.[faction] ?? talents.summary ?? '',
      requires: talents.requires ?? '',
      points: talents.points ?? null,
      trees: talents.byFaction?.[faction] ?? talents.trees ?? {},
    },
    slots,
    tasks,
    risk,
    wsg: shared.core.wsg ?? null,
    rules: shared.core.globalRules ?? [],
    preparation: shared.core.preparation ?? [],
    consumables: shared.consumables.items ?? [],
  };
}

// The progress a plan has made against a view: checked task keys over the
// view's task keys. Gear selections are not checks — they are the plan's
// inputs, not its completions. Pure, so the wizard and Phase 2 agree.
export function planProgress(view, checks) {
  if (!view || !Array.isArray(view.tasks) || !checks) return { done: 0, total: 0, pct: 0 };
  const total = view.tasks.length;
  const done = view.tasks.filter((task) => checks[task.key] === true).length;
  return { done, total, pct: total ? Math.round((done / total) * 100) : 0 };
}

// A plan's display title from its identity fields, for saved-plan lists.
// Falls back gracefully when any field is missing (partial local state).
export function planTitle(plan, core, classData) {
  if (!plan) return 'Untitled plan';
  const raceName = plan.race ? (core?.races?.[plan.race]?.name ?? plan.race) : null;
  const className = plan.classId ? (classData?.[plan.classId]?.name ?? plan.classId) : null;
  const buildName = plan.buildId ? (classData?.[plan.classId]?.builds ?? []).find((b) => b.id === plan.buildId)?.name : null;
  return [raceName, className, buildName].filter(Boolean).join(' — ') || 'Untitled plan';
}
