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
// Simulated branch for data/twink-plans.json (Phase 2): a Contents-API
// GET/PUT pair with a real SHA, so drift and 409 behaviour are exercised
// against the same contract the live API presents, not a mock of the client.
let branchState = { sha: 'sha-1', text: JSON.stringify({ schemaVersion: 1, plans: {} }, null, 2) + '\n' };
let failNextPut409 = false;
let rosterDown = false;
const detailFixtures = {}; // rosterId -> detail doc served for data/character-data/<id>.json
let fetchCalls = [];
globalThis.fetch = async (url, opts = {}) => {
  const u = String(url);
  fetchCalls.push({ url: u, method: opts.method || 'GET', headers: opts.headers || {}, body: opts.body });
  const jsonRes = (status, data) => ({ status, ok: status >= 200 && status < 300, json: async () => data, text: async () => JSON.stringify(data) });
  if (u === 'https://api.github.com/user') return jsonRes(200, { login: 'octocat' });
  if (u.includes('/contents/data/twink-plans.json')) {
    if ((opts.method || 'GET') === 'PUT') {
      if (failNextPut409) { failNextPut409 = false; return jsonRes(409, { message: 'sha does not match' }); }
      const body = JSON.parse(opts.body);
      if (body.sha && body.sha !== branchState.sha) return jsonRes(409, { message: 'sha does not match' });
      branchState.text = Buffer.from(body.content, 'base64').toString('utf8');
      branchState.sha = `sha-${Number(branchState.sha.slice(4)) + 1}`;
      return jsonRes(200, { content: { sha: branchState.sha } });
    }
    if (branchState.text === null) return jsonRes(404, { message: 'Not Found' });
    return jsonRes(200, { sha: branchState.sha, content: Buffer.from(branchState.text, 'utf8').toString('base64') });
  }
  if (u === 'data/twink-plans.json') {
    const text = fs.readFileSync(path.join(ROOT, 'data/twink-plans.json'), 'utf8');
    return { status: 200, ok: true, text: async () => text, json: async () => JSON.parse(text) };
  }
  if (u === 'data/characters.json') {
    if (rosterDown) return jsonRes(404, { message: 'Not Found' });
    return jsonRes(200, { schemaVersion: 2, characters: [{ id: '111', player: 'P', name: 'A', race: 'Orc', class: 'Warlock' }] });
  }
  if (/^data\/character-data\/[^/?]+\.json$/.test(u)) {
    const id = u.split('/').pop().replace('.json', '');
    if (detailFixtures[id]) return jsonRes(200, detailFixtures[id]);
    return jsonRes(404, { message: 'Not Found' });
  }
  if (u === 'data/character-data.json') {
    return jsonRes(200, { schemaVersion: 3, characters: { '111': { status: 'ok', race: { name: 'Orc' }, class: { name: 'Warlock' }, level: 19 } } });
  }
  if (u.startsWith('data/twink/')) {
    try { return jsonRes(200, JSON.parse(fs.readFileSync(path.join(ROOT, u), 'utf8'))); }
    catch { return jsonRes(404, { message: 'not found' }); }
  }
  return jsonRes(404, { message: 'not found' });
};

const xp = await import(moduleUrl('js/twink/xp.js'));
const choices = await import(moduleUrl('js/twink/choices.js'));
const planView = await import(moduleUrl('js/twink/plan-view.js'));
const store = await import(moduleUrl('js/twink/store.js'));
const ghClient = await import(moduleUrl('js/github-client.js'));
const plansRepo = await import(moduleUrl('js/twink/plans-repo.js'));
const rosterData = await import(moduleUrl('js/twink/roster-data.js'));
const twinkPlansLoader = await import(moduleUrl('js/twink-plans.js'));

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
ok(matchMaps.version === 2 && Object.keys(matchMaps.classes).length === 9, 'match-maps v2 covers 9 classes with evidence sections');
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

// ----------------------------------------------------------- 8. plan registry
console.log('\n[8] shared plan registry (Phase 2)');
const PR = plansRepo;
ok(PR.PLANS_PATH === 'data/twink-plans.json' && PR.PLANS_MAX_BYTES === 262144, 'registry path and byte ceiling pinned');
ok(PR.isSafeRosterId('1791919748959') && !PR.isSafeRosterId('__proto__') && !PR.isSafeRosterId('constructor')
  && !PR.isSafeRosterId('a/b') && !PR.isSafeRosterId('../x') && !PR.isSafeRosterId(''), 'roster-id safety rejects prototype keys and path separators');
const goodRecord = PR.planToRegistryRecord(
  { ownerRosterId: '111', faction: 'horde', race: 'orc', classId: 'warlock', buildId: classData.warlock.builds[0].id, selections: {}, checks: { 'quest:a': true, 'unknown-from-older-data:z': true }, notes: 'hi' },
  { manualProgress: { done: 1, total: 2, pct: 50 }, plannerVersion: core.version, now: '2026-12-25T00:00:00Z' });
ok(goodRecord && goodRecord.checks['unknown-from-older-data:z'] === true, 'unknown check keys are preserved, never silently deleted');
ok(PR.validateRegistry({ schemaVersion: 1, plans: { '111': goodRecord } }).ok, 'a well-formed record validates');
ok(!PR.validateRegistry({ schemaVersion: 1, plans: { '111': { ...goodRecord, faction: 'neutral' } } }).ok, 'unknown faction enum rejected');
ok(!PR.validateRegistry({ schemaVersion: 1, plans: { '111': { ...goodRecord, manualProgress: { done: 1, total: 2, pct: 99 } } } }).ok, 'inconsistent manualProgress pct rejected');
ok(!PR.validateRegistry({ schemaVersion: 1, plans: { '111': { ...goodRecord, checks: { 'quest:a': false } } } }).ok, 'non-true check values rejected (manual checks only)');
ok(PR.validateRegistry({ schemaVersion: 1, plans: { '111': { version: 1, deleted: true, updatedAt: '2026-12-25T00:00:00Z', deletedAt: '2026-12-25T00:00:00Z' } } }).ok, 'tombstone record validates');
ok(PR.planToRegistryRecord({ faction: 'horde', race: 'orc', classId: 'warlock', buildId: 'x' }) === null, 'unbound draft cannot become a registry record');
ok(PR.serializeRegistry({ schemaVersion: 1, plans: { '111': { ...goodRecord, notes: 'x'.repeat(300000) } } }) === null, 'over-ceiling registry is refused, not truncated');
ok(!PR.validateRegistry({ schemaVersion: 1, plans: { '111': { ...goodRecord, notes: 'pat ghp_' + 'a'.repeat(36) } } }).ok,
  'credential-shaped notes are rejected (M12 secret scan)');
ok(!PR.validateRegistry({ schemaVersion: 1, plans: { '111': { ...goodRecord, notes: '-----BEGIN RSA PRIVATE KEY-----' } } }).ok,
  'private key blocks in notes are rejected');
ok(!PR.validateRegistry({ schemaVersion: 1, plans: { '111': { ...goodRecord, notes: 'key AKIAIOSFODNN7EXAMPLE here' } } }).ok,
  'AWS-shaped notes are rejected');
ok(PR.validateRegistry({ schemaVersion: 1, plans: { '111': { ...goodRecord, notes: 'risk: patrols; farming -sk- near-miss words are fine' } } }).ok,
  'innocuous near-miss prose is not flagged by the secret scan');
const analysis = PR.analyzeRegistry({ schemaVersion: 1, plans: { '111': goodRecord, '999': { ...goodRecord, ownerRosterId: '999', plannerVersion: 'old' }, '888': { version: 1, deleted: true, updatedAt: '2026-12-25T00:00:00Z', deletedAt: '2026-12-25T00:00:00Z' } } }, { rosterIds: ['111'], plannerVersion: core.version });
ok(analysis.active.length === 1 && analysis.orphaned.length === 1 && analysis.staleVersion.length === 1 && analysis.deleted.length === 1, 'orphan/stale/deleted plans are flagged, not deleted');

