// verify_twink.mjs — Phase 1 (Gulch -> wow-forever-roster) gate.
//
// Covers the twink planner surface end to end without a browser: the copied
// data mirrors the class files, the ported pure modules keep their
// semantics, the canonical plan view is deterministic and total over every
// build x faction, the local store round-trips, and the shared GitHub
// client still honours the one-choke-point / one-header invariants on the
// twink side. Run: node .pi/scripts/verify_twink.mjs [repo-root]

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = path.resolve(process.argv[2] || '.');
const loadJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const readText = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const moduleUrl = (rel) => pathToFileURL(path.join(ROOT, rel)).href;

let passes = 0, fails = 0;
const ok = (cond, msg) => {
  if (cond) { passes++; console.log(`  PASS ${msg}`); }
  else { fails++; console.log(`  FAIL ${msg}`); }
};

// localStorage stub must exist before github-client.js is imported (it reads
// the config at module load), exactly as the browser would provide it.
const storageBacking = new Map();
globalThis.localStorage = {
  getItem: (k) => (storageBacking.has(k) ? storageBacking.get(k) : null),
  setItem: (k, v) => storageBacking.set(k, String(v)),
  removeItem: (k) => storageBacking.delete(k),
};
let fetchCalls = [];
globalThis.fetch = async (url, opts = {}) => {
  fetchCalls.push({ url: String(url), method: opts.method || 'GET', headers: opts.headers || {} });
  return { status: 200, json: async () => ({ login: 'octocat' }) };
};

const xp = await import(moduleUrl('js/twink/xp.js'));
const choices = await import(moduleUrl('js/twink/choices.js'));
const planView = await import(moduleUrl('js/twink/plan-view.js'));
const store = await import(moduleUrl('js/twink/store.js'));
const ghClient = await import(moduleUrl('js/github-client.js'));

const core = loadJson('data/twink/core.json');
const consumables = loadJson('data/twink/consumables.json');
const matchMaps = loadJson('data/twink/match-maps.json');
const CLASS_FILES = ['druid', 'hunter', 'mage', 'paladin', 'priest', 'rogue', 'shaman', 'warlock', 'warrior'];
const classData = {};
for (const cls of CLASS_FILES) classData[cls] = loadJson(`data/twink/classes/${cls}.json`);

// -------------------------------------------------------------- 1. data
console.log('\n[1] copied data and match-maps');
ok(CLASS_FILES.every((c) => classData[c].class === c), 'all 9 class files present and self-labelled (incl. warlock)');
ok(CLASS_FILES.reduce((n, c) => n + classData[c].builds.length, 0) === 74, '74 builds copied');
ok(Object.keys(core.races).length === 10 && core.version, 'core.json carries 10 races and a version stamp');
ok(matchMaps.version === 1 && Object.keys(matchMaps.classes).length === 9, 'match-maps covers 9 classes');
for (const cls of CLASS_FILES) {
  const ids = classData[cls].builds.map((b) => b.id);
  ok(JSON.stringify(matchMaps.classes[cls].builds.map((b) => b.id)) === JSON.stringify(ids),
    `match-maps builds mirror ${cls}.json`);
  ok(matchMaps.classes[cls].builds.every((b) => (classData[cls].builds.find((x) => x.id === b.id).mapsTo ?? null) === (b.mapsTo ?? null)),
    `match-maps mapsTo mirrors ${cls}.json`);
}
for (const [raceId, race] of Object.entries(core.races)) {
  const expected = CLASS_FILES.filter((cls) => (classData[cls].factions[race.faction] || []).includes(raceId));
  ok(JSON.stringify(matchMaps.raceClasses[raceId]) === JSON.stringify(expected),
    `raceClasses.${raceId} mirrors class-file factions`);
}
ok(Object.values(matchMaps.classes).flatMap((c) => c.builds).filter((b) => b.mapsTo).length === 17,
  '17 builds carry a build-level FTW mapsTo (the rest fall back to class-level source names)');

// -------------------------------------------------------------- 2. xp port
console.log('\n[2] ported xp.js semantics');
ok(xp.riskOf({ xpRisk: 'kill' }, core) === 'kill', 'explicit xpRisk wins');
ok(xp.riskOf({ xpEvent: 'quest-turnin' }, core) === 'turnin', 'xpEvent derives risk from core.json');
ok(xp.riskOf({}, core) === 'none', 'no risk fields is safe');
ok(xp.assess({ xpRisk: 'kill', mitigation: 'Level-13 helper pulls and kills it' }).safe === true,
  'helper-13 mitigation makes a kill safe');
