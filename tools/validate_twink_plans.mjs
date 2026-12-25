#!/usr/bin/env node
// Validate data/twink-plans.json (migration T2.1): the single plan registry
// envelope, safe roster-id keys, known enums, manual-only checks, planner
// version, manualProgress shape, byte ceiling, and no URLs at all (records
// carry no links; citation URLs live in data/twink/*.json only).
// Usage: node tools/validate_twink_plans.mjs   (exit 1 with readable errors)
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const loadJson = (rel) => JSON.parse(readFileSync(join(root, rel), 'utf8'));

// plans-repo.js reads the PAT config from localStorage at import time; the
// validator needs no config, so give it an empty in-memory one.
globalThis.localStorage = {
  getItem: () => null,
  setItem: () => {},
  removeItem: () => {},
};

const { parseRegistryText, PLANS_MAX_BYTES, registryByteLength } = await import(
  new URL('../js/twink/plans-repo.js', import.meta.url).href);

const errors = [];
const rawText = readFileSync(join(root, 'data/twink-plans.json'), 'utf8');
if (registryByteLength(rawText) > PLANS_MAX_BYTES) {
  errors.push(`data/twink-plans.json: ${registryByteLength(rawText)} bytes exceeds the ${PLANS_MAX_BYTES}-byte ceiling`);
}
if (/https?:\/\//i.test(rawText)) errors.push('data/twink-plans.json: records carry no URLs');

// Planner catalog, so race/build enums are checked against the shipped data.
const core = loadJson('data/twink/core.json');
const classes = ['druid', 'hunter', 'mage', 'paladin', 'priest', 'rogue', 'shaman', 'warlock', 'warrior'];
const buildsByClass = new Map();
for (const cls of classes) buildsByClass.set(cls, new Set(loadJson(`data/twink/classes/${cls}.json`).builds.map((b) => b.id)));
const catalog = { races: new Set(Object.keys(core.races)), buildsByClass };

const result = parseRegistryText(rawText);
if (!result.ok) {
  errors.push(...result.errors.map((e) => `data/twink-plans.json: ${e}`));
} else {
  const revalidate = (await import(new URL('../js/twink/plans-repo.js', import.meta.url).href))
    .validateRegistry(JSON.parse(rawText), catalog);
  if (!revalidate.ok) errors.push(...revalidate.errors.map((e) => `data/twink-plans.json: ${e}`));
  else if (core.version && Object.values(revalidate.registry.plans).some(
    (r) => !r.deleted && r.plannerVersion !== core.version)) {
    console.log('  NOTE: some plans record an older plannerVersion than data/twink/core.json — kept, flagged stale (see analyzeRegistry), never deleted');
  }
}

if (errors.length) {
  console.error(`✗ ${errors.length} error(s):`);
  for (const e of errors.slice(0, 50)) console.error(`  - ${e}`);
  process.exit(1);
}
console.log(`✓ data/twink-plans.json valid: schema v1, ${Object.keys(result.registry.plans).length} entr${Object.keys(result.registry.plans).length === 1 ? 'y' : 'ies'}, under ${PLANS_MAX_BYTES} bytes`);