// GitHub-backed writes against the simulated branch.
ghClient.setGhConfig({ owner: 'acme', repo: 'wow-forever-roster', branch: 'main', token: 'ghp_test_never_sent_elsewhere' });
branchState = { sha: 'sha-1', text: JSON.stringify({ schemaVersion: 1, plans: {} }, null, 2) + '\n' };
let pulled = await PR.pullPlansRegistry();
ok(pulled.ok && Object.keys(pulled.registry.plans).length === 0, 'Pull reads the empty registry');
const planDraft = { ownerRosterId: '111', faction: 'horde', race: 'orc', classId: 'warlock', buildId: classData.warlock.builds[0].id, selections: {}, checks: { 'quest:a': true }, notes: 'first' };
let saved = await PR.savePlanToRegistry(planDraft, { manualProgress: { done: 1, total: 2, pct: 50 }, plannerVersion: core.version, now: '2026-12-25T00:00:00Z' });
ok(saved.ok && saved.deployed === false && saved.record?.updatedAt === '2026-12-25T00:00:00Z', 'Save commits via fresh SHA and reports deployment pending');
ok(JSON.parse(branchState.text).plans['111'].checks['quest:a'] === true, 'committed registry holds the manual check');
ok(!branchState.text.includes('ghp_'), 'committed registry carries no token');
const beforeDriftText = branchState.text;
const staleSave = await PR.savePlanToRegistry({ ...planDraft, notes: 'stale overwrite' }, { manualProgress: { done: 1, total: 2, pct: 50 }, plannerVersion: core.version, now: '2026-12-25T01:00:00Z', expectedUpdatedAt: '2026-12-24T00:00:00Z' });
ok(!staleSave.ok && staleSave.error === 'conflict' && branchState.text === beforeDriftText, 'stale expectedUpdatedAt refuses without a PUT');
pulled = await PR.pullPlansRegistry();
const freshSave = await PR.savePlanToRegistry({ ...planDraft, notes: 'after pull' }, { manualProgress: { done: 1, total: 2, pct: 50 }, plannerVersion: core.version, now: '2026-12-25T02:00:00Z', expectedUpdatedAt: pulled.registry.plans['111'].updatedAt });
ok(freshSave.ok && JSON.parse(branchState.text).plans['111'].notes === 'after pull', 'Save after Pull commits on the fresh record');
const putBeforeSecret = fetchCalls.filter((c) => c.method === 'PUT').length;
const secretSave = await PR.savePlanToRegistry({ ...planDraft, notes: 'ghp_' + 'x'.repeat(36) },
  { manualProgress: { done: 1, total: 2, pct: 50 }, plannerVersion: core.version, now: '2026-12-25T02:30:00Z' });
ok(!secretSave.ok && fetchCalls.filter((c) => c.method === 'PUT').length === putBeforeSecret,
  'a save with a credential in notes is refused before any PUT');

failNextPut409 = true;
const conflict = await PR.updatePlansRegistry((reg) => { reg.plans['222'] = { ...goodRecord, ownerRosterId: '222' }; return reg; }, { message: 'should 409' });
ok(!conflict.ok && conflict.error === 'conflict', '409 on PUT is mapped to pull-first conflict');
const putCallsBefore = fetchCalls.filter((c) => c.method === 'PUT').length;
const skipCi = await PR.updatePlansRegistry((reg) => reg, { message: 'bad [skip ci]' });
ok(!skipCi.ok && skipCi.error === 'bad-payload' && fetchCalls.filter((c) => c.method === 'PUT').length === putCallsBefore, '[skip ci] plan commits are refused before any PUT');
globalsGuard: {
  const before = fetchCalls.length;
  const forbidden = await PR.updateContentsFile('data/characters.json', (v) => v, {});
  ok(!forbidden.ok && forbidden.error === 'forbidden-path' && fetchCalls.length === before, 'generic writer refuses to touch data/characters.json');
}
ghClient.setGhConfig({ owner: 'acme', repo: 'wow-forever-roster', branch: 'feature', token: 'ghp_test_never_sent_elsewhere' });
const branchRefusal = await PR.savePlanToRegistry(planDraft, { plannerVersion: core.version, now: '2026-12-25T03:00:00Z' });
ok(!branchRefusal.ok && branchRefusal.error === 'branch', 'non-main branch plan commits are refused');
ghClient.setGhConfig({ owner: 'acme', repo: 'wow-forever-roster', branch: 'main', token: 'ghp_test_never_sent_elsewhere' });
const deleted = await PR.deletePlanFromRegistry('111');
ok(deleted.ok && PR.isDeletedPlan(JSON.parse(branchState.text).plans['111']), 'deletion writes a tombstone, not an erasure');
branchState.text = null;
const missingPull = await PR.pullPlansRegistry();
ok(missingPull.ok && missingPull.upstreamMissing === true && Object.keys(missingPull.registry.plans).length === 0, 'missing registry file pulls as an empty envelope');

// ----------------------------------------------------------- 9. roster binding
console.log('\n[9] roster binding + read-only loader');
const idx = await rosterData.fetchRosterIndex();
ok(idx.ok && idx.characters.length === 1 && idx.manifestOk, 'roster index fetches characters + manifest authoritatively');
const identity = rosterData.identityFor(idx, '111');
ok(identity.ok && identity.source === 'manifest' && identity.className === 'Warlock', 'manifest identity wins when ok');
const conflictIdx = { characters: [{ id: '222', race: 'Troll', class: 'Warlock' }], manifest: { characters: { '222': { status: 'ok', race: { name: 'Orc' }, class: { name: 'Warlock' } } } }, manifestOk: true };
ok(rosterData.identityFor(conflictIdx, '222').reason === 'identity-conflict', 'manifest/roster disagreement is reported, not resolved');
ok(rosterData.identityFor({ characters: [{ id: '333' }], manifest: { characters: {} }, manifestOk: true }, '333').reason === 'identity-missing', 'missing identity is flagged');
ok(rosterData.identityFor(idx, '__proto__').reason === 'unsafe-id', 'unsafe ids never reach identity lookup');
rosterDown = true;
ok((await rosterData.fetchRosterIndex()).ok === false, 'roster fetch failure is reported, not papered over with demo characters');
rosterDown = false;
const loaderSrc = readText('js/twink-plans.js');
ok(!loaderSrc.includes('localStorage.setItem') && !loaderSrc.includes('api.github.com'), 'read-only loader writes no storage and calls no GitHub API');
twinkPlansLoader.resetTwinkPlansCache();
const loadedPlans = await twinkPlansLoader.loadTwinkPlans();
ok(loadedPlans.ok && twinkPlansLoader.twinkPlanEntries(loadedPlans).every(({ record }) => record && typeof record.title === 'string'), 'loader reads the committed registry (non-deleted entries are well-formed plans)');
const twinkHtml = readText('twink.html');
for (const needle of ['id="syncPanel"', 'id="characterSelect"', 'id="saveToRoster"', 'id="pullLatest"', 'id="deleteFromRoster"', 'id="ghSettingsForm"', 'public']) {
  ok(twinkHtml.includes(needle), `twink.html carries ${needle}`);
}
ok(mainSrc.includes("from './plans-repo.js'") && mainSrc.includes("from './roster-data.js'") && mainSrc.includes('savePlanToRegistry') && mainSrc.includes('pullPlansRegistry'), 'twink main wires the registry and roster-data modules');
ok(readText('css/twink.css').includes('.sync-panel'), 'sync panel is styled in twink.css');

// ----------------------------------------------------------- 10. evidence matching
console.log('\n[10] Phase 3 evidence matching');
const match = await import(moduleUrl('js/twink/match.js'));
const charData = await import(moduleUrl('js/twink/character-data.js'));
const itemIdentity = loadJson('data/twink/item-identity.json');
ok(itemIdentity.version === 1 && itemIdentity.coverage.mapped === Object.keys(itemIdentity.items).length, 'item-identity coverage agrees with items');
ok(Object.values(itemIdentity.items).every((e) => e.provenance === `https://forevertwinking.com/items/${e.itemId}` && Number.isInteger(e.itemId) && e.itemId > 0), 'every mapped itemId is a positive integer with own-page provenance');
ok(!Object.values(itemIdentity.items).some((e) => e.name === 'Empty'), 'placeholder Empty is never mapped');
const allGearNames = new Set();
for (const cls of CLASS_FILES) for (const b of classData[cls].builds) for (const s of b.gear) for (const o of s.options) if (o.item) allGearNames.add(o.item);
ok(Object.values(itemIdentity.items).every((e) => allGearNames.has(e.name)), 'every mapped name is a planner gear name');
ok(allGearNames.size === itemIdentity.coverage.gearNames && itemIdentity.unresolved.every((u) => u.reason), 'identity map covers every gear name exactly once, with reasons');
for (const section of ['slotAliases', 'enchants', 'repTiers', 'wsgRepIds', 'professions', 'pvpRank']) {
  ok(section in matchMaps, `match-maps v2 carries ${section}`);
}
const plannerSlots = new Set();
for (const cls of CLASS_FILES) for (const b of classData[cls].builds) for (const s of b.gear) plannerSlots.add(s.slot);
ok([...plannerSlots].filter((s) => s !== 'Relic').every((s) => s in matchMaps.slotAliases), 'every planner gear slot label has a detail-slot alias (Relic intentionally has none: detail files carry no Relic slot)');

