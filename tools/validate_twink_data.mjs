#!/usr/bin/env node
// Validate data/twink/**/*.json: structure, unique ids, referential integrity,
// and that match-maps.json mirrors the class files it was generated from.
// Ported from the Gulch planner's tools/validate-data.mjs for the copied
// subset (core, consumables, classes/*.json) — items.json is not copied, so
// quest-reward references into it are not checked here.
// Usage: node tools/validate_twink_data.mjs   (exit 1 with readable errors)
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', 'data', 'twink');
const errors = [];
const err = (file, msg) => errors.push(`${file}: ${msg}`);
const load = (rel) => {
  try { return JSON.parse(readFileSync(join(root, rel), 'utf8')); }
  catch (e) { err(rel, `invalid JSON: ${e.message}`); return null; }
};
const XP_RISK = ['none', 'accept', 'turnin', 'kill', 'discovery', 'marks', 'consumable'];
const CLASSES = ['druid', 'hunter', 'mage', 'paladin', 'priest', 'rogue', 'shaman', 'warlock', 'warrior'];
const checkDup = (file, label, ids) => {
  const seen = new Set();
  for (const id of ids) { if (seen.has(id)) err(file, `duplicate ${label} id "${id}"`); seen.add(id); }
};

const core = load('core.json');
const consumables = load('consumables.json');
const matchMaps = load('match-maps.json');
const raceIds = new Set(Object.keys(core?.races || {}));
const factionIds = new Set(Object.keys(core?.factions || {}));

checkDup('consumables.json', 'consumable', (consumables?.items || []).map((i) => i.id));
for (const c of consumables?.items || []) {
  if (!XP_RISK.includes(c.xpRisk ?? 'none')) err('consumables.json', `consumable ${c.id} has bad xpRisk`);
  for (const r of c.classRestriction || []) if (!CLASSES.includes(r)) err('consumables.json', `${c.id}: unknown classRestriction ${r}`);
}
if (!core?.xpRiskValues?.length) err('core.json', 'missing xpRiskValues');
for (const [id, ev] of Object.entries(core?.xpEvents || {})) {
  if (!XP_RISK.includes(ev.risk)) err('core.json', `xpEvent ${id} has bad risk`);
}
for (const [id, race] of Object.entries(core?.races || {})) {
  if (!factionIds.has(race.faction)) err('core.json', `race ${id} has unknown faction ${race.faction}`);
}

const classFiles = readdirSync(join(root, 'classes')).filter((f) => f.endsWith('.json')).sort();
if (JSON.stringify(classFiles.map((f) => f.replace(/\.json$/, ''))) !== JSON.stringify(CLASSES)) {
  err('classes/', `expected exactly the 9 class files (${CLASSES.join(', ')}), found ${classFiles.join(', ')}`);
}

const buildCounts = {};
for (const file of classFiles) {
  const cls = file.replace(/\.json$/, '');
  const data = load(`classes/${file}`);
  if (!data || data.class !== cls) { err(`classes/${file}`, 'missing or mismatched class field'); continue; }
  if (!Array.isArray(data.builds) || !data.builds.length) { err(`classes/${file}`, 'no builds'); continue; }
  buildCounts[cls] = data.builds.length;
  checkDup(`classes/${file}`, 'build', data.builds.map((b) => b.id));
  for (const [faction, races] of Object.entries(data.factions || {})) {
    if (!factionIds.has(faction)) err(`classes/${file}`, `unknown faction ${faction}`);
    for (const race of races) if (!raceIds.has(race)) err(`classes/${file}`, `unknown race ${race}`);
  }
  for (const build of data.builds) {
    const rel = `classes/${file} (${build.id})`;
    if (!build.name || !build.source || !build.coverage) err(rel, 'missing name/source/coverage');
    if (!Array.isArray(build.gear) || !build.gear.length) err(rel, 'no gear slots');
    const enchantSlugs = new Set((build.enchants || []).map((e) => e.slug));
    checkDup(rel, 'quest', (build.quests || []).map((q) => q.id));
    checkDup(rel, 'enchant', (build.enchants || []).map((e) => e.id));
    checkDup(rel, 'task', (build.extraTasks || []).map((t) => t.id));
    for (const q of build.quests || []) {
      if (!XP_RISK.includes(q.xpRisk ?? 'none')) err(rel, `quest ${q.id} has bad xpRisk`);
      if (q.faction && !factionIds.has(q.faction)) err(rel, `quest ${q.id} has unknown faction ${q.faction}`);
    }
    for (const slot of build.gear || []) {
      checkDup(rel, 'option', (slot.options || []).map((o) => o.id));
      for (const o of slot.options || []) {
        if (o.enchant && !enchantSlugs.has(o.enchant)) err(rel, `${slot.id}/${o.id}: enchant slug ${o.enchant} not in build enchants`);
        for (const f of o.factions || []) if (!factionIds.has(f)) err(rel, `${slot.id}/${o.id}: unknown faction ${f}`);
      }
    }
  }
}