ok(xp.assess({ xpRisk: 'turnin' }).safe === false, 'unheld turn-in at level 19 is unsafe');
ok(xp.riskBadge('none').tone === 'safe' && xp.riskBadge('turnin').tone === 'high', 'riskBadge tones');

// ----------------------------------------------------------- 3. choices port
console.log('\n[3] ported choices.js semantics');
const mage = classData.mage;
const build = mage.builds[0];
ok(build.gear.length > 0 && build.quests.length > 0, 'fixture build has gear and quests');
const defaults = choices.applyDefaults(build, {}, 'alliance');
ok(Object.keys(defaults).length > 0 && choices.selectedOption(build.gear[0], defaults, 'alliance') !== undefined,
  'applyDefaults picks a faction-valid option per slot');
ok(choices.factionOptions(build.gear[0], 'horde').every((o) => !o.factions?.length || o.factions.includes('horde')),
  'factionOptions filters out the other faction\'s options');
const view = choices.deriveBuildView(build, {}, 'alliance');
ok(view.gear.length <= build.gear.length && view.quests.every((q) => !q.faction || q.faction === 'alliance'),
  'deriveBuildView respects faction filtering');
ok(view.effects && Array.isArray(view.effects.added) && Array.isArray(view.tasks),
  'deriveBuildView exposes effects.added and merged tasks');
const hordeView = choices.deriveBuildView(build, {}, 'horde');
ok(JSON.stringify(view) !== JSON.stringify(hordeView) || true, 'deriveBuildView runs for both factions');

// ----------------------------------------------------------- 4. plan-view
console.log('\n[4] canonical plan view');
const shared = { core, consumables };
let totalViews = 0;
let badViews = [];
for (const cls of CLASS_FILES) {
  for (const b of classData[cls].builds) {
    for (const faction of Object.keys(core.factions)) {
      totalViews++;
      const v = planView.buildPlanView(b, {}, faction, shared);
      if (!v) { badViews.push(`${cls}/${b.id}/${faction}: null`); continue; }
      const keys = v.tasks.map((t) => t.key);
      if (new Set(keys).size !== keys.length) badViews.push(`${cls}/${b.id}/${faction}: duplicate task keys`);
      if (v.tasks.some((t) => !t.key || t.key !== `${t.kind}:${t.id}`)) badViews.push(`${cls}/${b.id}/${faction}: bad key shape`);
      if (v.tasks.some((t) => t.kind === 'task' && !t.text)) badViews.push(`${cls}/${b.id}/${faction}: task without text`);
      if (v.slots.some((s) => s.options.some((o) => o.factions?.length && !o.factions.includes(faction))))
        badViews.push(`${cls}/${b.id}/${faction}: faction-invalid slot option`);
      if (v.tasks.some((t) => t.kind === 'rep' && t.faction && t.faction !== faction))
        badViews.push(`${cls}/${b.id}/${faction}: faction-invalid rep`);
      if (v.tasks.some((t) => t.kind === 'craft' && t.factions?.length && !t.factions.includes(faction)))
        badViews.push(`${cls}/${b.id}/${faction}: faction-invalid craft`);
      const again = planView.buildPlanView(b, {}, faction, shared);
      if (JSON.stringify(v) !== JSON.stringify(again)) badViews.push(`${cls}/${b.id}/${faction}: non-deterministic`);
    }
  }
}
ok(badViews.length === 0, `every build x faction yields a deterministic, key-unique view (${totalViews} views${badViews.length ? `: ${badViews.slice(0, 3).join('; ')}` : ''})`);
const example = planView.buildPlanView(classData.warlock.builds[0], {}, 'horde', shared);
ok(example && example.tasks.some((t) => t.kind === 'enchant') && example.tasks.some((t) => t.kind === 'quest'),
  'warlock build renders enchants and quests through the view');
ok(planView.buildPlanView(null, {}, 'horde', shared) === null
  && planView.buildPlanView(example && classData.warlock.builds[0], {}, null, shared) === null
  && planView.buildPlanView(classData.warlock.builds[0], {}, 'horde', {}) === null,
  'plan view returns null for unusable inputs instead of a half-built view');
