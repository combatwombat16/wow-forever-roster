// match.js — evidence matching: planner view vs. a synced Battle.net detail.
//
// Pure: no DOM, no fetch. Inputs are the canonical plan view (plan-view.js),
// a character bundle built from a synced detail file (schemaVersion 3) plus
// its manifest row, the v2 evidence maps (data/twink/match-maps.json) and the
// item-identity map (data/twink/item-identity.json). Outputs are evidence,
// never edits: auto-satisfied kinds (enchants, reps, PvP ranks) are flagged
// here and rendered as evidence; `checks` stay manual-only, so an auto flag
// never writes to the plan, the draft or the registry.
//
// Matching rules, in order of strength:
//
//   gear    itemId (identity map) first, then exact normalized name + slot
//           compatibility, and only when the name is unambiguous. `Empty`
//           never matches. A setWith option is equipped only when every
//           companion item is also equipped.
//   enchant exact Battle.net display strings from match-maps.enchants —
//           never substring or stat matching; unmapped slugs/slots stay
//           manual.
//   rep    WSG tier via match-maps.repTiers against the detail standing
//           tier; PvP rank via progress.pvp.pvpRank only — honorable kills
//           never satisfy a rank.
//   craft  informational only: skill-met and recipe-known chips, never auto.
//   quest  equipped chip only, never auto.
//   level  above 19 is a warning (alt-reference), never a failure; below a
//           task's minLevel is informational.
//
// Missing sidecars, unresolved identity (race/class not resolvable through
// the maps, or mismatched) and missing detail all disable auto-matching
// instead of guessing. Staleness uses the roster's 36-hour freshness rule
// (js/data.js isSidecarFresh), mirrored here as SIDECAR_FRESH_HOURS.

import { planProgress } from './plan-view.js';

export const SIDECAR_FRESH_HOURS = 36;