// match-maps.json must mirror the class files it was generated from.
if (matchMaps) {
  if (![1, 2].includes(matchMaps.version)) err('match-maps.json', 'version must be 1 or 2');
  // v2 evidence-matching sections (T3.2). A v2 file must carry complete,
  // internally consistent sections — match.js trusts them.
  if (matchMaps.version === 2) {
    for (const section of ['slotAliases', 'enchants', 'repTiers', 'wsgRepIds', 'professions', 'pvpRank']) {
      if (!(section in matchMaps)) err('match-maps.json', `v2 file is missing evidence section "${section}"`);
    }
    for (const [id, race] of Object.entries(matchMaps.races ?? {})) {
      if (!Array.isArray(race.battleNetNames) || !race.battleNetNames.includes(race.name)) err('match-maps.json', `race ${id} battleNetNames must include its display name`);
    }
    for (const [id, cls] of Object.entries(matchMaps.classes ?? {})) {
      if (!Array.isArray(cls.battleNetNames) || !cls.battleNetNames.includes(cls.name)) err('match-maps.json', `class ${id} battleNetNames must include its display name`);
    }
    const DETAIL_SLOTS = new Set(['Ammo', 'Back', 'Chest', 'Feet', 'Hands', 'Head', 'Legs', 'Main Hand', 'Neck', 'Off Hand', 'Ranged', 'Ring 1', 'Ring 2', 'Shirt', 'Shoulders', 'Tabard', 'Trinket 1', 'Trinket 2', 'Waist', 'Wrist']);
    for (const [plannerSlot, targets] of Object.entries(matchMaps.slotAliases ?? {})) {
      if (!Array.isArray(targets) || targets.length === 0) err('match-maps.json', `slotAliases.${plannerSlot} must be a non-empty array`);
      for (const t of targets) if (!DETAIL_SLOTS.has(t)) err('match-maps.json', `slotAliases.${plannerSlot} targets unknown detail slot "${t}"`);
    }
    for (const [slug, entry] of Object.entries(matchMaps.enchants ?? {})) {
      if (!entry || typeof entry !== 'object' || !entry.slots) err('match-maps.json', `enchants.${slug} has no slots`); else {
        for (const [slot, strings] of Object.entries(entry.slots)) {
          if (!matchMaps.slotAliases?.[slot]) err('match-maps.json', `enchants.${slug} uses unmapped slot "${slot}"`);
          if (!Array.isArray(strings) || strings.length === 0 || strings.some((s) => typeof s !== 'string' || !s)) err('match-maps.json', `enchants.${slug}.${slot} must list exact display strings`);
        }
      }
    }
    const LADDER = ['Hated', 'Hostile', 'Unfriendly', 'Neutral', 'Friendly', 'Honored', 'Revered', 'Exalted'];
    if (JSON.stringify(Object.keys(matchMaps.repTiers ?? {})) !== JSON.stringify(LADDER) || LADDER.some((n, i) => matchMaps.repTiers[n] !== i)) err('match-maps.json', 'repTiers must be the 8-rung ladder in order');
    const wsgFactionNames = new Set(Object.values(core?.wsg?.reps ?? {}).map((r) => r.factionName));
    for (const [id, entry] of Object.entries(matchMaps.wsgRepIds ?? {})) {
      if (!entry || (!('minRep' in entry) && !('minRank' in entry))) err('match-maps.json', `wsgRepIds.${id} needs minRep or minRank`);
      if (entry.minRep && !(entry.minRep in (matchMaps.repTiers ?? {}))) err('match-maps.json', `wsgRepIds.${id} minRep "${entry.minRep}" not in repTiers`);
      if (entry.factionName && !wsgFactionNames.has(entry.factionName)) err('match-maps.json', `wsgRepIds.${id} factionName "${entry.factionName}" not in core.wsg.reps`);
    }
    for (const cls of CLASSES) {
      for (const b of load(`classes/${cls}.json`)?.builds ?? []) {
        for (const r of b.reps ?? []) if (!r.minRep && !r.minRank && !matchMaps.wsgRepIds?.[r.id]) err(`data/twink/classes/${cls}.json`, `build ${b.id} rep ${r.id} has no minRep/minRank and no wsgRepIds entry`);
      }
    }
    for (const [slug, names] of Object.entries(matchMaps.professions?.nameAliases ?? {})) {
      if (!Array.isArray(names) || names.length === 0 || names.some((n) => typeof n !== 'string' || n === n.toLowerCase())) err('match-maps.json', `professions.nameAliases.${slug} must list Battle.net display names`);
    }
    if (matchMaps.professions?.skillRule !== 'highest-maxSkillPoints-tier') err('match-maps.json', 'professions.skillRule must be highest-maxSkillPoints-tier');
    if (matchMaps.pvpRank?.field !== 'progress.pvp.pvpRank') err('match-maps.json', 'pvpRank.field must be progress.pvp.pvpRank');
  }
  for (const cls of CLASSES) {
    const mapped = matchMaps.classes?.[cls];
    if (!mapped) { err('match-maps.json', `missing class ${cls}`); continue; }
    const data = load(`classes/${cls}.json`);
    const ids = (data?.builds || []).map((b) => b.id);
    if (JSON.stringify((mapped.builds || []).map((b) => b.id)) !== JSON.stringify(ids)) {
      err('match-maps.json', `class ${cls}: build ids do not mirror classes/${cls}.json`);
    }
    for (const b of mapped.builds || []) {
      const src = (data?.builds || []).find((x) => x.id === b.id);
      if (src && (src.mapsTo ?? null) !== (b.mapsTo ?? null)) err('match-maps.json', `class ${cls} build ${b.id}: mapsTo drifted`);
    }
  }
  for (const [raceId, race] of Object.entries(core?.races || {})) {
    const expected = CLASSES.filter((cls) => (load(`classes/${cls}.json`)?.factions?.[race.faction] || []).includes(raceId));
    if (JSON.stringify(matchMaps.raceClasses?.[raceId]) !== JSON.stringify(expected)) {
      err('match-maps.json', `raceClasses.${raceId} does not mirror class-file factions`);
    }
  }
  const totalBuilds = Object.values(matchMaps.classes || {}).reduce((n, c) => n + (c.builds?.length || 0), 0);
  if (totalBuilds !== 74) err('match-maps.json', `expected 74 mapped builds, found ${totalBuilds}`);
}