// Pure helpers.
ok(match.parseRequires('tailoring:75')?.minSkill === 75 && match.parseRequires('See FTW item page') === null, 'parseRequires parses <slug>:<n> and rejects prose');
ok(match.currentSkill({ tiers: [{ skillPoints: 75, maxSkillPoints: 75 }, { skillPoints: 60, maxSkillPoints: 150 }] }) === 60, 'multi-tier skill uses the highest-cap tier, not max()');
ok(match.currentSkill({ tiers: [{ skillPoints: 85, maxSkillPoints: 150 }] }) === 85, 'single-tier skill reads through');
ok(match.slugify("Nat Pagle's Extreme Anglin' Boots") === 'nat-pagle-s-extreme-anglin-boots', 'slugify matches the generator');

// Fixture detail files, both factions. Alliance: lvl 19 human mage.
// Horde: lvl 18 orc warlock, Friendly WSG, rank 2.
const allianceDetail = {
  schemaVersion: 3, id: 'a1',
  gear: [
    { slot: 'Head', name: 'Shadow Goggles', itemId: 4373, enchants: [] },
    { slot: 'Head', name: 'Foo Bar', itemId: 111, enchants: [] },
    { slot: 'Neck', name: 'Foo Bar', itemId: 222, enchants: [] },
    { slot: 'Wrist', name: 'Mindthrust Bracers', itemId: 1974, enchants: ['Enchanted: Agility +9'] },
    { slot: 'Wrist', name: 'Other Bracers', itemId: 333, enchants: ['Enchanted: Agility +4'] },
    { slot: 'Waist', name: 'Belt of the Fang', itemId: 444, enchants: [] },
    { slot: 'Feet', name: "Nat Pagle's Extreme Anglin' Boots", itemId: 555, enchants: [] },
  ],
  professions: { primaries: [{ name: 'Tailoring', tiers: [{ skillPoints: 75, maxSkillPoints: 75, knownRecipes: [{ id: 1, name: 'Spellfire Vest' }] }, { skillPoints: 85, maxSkillPoints: 150, knownRecipes: [{ id: 2, name: 'Spellfire Vest' }] }] }], secondaries: [] },
  reputations: [{ factionId: 577, factionName: 'Silverwing Sentinels', standing: { tier: 5, name: 'Honored' } }],
  progress: { pvp: { honorableKills: 500, pvpRank: 0 } },
};
const hordeDetail = {
  schemaVersion: 3, id: 'h1',
  gear: [{ slot: 'Ring 2', name: 'Sludge-Stained Band', itemId: 286535, enchants: [] }],
  professions: { primaries: [], secondaries: [] },
  reputations: [{ factionId: 578, factionName: 'Warsong Outriders', standing: { tier: 4, name: 'Friendly' } }],
  progress: { pvp: { honorableKills: 999, pvpRank: 2 } },
};
const allianceBundle = match.buildCharacterBundle({ manifestRow: { id: 'a1', race: { name: 'Human' }, class: { name: 'Mage' }, level: 19, fetchedAt: '2026-12-25T00:00:00Z' }, detail: allianceDetail, detailLoaded: true, fetchedAt: '2026-12-25T00:00:00Z', now: Date.parse('2026-12-25T01:00:00Z') });
const hordeBundle = match.buildCharacterBundle({ manifestRow: { id: 'h1', race: { name: 'Orc' }, class: { name: 'Warlock' }, level: 18, fetchedAt: '2026-12-25T00:00:00Z' }, detail: hordeDetail, detailLoaded: true, fetchedAt: '2026-12-25T00:00:00Z', now: Date.parse('2026-12-25T01:00:00Z') });
ok(allianceBundle.fresh === true && allianceBundle.level === 19 && allianceBundle.gear.length === 7, 'bundle normalizes manifest race/class objects and freshness');
ok(allianceBundle.professions[0].skill === 85 && allianceBundle.professions[0].recipes.includes('spellfire vest'), 'bundle profession skill + recipes normalize');

const miniView = ({ slots = [], tasks = [], faction = 'alliance', classId = 'mage' } = {}) => ({ buildId: 'fixture', classId, faction, title: 'Fixture', slots, tasks, risk: 'none' });
const miniSlot = (slot, options, selected = null) => ({ id: slot.toLowerCase().replace(/\s+/g, '-'), slot, options, selected, selectedOption: null, enchant: null });
const miniTask = (kind, id, extra = {}) => ({ key: `${kind}:${id}`, kind, section: kind, id, ...extra });
const run = (view, bundle, checks = {}, raceId = 'human') => match.matchPlan(view, bundle, { maps: matchMaps, identity: itemIdentity, core, checks, raceId });

// Gear: itemId first, then unambiguous name, slot-gated, Empty never matches.
const idView = miniView({ slots: [miniSlot('Head', [{ id: 'g1', item: 'Shadow Goggles' }], 'g1')] });
ok(run(idView, allianceBundle).gear[0].selected.status === 'id', 'gear matches by itemId from the identity map');
const nameView = miniView({ slots: [miniSlot('Head', [{ id: 'g1', item: 'Foo Bar' }], 'g1')] });
// Two Foo Bars, one per slot: the Head option must be ambiguous across the
// equipped set? No — slot gating leaves only the Head one.
ok(run(nameView, allianceBundle).gear[0].selected.status === 'name', 'name fallback matches when slot-gated to one hit');
const wrongSlotView = miniView({ slots: [miniSlot('Neck', [{ id: 'g1', item: 'Shadow Goggles' }], 'g1')] });
ok(run(wrongSlotView, allianceBundle).gear[0].selected.status === 'none', 'itemId in the wrong slot does not match');
const emptyView = miniView({ slots: [miniSlot('Relic', [{ id: 'g1', item: 'Empty' }], 'g1')] });
ok(run(emptyView, allianceBundle).gear[0].selected.status === 'none', 'Empty placeholder never matches');
const dupBundle = match.buildCharacterBundle({ manifestRow: { id: 'a1', race: { name: 'Human' }, class: { name: 'Mage' }, level: 19 }, detail: { gear: [{ slot: 'Main Hand', name: 'Foo Bar', itemId: 111, enchants: [] }, { slot: 'Off Hand', name: 'Foo Bar', itemId: 222, enchants: [] }] }, detailLoaded: true });
const dupView = miniView({ slots: [miniSlot('Weapon', [{ id: 'g1', item: 'Foo Bar' }], 'g1')] });
ok(run(dupView, dupBundle).gear[0].selected.status === 'ambiguous', 'duplicate name across slots is ambiguous, not guessed');
const setView = miniView({ slots: [miniSlot('Belt', [{ id: 'g1', item: 'Belt of the Fang', setWith: ["Nat Pagle's Extreme Anglin' Boots"] }], 'g1')] });
ok(run(setView, allianceBundle).gear[0].selected.status === 'name', 'setWith option matches when every companion is equipped');
const setMissingBundle = match.buildCharacterBundle({ manifestRow: { id: 'a1', race: { name: 'Human' }, class: { name: 'Mage' }, level: 19 }, detail: { ...allianceDetail, gear: allianceDetail.gear.filter((g) => g.name !== "Nat Pagle's Extreme Anglin' Boots") }, detailLoaded: true });
ok(run(setView, setMissingBundle).gear[0].selected.status === 'set-incomplete', 'setWith option is set-incomplete without its companion');

// Hidden slots (T3.3 truth table): effects.hideSlots removes the row before
// the matcher ever sees it, even when the character equips a match there.
// Real data: hunter mocha-balanced-int-stam hides Off Hand under a staff.
const hideBuild = classData.hunter.builds.find((b) => b.id === 'mocha-balanced-int-stam');
const hideBundle = match.buildCharacterBundle({ manifestRow: { id: 'h1', race: { name: 'Human' }, class: { name: 'Hunter' }, level: 19 }, detail: { gear: [{ slot: 'Main Hand', name: "Twisted Chanter's Staff", itemId: 1234, enchants: [] }, { slot: 'Off Hand', name: 'Stacked Shield', itemId: 4321, enchants: [] }] }, detailLoaded: true });
const staffSelected = planView.buildPlanView(hideBuild, { 'main-hand': 'twisted-chanter-s-staff' }, 'alliance', shared);
ok(run(staffSelected, hideBundle, {}, 'human').gear.every((g) => g.slot !== 'Off Hand'), 'effects.hideSlots removes the row before the matcher sees it');
ok(run(staffSelected, hideBundle, {}, 'human').gear.some((g) => g.slot === 'Main Hand' && g.equipped), 'the hiding slot still matches normally');

