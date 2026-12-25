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
  if (matchMaps.version !== 1) err('match-maps.json', 'version must be 1');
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

if (errors.length) {
  console.error(`✗ ${errors.length} error(s):`);
  for (const e of errors.slice(0, 50)) console.error(`  - ${e}`);
  process.exit(1);
}
console.log(`✓ data/twink valid: ${CLASSES.length} classes, ${Object.values(buildCounts).reduce((a, b) => a + b, 0)} builds, ${Object.keys(core.races).length} races, match-maps mirror OK`);
