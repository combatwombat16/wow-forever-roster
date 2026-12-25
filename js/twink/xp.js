// Ported from the Gulch planner (../wow-pvp-twink/planner/js/xp.js), unmodified
// except for this header. Pure module: no DOM, no fetch — the twink plan view
// and the verify_twink harness both import it directly.

// XP-risk model. Single source of truth for every XP warning in the UI.
// All rules come from data/core.json (xpRiskValues, xpEvents, globalRules).
// Pure functions — no DOM. The engine only *recommends* mitigations; it never
// disables a task: the player may still need the item (A4).

export const XP_RISK_VALUES = ['none', 'accept', 'turnin', 'kill', 'discovery', 'marks', 'consumable'];

/** Risk level of a task/option: explicit xpRisk, else derived from xpEvent. */
export function riskOf(entity, core) {
  if (!entity) return 'none';
  if (entity.xpRisk && XP_RISK_VALUES.includes(entity.xpRisk)) return entity.xpRisk;
  const ev = entity.xpEvent && core?.xpEvents?.[entity.xpEvent];
  return ev?.risk ?? 'none';
}

/**
 * Compute whether an action is dangerous at the current character state.
 * state: { level: number, xpIntoLevel?: number, xpToNext?: number }
 * Returns { risk, safe: boolean, reason: string, mitigation?: string }.
 * Safe = no XP awarded, or enough room to absorb it, or a mitigation applies.
 */
export function assess(action, state, core) {
  const risk = riskOf(action, core);
  const level = state?.level ?? 19;
  const mitigation = action.mitigation ?? null;
  const room = (state?.xpToNext ?? 0) - (state?.xpIntoLevel ?? 0);
  const reasonFor = {
    none: 'No XP awarded.',
    accept: 'Quest accept grants a small amount of XP.',
    turnin: 'Quest turn-in grants XP. Complete quests early, then hold turn-ins.',
    kill: 'Killing this mob may grant XP. Use a level-13 helper to pull and kill it.',
    discovery: 'Discovering this zone grants XP. Explore it before level 18.',
    marks: 'Turning in Warlord marks grants XP. Hold turn-ins until the level cap is safe.',
    consumable: 'Using this item grants XP. Hold until fully geared (planner policy: never at risk of 19).'
  };
  // Helper mitigation: a level-13 helper kills the mob, so the player gains no XP.
  const helperSafe = risk === 'kill' && !!mitigation?.toLowerCase().includes('level-13 helper');
  const heldSafe = (risk === 'turnin' || risk === 'accept') && !!mitigation?.toLowerCase().includes('hold');
  const roomSafe = risk !== 'none' && room > 0 && (state.xpIntoLevel ?? 0) < (state.xpToNext ?? 1) / 2;
  const safe = risk === 'none' || helperSafe || heldSafe || roomSafe;
  return { risk, safe, reason: reasonFor[risk] || risk, mitigation: mitigation || core?.xpEvents?.[action.xpEvent]?.mitigation || null };
}

/** Risk badge descriptor for rendering: { level, label, tone }. */
export function riskBadge(risk) {
  const labels = { none: 'Safe', accept: 'Accept: XP', turnin: 'Turn-in: XP', kill: 'Kill: XP', discovery: 'Discovery: XP', marks: 'Marks: XP', consumable: 'Consumable: XP' };
  return { level: risk, label: labels[risk] || risk, tone: risk === 'none' ? 'safe' : risk === 'accept' ? 'low' : 'high' };
}

/** Global rules (minLevel, stay-19, helper-13, save-turnins, explore-early, …) */
export function globalRules(core) {
  return core?.globalRules ?? [];
}