export function slugify(value) {
  return String(value ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

export function normalizeName(value) {
  return String(value ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

export function parseRequires(text) {
  const m = /^([a-z][a-z-]*):(\d+)$/.exec(String(text ?? '').trim());
  return m ? { profession: m[1], minSkill: Number(m[2]) } : null;
}

// Current skill for a multi-tier profession: the skillPoints of the tier
// with the largest maxSkillPoints (the highest progression tier reached).
// Never max() across tiers — a character at 60/150 in the next tier has
// skill 60, not the 75/75 it finished below.
export function currentSkill(profession) {
  const tiers = Array.isArray(profession?.tiers) ? profession.tiers : [];
  if (!tiers.length) return null;
  let best = null;
  for (const tier of tiers) {
    if (typeof tier.skillPoints !== 'number' || typeof tier.maxSkillPoints !== 'number') continue;
    if (!best || tier.maxSkillPoints > best.maxSkillPoints) best = tier;
  }
  return best ? best.skillPoints : null;
}

function resolveByBattleNetNames(table, displayName) {
  if (!displayName) return null;
  for (const [id, entry] of Object.entries(table ?? {})) {
    if (Array.isArray(entry?.battleNetNames) && entry.battleNetNames.includes(displayName)) return id;
  }
  return null;
}

// Resolve a plan's race/class against a manifest row's display names through
// the v2 battleNetNames maps. Anything unresolved or mismatched disables
// auto-matching rather than guessing.
export function resolveIdentity(maps, planIdentity, manifestRow) {
  if (!manifestRow || typeof manifestRow !== 'object') return { ok: false, reason: 'identity-missing' };
  const raceId = resolveByBattleNetNames(maps?.races, manifestRow.race);
  if (!raceId) return { ok: false, reason: 'race-unresolved' };
  const classId = resolveByBattleNetNames(maps?.classes, manifestRow.class);
  if (!classId) return { ok: false, reason: 'class-unresolved' };
  if (planIdentity?.raceId && raceId !== planIdentity.raceId) return { ok: false, reason: 'race-mismatch' };
  if (planIdentity?.classId && classId !== planIdentity.classId) return { ok: false, reason: 'class-mismatch' };
  return { ok: true, raceId, classId };
}

// Build the evidence bundle from a manifest row + synced detail file.
// detailLoaded is the caller's statement that the detail file itself was
// fetched; when false, gear/professions/reputations/pvp are empty and the
// matcher reports unavailable instead of inventing evidence.
export function buildCharacterBundle({ manifestRow = null, detail = null, detailLoaded = false, fetchedAt = null, now = Date.now() } = {}) {
  const gear = detailLoaded && Array.isArray(detail?.gear)
    ? detail.gear.filter((g) => g && typeof g.name === 'string' && typeof g.slot === 'string')
        .map((g) => ({ slot: g.slot, name: g.name, itemId: Number.isInteger(g.itemId) ? g.itemId : null, enchants: Array.isArray(g.enchants) ? g.enchants.filter((e) => typeof e === 'string') : [] }))
    : [];
  const professions = [];
  if (detailLoaded && detail?.professions && typeof detail.professions === 'object') {
    for (const section of ['primaries', 'secondaries']) {
      for (const prof of detail.professions[section] ?? []) {
        if (!prof || typeof prof.name !== 'string') continue;
        const recipes = new Set();
        for (const tier of prof.tiers ?? []) {
          for (const recipe of tier.knownRecipes ?? []) {
            if (typeof recipe.name === 'string') recipes.add(normalizeName(recipe.name));
          }
        }
        professions.push({ name: prof.name, skill: currentSkill(prof), recipes: [...recipes] });
      }
    }
  }
  const reputations = detailLoaded && Array.isArray(detail?.reputations)
    ? detail.reputations.filter((r) => typeof r?.factionName === 'string' && Number.isInteger(r?.standing?.tier))
        .map((r) => ({ factionName: r.factionName, tier: r.standing.tier, name: r.standing.name ?? null }))
    : [];
  const pvp = detailLoaded && detail?.progress?.pvp
    ? { honorableKills: detail.progress.pvp.honorableKills ?? null, pvpRank: detail.progress.pvp.pvpRank ?? null }
    : { honorableKills: null, pvpRank: null };
  // Manifest rows carry race/class as display-name objects (or, on some
  // rows, plain strings); normalize once so identity resolution sees one
  // shape. This is the same normalization roster-data.js manifestIdentity
  // applies — keep the two in step.
  const displayName = (v) => (typeof v === 'string' && v ? v : (typeof v?.name === 'string' && v.name ? v.name : null));
  const race = displayName(manifestRow?.race);
  const className = displayName(manifestRow?.class);
  const level = Number.isInteger(manifestRow?.level) ? manifestRow.level : null;
  // Freshness is only assessable when the caller passes the manifest row's
  // fetchedAt; detail files themselves carry no sync timestamp. Unknown
  // freshness (null) must not masquerade as stale.
  const fresh = fetchedAt ? (now - Date.parse(fetchedAt)) <= SIDECAR_FRESH_HOURS * 3600 * 1000 : null;
  return { rosterId: manifestRow?.id ?? null, level, race, className, manifestRow: manifestRow ? { id: manifestRow?.id ?? null, race, class: className, level } : null, detailLoaded, fetchedAt, fresh, gear, professions, reputations, pvp };
}

function slotTargets(maps, plannerSlot) {
  const targets = maps?.slotAliases?.[plannerSlot];
  return Array.isArray(targets) && targets.length ? targets : [];
}

function identityForName(identity, name) {
  if (!identity?.items) return null;
  return identity.items[slugify(name)] ?? null;
}

// Equipped test for one gear option. Returns { status, gear } with status
// 'id' | 'name' | 'ambiguous' | 'none'. Companion (setWith) requirements
// are applied by the caller, which has the whole view.
function optionEquipped(bundle, option, targets, identity) {
  if (!option || typeof option.item !== 'string' || option.item === 'Empty' || !targets.length) return { status: 'none', gear: null };
  const entry = identityForName(identity, option.item);
  if (entry && Number.isInteger(entry.itemId)) {
    const hits = bundle.gear.filter((g) => g.itemId === entry.itemId && targets.includes(g.slot));
    if (hits.length === 1) return { status: 'id', gear: hits[0] };
    if (hits.length > 1) return { status: 'ambiguous', gear: null };
    return { status: 'none', gear: null };
  }
  const wanted = normalizeName(option.item);
  const hits = bundle.gear.filter((g) => normalizeName(g.name) === wanted && targets.includes(g.slot));
  if (hits.length === 1) return { status: 'name', gear: hits[0] };
  if (hits.length > 1) return { status: 'ambiguous', gear: null };
  return { status: 'none', gear: null };
}

function companionEquipped(bundle, companionName, identity) {
  if (!companionName || typeof companionName !== 'string') return false;
  const entry = identityForName(identity, companionName);
  if (entry && Number.isInteger(entry.itemId)) return bundle.gear.some((g) => g.itemId === entry.itemId);
  const wanted = normalizeName(companionName);
  const hits = bundle.gear.filter((g) => normalizeName(g.name) === wanted);
  return hits.length === 1;
}

export function enchantEvidence(entry, bundle, maps) {
  const mapped = maps?.enchants?.[entry.slug];
  if (!mapped?.slots) return { auto: false, status: 'unavailable', reason: 'unmapped-enchant' };
  const exact = mapped.slots[entry.slot];
  if (!Array.isArray(exact) || !exact.length) return { auto: false, status: 'unavailable', reason: 'unmapped-slot' };
  const targets = slotTargets(maps, entry.slot);
  if (!targets.length) return { auto: false, status: 'unavailable', reason: 'unmapped-slot' };
  for (const slot of targets) {
    for (const piece of bundle.gear.filter((g) => g.slot === slot)) {
      for (const enchant of piece.enchants) {
        if (exact.includes(enchant)) return { auto: true, status: 'auto', gear: piece };
      }
    }
  }
  return { auto: false, status: 'not-equipped' };
}

export function repEvidence(entry, view, bundle, maps, core) {
  const mapped = maps?.wsgRepIds?.[entry.id] ?? {};
  const minRep = entry.minRep ?? mapped.minRep ?? null;
  const minRank = entry.minRank ?? mapped.minRank ?? null;
  if (minRank != null) {
    if (bundle.pvp.pvpRank == null) return { auto: false, status: 'unavailable', reason: 'no-pvp-data' };
    return bundle.pvp.pvpRank >= minRank
      ? { auto: true, status: 'auto', current: bundle.pvp.pvpRank, required: minRank }
      : { auto: false, status: 'below', current: bundle.pvp.pvpRank, required: minRank };
  }
  if (!minRep) return { auto: false, status: 'unavailable', reason: 'no-requirement' };
  // core.wsg.reps is an array of { faction, factionName, contact }.
  const factionName = mapped.factionName ?? (Array.isArray(core?.wsg?.reps) ? core.wsg.reps.find((r) => r.faction === view.faction)?.factionName ?? null : null);
  if (!factionName || !(minRep in (maps?.repTiers ?? {}))) return { auto: false, status: 'unavailable', reason: 'unresolved-rep' };
  const standing = bundle.reputations.find((r) => r.factionName === factionName);
  if (!standing) return { auto: false, status: 'unavailable', reason: 'no-standing' };
  return standing.tier >= maps.repTiers[minRep]
    ? { auto: true, status: 'auto', current: standing.name ?? standing.tier, required: minRep }
    : { auto: false, status: 'below', current: standing.name ?? standing.tier, required: minRep };
}

function professionBySlug(bundle, maps, slug) {
  const displayNames = maps?.professions?.nameAliases?.[slug] ?? [];
  return bundle.professions.find((p) => displayNames.includes(p.name)) ?? null;
}

export function craftEvidence(entry, bundle, maps) {
  const requirements = [entry.requires, entry.alternateRequires]
    .map(parseRequires).filter(Boolean);
  const checks = requirements.map((req) => {
    const prof = professionBySlug(bundle, maps, req.profession);
    const skillMet = prof?.skill != null && prof.skill >= req.minSkill;
    const recipeKnown = prof?.recipes.includes(normalizeName(entry.name)) ?? false;
    return { profession: req.profession, minSkill: req.minSkill, skill: prof?.skill ?? null, skillMet, recipeKnown };
  });
  return { info: true, auto: false, checks, skillMet: checks.some((c) => c.skillMet), recipeKnown: checks.some((c) => c.recipeKnown) };
}

function rewardEquipped(bundle, rewardSlug, identity) {
  const entry = identity?.items?.[rewardSlug] ?? null;
  if (entry && Number.isInteger(entry.itemId)) {
    return bundle.gear.some((g) => g.itemId === entry.itemId) ? { equipped: true, via: 'id' } : { equipped: false, via: null };
  }
  const hits = bundle.gear.filter((g) => slugify(g.name) === rewardSlug);
  return hits.length ? { equipped: true, via: 'name' } : { equipped: false, via: null };
}

export function matchPlan(view, bundle, { maps = null, identity = null, core = null, checks = {}, raceId = null } = {}) {
  if (!view || !Array.isArray(view.tasks)) return { available: false, reason: 'no-view', gear: [], evidence: {}, warnings: [] };
  const warnings = [];
  if (!bundle || !bundle.detailLoaded) {
    return { available: false, reason: 'detail-unavailable', gear: [], evidence: {}, warnings: [{ code: 'detail-unavailable', message: 'No synced detail file for this character yet — evidence matching is unavailable.' }] };
  }
  {
    const identityResult = resolveIdentity(maps, { raceId, classId: view.classId }, bundle.manifestRow);
    const autoAllowed = identityResult.ok;
    if (!identityResult.ok) {
      warnings.push({ code: `identity-${identityResult.reason}`, message: `Identity could not be resolved (${identityResult.reason}) — auto-matching is disabled; equipped chips are still shown.` });
    }
    if (bundle.level != null && bundle.level > 19) {
      warnings.push({ code: 'alt-reference', message: `Character is level ${bundle.level} — this plan is a level-19 reference; auto evidence still applies, but XP risk has passed.` });
    }
    if (bundle.fresh === false) {
      warnings.push({ code: 'stale', message: 'Synced data is older than 36 hours — evidence may lag the character.' });
    }

    const gear = view.slots.map((slot) => {
      const targets = slotTargets(maps, slot.slot);
      const matchedOptions = [];
      for (const option of slot.options ?? []) {
        const found = optionEquipped(bundle, option, targets, identity);
        let status = found.status;
        if (status === 'id' || status === 'name') {
          const companions = Array.isArray(option.setWith) ? option.setWith : [];
          const companionsOk = companions.length ? companions.every((c) => companionEquipped(bundle, c, identity)) : true;
          if (!companionsOk) status = 'set-incomplete';
        }
        matchedOptions.push({ optionId: option.id, item: option.item, status, gear: found.gear ?? null });
      }
      const selected = matchedOptions.find((m) => m.optionId === slot.selected) ?? null;
      const equipped = selected ? selected.status === 'id' || selected.status === 'name'
        : matchedOptions.some((m) => m.status === 'id' || m.status === 'name');
      return { slot: slot.slot, equipped, selected, options: matchedOptions };
    });

    const evidence = {};
    for (const task of view.tasks) {
      const entry = { auto: false, manualOnly: false, levelInfo: null };
      if (task.minLevel != null && bundle.level != null) {
        entry.levelInfo = bundle.level < task.minLevel ? 'too-low' : 'level-ok';
      }
      if (task.kind === 'enchant') {
        Object.assign(entry, enchantEvidence(task, bundle, maps));
        if (!autoAllowed) entry.auto = false;
      } else if (task.kind === 'rep') {
        Object.assign(entry, repEvidence(task, view, bundle, maps, core));
        if (!autoAllowed) entry.auto = false;
      } else if (task.kind === 'craft') {
        Object.assign(entry, craftEvidence(task, bundle, maps));
      } else if (task.kind === 'quest') {
        const rewards = [...(task.rewards ?? []), ...(task.chooseOneOf ?? [])];
        const slugs = rewards.length ? rewards : (task.reward ? [task.reward] : []);
        const hits = slugs.map((slug) => ({ slug, ...rewardEquipped(bundle, slug, identity) }));
        entry.equipped = hits.some((h) => h.equipped);
        entry.rewardHits = hits;
      } else {
        entry.manualOnly = true;
      }
      evidence[task.key] = entry;
    }

    const manual = planProgress(view, checks ?? {});
    const autoKeys = new Set(Object.entries(evidence).filter(([, e]) => e.auto).map(([k]) => k));
    const combinedDone = view.tasks.filter((t) => (checks ?? {})[t.key] === true || autoKeys.has(t.key)).length;
    const equippedSlots = gear.filter((g) => g.equipped).length;
    return {
      available: true,
      identity: identityResult,
      autoAllowed,
      gear,
      evidence,
      warnings,
      progress: {
        manual: { done: manual.done, total: manual.total, pct: manual.pct },
        auto: { done: autoKeys.size, total: manual.total, pct: manual.total ? Math.round((autoKeys.size / manual.total) * 100) : 0 },
        combined: { done: combinedDone, total: manual.total, pct: manual.total ? Math.round((combinedDone / manual.total) * 100) : 0 },
        gear: { equippedSlots, totalSlots: gear.length },
      },
      bundle: { rosterId: bundle.rosterId, level: bundle.level, fresh: bundle.fresh, fetchedAt: bundle.fetchedAt },
    };
  }
}