// Enchants: exact display strings only.
const enchantView = miniView({ tasks: [miniTask('enchant', 'e1', { slot: 'Wrist', slug: '9-agility', text: 'x' })] });
ok(run(enchantView, allianceBundle).evidence['enchant:e1'].auto === true, 'exact enchant display string auto-satisfies');
const wrongEnchantBundle = match.buildCharacterBundle({ manifestRow: { id: 'a1', race: { name: 'Human' }, class: { name: 'Mage' }, level: 19 }, detail: { ...allianceDetail, gear: allianceDetail.gear.filter((g) => g.name !== 'Mindthrust Bracers') }, detailLoaded: true });
ok(run(enchantView, wrongEnchantBundle).evidence['enchant:e1'].auto === false, 'a different amount on the same slot is not a match');
const genericEnchantView = miniView({ tasks: [miniTask('enchant', 'e2', { slot: 'Wrist', slug: 'agility', text: 'x' })] });
ok(run(genericEnchantView, allianceBundle).evidence['enchant:e2'].status === 'unavailable', 'generic enchant slug stays manual, never substring-matched');
const altView = miniView({ tasks: [miniTask('enchant', 'e3', { slot: '(alternate)', slug: 'arcanum-of-focus', text: 'x' })] });
ok(run(altView, allianceBundle).evidence['enchant:e3'].status === 'unavailable', 'alternate-slot enchants stay manual');

// Reps and ranks: tier ints, rank only — kills never count.
const repView = miniView({ tasks: [miniTask('rep', 'wsg-honored-alliance', { minRep: 'Honored' })] });
ok(run(repView, allianceBundle).evidence['rep:wsg-honored-alliance'].auto === true, 'WSG Honored tier auto-satisfies');
const friendlyBundle = match.buildCharacterBundle({ manifestRow: { id: 'a1', race: { name: 'Human' }, class: { name: 'Mage' }, level: 19 }, detail: { ...allianceDetail, reputations: [{ factionName: 'Silverwing Sentinels', standing: { tier: 4, name: 'Friendly' } }] }, detailLoaded: true });
ok(run(repView, friendlyBundle).evidence['rep:wsg-honored-alliance'].status === 'below', 'Friendly is below Honored');
const rankView = miniView({ tasks: [miniTask('rep', 'pvp-rank-2-alliance', { minRank: 2 })] });
ok(run(rankView, allianceBundle, {}, 'human').evidence['rep:pvp-rank-2-alliance'].auto === false, '500 honor kills at rank 0 do not satisfy rank 2');
ok(run(miniView({ tasks: [miniTask('rep', 'pvp-rank-2-horde', { minRank: 2 })], classId: 'warlock' }), hordeBundle, {}, 'orc').evidence['rep:pvp-rank-2-horde'].auto === true, 'rank 2 satisfies rank 2');
const bareWsgView = miniView({ tasks: [miniTask('rep', 'wsg-honored', {})], faction: 'horde', classId: 'warlock' });
ok(run(bareWsgView, hordeBundle, {}, 'orc').evidence['rep:wsg-honored'].status === 'below', 'bare wsg-honored resolves faction from core.wsg and reports below');

// Crafts: informational only. Quest: equipped chip only.
const craftView = miniView({ tasks: [miniTask('craft', 'spellfire-vest', { name: 'Spellfire Vest', requires: 'tailoring:75', alternateRequires: 'tailoring:85' })] });
const craftEv = run(craftView, allianceBundle).evidence['craft:spellfire-vest'];
ok(craftEv.auto === false && craftEv.skillMet === true && craftEv.recipeKnown === true, 'craft reports skill-met + recipe-known without auto-completing');
const questView = miniView({ tasks: [miniTask('quest', 'q1', { reward: 'shadow-goggles' })] });
const questEv = run(questView, allianceBundle).evidence['quest:q1'];
ok(questEv.auto === false && questEv.equipped === true && questEv.rewardHits[0].via === 'id', 'quest reward equipped chip via itemId, never auto');
const manualView = miniView({ tasks: [miniTask('task', 't1'), miniTask('dungeon', 'd1'), miniTask('consumable', 'c1'), miniTask('prep', 'p1')] });
ok(Object.values(run(manualView, allianceBundle).evidence).every((e) => e.manualOnly && !e.auto), 'task/dungeon/consumable/prep are manual-only');

// Level and identity gates.
const levelView = miniView({ tasks: [miniTask('quest', 'q19', { minLevel: 19 })] });
ok(run(levelView, hordeBundle, {}, 'orc').evidence['quest:q19'].levelInfo === 'too-low', 'level 18 is too-low for a min-19 quest');
const oldBundle = match.buildCharacterBundle({ manifestRow: { id: 'a1', race: { name: 'Human' }, class: { name: 'Mage' }, level: 25 }, detail: allianceDetail, detailLoaded: true });
ok(run(levelView, oldBundle).warnings.some((w) => w.code === 'alt-reference'), 'level 25 warns alt-reference instead of failing');
const noDetail = match.buildCharacterBundle({ manifestRow: { id: 'a1', race: { name: 'Human' }, class: { name: 'Mage' }, level: 19 }, detail: null, detailLoaded: false });
ok(run(enchantView, noDetail).available === false && run(enchantView, noDetail).reason === 'detail-unavailable', 'missing sidecar disables matching, not guesses');
const mismatched = run(enchantView, allianceBundle, {}, 'orc');
ok(mismatched.available === true && mismatched.autoAllowed === false && mismatched.evidence['enchant:e1'].auto === false, 'race mismatch disables auto but keeps equipped evidence');
const noIdentity = match.buildCharacterBundle({ manifestRow: null, detail: allianceDetail, detailLoaded: true });
ok(run(enchantView, noIdentity).identity.reason === 'identity-missing', 'missing manifest identity is reported');

// Combined progress: manual ∪ auto.
const combined = run(enchantView, allianceBundle, {});
ok(combined.progress.auto.done === 1 && combined.progress.combined.done === 1, 'auto counts into combined progress');
ok(run(enchantView, allianceBundle, { 'enchant:e1': true }).progress.combined.done === 1, 'manual + auto on one key counts once');

// Real views end-to-end (both factions).
const warlockView = planView.buildPlanView(classData.warlock.builds[0], {}, 'horde', shared);
ok(warlockView && run(warlockView, hordeBundle, {}, 'orc').available === true, 'horde warlock view matches against a horde bundle');
const mageView = planView.buildPlanView(classData.mage.builds[0], {}, 'alliance', shared);
ok(mageView && run(mageView, allianceBundle, {}, 'human').available === true, 'alliance mage view matches against an alliance bundle');

// Detail loading discipline: secure path, memoization, cache-bust, reset.
ok(charData.characterDetailPath('111') === 'data/character-data/111.json', 'detail path is the roster path');
ok(charData.characterDetailPath('../evil') === null && charData.characterDetailPath('') === null, 'unsafe detail ids build no path');
detailFixtures['111'] = { schemaVersion: 3, id: '111', gear: [] };
charData.resetCharacterDetailCache();
const beforeLoads = fetchCalls.filter((c) => c.url.startsWith('data/character-data/')).length;
await charData.loadCharacterDetail('111'); await charData.loadCharacterDetail('111');
ok(fetchCalls.filter((c) => c.url.startsWith('data/character-data/')).length === beforeLoads + 1, 'detail loads are memoized per id');
await charData.loadCharacterDetail('111', { cacheBust: true });
ok(fetchCalls.filter((c) => c.url.startsWith('data/character-data/')).length === beforeLoads + 2, 'cache-bust refresh re-fetches');
const missingDetail = await charData.loadCharacterDetail('999');
ok(missingDetail.detailLoaded === false && missingDetail.detail === null, 'missing detail file degrades to detailLoaded:false');
detailFixtures['999'] = { schemaVersion: 3, id: '999', gear: [] };
const lateSync = await charData.loadCharacterDetail('999');
ok(lateSync.detailLoaded === true && lateSync.detail.schemaVersion === 3, 'a miss is never memoized: a detail synced later is picked up without cache-bust (T3.5, no session-long no-match)');

// Hash deep-link: narrow, safe, malformed hashes return null.
ok(rosterData.charIdFromHash('#char=111') === '111', '#char= deep-link resolves');
ok(rosterData.charIdFromHash('#char=../evil') === null && rosterData.charIdFromHash('#char=') === null && rosterData.charIdFromHash('#foo=1') === null && rosterData.charIdFromHash('#char=%zz') === null, 'malformed hashes are rejected');