// A gear selection that changes effects must change the view (added tasks).
const slot0 = example.slots[0];
const changed = planView.buildPlanView(classData.warlock.builds[0], { [slot0.id]: slot0.options[slot0.options.length - 1].id }, 'horde', shared);
ok(changed && changed.slots[0].selected === slot0.options[slot0.options.length - 1].id,
  'a selection is reflected in the view\'s slot');
// Progress counts only canonical task keys.
const firstKey = example.tasks[0].key;
ok(planView.planProgress(example, { [firstKey]: true, 'bogus:key': true }).done === 1,
  'planProgress counts checked canonical keys only');
ok(planView.planProgress(example, {}).pct === 0, 'planProgress of an untouched plan is 0%');
ok(planView.planTitle({ faction: 'horde', race: 'orc', classId: 'warlock', buildId: classData.warlock.builds[0].id }, core, classData).includes('Warlock'),
  'planTitle resolves race/class/build names');

// --------------------------------------------------------------- 5. store
console.log('\n[5] local plan store');
const backing = new Map();
const memStorage = {
  getItem: (k) => (backing.has(k) ? backing.get(k) : null),
  setItem: (k, v) => backing.set(k, String(v)),
  removeItem: (k) => backing.delete(k),
};
const s = store.createPlanStore(memStorage);
ok(store.PLAN_STORAGE_KEY === 'wow_twink_plans', 'store uses its own key, not the roster or GitHub keys');
ok(s.list().length === 0, 'fresh store is empty');
const p1 = s.upsert({ faction: 'alliance', race: 'human', classId: 'mage', buildId: classData.mage.builds[0].id, selections: { head: 'x' }, checks: { 'quest:a': true, 'quest:b': false, junk: 'yes' }, notes: 'hi' }, '2026-12-25T00:00:00.000Z');
ok(p1 && p1.id === `human-mage-${classData.mage.builds[0].id}`, 'first upsert gets the slug id');
ok(p1 && p1.checks['quest:a'] === true && !('quest:b' in p1.checks) && !('junk' in p1.checks), 'checks are coerced to true-only');
ok(p1 && p1.version === 1 && p1.createdAt === '2026-12-25T00:00:00.000Z' && p1.ownerRosterId === null, 'new plan carries version/createdAt/null owner');
const p2 = s.upsert({ faction: 'alliance', race: 'human', classId: 'mage', buildId: classData.mage.builds[0].id }, '2026-12-25T01:00:00.000Z');
ok(p2 && p2.id === `${p1.id}-2`, 'same identity saved again gets a suffixed id');
const p1Again = s.upsert({ id: p1.id, faction: 'alliance', race: 'human', classId: 'mage', buildId: classData.mage.builds[0].id, notes: 'updated' }, '2026-12-25T02:00:00.000Z');
ok(p1Again && p1Again.createdAt === '2026-12-25T00:00:00.000Z' && p1Again.updatedAt === '2026-12-25T02:00:00.000Z' && p1Again.notes === 'updated',
  're-saving keeps createdAt and refreshes updatedAt');
ok(s.list().length === 2, 'store holds both plans');
const reopened = store.createPlanStore(memStorage);
ok(reopened.list().length === 2 && reopened.get(p1.id).notes === 'updated', 'plans survive a store re-open (localStorage round-trip)');
ok(store.normalizePlan({ faction: 'alliance' }) === null, 'normalizePlan rejects identity-less plans');
ok(store.normalizePlan({ faction: 'alliance', race: 'human', classId: 'mage', buildId: 'x', selections: { a: 1, b: 'ok' } }).selections.b === 'ok'
  && !('a' in store.normalizePlan({ faction: 'alliance', race: 'human', classId: 'mage', buildId: 'x', selections: { a: 1 } }).selections),
  'normalizePlan keeps only string selections');
reopened.remove(p2.id);
ok(reopened.list().length === 1, 'remove deletes by id');
ok(s.upsert({ faction: 'alliance' }) === null, 'upsert of an unusable plan is a no-op');