// Item identity map (T3.1): copied from the source repo's generated artifact.
// Schema, provenance, disjointness and planner-gear coverage, re-checked here
// so the shipped copy cannot drift from the class files.
{
  const identity = load('item-identity.json');
  if (!identity || identity.version !== 1) err('item-identity.json', 'version must be 1');
  if (!identity?.items || typeof identity.items !== 'object' || !Array.isArray(identity?.unresolved)) err('item-identity.json', 'needs items object and unresolved array');
  const gearNames = new Set();
  for (const cls of CLASSES) for (const b of load(`classes/${cls}.json`)?.builds ?? []) for (const s of b.gear ?? []) for (const o of s.options ?? []) if (o.item) gearNames.add(o.item);
  const seenIds = new Map();
  for (const [key, entry] of Object.entries(identity?.items ?? {})) {
    const label = `item-identity.json ${key}`;
    if (!Number.isInteger(entry?.itemId) || entry.itemId <= 0) err(label, 'itemId must be a positive integer');
    if (!gearNames.has(entry?.name)) err(label, `name "${entry?.name}" is not a planner gear name`);
    if (entry?.name === 'Empty') err(label, 'placeholder Empty must never be mapped');
    if (entry?.provenance !== `https://forevertwinking.com/items/${entry?.itemId}`) err(label, 'provenance must be the own-page /items/<itemId> URL');
    if (entry?.slug !== key) err(label, 'slug must equal its map key');
    if (seenIds.has(entry?.itemId)) err(label, `itemId ${entry.itemId} also mapped for "${seenIds.get(entry.itemId)}"`);
    seenIds.set(entry?.itemId, entry?.name);
  }
  const unresolvedNames = new Set((identity?.unresolved ?? []).map((u) => u.name));
  for (const name of gearNames) if (!Object.values(identity?.items ?? {}).some((e) => e.name === name) && !unresolvedNames.has(name)) err('item-identity.json', `gear name "${name}" is neither mapped nor unresolved`);
  for (const name of Object.values(identity?.items ?? {}).map((e) => e.name)) if (unresolvedNames.has(name)) err('item-identity.json', `name "${name}" is both mapped and unresolved`);
  if (identity?.coverage && identity.coverage.mapped !== Object.keys(identity.items ?? {}).length) err('item-identity.json', 'coverage.mapped disagrees with items');
}

if (errors.length) {
  console.error(`✗ ${errors.length} error(s):`);
  for (const e of errors.slice(0, 50)) console.error(`  - ${e}`);
  process.exit(1);
}
console.log(`✓ data/twink valid: ${CLASSES.length} classes, ${Object.values(buildCounts).reduce((a, b) => a + b, 0)} builds, ${Object.keys(core.races).length} races, match-maps mirror OK`);