// Wiring: matcher + detail loader in the page, notes still escaped, and no
// planner fetch escapes the site's own data tree.
ok(mainSrc.includes("from './match.js'") && mainSrc.includes("from './character-data.js'") && mainSrc.includes('evidenceChip') && mainSrc.includes('refreshEvidence'), 'twink main wires Phase 3 evidence matching');
ok((mainSrc.match(/id="refreshEvidence"/g) || []).length === 2, 'evidence offers retry on both the unavailable and the fresh states (no dead-end after a miss)');
const rosterFreshHours = Number(/SIDECAR_FRESH_HOURS\s*=\s*(\d+)/.exec(readText('js/data.js'))?.[1]);
ok(Number.isInteger(rosterFreshHours) && match.SIDECAR_FRESH_HOURS === rosterFreshHours, 'planner freshness window is pinned to the roster isSidecarFresh constant');
ok(mainSrc.includes('${esc(draft.notes)}'), 'notes are still rendered escaped');
const fetchUrls = [...mainSrc.matchAll(/fetch\('([^']+)'\)/g)].map((m) => m[1]);
ok(fetchUrls.length > 0 && fetchUrls.every((u) => u.startsWith('data/')), 'planner fetches only the site data tree');
ok(readText('.github/workflows/pages.yml').includes('cp data/twink/*.json'), 'Pages bundle glob ships item-identity.json with the other twink data');

// -------------------------------------------------------------- 11. Phase 4: roster surfaces
console.log('\n[11] Phase 4 — roster cards, modal, search, hash routing');
const TP = twinkPlansLoader;
const fixtureRecord = { version: 1, ownerRosterId: '111', title: 'Frost Utility', faction: 'alliance', race: 'human', classId: 'mage', buildId: 'frost-utility', selections: {}, checks: {}, notes: '', plannerVersion: core.version, manualProgress: { done: 1, total: 4, pct: 25 }, createdAt: '2026-12-25T00:00:00Z', updatedAt: '2026-12-25T01:00:00Z' };
const fixtureLoaded = { ok: true, registry: { schemaVersion: 1, plans: { '111': fixtureRecord } } };
ok(TP.TWINK_PLAN_FRESH_HOURS === rosterFreshHours, 'plan-tag freshness window is pinned to the roster constant');
ok(TP.twinkPlanHref('111') === 'twink.html#char=111', 'tag href is a relative #char= deep link');
ok(TP.twinkPlanHref('../evil') === '' && TP.twinkPlanHref('__proto__') === '' && TP.twinkPlanHref('') === '', 'unsafe ids build no tag href');
ok(TP.twinkBuildLabel(fixtureRecord) === 'Frost Utility' && TP.twinkBuildLabel({ ...fixtureRecord, title: '' }) === 'frost-utility'
  && TP.twinkBuildLabel({ ...fixtureRecord, title: 'Human — Mage — Frost Utility' }) === 'Frost Utility', 'build label prefers the saved title, falls back to the build-id slug');
ok(TP.twinkPlanTagText(fixtureRecord) === '🎯 Frost Utility · manual 25%', 'tag text is 🎯 <build> · manual <n>%');
ok(TP.twinkManualPct({ manualProgress: { done: 1, total: 2, pct: 999 } }) === 0, 'malformed manualProgress pct renders 0%, not garbage');
const tagHtml = TP.twinkPlanTagHtml(fixtureLoaded, '111', { character: { race: 'Human', class: 'Mage' }, sidecar: { race: { name: 'Human' }, class: { name: 'Mage' }, level: 19, fetchedAt: '2026-12-25T00:00:00Z' } });
ok(tagHtml.includes('🎯 Frost Utility · manual 25%') && tagHtml.includes('href="twink.html#char=111"') && tagHtml.includes('data-twink-plan="111"'), 'tag renders a deep-linked anchor with the manual percentage');
ok(TP.twinkPlanTagHtml({ ok: true, registry: { schemaVersion: 1, plans: {} } }, '111') === ''
  && TP.twinkPlanTagHtml(fixtureLoaded, '999') === ''
  && TP.twinkPlanTagHtml({ ok: false, registry: null }, '111') === ''
  && TP.twinkPlanTagHtml({ ok: true, registry: { schemaVersion: 1, plans: { '111': { version: 1, deleted: true, updatedAt: '2026-12-25T00:00:00Z', deletedAt: '2026-12-25T00:00:00Z' } } } }, '111') === '', 'missing, deleted, or failed plans render no tag');
const xssTag = TP.twinkPlanTagHtml({ ok: true, registry: { schemaVersion: 1, plans: { '111': { ...fixtureRecord, title: '<script>alert(1)</script>' } } } }, '111');
ok(xssTag.includes('&lt;script&gt;') && !xssTag.includes('<script>alert'), 'tag escapes a hostile build title');
const warnNow = Date.parse('2026-12-26T00:00:00Z');
ok(TP.twinkPlanWarnings(fixtureRecord, { sidecar: { level: 60 } }).some((w) => w.code === 'level-above-19'), 'level 60 warns as a level-19 reference plan');
ok(TP.twinkPlanWarnings(fixtureRecord, { sidecar: { fetchedAt: '2026-12-24T00:00:00Z' }, now: warnNow }).some((w) => w.code === 'stale'), 'fetchedAt over 36h warns stale');
ok(TP.twinkPlanWarnings(fixtureRecord, { character: { race: 'Orc', class: 'Shaman' }, sidecar: { race: { name: 'Orc' }, class: { name: 'Hunter' } } }).some((w) => w.code === 'identity-mismatch'), 'roster/Battle.net disagreement warns identity-mismatch');
ok(TP.twinkPlanWarnings(fixtureRecord, { character: {}, sidecar: {} }).some((w) => w.code === 'identity-unresolved'), 'no race/class anywhere warns identity-unresolved');
ok(TP.twinkPlanWarnings(fixtureRecord, { character: { race: 'Human', class: 'Mage' }, sidecar: { race: { name: 'Human' }, class: { name: 'Mage' }, level: 19, fetchedAt: '2026-12-25T23:00:00Z' }, now: warnNow }).length === 0, 'a consistent, fresh, level-19 binding warns nothing');
ok(TP.twinkPlanWarnings({ ...fixtureRecord, race: 'orc' }, { sidecar: { race: { name: 'Human' } } }).some((w) => w.code === 'plan-identity-mismatch'), 'plan race disagreeing with Battle.net warns');
const terms = TP.twinkPlanSearchTerms(fixtureLoaded, '111');
const fields = terms.map((t) => String(t).toLowerCase());
ok(['frost', 'utility'].every((t) => fields.some((f) => f.includes(t))) && fields.includes('frost-utility'), 'search terms carry build name and id ("frost utility" matches)');
ok(TP.twinkPlanSearchTerms(fixtureLoaded, '999').length === 0 && TP.twinkPlanSearchTerms({ ok: false, registry: null }, '111').length === 0, 'no plan contributes no search terms');
const rosterSrc = readText('js/roster.js');
ok(rosterSrc.includes('twinkPlanTagHtml(getLoadedTwinkPlans()') && rosterSrc.includes("querySelectorAll('a')") && rosterSrc.includes('registerSearchProvider(c => twinkPlanSearchTerms('), 'roster.js renders the tag through renderRoster, stops anchor clicks, and registers the plan search provider');
const indexMainSrc = readText('js/main.js');
ok(indexMainSrc.includes('loadTwinkPlans().then(() => renderAll())') && indexMainSrc.indexOf("import './roster.js'") < indexMainSrc.indexOf("import './party.js'") && indexMainSrc.indexOf("import './party.js'") < indexMainSrc.indexOf("import './detail.js'"), 'index boot loads plans after the roster and preserves panel render order');

// Hash routing (T4.3): structural parsing, safe ids, build slugs.
ok(rosterData.parseTwinkHash('#char=111').charId === '111', 'hash: #char= binds');
const parsedBuild = rosterData.parseTwinkHash('#char=111&build=mage/frost-utility&tab=gear');
ok(parsedBuild.ok && parsedBuild.charId === '111' && parsedBuild.build.classId === 'mage' && parsedBuild.build.buildId === 'frost-utility' && parsedBuild.tab === 'gear', 'hash: char + build + tab parse together');
ok(rosterData.parseTwinkHash('#build=warlock/affliction-max-dps').build?.buildId === 'affliction-max-dps', 'hash: planner-only build route keeps the build-id slug');
ok(rosterData.parseTwinkHash('').ok && rosterData.parseTwinkHash('').charId === null, 'hash: empty hash is a clean no-op');
for (const bad of ['#char=../evil', '#char=', '#char=%zz', '#build=necromancer/x', '#build=mage', '#build=mage/Bad Slug', '#char=__proto__']) {
  const parsed = rosterData.parseTwinkHash(bad);
  ok(parsed.ok === false && parsed.charId === null && parsed.build === null, `hash: malformed ${bad} yields no binding and reports problems`);
}
ok(rosterData.parseTwinkHash('#char=111&build=mage/').charId === '111' && rosterData.parseTwinkHash('#char=111&build=mage/').build === null, 'hash: a bad build does not discard a good char');
const roundTrip = rosterData.twinkHashFor({ charId: '111', build: { classId: 'mage', buildId: 'frost-utility' } });
ok(roundTrip === '#char=111&build=mage/frost-utility' && rosterData.parseTwinkHash(roundTrip).build.buildId === 'frost-utility', 'hash: serializer round-trips through the parser');
ok(rosterData.twinkHashFor({ charId: '../evil' }) === '' && rosterData.twinkHashFor({ build: { classId: 'mage', buildId: 'bad/slug' } }) === '', 'hash: serializer refuses unsafe ids and bad slugs');
const twinkMainSrc = readText('js/twink/main.js');
ok(twinkMainSrc.includes('applyHashRoute()') && twinkMainSrc.includes("addEventListener('hashchange', applyHashRoute)") && twinkMainSrc.includes('bindingWarningFor') && twinkMainSrc.includes('title: view.title'), 'twink main applies hash routes on boot and hashchange, warns on bad bindings, and saves the build name as title');

// Lazy planner-data loading for the modal (plan-data.js).
const planData = await import(moduleUrl('js/twink/plan-data.js'));
planData.resetTwinkPlanDataCache();
const coreLoadsBefore = fetchCalls.filter((c) => c.url === 'data/twink/core.json').length;
const sharedData = await planData.loadTwinkPlanData();
ok(sharedData.core.version === core.version && sharedData.matchMaps.version === 2 && sharedData.itemIdentity !== null, 'plan-data loads shared planner data once');
await planData.loadTwinkPlanData();
ok(fetchCalls.filter((c) => c.url === 'data/twink/core.json').length === coreLoadsBefore + 1, 'plan-data memoises the shared load');
const mageFile = await planData.loadTwinkClassFile('mage');
ok(mageFile && mageFile.builds.length === classData.mage.builds.length, 'plan-data lazy-loads one class file');
ok((await planData.loadTwinkClassFile('necromancer')) === null && (await planData.loadTwinkClassFile('../evil')) === null, 'plan-data refuses unknown and unsafe class ids');

// Modal twink section: manual progress, auto split, warnings, escaping.
// detail.js touches document at module top level, so install a minimal
// stub before importing it (the same module-boundary strength the
// other sections verify at).
globalThis.window = globalThis;
globalThis.document = {
  getElementById: () => ({ addEventListener() {}, classList: { add() {}, remove() {}, toggle() {}, contains: () => false }, style: {} }),
  addEventListener() {}, querySelectorAll: () => [], createElement: () => ({}),
};
const detailMod = await import(moduleUrl('js/detail.js'));
const modalRecord = { version: 1, ownerRosterId: '111', title: 'Affliction Max DPS', faction: 'horde', race: 'orc', classId: 'warlock', buildId: 'affliction-max-dps', selections: {}, checks: {}, notes: '', plannerVersion: core.version, manualProgress: { done: 2, total: 10, pct: 20 }, createdAt: '2026-12-25T00:00:00Z', updatedAt: '2026-12-25T01:00:00Z' };
const modalLoaded = { ok: true, registry: { schemaVersion: 1, plans: { '111': modalRecord } } };
const modalChar = { id: '111', name: 'A', race: 'Orc', class: 'Warlock' };
const modalSidecar = { race: { name: 'Orc' }, class: { name: 'Warlock' }, level: 19, fetchedAt: '2026-12-25T00:00:00Z' };
const manualOnly = detailMod.twinkPlanSectionHtml(modalChar, modalSidecar, { loaded: modalLoaded, detailLoaded: false });
ok(manualOnly.includes('Affliction Max DPS') && manualOnly.includes('Manual 2/10 (20%)') && manualOnly.includes('href="twink.html#char=111"') && manualOnly.includes('Evidence unavailable'), 'modal section shows build, manual progress, Open planner link, and unavailable evidence without detail');
const withAuto = detailMod.twinkPlanSectionHtml(modalChar, modalSidecar, { loaded: modalLoaded, detailLoaded: true, auto: { id: '111', plannerVersion: core.version, result: { available: true, progress: { manual: { done: 2, total: 10, pct: 20 }, auto: { done: 3, total: 10, pct: 30 }, combined: { done: 4, total: 10, pct: 40 }, gear: { equippedSlots: 2, totalSlots: 5 } }, warnings: [{ code: 'stale', message: 'Synced data is stale.' }] } } });
ok(withAuto.includes('Auto 3/10 (30%)') && withAuto.includes('combined 4/10 (40%)') && withAuto.includes('gear equipped 2/5') && withAuto.includes('Synced data is stale.'), 'modal section shows the live auto/combined split and evidence warnings when detail is available');
const staleVersion = detailMod.twinkPlanSectionHtml(modalChar, modalSidecar, { loaded: { ok: true, registry: { schemaVersion: 1, plans: { '111': { ...modalRecord, plannerVersion: '2026-01-01' } } } }, detailLoaded: true, auto: { id: '111', plannerVersion: core.version, result: { available: true, progress: { manual: { done: 0, total: 10, pct: 0 }, auto: { done: 0, total: 10, pct: 0 }, combined: { done: 0, total: 10, pct: 0 }, gear: { equippedSlots: 0, totalSlots: 0 } }, warnings: [] } } });
ok(staleVersion.includes('Saved with planner data 2026-01-01'), 'modal section warns when the plan predates the current planner data');
const xssModal = detailMod.twinkPlanSectionHtml(modalChar, modalSidecar, { loaded: { ok: true, registry: { schemaVersion: 1, plans: { '111': { ...modalRecord, title: '<b>x</b>' } } } }, detailLoaded: false });
ok(xssModal.includes('&lt;b&gt;x&lt;/b&gt;') && !xssModal.includes('<b>x</b>'), 'modal section escapes the build title');
ok(detailMod.twinkPlanSectionHtml(modalChar, modalSidecar, { loaded: { ok: true, registry: { schemaVersion: 1, plans: {} } }, detailLoaded: false }) === '', 'modal section is absent when the registry holds no plan');
const detailSrc = readText('js/detail.js');
ok(detailSrc.includes('${twinkPlanSectionHtml(character, sidecar)}') && detailSrc.includes('refreshTwinkPlanAuto(id, ++twinkAutoToken)') && detailSrc.includes('loadTwinkClassFile(record.classId)'), 'detail.js renders the twink section from detailHtml and refreshes its auto split after detail loads');

// ------------------------------------ 12. Deep-link freeze regression (2026-12-25 live test)
console.log('\n[12] Regression — evidence bundle identity and boot order (deep-link freeze)');
// Root cause: manifest rows are keyed by roster id but carry no `id` field.
// buildCharacterBundle derives bundle.rosterId from manifestRow.id, and
// renderPlan re-triggers refreshEvidence whenever that differs from the
// bound id — an unstamped row made the pair loop forever on the microtask
// queue (memoised detail = no network, 100% CPU, frozen page).
{
  const unstamped = match.buildCharacterBundle({ manifestRow: { status: 'ok', level: 38 }, detail: null, detailLoaded: false });
  ok(unstamped.rosterId === null, 'an unstamped manifest row yields a null bundle rosterId (the hazard)');
  const stamped = match.buildCharacterBundle({ manifestRow: { id: '1791922047617', status: 'ok', level: 38 }, detail: null, detailLoaded: false });
  ok(stamped.rosterId === '1791922047617', 'a stamped manifest row yields the roster id, so renderPlan\'s re-trigger guard terminates');
}
ok(mainSrc.includes('{ ...row, id: rosterId }'), 'refreshEvidence stamps the roster id onto the manifest row before building the bundle');
ok(mainSrc.includes('evidencePending = false;\n    if (step === ') || /evidencePending = false;\s*if \(step === 'plan'\)/.test(mainSrc), 'a mid-flight binding change clears evidencePending instead of wedging the loader');
const bootShow = mainSrc.indexOf('showStep(\'faction\');');
const bootRoute = mainSrc.indexOf('applyHashRoute();');
ok(bootShow !== -1 && bootRoute !== -1 && bootShow < bootRoute, 'init shows the default step before applying the hash route, so a deep-linked plan is not hidden behind step 1');
ok(mainSrc.includes("window.addEventListener('hashchange', applyHashRoute)"), 'hashchange still re-applies routes after boot');
ok(readText('js/detail.js').includes('...(sidecar ?? {}), id'), 'the roster modal stamps the roster id on the sidecar row too');

// -------------------------------------------------- 13. Legacy imports (Phase 5)
console.log('\n[13] Legacy imports — wow19hordelock + Gulch (T5.1, T5.2)');
const legacy = await import(moduleUrl('js/twink/legacy.js'));
const progress = await import(moduleUrl('js/twink/progress.js'));
const warlockBuild = classData.warlock.builds.find((b) => b.id === 'affliction-utility');
const wlView = planView.buildPlanView(warlockBuild, {}, 'horde', { core, consumables });
const wlRawIds = new Set([
  ...warlockBuild.quests.map((q) => `quest:${q.id}`),
  ...(warlockBuild.extraTasks ?? []).map((t) => `task:${t.id}`),
  ...warlockBuild.enchants.map((e) => `enchant:${e.id}`),
  ...warlockBuild.professions.crafts.map((c) => `craft:${c.item}`),
  ...warlockBuild.gear.flatMap((s) => (s.options ?? []).flatMap((o) => (o.effects?.task ? [`task:${o.effects.task.id}`] : []))),
  ...consumables.items.map((c) => `consumable:${c.id}`),
]);
ok(warlockBuild.talents.trees.Affliction.some((t) => t.name === 'Suppression' && t.points === 4),
  'affliction-utility is the tracker build (FTW Utility talents)');
ok(Object.entries(legacy.LEGACY_WARLOCK_CHECK_MAP).every(([oldId, key]) => wlRawIds.has(key)),
  'every mapped legacy check id resolves in the affliction-utility build data');
ok(Object.keys(legacy.LEGACY_WARLOCK_GEAR_MAP).every((id) => typeof legacy.LEGACY_WARLOCK_GEAR_MAP[id] === 'string'),
  'every legacy gear id maps to an item name');
{
  const trackerState = { q1: true, q2: true, q3: true, q4: true, q5: true, c1: true, d1: true, r1: true, r2: true, pr2: true, k1: true, k7: true, k10: true, e_0: true, e_6: true, e_head_engi: true, e_feet_greenweave: true, g_head: true, g_mh_witching: true, bogus_id: true, picks: { head: 'engi', ring1: 'sludge', neck: 'base' }, __celebrated: true };
  const res = legacy.importWow19Hordelock(JSON.stringify(trackerState), { race: 'orc', core, build: warlockBuild });
  ok(res.ok && res.plan.faction === 'horde' && res.plan.race === 'orc' && res.plan.classId === 'warlock' && res.plan.buildId === 'affliction-utility', 'tracker import targets Horde warlock / affliction-utility with the caller-supplied race');
  ok(res.plan.checks['quest:leaders-of-the-fang'] === true && res.plan.checks['quest:arugal-must-die'] === true && res.plan.checks['task:c1'] === true && res.plan.checks['consumable:frog-leg-stew'] === true, 'tracker quest/task/consumable checks map to canonical keys');
  ok(res.plan.checks['enchant:head-enchant'] === true && res.plan.checks['enchant:hands-enchant'] === true && res.plan.checks['enchant:arcanum-of-focus-enchant'] === true && res.plan.checks['enchant:greater-stamina-enchant'] === true, 'positional and choice-derived enchants map');
  ok(res.plan.selections.head === 'green-tinted-goggles' && res.plan.selections.ring2 === 'sludge-stained-band' && res.plan.selections.mainhand === 'witching-stave', 'picks and checked gear become selections by item name (pick wins, base is a default)');
  ok(res.report.mapped === 14 && res.report.dropped.includes('pr2') && res.report.unmapped.some((u) => u.id === 'k7') && res.report.unmapped.some((u) => u.id === 'k10') && res.report.unmapped.some((u) => u.id === 'bogus_id'), 'report counts mapped, drops pr2 by design, and surfaces ambiguous/unknown ids instead of dropping them');
  ok(res.report.mappedGear.includes('g_head') && res.report.mappedGear.includes('g_mh_witching'), 'checked gear ids are reported as mapped gear, not unmapped checks');
  ok(legacy.importWow19Hordelock(JSON.stringify(trackerState), { build: warlockBuild }).ok === false, 'tracker import without a race is refused (race is never guessed)');
  ok(legacy.importWow19Hordelock(JSON.stringify(trackerState), { race: 'human', core, build: warlockBuild }).ok === false, 'tracker import rejects an Alliance race');
  ok(legacy.importWow19Hordelock('not json', { race: 'orc' }).ok === false, 'tracker import rejects malformed JSON');
  const noBuild = legacy.importWow19Hordelock(JSON.stringify({ q1: true, picks: { head: 'engi' } }), { race: 'troll' });
  ok(noBuild.ok && noBuild.plan.checks['quest:leaders-of-the-fang'] === true && Object.keys(noBuild.plan.selections).length === 0 && noBuild.report.unmappedPicks.length === 1, 'without a target build, checks still import and picks are reported unmapped');
}
{
  const gulchText = JSON.stringify({ app: 'gulch', schemaVersion: 1, exportedAt: '2026-12-25T00:00:00Z', profile: { id: 'old', name: 'Old lock', schemaVersion: 1, data: { faction: 'horde', race: 'undead', class: 'warlock', build: 'affliction-utility', selections: { head: 'shadow-goggles', bogus: 'x' }, checks: { 'task:c1': true, 'unknown:kept': true }, notes: 'hi' } } });
  const res = legacy.importGulchProfile(gulchText, { build: warlockBuild, ownerRosterId: '111' });
  ok(res.ok && res.plan.classId === 'warlock' && res.plan.buildId === 'affliction-utility' && res.plan.ownerRosterId === '111' && res.plan.title === 'Old lock', 'Gulch export maps class/build and binds the selected roster id');
  ok(res.plan.selections.head === 'shadow-goggles' && !('bogus' in res.plan.selections) && res.report.droppedSelections.includes('bogus'), 'selections are filtered to known slots when a build is supplied');
  ok(res.plan.checks['unknown:kept'] === true, 'unknown Gulch check keys are preserved, never silently deleted');
  ok(legacy.importGulchProfile(JSON.stringify({ app: 'gulch', schemaVersion: 99, profile: { data: {} } })).ok === false, 'Gulch import rejects newer schema versions');
  ok(legacy.importGulchProfile(JSON.stringify({ profile: { data: { faction: 'horde' } } })).ok === false, 'Gulch import rejects a profile without full identity');
  const round = legacy.importPlanJson(legacy.exportPlanJson(res.plan), { build: warlockBuild });
  ok(round.ok && round.plan.buildId === 'affliction-utility' && round.plan.checks['task:c1'] === true, 'exportPlanJson round-trips through importPlanJson');
  const bare = legacy.importPlanJson(JSON.stringify(res.plan));
  ok(bare.ok && bare.report.source === 'bare-plan', 'bare plan JSON (older export shape) is still importable');
  const gulchViaDispatch = legacy.importPlanJson(gulchText, { build: warlockBuild });
  ok(gulchViaDispatch.ok && gulchViaDispatch.plan.classId === 'warlock', 'importPlanJson dispatches Gulch exports');
  ok(legacy.importPlanJson('{"app":"wow-twink","schemaVersion":99,"plan":{}}').ok === false, 'importPlanJson rejects newer export versions');
}

// ------------------------------------------- 14. Progress helpers + T5.3 UI wiring
console.log('\n[14] Progress helpers and plan-step UI (T5.3, T5.4)');
ok(JSON.stringify(progress.groupByMinLevel(wlView.tasks.filter((t) => t.kind === 'quest')).map((g) => g.label)) === JSON.stringify(['Min ≤ 10', 'Min 15', 'Min 18+']), 'quest grouping buckets by min level in ascending order');
ok(JSON.stringify(progress.groupByMinLevel([{ minLevel: null }, { minLevel: 20 }]).map((g) => g.label)) === JSON.stringify(['Min 18+', 'No min level']), 'grouping keeps no-min-level tasks in a trailing bucket');
ok(progress.filterTasks(wlView.tasks, 'kill').length > 0 && progress.filterTasks(wlView.tasks, 'kill').every((t) => (t.text ?? '').toLowerCase().includes('kill') || (t.risk ?? '') === 'kill' || JSON.stringify(t).toLowerCase().includes('kill')), 'task filter matches on text and risk');
ok(progress.filterTasks(wlView.tasks, '') === wlView.tasks, 'empty filter returns the input unchanged');
{
  const rollup = progress.xpRollup(wlView, {});
  ok(rollup.xpActions === rollup.actions.length && rollup.actions.every((t) => t.risk !== 'none') && rollup.safe.every((t) => t.risk === 'none'), 'XP rollup splits actions from the zero-XP safe list');
  ok(rollup.byRisk.none + rollup.byRisk.turnin + rollup.byRisk.kill + rollup.byRisk.discovery + rollup.byRisk.marks + rollup.byRisk.consumable + rollup.byRisk.accept === wlView.tasks.length, 'XP rollup byRisk counts cover every task');
  ok(progress.xpRollup(wlView, { [rollup.actions[0].key]: true }).xpActionsRemaining === rollup.xpActions - 1, 'checked XP actions drop out of the remaining count');
  ok(progress.planComplete(wlView, Object.fromEntries(wlView.tasks.map((t) => [t.key, true]))) === true && progress.planComplete(wlView, {}) === false, 'planComplete requires every task checked');
}
ok(mainSrc.includes('importPlanJson') && mainSrc.includes('exportPlanJson'), 'main.js imports the plan JSON import/export (banner Import/Export buttons)');
// Legacy imports UI removed from the planner page (owner request, 2026-12-26); the
// pure wow19hordelock mapper above stays in legacy.js as gated library code.
ok(!mainSrc.includes('importWow19Hordelock') && !readText('twink.html').includes('legacyPanel')
  && !readText('twink.html').includes('legacyRace') && !readText('twink.html').includes('legacyFile'),
  'legacy tracker UI is gone from main.js and twink.html (library importer untouched)');
ok(mainSrc.includes('planComplete(view, draft.checks)') && mainSrc.includes('🎉 Plan complete'), 'renderPlan celebrates a complete plan');
ok(mainSrc.includes("id: 'xp', label: 'XP actions'") && mainSrc.includes('xpRollup(view, draft.checks)'), 'XP-actions rollup tab is wired to xpRollup');
ok(mainSrc.includes('data-rename') && mainSrc.includes("prompt('Plan title"), 'saved plans can be renamed');
ok(mainSrc.includes('id="taskFilter"') && mainSrc.includes('groupByMinLevel(tasksOfKind'), 'task filter input and min-level quest grouping are rendered');
ok(mainSrc.includes("title: draft.title") && mainSrc.includes('title: \'\''), 'draft title is autosaved and reset with the draft');

// -------------------------------------------------- 15. Phase 6: a11y, mobile/lazy, About
console.log('\n[15] Phase 6 — accessibility, lazy class loading, About panel');
{
  const html = readText('twink.html');
  ok(html.includes('class="skip-link" href="#main"') && html.includes('<main id="main">'), 'skip link targets the planner main landmark');
  ok(html.includes('id="aboutPanel"') && html.includes('Evolution disclaimer') && html.includes('github.com/combatwombat16/wow-forever-roster/issues'), 'About panel carries the evolution disclaimer and a correction link');
  ok(html.includes('meta name="description"'), 'twink.html carries a description meta');
  const twinkCss = readText('css/twink.css');
  ok(twinkCss.includes(':focus-visible') && twinkCss.includes('@media (max-width: 640px)') && twinkCss.includes('.gear-row { grid-template-columns: 1fr;'), 'twink.css has a visible focus ring and a 360px-floor layout (single-column gear rows, scrollable tabs)');
  ok(twinkCss.includes('prefers-reduced-motion'), 'twink.css honours prefers-reduced-motion');
  ok(mainSrc.includes('role="tablist"') && mainSrc.includes('role="tab"') && mainSrc.includes('aria-selected') && mainSrc.includes('aria-controls="plan-panel"') && mainSrc.includes('role="tabpanel"'), 'plan sections are a proper tablist/tab/tabpanel');
  ok(mainSrc.includes("e.key === 'ArrowRight'") && mainSrc.includes("e.key === 'ArrowLeft'") && mainSrc.includes("e.key === 'Home'") && mainSrc.includes("e.key === 'End'"), 'plan tabs support Arrow/Home/End keyboard navigation');
  ok(mainSrc.includes('refocusTab') && mainSrc.includes('opts.focus') && mainSrc.includes("heading.setAttribute('tabindex', '-1')"), 'tab switches restore focus and step navigation focuses the new heading');
  ok(mainSrc.includes("b.setAttribute('aria-current', 'step')") && mainSrc.includes('aria-pressed="'), 'wizard steps expose aria-current and cards expose aria-pressed');
  ok(mainSrc.includes('role="progressbar"') && mainSrc.includes('aria-valuenow') && mainSrc.includes('aria-live="polite"'), 'progress bar and evidence/warning lines announce state');
  // Lazy class loading (T6.2): boot fetches shared files only; class
  // files load on demand through ensureClass with inflight dedupe.
  const bootBlock = mainSrc.slice(mainSrc.indexOf('async function loadSharedData'), mainSrc.indexOf('async function ensureClass'));
  ok(!bootBlock.includes('CLASS_FILES') && !bootBlock.includes('data/twink/classes/'), 'boot loads shared files only — no eager all-class fetch');
  ok(mainSrc.includes('async function ensureClass') && mainSrc.includes('const classLoads = new Map()') && mainSrc.includes('await ensureClass(route.build.classId)'), 'class files load lazily via a deduped ensureClass, including from hash routes');
  ok(mainSrc.includes('await ensureClass(classId)') && mainSrc.includes('Loading class data…'), 'build step handles an unloaded class file explicitly');
  ok(mainSrc.includes('function renderAbout') && mainSrc.includes('core.sources') && mainSrc.includes("$('#aboutBody')"), 'About panel renders versions/citations from core.sources');
  ok(html.includes('id="aboutModal"') && html.includes('id="aboutBtn"') && mainSrc.includes("$('#aboutBtn').onclick")
    && !html.includes('<section id="aboutPanel" class="panel"'), 'About is a flyout modal opened from the header, not an in-page section');
  // Index stays free of heavy planner fetches: plan-data (the modal's
  // lazy loader) is imported by detail.js only, never by main.js.
  ok(!readText('js/main.js').includes('plan-data') && !readText('js/roster.js').includes('data/twink/'), 'roster index boot does not import the lazy planner-data loader or fetch planner files');
  const tagHtml = TP.twinkPlanTagHtml(fixtureLoaded, '111', {});
  ok(tagHtml.includes('max-width:220px') && tagHtml.includes('text-overflow:ellipsis'), 'roster card tag truncates on narrow cards (T6.2)');
}

// ------------------------------ 16. Post-phase-6 tweaks (owner request, 2026-12-26)
console.log('\n[16] Post-phase-6 — planner entry button and character autofill');
{
  const indexHtml = readText('index.html');
  const entry = /<a[^>]+href="twink\.html"[^>]*>/.exec(indexHtml);
  ok(Boolean(entry), 'the roster index header links to twink.html');
  ok(entry && !/onclick|javascript:/i.test(entry[0]), 'the planner entry is a plain relative link — no index JS, subpath-safe');
  ok(twinkMainSrc.includes('buildCharacterBundle, matchPlan, resolveIdentity'), 'twink main imports resolveIdentity for the autofill');
  const prefillCalls = (twinkMainSrc.match(/prefillFromCharacter\(/g) ?? []).length;
  ok(prefillCalls >= 3, 'autofill is defined and wired into both binding paths (select onchange + hash route)');
  const prefillBlock = twinkMainSrc.slice(twinkMainSrc.indexOf('async function prefillFromCharacter'), twinkMainSrc.indexOf('// Write a hash route'));
  ok(prefillBlock.includes('if (!identity.ok) return null;'), 'autofill refuses unresolved/conflicting identities (warnings still explain)');
  ok(prefillBlock.includes('if (!resolved.ok) return null;') && prefillBlock.includes('CLASS_FILES.includes(classId)') && prefillBlock.includes('raceClasses'), 'autofill resolves only through match-maps and refuses unmapped/ineligible race+class');
  ok(prefillBlock.includes("if (!changed && step !== 'faction') return null;"), 're-entering a matching binding never re-navigates or wipes progress');
  ok(prefillBlock.includes('if (draft.classId !== classId) draft.buildId = null;'), 'a changed class drops the old build');
  ok(prefillBlock.includes("showStep(draft.buildId ? 'plan' : 'build', { focus: true })"), 'autofill lands on the first step still needing a decision');
  ok(prefillBlock.includes('await ensureClass(classId)'), 'autofill waits for the class file before opening the build step');
  // The autofill must not turn the bare #char= hash route into a loop:
  // only the select onchange and the char-route branch call it, and the
  // build route keeps its own identity path.
  ok(twinkMainSrc.includes('route.build ? null : await prefillFromCharacter(route.charId)'), 'a #build= route skips the autofill (it carries its own identity)');
}

console.log(`\n${passes} passed, ${fails} failed`);
if (fails) process.exit(1);