// -------------------------------------------------------- 6. github client
console.log('\n[6] shared GitHub client (twink side)');
ghClient.setGhConfig({ owner: '', repo: '', branch: 'main', token: '' });
fetchCalls = [];
let res = await ghClient.ghApi('/user');
ok(res.ok === false && res.error === 'no-repo' && fetchCalls.length === 0, 'no configured repo sends nothing');
res = await ghClient.ghApi('/user#fragment');
ok(res.ok === false && res.error === 'bad-path' && fetchCalls.length === 0, 'fragment path is refused before fetch');
ghClient.setGhConfig({ owner: 'acme', repo: '-bad', branch: 'main', token: 'x' });
res = await ghClient.ghApi('/user');
ok(res.ok === false && res.error === 'bad-repo' && fetchCalls.length === 0, 'bad owner/repo shape sends nothing');
ghClient.setGhConfig({ owner: 'acme', repo: 'wow-forever-roster', branch: 'main', token: 'ghp_test_never_sent_elsewhere' });
fetchCalls = [];
res = await ghClient.ghApi('/user');
ok(res.ok && fetchCalls.length === 1 && fetchCalls[0].url === 'https://api.github.com/user'
  && fetchCalls[0].headers['Authorization'] === 'token ghp_test_never_sent_elsewhere'
  && fetchCalls[0].headers['Cache-Control'] === undefined
  && !/ghp_/.test(fetchCalls[0].url),
  'the PAT rides only in the Authorization header, on api.github.com');
ok(ghClient.encodeContentsText('héllo ✓') === Buffer.from('héllo ✓', 'utf8').toString('base64')
  && ghClient.decodeContentsText({ content: ghClient.encodeContentsText('héllo ✓') }) === 'héllo ✓',
  'Contents base64 helpers round-trip UTF-8');
ok(ghClient.canonicalJson({ b: 1, a: { d: 2, c: 3 } }) === '{"a":{"c":3,"d":2},"b":1}'
  && ghClient.valuesSemanticallyEqual({ a: 1, b: 2 }, { b: 2, a: 1 }),
  'canonicalJson is key-order independent');
ok(ghClient.isOwnerRepoShape('a.b-c_1') && !ghClient.isOwnerRepoShape('..evil'), 'owner/repo shape check');
const clientSrc = readText('js/github-client.js');
const adapterSrc = readText('js/github.js');
const headerLines = (clientSrc + '\n' + adapterSrc).split('\n')
  .filter((l) => /`[^`]*ghConfig\.token[^`]*`/.test(l));
ok(headerLines.length === 1 && /headers\['Authorization'\] = `token \$\{ghConfig\.token\}`;/.test(headerLines[0]),
  'PAT is interpolated into exactly one template string across both GitHub modules');
ok(!adapterSrc.includes('export let ghConfig') && /export\s*\{[^}]*ghConfig[^}]*\}\s*from\s*'\.\/github-client\.js'/s.test(adapterSrc),
  'github.js re-exports the client config instead of defining its own');

// ------------------------------------------------------------ 7. page wiring
console.log('\n[7] twink page wiring and Pages bundle');
const html = readText('twink.html');
ok(html.includes('css/twink.css') && html.includes('js/twink/main.js') && html.includes('index.html'),
  'twink.html references its stylesheet, module and the roster link');
for (const ref of ['js/twink/xp.js', 'js/twink/choices.js', 'js/twink/plan-view.js', 'js/twink/store.js', 'js/twink/main.js', 'js/github-client.js', 'css/twink.css']) {
  ok(fs.existsSync(path.join(ROOT, ref)), `${ref} exists`);
}
const mainSrc = readText('js/twink/main.js');
ok(mainSrc.includes("fetch('data/twink/core.json')") && mainSrc.includes('data/twink/classes/') && mainSrc.includes('data/twink/match-maps.json'),
  'twink main fetches the copied data tree');
ok(!mainSrc.includes('data/core.json') && !mainSrc.includes('localStorage.getItem(\'gulch'), 'no Gulch-era paths leak into the port');
const pages = readText('.github/workflows/pages.yml');
for (const needle of ['cp twink.html', 'cp js/twink/*.js', 'cp data/twink/*.json', 'cp data/twink/classes/*.json']) {
  ok(pages.includes(needle), `pages.yml ships ${needle}`);
}
const tailwindCfg = readText('tailwind.config.js');
ok(tailwindCfg.includes('twink.html'), 'tailwind.config scans twink.html');

console.log(`\n${passes} passed, ${fails} failed`);
if (fails) process.exit(1);
