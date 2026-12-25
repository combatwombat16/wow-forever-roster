// Live planner validation (Phase 5 revalidation): drive the REAL twink.html
// and index.html in headless Chromium over raw CDP (no Playwright needed;
// Node 22 has WebSocket). Complements the module-boundary harnesses
// (verify_twink.mjs etc.), which cannot catch boot/render/integration bugs.
//
// Env overrides: DOLL_CHROME (chrome-headless-shell binary),
// LIVE_PORT (debug port), LIVE_SITE_PORT (local http.server port).
// Not wired into the secret-free PR gate yet — run deliberately; the T6.5
// deploy check supersedes it for the PAT writer round-trip.
import { spawn } from 'child_process';
import fs from 'fs';

const CHROME = process.env.DOLL_CHROME
  ?? '/home/pandamancer/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell';
const PORT = Number(process.env.LIVE_PORT || 9333);
const SITE_PORT = Number(process.env.LIVE_SITE_PORT || 8777);
const REPO = new URL('../..', import.meta.url).pathname.replace(/\/$/, '');
const BASE = `http://127.0.0.1:${SITE_PORT}`;

const results = [];
const ok = (cond, msg) => { results.push([!!cond, msg]); console.log(`${cond ? 'PASS' : 'FAIL'} ${msg}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitCdp() {
  for (let i = 0; i < 100; i++) {
    try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return r.json(); } catch {}
    await sleep(200);
  }
  throw new Error('chrome devtools never came up');
}

class Session {
  constructor(ws) { this.ws = ws; this.id = 0; this.pending = new Map(); this.events = [];
    this.handlers = new Map();
    ws.onmessage = (m) => { const msg = JSON.parse(m.data);
      if (msg.id && this.pending.has(msg.id)) { const { res, rej } = this.pending.get(msg.id); this.pending.delete(msg.id); msg.error ? rej(new Error(JSON.stringify(msg.error))) : res(msg.result); }
      else if (msg.method) { this.events.push(msg); for (const h of this.handlers.get(msg.method) ?? []) h(msg.params); }
    };
  }
  send(method, params = {}) { const id = ++this.id; this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((res, rej) => this.pending.set(id, { res, rej })); }
  on(method, fn) { if (!this.handlers.has(method)) this.handlers.set(method, []); this.handlers.get(method).push(fn); }
  async ev(expr) {
    const r = await this.send('Runtime.evaluate', { expression: `(async()=>{${expr}})()`, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(`page eval threw: ${r.exceptionDetails.exception?.description ?? JSON.stringify(r.exceptionDetails)}`);
    return r.result.value;
  }
  async waitFor(expr, timeout = 8000) {
    const t0 = Date.now();
    for (;;) {
      let v = null;
      try { v = await this.ev(`return (${expr});`); } catch {}
      if (v) return v;
      if (Date.now() - t0 > timeout) throw new Error(`timeout waiting for: ${expr}`);
      await sleep(120);
    }
  }
}

async function openPage(url) {
  const { webSocketDebuggerUrl } = await (await fetch(`http://127.0.0.1:${PORT}/json/new?${encodeURIComponent(url)}`, { method: 'PUT' })).json();
  const ws = new WebSocket(webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  const s = new Session(ws);
  await s.send('Page.enable'); await s.send('Runtime.enable'); await s.send('DOM.enable');
  await s.send('Page.addScriptToEvaluateOnNewDocument', { source: `
    window.__dialogs = [];
    window.alert = (m) => { window.__dialogs.push('alert:' + m); };
    window.confirm = (m) => { window.__dialogs.push('confirm:' + m); return true; };
    window.prompt = (m, d) => { window.__dialogs.push('prompt:' + m); return window.__promptAnswer !== undefined ? window.__promptAnswer : d; };
  ` });
  s.consoleErrors = [];
  s.on('Runtime.consoleAPICalled', (p) => { if (p.type === 'error') s.consoleErrors.push(JSON.stringify(p.args?.map((a) => a.value ?? a.description))); });
  s.on('Log.entryAdded', (p) => { if (p.entry.level === 'error') s.consoleErrors.push(p.entry.text); });
  await s.send('Log.enable').catch(() => {});
  await s.send('Page.navigate', { url });
  await s.waitFor('document.readyState === "complete"');
  return s;
}

async function clickText(s, sel, re) {
  const out = await s.ev(`
    const b = [...document.querySelectorAll(${JSON.stringify(sel)})].find((x) => ${String(re)}.test(x.textContent));
    if (!b) return null;
    b.click(); return b.textContent.trim().slice(0, 40);`);
  if (out === null) throw new Error(`no ${sel} matching ${re}`);
  return out;
}
const stepVisible = async (s, name) => {
  try { await s.waitFor(`(() => { const el = document.querySelector('#step-${name}'); return el && !el.hidden; })()`); }
  catch (e) {
    const diag = await s.ev(`return JSON.stringify({step: document.querySelector('#crumbs').textContent, factionHidden: document.querySelector('#step-faction').hidden, raceHtml: document.querySelector('#step-race').innerHTML.slice(0,80), ls: Object.keys(localStorage)});`);
    throw new Error(`${e.message} | diag: ${diag}`);
  }
};

async function main() {
  // Fixtures
  fs.writeFileSync('/tmp/tracker-export.json', JSON.stringify({
    q1: true, q2: true, c1: true, d1: true, r1: true, pr2: true, k1: true, k7: true, k8: true, k10: true,
    a_staff: true, e_0: true, e_head_engi: true, g_head: true, g_mh_witching: true, bogus_id: true,
    picks: { head: 'engi', ring1: 'sludge', neck: 'base' }, __celebrated: true,
  }));
  fs.writeFileSync('/tmp/gulch-export.json', JSON.stringify({
    app: 'gulch', schemaVersion: 1, exportedAt: '2026-12-25T00:00:00Z',
    profile: { id: 'old', name: 'Old lock', schemaVersion: 1, data: {
      faction: 'horde', race: 'undead', class: 'warlock', build: 'affliction-utility',
      selections: { head: 'shadow-goggles', bogusSlot: 'x' }, checks: { 'task:c1': true, 'unknown:kept': true }, notes: 'hi' } },
  }));
  fs.writeFileSync('/tmp/newer-export.json', JSON.stringify({ app: 'gulch', schemaVersion: 99, profile: { name: 'future', data: { faction: 'horde', race: 'orc', class: 'warlock', build: 'affliction-utility' } } }));

  const server = spawn('python3', ['-m', 'http.server', '8777', '-d', REPO], { stdio: 'ignore' });
  const chrome = spawn(CHROME, ['--remote-debugging-port=' + PORT, '--no-sandbox', '--disable-gpu', '--user-data-dir=/tmp/hshell-p6-' + Date.now(), 'about:blank'], { stdio: 'ignore' });
  try {
    await waitCdp();

    // ---------- twink.html: boot ----------
    let s = await openPage(BASE + '/twink.html');
    await s.waitFor(`document.querySelector('#dataMeta') && document.querySelector('#dataMeta').textContent.includes('Data snapshot 2026-12-24')`);
    ok(true, 'boot: shared data loaded');
    const bootFetches = await s.ev(`return performance.getEntriesByType('resource').map((r) => r.name).filter((u) => u.includes('data/twink/'));`);
    ok(!bootFetches.some((u) => u.includes('/classes/')), `boot is lazy: no class files fetched before the class step (${bootFetches.join(', ')})`);
    ok(await s.ev(`return /Planner data/.test(document.querySelector('#aboutBody').textContent) && /ForeverTwinking/.test(document.querySelector('#aboutBody').textContent);`), 'About panel shows planner data version and FTW citation (T6.3)');
    ok(await s.ev(`return !document.querySelector('#step-faction').hidden;`), 'boot: faction step visible by default');
    ok(await s.ev(`return !!document.querySelector('#legacyPanel') && document.querySelector('#legacyRace').options.length >= 4;`), 'legacy panel present with Horde race picker');
    ok((await s.ev(`return document.querySelector('#legacyRace').innerHTML;`)).includes('undead'), 'legacy race picker offers undead');
    const rosterOpts = await s.ev(`return document.querySelector('#characterSelect').options.length;`);
    ok(rosterOpts > 1, `roster character select populated (${rosterOpts - 1} characters)`);

    // ---------- wizard flow ----------
    await clickText(s, '#step-faction .card', /Horde/); await stepVisible(s, 'race');
    await clickText(s, '#step-race .card', /Orc/); await stepVisible(s, 'class');
    await s.waitFor(`document.querySelector('#step-class .card')?.textContent.includes('builds')`);
    const classFetches = await s.ev(`return performance.getEntriesByType('resource').map((r) => r.name).filter((u) => u.includes('/classes/'));`);
    ok(classFetches.length > 0 && classFetches.length < 9, `class step loads only race-eligible class files (${classFetches.length} of 9)`);
    await clickText(s, '#step-class .card', /Warlock/); await stepVisible(s, 'build');
    await clickText(s, '#step-build .card', /Affliction/); await stepVisible(s, 'plan');
    ok(true, 'wizard: faction→race→class→build→plan navigates');
    const tabs = await s.ev(`return [...document.querySelectorAll('.plan-tabs button')].map((b) => b.dataset.tab);`);
    ok(tabs.includes('xp'), 'plan step has an XP actions tab (T5.3)');
    ok(await s.ev(`return document.querySelector('.plan-tabs').getAttribute('role') === 'tablist' && [...document.querySelectorAll('.plan-tabs [role=tab]')].length >= 8;`), 'plan tabs use tablist/tab semantics (T6.1)');
    ok(await s.ev(`return document.querySelector('.progress').getAttribute('role') === 'progressbar';`), 'plan progress exposes progressbar semantics (T6.1)');
    await s.ev(`document.querySelector('[data-tab=gear]').focus(); document.querySelector('[data-tab=gear]').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })); return 1;`);
    ok(await s.ev(`return document.activeElement?.dataset.tab === 'quests';`), 'ArrowRight moves tab focus/selection (T6.1)');
    ok(await s.ev(`return !!document.querySelector('#taskFilter');`), 'task filter input rendered (T5.3)');

    // ---------- min-level quest grouping (T5.4 partial) ----------
    await s.ev(`document.querySelector('[data-tab=quests]').click(); return 1;`);
    const headers = await s.ev(`return [...document.querySelectorAll('#step-plan h3')].map((h) => h.textContent);`);
    ok(headers.some((h) => /Quest gear route — Min \d/.test(h)), `quests grouped by min level: ${JSON.stringify(headers.filter((h) => h.startsWith('Quest gear')))}`);

    // ---------- task filter ----------
    const counts = await s.ev(`
      const all = document.querySelectorAll('#step-plan input[type=checkbox]').length;
      const inp = document.querySelector('#taskFilter');
      inp.value = 'kill'; inp.dispatchEvent(new Event('input', { bubbles: true }));
      const filt = document.querySelectorAll('#step-plan input[type=checkbox]').length;
      inp.value = ''; inp.dispatchEvent(new Event('input', { bubbles: true }));
      return { all, filt };`);
    ok(counts.filt > 0 && counts.filt < counts.all, `task filter narrows quests tab (${counts.filt}/${counts.all} rows match "kill")`);

    // ---------- celebration: check every box on every tab ----------
    for (const tab of ['gear', 'quests', 'reps', 'prof', 'wsg', 'xp', 'prep']) {
      await s.ev(`document.querySelector('[data-tab=${tab}]').click(); return 1;`);
      for (let guard = 0; guard < 400; guard++) {
        const clicked = await s.ev(`const c = document.querySelector('#step-plan input[type=checkbox]:not(:checked)'); if (!c) return 0; c.click(); return 1;`);
        if (!clicked) break;
        await sleep(15);
      }
    }
    ok(await s.waitFor(`!!document.querySelector('#step-plan .celebration')`, 6000).catch(() => false),
      'completion celebration appears when every task is checked (T5.3)');
    const progress = await s.ev(`return document.querySelector('.plan-facts').textContent;`);
    ok(/\(100%\)/.test(progress), `progress reads 100% (${(progress.match(/Progress\s*\d+\/\d+ \(\d+%\)/) || [])[0]})`);

    // ---------- rename (T5.3) ----------
    await s.ev(`window.__promptAnswer = 'Renamed lock'; return 1;`);
    await s.ev(`document.querySelector('#savedPlans [data-rename]').click(); return 1;`);
    const storeState1 = await s.ev(`const m = await import('/js/twink/store.js'); return m.planStore.list().map((p) => p.title);`);
    ok(storeState1.includes('Renamed lock'), `saved plan renamed via ✎ and persisted to store: ${JSON.stringify(storeState1)}`);

    // ---------- legacy tracker import (T5.1) ----------
    await s.ev(`const sel = document.querySelector('#legacyRace'); sel.value = 'undead'; sel.dispatchEvent(new Event('change', { bubbles: true })); return sel.value;`);
    {
      const doc = await s.send('DOM.getDocument');
      const { nodeId } = await s.send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: '#legacyFile' });
      await s.send('DOM.setFileInputFiles', { nodeId, files: ['/tmp/tracker-export.json'] });
      await s.waitFor(`/Imported|Import failed/.test(document.querySelector('#legacyStatus').textContent)`);
      const status = await s.ev(`return document.querySelector('#legacyStatus').textContent;`);
      ok(/Imported \d+ checks/.test(status), `tracker import status: "${status.slice(0, 120)}"`);
      ok(status.includes('k7') && status.includes('k10') && status.includes('a_staff') && status.includes('bogus_id'), 'unmapped ids (k7/k8 ambiguous, k10, a_staff, bogus) reported, not dropped silently');
      ok(status.includes('pr2'), 'pr2 reported as dropped by design');
      const legacyPlan = await s.ev(`const m = await import('/js/twink/store.js'); return m.planStore.list().find((p) => p.title.includes('legacy tracker'));`);
      ok(legacyPlan && legacyPlan.race === 'undead' && legacyPlan.classId === 'warlock' && legacyPlan.buildId === 'affliction-utility', 'tracker plan saved with caller race + fixed build');
      ok(legacyPlan.checks['quest:leaders-of-the-fang'] === true && legacyPlan.checks['enchant:arcanum-of-focus-enchant'] === true, 'tracker checks mapped to canonical keys in the live store');
      ok(legacyPlan.selections.head === 'green-tinted-goggles' && legacyPlan.selections.ring2 === 'sludge-stained-band' && legacyPlan.selections.mainhand === 'witching-stave', 'gear picks resolved by item name incl. ring1→ring2 correction');
    }

    // ---------- Gulch export import (T5.2) ----------
    {
      const doc = await s.send('DOM.getDocument');
      const { nodeId } = await s.send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: '#importFile' });
      await s.send('DOM.setFileInputFiles', { nodeId, files: ['/tmp/gulch-export.json'] });
      await sleep(400);
      const gulchPlan = await s.ev(`const m = await import('/js/twink/store.js'); return m.planStore.list().find((p) => p.title === 'Old lock');`);
      ok(!!gulchPlan, 'Gulch profile export imported into the store');
      ok(gulchPlan.checks['unknown:kept'] === true && gulchPlan.selections.head === 'shadow-goggles' && !('bogusSlot' in gulchPlan.selections),
        'unknown check keys preserved; unknown slot dropped from selections');
      ok(await s.ev(`return !document.querySelector('#step-plan').hidden;`), 'Gulch import opens the plan step');
    }

    // ---------- schema-version rejection ----------
    {
      const doc = await s.send('DOM.getDocument');
      const { nodeId } = await s.send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: '#importFile' });
      await s.send('DOM.setFileInputFiles', { nodeId, files: ['/tmp/newer-export.json'] });
      await sleep(400);
      const dialogs = await s.ev(`return window.__dialogs;`);
      ok(dialogs.some((d) => d.startsWith('alert:Import failed') && /newer/i.test(d)), `newer schema version refused: ${dialogs.filter((d) => d.startsWith('alert')).slice(-1)}`);
    }

    // ---------- race-required ----------
    {
      await s.ev(`const sel = document.querySelector('#legacyRace'); sel.value = ''; return 1;`);
      const doc = await s.send('DOM.getDocument');
      const { nodeId } = await s.send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: '#legacyFile' });
      await s.send('DOM.setFileInputFiles', { nodeId, files: ['/tmp/tracker-export.json'] });
      await s.waitFor(`/race-required/.test(document.querySelector('#legacyStatus').textContent)`);
      const status = await s.ev(`return document.querySelector('#legacyStatus').textContent;`);
      ok(/race-required/.test(status), 'tracker import without a race refused in the UI');
    }

    const twErrs = s.consoleErrors.filter((e) => !/favicon/i.test(e));
    ok(twErrs.length === 0, `twink.html console clean${twErrs.length ? ': ' + twErrs.slice(0, 3).join(' | ') : ''}`);
    await s.send('Page.close').catch(() => {});

    // ---------- deep link (Phase 4 regression) ----------
    s = await openPage(BASE + '/twink.html#build=warlock/affliction-utility&race=undead&faction=horde');
    const deep = await s.waitFor(`!document.querySelector('#step-plan').hidden && /Affliction/.test(document.querySelector('#step-plan h2').textContent)`, 10000).then(() => true).catch(() => false);
    ok(deep, 'deep link #build=… renders the plan directly after boot (no step-1 takeover)');
    await sleep(1200);
    ok(await s.ev(`return !document.querySelector('#step-plan').hidden;`), 'deep-linked plan stays rendered (no re-hide loop)');
    await s.send('Page.close').catch(() => {});

    // ---------- character autofill (post-phase-6 tweak, 2026-12-26) ----------
    // 1794319268034 = Eleventy Fiver: manifest identity Undead Priest Lv 19,
    // so the binding resolves cleanly with no level warning.
    s = await openPage(BASE + '/twink.html');
    await s.waitFor(`document.querySelector('#characterSelect').options.length > 1`);
    {
      const label = await s.ev(`
        const sel = document.querySelector('#characterSelect');
        sel.value = '1794319268034';
        if (!sel.value) return null;
        sel.dispatchEvent(new Event('change', { bubbles: true }));
        return sel.options[sel.selectedIndex].textContent;`);
      ok(label !== null, `binding character selected: ${String(label).slice(0, 60)}`);
      const landed = await s.waitFor(`!document.querySelector('#step-build').hidden`, 10000).then(() => true).catch(() => false);
      ok(landed, 'selecting a character auto-advances past faction/race/class to the build step');
      const buildH2 = await s.ev(`return document.querySelector('#step-build h2')?.textContent ?? '';`);
      ok(/Priest/.test(buildH2), `build step shows the bound character's class: "${buildH2}"`);
      ok(await s.ev(`return document.querySelector('#step-plan').hidden;`), 'plan step stays hidden until a build is chosen');
      const status = await s.ev(`return document.querySelector('#syncStatus').textContent;`);
      ok(/filled from/i.test(status) && !/⚠/.test(status), `sync status explains the prefill: "${status.slice(0, 90)}"`);
      const crumbs = await s.ev(`return [...document.querySelectorAll('#crumbs [data-crumb]')].map((b) => b.dataset.crumb).join(',');`);
      ok(crumbs === 'faction,race,class', `crumbs show faction, race and class all filled: ${crumbs}`);
      const aria = await s.ev(`return document.querySelector('.steps [data-step=build]')?.getAttribute('aria-current');`);
      ok(aria === 'step', 'build step carries aria-current after the autofill');
      const errs = s.consoleErrors.filter((e) => !/favicon/i.test(e));
      ok(errs.length === 0, `autofill page console clean${errs.length ? ': ' + errs.slice(0, 3).join(' | ') : ''}`);
    }
    await s.send('Page.close').catch(() => {});

    // Same prefill via the deep link a roster card tag produces.
    s = await openPage(BASE + '/twink.html#char=1794319268034');
    {
      const landed = await s.waitFor(`!document.querySelector('#step-build').hidden && /Priest/.test(document.querySelector('#step-build h2')?.textContent ?? '')`, 10000).then(() => true).catch(() => false);
      ok(landed, 'deep link #char= auto-fills identity and lands on the build step');
      const errs = s.consoleErrors.filter((e) => !/favicon/i.test(e));
      ok(errs.length === 0, `#char= autofill console clean${errs.length ? ': ' + errs.slice(0, 3).join(' | ') : ''}`);
    }
    await s.send('Page.close').catch(() => {});

    // ---------- index.html regression ----------
    s = await openPage(BASE + '/index.html');
    await s.waitFor(`document.querySelectorAll('#character-grid > *').length > 0`, 15000).catch(() => {});
    const idx = await s.ev(`
      const res = performance.getEntriesByType('resource').map((r) => r.name);
      return { twinkHeavy: res.filter((u) => /data\\/twink\\//.test(u)), twinkPlans: res.filter((u) => /data\\/twink-plans\\.json/.test(u)), cards: document.querySelectorAll('#character-grid > *').length };`);
    ok(idx.twinkHeavy.length === 0, `roster index fetches NO heavy planner files (data/twink/*): ${JSON.stringify(idx.twinkHeavy)}`);
    ok(idx.twinkPlans.length <= 1, `index reads only the plan registry (${idx.twinkPlans.length} fetch of data/twink-plans.json)`);
    ok(idx.cards > 0, `roster index renders ${idx.cards} character cards`);
    const plannerLink = await s.ev(`const a = document.querySelector('header a[href="twink.html"]'); return a ? a.textContent.trim() : null;`);
    ok(plannerLink !== null && /Twink Planner/i.test(plannerLink), `index header links to the twink planner ("${plannerLink}")`);
    const idxErrs = s.consoleErrors.filter((e) => !/favicon/i.test(e));
    ok(idxErrs.length === 0, `index.html console clean${idxErrs.length ? ': ' + idxErrs.slice(0, 3).join(' | ') : ''}`);
    await s.send('Page.close').catch(() => {});
  } finally {
    chrome.kill('SIGKILL'); server.kill('SIGTERM');
  }
  const failed = results.filter(([c]) => !c);
  console.log(`\\n=== LIVE: ${results.length - failed.length} passed, ${failed.length} failed ===`);
  process.exit(failed.length ? 1 : 0);
}

main().catch((e) => { console.error('LIVE HARNESS ERROR:', e.message); process.exit(2); });
