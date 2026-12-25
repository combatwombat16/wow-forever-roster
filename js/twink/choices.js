// Ported from the Gulch planner (../wow-pvp-twink/planner/js/choices.js),
// unmodified except for this header. Pure module: no DOM, no fetch.

// Gear-choice engine: derived state from raw selections + faction/build.
// Pure functions over data. No DOM. See TASKS.md A6: choices are stored as
// { [slotId]: optionId }; everything else is derived at render time.

export const DEFAULT_STATE = { faction: null, race: null, class: null, build: null, selections: {} };

/** Option ids filtered to the current faction (options without `factions` apply to both). */
export function factionOptions(slot, faction) {
  if (!faction) return slot.options;
  return slot.options.filter((o) => !o.factions || o.factions.includes(faction));
}

/** The selected option for a slot, or the first faction-valid one, or null. */
export function selectedOption(slot, selections, faction) {
  const valid = factionOptions(slot, faction);
  if (!valid.length) return null;
  const chosen = valid.find((o) => o.id === selections?.[slot.id]);
  return chosen ?? valid[0];
}

/**
 * Defaults honouring `defaultFor` ("faction:buildId") when the selection is unset
 * or invalid for the current faction/build. Returns a new selections object.
 */
export function applyDefaults(build, selections, faction) {
  const out = { ...(selections || {}) };
  for (const slot of build.gear || []) {
    const valid = factionOptions(slot, faction);
    if (!valid.length) continue;
    if (out[slot.id] && !valid.some((o) => o.id === out[slot.id])) delete out[slot.id];
    if (!out[slot.id]) {
      const preferred = valid.find((o) => (o.defaultFor || []).some((d) => d === `${faction}:${build.id}`));
      out[slot.id] = (preferred ?? valid[0]).id;
    }
  }
  return out;
}

/** Merge choice effects: hideTasks, added tasks, overrides, enchant overrides. */
export function resolveEffects(build, selections, faction) {
  const hidden = new Set();
  const added = [];
  const overrides = {};
  const enchantOverrides = {};
  const hiddenSlots = new Set();
  for (const slot of build.gear || []) {
    const opt = selectedOption(slot, selections, faction);
    const fx = opt?.effects;
    if (!fx) continue;
    for (const id of fx.hideTasks || []) hidden.add(id);
    for (const id of fx.hideSlots || []) hiddenSlots.add(id);
    if (fx.task) added.push(fx.task);
    Object.assign(overrides, fx.overrides || {});
    Object.assign(enchantOverrides, fx.enchant || {});
  }
  return { hidden, hiddenSlots, added, overrides, enchantOverrides };
}

/** Enchant display for a slot: choice override wins, else selected option's slug text. */
export function enchantForSlot(build, slot, selections, faction, effects) {
  const override = effects?.enchantOverrides?.[slot.slot];
  if (override) return override;
  const opt = selectedOption(slot, selections, faction);
  if (opt?.enchant) {
    const e = (build.enchants || []).find((x) => x.slug === opt.enchant);
    return e ? e.text : opt.enchant.replace(/-/g, ' ');
  }
  return null;
}

/** Full derived view of a build for a faction: gear rows + effective tasks. */
export function deriveBuildView(build, selections, faction) {
  const effectiveSelections = applyDefaults(build, selections, faction);
  const effects = resolveEffects(build, effectiveSelections, faction);
  const gear = (build.gear || []).filter((slot) => !effects.hiddenSlots.has(slot.id) && !effects.hiddenSlots.has(slot.slot.toLowerCase().replace(/[^a-z0-9]+/g, '-'))).map((slot) => ({
    slot,
    option: selectedOption(slot, effectiveSelections, faction),
    enchant: enchantForSlot(build, slot, effectiveSelections, faction, effects)
  }));
  const quests = (build.quests || []).filter((q) => !effects.hidden.has(q.id) && (!q.faction || q.faction === faction));
  const extraTasks = (build.extraTasks || []).filter((t) => !effects.hidden.has(t.id));
  const tasks = [...quests.map((q) => ({ ...q, kind: 'quest' })), ...extraTasks.map((t) => ({ ...t, kind: 'task' })), ...effects.added];
  return { selections: effectiveSelections, effects, gear, quests, extraTasks, tasks };
}
