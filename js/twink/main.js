// twink.html — the Gulch planner wizard, ported to the roster repo.
//
// Steps: faction → race → class → build → plan. All derivation goes through
// the canonical plan view (plan-view.js) over the ported pure modules
// (choices.js, xp.js); all persistence goes through the local plan store
// (store.js, key `wow_twink_plans`) plus the shared registry
// (plans-repo.js). Shared planner files load at boot; class files load
// lazily per race/class (T6.2). Nothing here fetches outside the site's
// own data/twink/ files and the GitHub Contents API for plan saves.

import { buildPlanView, planProgress, planTitle } from './plan-view.js';
import { filterTasks, groupByMinLevel, planComplete, xpRollup } from './progress.js';
import { exportPlanJson, importPlanJson } from './legacy.js';
import { normalizePlan, planStore } from './store.js';
import { riskBadge } from './xp.js';
import { analyzeRegistry, deletePlanFromRegistry, pullPlansRegistry, savePlanToRegistry } from './plans-repo.js';
import { ghConfig, ghHasPat, setGhConfig } from '../github-client.js';
import { fetchRosterIndex, identityFor, manifestRowFor, parseTwinkHash, rosterLabel, twinkHashFor } from './roster-data.js';
import { buildCharacterBundle, matchPlan, resolveIdentity } from './match.js';
import { loadCharacterDetail } from './character-data.js';

const CLASS_FILES = ['druid', 'hunter', 'mage', 'paladin', 'priest', 'rogue', 'shaman', 'warlock', 'warrior'];
const STEPS = ['faction', 'race', 'class', 'build', 'plan'];
const PLAN_TABS = [
  { id: 'overview', label: 'Overview' },
  { id: 'gear', label: 'Gear' },
  { id: 'quests', label: 'Quests & tasks' },
  { id: 'reps', label: 'Reps & dungeons' },
  { id: 'prof', label: 'Professions' },
  { id: 'wsg', label: 'WSG & consumables' },
  { id: 'prep', label: 'Preparation' },
  { id: 'xp', label: 'XP actions' },
];

let core = null;
let consumables = null;
let matchMaps = null;
let itemIdentity = null;
let classData = {}; // classId -> loaded class file (lazy, see ensureClass)
const classLoads = new Map(); // classId -> in-flight promise (dedupes, evicted on failure)
let evidenceBundle = null; // last built bundle for the bound character
let evidenceMatch = null; // last matchPlan result for the current view
let evidencePending = false;
let step = 'faction';
let planTab = 'overview';
let taskFilter = ''; // plan-step task filter (progress.js filterTasks)
// The draft being edited. `id` is null until the first save; edits are
// autosaved through the store once the identity is complete, mirroring the
// source wizard's autosave without its multi-profile layer. `ownerRosterId`
// binds the draft to a roster character for Save to roster; `syncedUpdatedAt`
// is the remote record's updatedAt last seen, the freshness check a save
// uses to refuse overwriting a newer upstream plan.
let draft = {
  id: null, ownerRosterId: null, syncedUpdatedAt: null,
  faction: null, race: null, classId: null, buildId: null,
  selections: {}, checks: {}, notes: '', title: '',
};
let rosterIndex = null; // authoritative roster+manifest read, or null when unavailable
let remoteRegistry = null; // last Pull-latest result, for explicit remote-plan loading

const $ = (sel, el = document) => el.querySelector(sel);
const $$ = (sel, el = document) => [...el.querySelectorAll(sel)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// Shared files only at boot (T6.2): the nine class files are ~2.4 MB in
// total, so fetching all of them on every visit — including a first visit
// that only picks a faction — was the planner's biggest cost. A class file
// loads when the wizard reaches its class step (only the race-eligible
// classes, typically 2–4) or a deep link names it, and is memoised.
async function loadSharedData() {
  core = await (await fetch('data/twink/core.json')).json();
  consumables = await (await fetch('data/twink/consumables.json')).json();
  matchMaps = await (await fetch('data/twink/match-maps.json')).json();
  try { itemIdentity = await (await fetch('data/twink/item-identity.json')).json(); }
  catch { itemIdentity = null; console.error('failed to load item-identity'); }
  $('#dataMeta').textContent = `Data snapshot ${core.version} · class files load on demand`;
  $('#footerVersion').textContent = core.version;
  renderAbout();
}

async function ensureClass(cls) {
  if (classData[cls] || !CLASS_FILES.includes(cls)) return classData[cls] ?? null;
  if (!classLoads.has(cls)) {
    classLoads.set(cls, fetch(`data/twink/classes/${cls}.json`)
      .then(async (res) => { if (!res.ok) throw new Error(`HTTP ${res.status}`); return res.json(); })
      .then((doc) => { classLoads.delete(cls); classData[cls] = doc; return doc; })
      .catch((err) => { classLoads.delete(cls); console.error('failed to load class', cls, err.message); return null; }));
  }
  return classLoads.get(cls);
}

// About panel (T6.3): versions and citations come from the loaded data
// themselves (core.sources), never from a second hand-maintained copy.
function renderAbout() {
  const box = $('#aboutBody');
  if (!box || !core) return;
  const ftw = core.sources?.ftw ?? {};
  const mocha = core.sources?.mocha ?? {};
  box.innerHTML = `
    <p>Level-19 PvP builds for WoW: Forever, ported from the Gulch planner and bound to roster characters. Manual checks autosave locally; <strong>Save to roster</strong> publishes a single public record to <code>data/twink-plans.json</code>.</p>
    <dl class="plan-facts">
      <div class="fact">Planner data <strong>${esc(core.version)}</strong></div>
      <div class="fact">match-maps <strong>v${esc(matchMaps?.version ?? '?')}</strong></div>
      <div class="fact">Item identity <strong>${itemIdentity ? `v${esc(itemIdentity.version)} (${esc(itemIdentity.coverage?.mapped ?? '?')} mapped)` : 'unavailable'}</strong></div>
      <div class="fact">Classes <strong>${Object.keys(classData).length}/9 loaded (on demand)</strong></div>
    </dl>
    <h3>Sources</h3>
    <ul>
      <li><strong>${esc(ftw.name ?? 'ForeverTwinking')}</strong> — per-class level-19 gear guides at <code>${esc(ftw.pattern ?? '')}</code> (updated ${esc(ftw.updated ?? 'see guide')}).</li>
      <li><strong>${esc(mocha.name ?? "Mocha's guide")}</strong> — ${mocha.url ? `<a href="${esc(mocha.url)}" rel="noopener noreferrer">XPOff thread</a>` : 'XPOff thread'} (patch ${esc(mocha.patch ?? '?')}, updated ${esc(mocha.updated ?? '?')}).</li>
      <li>Item-page provenance for mapped item ids: <code>forevertwinking.com/items/&lt;id&gt;</code>.</li>
    </ul>
    <p class="meta">Source disagreements are kept visible in each plan (source notes, alternate requirements, maps-to links) rather than merged away. A/H variants are never combined.</p>`;
}

function getBuild() {
  return draft.classId && draft.buildId ? classData[draft.classId]?.builds.find((b) => b.id === draft.buildId) : null;
}

function shared() {
  return { core, consumables };
}

function currentView() {
  const build = getBuild();
  return build ? buildPlanView(build, draft.selections, draft.faction, shared()) : null;
}

// Persist the draft once it has a complete identity. Returns the saved plan
// (with its store-assigned id) or null while the wizard is incomplete.
function autosave() {
  if (!draft.faction || !draft.race || !draft.classId || !draft.buildId) return null;
  const saved = planStore.upsert({
    id: draft.id,
    ownerRosterId: draft.ownerRosterId,
    faction: draft.faction,
    race: draft.race,
    classId: draft.classId,
    buildId: draft.buildId,
    selections: draft.selections,
    checks: draft.checks,
    notes: draft.notes,
    title: draft.title,
  });
  if (saved) draft.id = saved.id;
  return saved;
}

function mutate(fn) {
  fn(draft);
  autosave();
  render();
}

function chooseAndAdvance(mutator, next) {
  mutate(mutator);
  if (next) showStep(next, { focus: true });
}

function showStep(name, opts = {}) {
  if (name === 'race' && !draft.faction) name = 'faction';
  if (name === 'class' && !draft.race) name = draft.faction ? 'race' : 'faction';
  if (name === 'build' && !draft.classId) name = draft.race ? 'class' : (draft.faction ? 'race' : 'faction');
  if (name === 'plan' && !draft.buildId) name = draft.classId ? 'build' : 'class';
  step = name;
  for (const s of STEPS) $('#step-' + s).hidden = s !== name;
  $$('.steps button').forEach((b) => {
    const isCurrent = b.dataset.step === name;
    b.classList.toggle('active', isCurrent);
    b.classList.toggle('done', STEPS.indexOf(b.dataset.step) < STEPS.indexOf(name));
    if (isCurrent) b.setAttribute('aria-current', 'step'); else b.removeAttribute('aria-current');
  });
  render();
  // Keyboard wizard (T6.1): on user-initiated navigation, move focus to
  // the new step's heading so screen-reader and keyboard users land on
  // the content, not on a hidden step. Boot renders without stealing
  // focus; hash routes pass focus:true.
  if (opts.focus) {
    const heading = $(`#step-${name} h2`);
    if (heading) { heading.setAttribute('tabindex', '-1'); heading.focus({ preventScroll: true }); }
  }
}

function render() {
  renderSaved();
  renderSyncPanel();
  renderCrumbs();
  ({ faction: renderFaction, race: renderRace, class: renderClass, build: renderBuild, plan: renderPlan }[step])();
}

function renderSaved() {
  const box = $('#savedPlans');
  const plans = planStore.list();
  if (!plans.length) {
    box.innerHTML = '<p class="meta">No saved plans yet — pick a faction to start one.</p>';
    return;
  }
  box.innerHTML = `<p class="meta" style="width:100%;margin:0">Saved plans (local only):</p>` + plans.map((p) => `
    <span class="plan-chip ${p.id === draft.id ? 'active' : ''}">
      <button type="button" data-load="${esc(p.id)}">${esc(planTitle(p, core, classData))}</button>
      <button type="button" data-rename="${esc(p.id)}" aria-label="Rename plan">✎</button>
      <button type="button" data-delete="${esc(p.id)}" aria-label="Delete plan">✕</button>
    </span>`).join('');
  $$('[data-load]', box).forEach((b) => b.onclick = () => {
    const saved = planStore.get(b.dataset.load);
    if (!saved) return;
    draft = { ...saved, selections: { ...saved.selections }, checks: { ...saved.checks }, syncedUpdatedAt: null };
    showStep('plan');
  });
  $$('[data-rename]', box).forEach((b) => b.onclick = () => {
    const plan = planStore.get(b.dataset.rename);
    if (!plan) return;
    const next = prompt('Plan title (leave blank for the automatic title)', plan.title ?? '');
    if (next === null) return; // cancelled
    const renamed = planStore.upsert({ ...plan, title: next.trim() });
    if (renamed && draft.id === plan.id) draft.title = renamed.title;
    render();
  });
  $$('[data-delete]', box).forEach((b) => b.onclick = () => {
    if (!confirm('Delete this plan?')) return;
    const wasDraft = draft.id === b.dataset.delete;
    planStore.remove(b.dataset.delete);
    if (wasDraft) {
      draft = { id: null, ownerRosterId: null, syncedUpdatedAt: null, faction: null, race: null, classId: null, buildId: null, selections: {}, checks: {}, notes: '', title: '' };
      showStep('faction');
    } else render();
  });
}

function renderCrumbs() {
  const el = $('#crumbs');
  const parts = [];
  const push = (label, stepName) => {
    if (parts.length) parts.push('<span class="sep">›</span>');
    parts.push(`<button type="button" data-crumb="${stepName}">${esc(label)}</button>`);
  };
  if (draft.faction) push(core.factions[draft.faction]?.name ?? draft.faction, 'faction');
  if (draft.race) push(core.races[draft.race]?.name ?? draft.race, 'race');
  if (draft.classId) push(classData[draft.classId]?.name ?? draft.classId, 'class');
  const build = getBuild();
  if (build) push(build.name, 'build');
  if (!parts.length) push('Start: pick a faction', 'faction');
  el.innerHTML = parts.join(' ');
  $$('[data-crumb]', el).forEach((b) => b.onclick = () => showStep(b.dataset.crumb, { focus: true }));
}

function cardButtons(items, currentKey, onPick) {
  return `<div class="cards">` + items.map((item) => `
    <button type="button" class="card ${item.key === currentKey ? 'active' : ''}" data-key="${esc(item.key)}" aria-pressed="${item.key === currentKey}">
      <h3>${esc(item.title)}</h3>${item.sub ? `<p>${esc(item.sub)}</p>` : ''}
    </button>`).join('') + `</div>`;
}

function wireCards(container, onPick) {
  $$('.card', container).forEach((b) => b.onclick = () => onPick(b.dataset.key));
}

function renderFaction() {
  const el = $('#step-faction');
  el.innerHTML = `<h2>1 · Faction</h2>` + cardButtons(
    Object.entries(core.factions).map(([id, f]) => ({ key: id, title: f.name })),
    draft.faction,
  );
  wireCards(el, (key) => chooseAndAdvance((d) => {
    if (d.faction !== key) { d.race = null; d.classId = null; d.buildId = null; d.selections = {}; d.checks = {}; }
    d.faction = key;
  }, 'race'));
}

function renderRace() {
  const el = $('#step-race');
  const races = Object.entries(core.races).filter(([, r]) => r.faction === draft.faction);
  el.innerHTML = `<h2>2 · Race — ${esc(core.factions[draft.faction].name)}</h2>` + cardButtons(
    races.map(([id, r]) => ({ key: id, title: r.name, sub: r.racials.join(' · ') })),
    draft.race,
  );
  wireCards(el, (key) => chooseAndAdvance((d) => {
    if (d.race !== key) { d.classId = null; d.buildId = null; d.selections = {}; d.checks = {}; }
    d.race = key;
  }, 'class'));
}

function renderClass() {
  const el = $('#step-class');
  const eligible = matchMaps.raceClasses[draft.race] ?? [];
  el.innerHTML = `<h2>3 · Class — ${esc(core.races[draft.race].name)}</h2>` + cardButtons(
    eligible.map((cls) => ({ key: cls, title: classData[cls]?.name ?? cls, sub: classData[cls]?.builds.length ? `${classData[cls].builds.length} builds` : 'loading…' })),
    draft.classId,
  );
  wireCards(el, (key) => chooseAndAdvance((d) => {
    if (d.classId !== key) { d.buildId = null; d.selections = {}; d.checks = {}; }
    d.classId = key;
  }, 'build'));
  // Lazy (T6.2): only the race-eligible class files, then re-paint the
  // build counts once they land — if the user has not moved on.
  const missing = eligible.filter((cls) => !classData[cls]);
  if (missing.length) {
    Promise.all(missing.map((cls) => ensureClass(cls))).then(() => {
      if (step === 'class' && draft.race) renderClass();
    });
  }
}

function renderBuild() {
  const el = $('#step-build');
  if (!classData[draft.classId]) {
    // Deep links and step clicks can reach the build step before this
    // class file has landed; say so and retry rather than rendering an
    // empty grid that looks like a build with no builds.
    el.innerHTML = `<h2>4 · Build — ${esc(draft.classId)}</h2><p class="meta" role="status">Loading class data…</p>`;
    ensureClass(draft.classId).then(() => { if (step === 'build' && draft.classId) renderBuild(); });
    return;
  }
  el.innerHTML = `<h2>4 · Build — ${esc(classData[draft.classId]?.name ?? draft.classId)}</h2>` + cardButtons(
    (classData[draft.classId]?.builds ?? []).map((b) => ({
      key: b.id,
      title: b.name,
      sub: `${b.source.toUpperCase()} · ${b.coverage}${b.mapsTo ? ` · maps to FTW ${b.mapsTo}` : ''}`,
    })),
    draft.buildId,
  );
  wireCards(el, (key) => chooseAndAdvance((d) => {
    if (d.buildId !== key) { d.selections = {}; d.checks = {}; }
    d.buildId = key;
  }, 'plan'));
}

// ---------- roster sync (Phase 2) ----------

function setSyncStatus(message, tone = '') {
  const el = $('#syncStatus');
  if (!el) return;
  el.textContent = message;
  el.className = `sync-msg${tone ? ` ${tone}` : ''}`;
}

// GitHub settings modal — mirrors js/github.js's openGhModal/closeGhModal on the
// roster index: fill the fields from the shared wow_gh_config store, show the
// overlay, and let #ghSettingsForm's submit handler persist via setGhConfig.
function openGhModal() {
  $('#ghTwinkOwner').value = ghConfig.owner || '';
  $('#ghTwinkRepo').value = ghConfig.repo || '';
  $('#ghTwinkBranch').value = ghConfig.branch || 'main';
  $('#ghTwinkToken').value = ghConfig.token || '';
  const modal = $('#ghModal');
  modal.hidden = false;
  $('#ghTwinkOwner').focus();
}

function closeGhModal() {
  $('#ghModal').hidden = true;
}

// The roster opens the settings modal when a write/pull is refused for want of
// config (js/github.js pushToGitHub does the same on no-pat/no-repo/bad-repo).
function ghConfigError(result) {
  if (result && (result.error === 'no-pat' || result.error === 'no-repo' || result.error === 'bad-repo')) openGhModal();
}

async function loadRosterOptions() {
  const result = await fetchRosterIndex();
  rosterIndex = result.ok ? result : null;
  if (!result.ok) setSyncStatus(`Character binding unavailable: ${result.message} Local drafts still work.`);
  renderSyncPanel();
}

// Binding warnings (T4.5), from the authoritative index only — never
// from state.js's demo DEFAULT_CHARACTERS. Identity conflicts and
// missing identity disable auto-matching (match.js does the same from
// the manifest side); a level above 19 is an alt/reference plan.
function bindingWarningFor(id) {
  const identity = identityFor(rosterIndex, id);
  if (!identity.ok) {
    if (identity.reason === 'identity-conflict') return `⚠ Identity conflict for ${id}: roster and Battle.net disagree — auto-matching is disabled until resolved.`;
    if (identity.reason === 'identity-missing') return `⚠ Identity unresolved for ${id}: no usable race/class — auto-matching is unavailable.`;
    return `⚠ Could not resolve identity for ${id} (${identity.reason}).`;
  }
  if (typeof identity.level === 'number' && identity.level > 19) return `⚠ Level ${identity.level} — this is a level-19 reference plan, not a live progression state.`;
  return '';
}

// Autofill (owner request, 2026-12-26): binding a character fills the wizard's
// identity steps (faction → race → class) from the character's actual roster
// identity, so the user lands on the step that still needs a decision. Race
// and class resolve through the same match-maps tables the evidence matcher
// uses; an unresolved/conflicting identity, or a race/class the planner
// cannot map, leaves the wizard where it is — the binding warnings already
// explain those cases. A re-entry of an already-matching binding (hashchange
// replay, re-selecting the same character) never re-navigates or wipes
// progress; only a genuinely changed identity drops selections/checks the
// same way the manual wizard steps do. Returns a status message, or null
// when nothing was filled.
async function prefillFromCharacter(rosterId) {
  if (!rosterIndex || !core || !rosterId) return null;
  const identity = identityFor(rosterIndex, rosterId);
  if (!identity.ok) return null;
  const resolved = resolveIdentity(matchMaps, null, { race: identity.race, class: identity.className });
  if (!resolved.ok) return null;
  const { raceId, classId } = resolved;
  const faction = core.races[raceId]?.faction;
  if (!faction || !CLASS_FILES.includes(classId)) return null;
  if (!(matchMaps.raceClasses?.[raceId] ?? []).includes(classId)) return null;
  const changed = draft.faction !== faction || draft.race !== raceId || draft.classId !== classId;
  if (!changed && step !== 'faction') return null;
  // Wait for the class file before navigating, so the build step renders
  // its cards rather than the transient "Loading class data…" state.
  await ensureClass(classId);
  if (changed) {
    draft.selections = {};
    draft.checks = {};
    if (draft.classId !== classId) draft.buildId = null; // builds are per-class
  }
  Object.assign(draft, { faction, race: raceId, classId });
  autosave();
  const label = rosterLabel(rosterIndex, rosterId);
  showStep(draft.buildId ? 'plan' : 'build', { focus: true });
  return draft.buildId
    ? `Steps 1–4 filled from ${label}.`
    : `Faction, race and class filled from ${label} — pick a build.`;
}

// Write a hash route into the address bar (relative, subpath-safe).
// pushState, not location assignment, so back/forward re-enters the
// previous route through hashchange instead of reloading the page.
function setHashRoute(route) {
  const hash = twinkHashFor(route);
  try { history.pushState(null, '', hash ? `${location.pathname}${hash}` : location.pathname); } catch { /* sandboxed contexts */ }
}

// Apply a full identity change the way the wizard steps do: a changed
// race/class/build drops selections and checks so progress from one
// build never leaks into another.
function applyIdentityToDraft(next) {
  // Only the fields the route actually carries can change the identity:
  // re-entering the same build via back/forward must not wipe progress.
  const changed = ['faction', 'race', 'classId', 'buildId'].some((key) => key in next && draft[key] !== next[key]);
  if (changed) { draft.selections = {}; draft.checks = {}; }
  Object.assign(draft, next);
}

// Hash routing (T4.3), run on boot and on every hashchange: bind a
// character, open a build, or set a plan tab. Malformed parameters warn
// and leave the current state alone; an unknown character id binds
// nothing (the authoritative roster is the only source of truth).
async function applyHashRoute() {
  if (!core) return;
  const route = parseTwinkHash(location.hash);
  if (route.problems.length) {
    setSyncStatus(`Could not read link (${route.problems.join('; ')}). Showing the planner as-is.`, 'error');
  }
  if (route.charId) {
    if (rosterIndex?.characters?.some((c) => String(c.id) === route.charId)) {
      if (draft.ownerRosterId !== route.charId) {
        draft.ownerRosterId = route.charId;
        draft.syncedUpdatedAt = null;
        evidenceBundle = null;
        autosave();
        renderSyncPanel();
        if (step === 'plan') renderPlan();
      }
      // A build route carries its own identity and renders the plan; the
      // autofill only applies to a bare #char= route.
      const filled = route.build ? null : await prefillFromCharacter(route.charId);
      const warning = bindingWarningFor(route.charId);
      const status = [filled, warning].filter(Boolean).join(' ');
      if (status) setSyncStatus(status);
    } else {
      setSyncStatus(`Unknown character id “${route.charId}” — not in the authoritative roster; no binding was made.`, 'error');
    }
  }
  if (route.build) {
    // Lazy class loading: a deep link names a class that may not be
    // fetched yet. Wait for it (failures fall through to the unknown-
    // build warning below, not a hang).
    await ensureClass(route.build.classId);
    const build = classData[route.build.classId]?.builds.find((b) => b.id === route.build.buildId);
    if (!build) {
      setSyncStatus(`Unknown build “${route.build.classId}/${route.build.buildId}” — not in the loaded planner data.`, 'error');
    } else if (route.race && core.races[route.race]) {
      if (route.tab && PLAN_TABS.some((t) => t.id === route.tab)) planTab = route.tab;
      applyIdentityToDraft({ faction: core.races[route.race].faction, race: route.race, classId: route.build.classId, buildId: route.build.buildId });
      autosave();
      showStep('plan', { focus: true });
    } else if (draft.faction && draft.race && draft.classId === route.build.classId) {
      if (route.tab && PLAN_TABS.some((t) => t.id === route.tab)) planTab = route.tab;
      applyIdentityToDraft({ buildId: route.build.buildId });
      autosave();
      showStep('plan', { focus: true });
    } else {
      setSyncStatus('Build link needs a race (and faction) to open the plan — pick them in steps 1–3.', 'error');
    }
  } else if (route.tab && draft.buildId && PLAN_TABS.some((t) => t.id === route.tab)) {
    planTab = route.tab;
    if (step === 'plan') renderPlan();
  }
}

// Evidence matching (Phase 3): load the bound character's synced detail,
// build a bundle from it + its manifest row, and match the current view.
// Evidence is display-only — it never writes checks. A roster change or an
// explicit refresh clears the memo and re-fetches (cache-busted).
async function refreshEvidence(cacheBust = false) {
  if (!draft.ownerRosterId) { evidenceBundle = null; evidenceMatch = null; return; }
  evidencePending = true;
  const rosterId = draft.ownerRosterId;
  const row = manifestRowFor(rosterIndex, rosterId);
  const { detail, detailLoaded } = await loadCharacterDetail(rosterId, { cacheBust, manifestRow: row });
  if (draft.ownerRosterId !== rosterId) {
    // Binding changed mid-flight: clear the pending flag so the new
    // binding's load can start, then re-render to kick it off. Returning
    // with evidencePending stuck true froze the planner on the old
    // "loading synced detail…" line forever.
    evidencePending = false;
    if (step === 'plan') renderPlan();
    return;
  }
  // The manifest map is KEYED by roster id; rows themselves carry no `id`
  // field. Stamp it explicitly — buildCharacterBundle derives
  // bundle.rosterId from manifestRow.id, and renderPlan re-triggers this
  // load whenever bundle.rosterId !== draft.ownerRosterId. Without the
  // stamp the memoised detail promise resolved as a microtask and the
  // renderPlan ↔ refreshEvidence pair looped forever on the microtask
  // queue: 100% CPU, no network, page frozen.
  const manifestRow = row ? { ...row, id: rosterId } : { id: rosterId };
  evidenceBundle = buildCharacterBundle({ manifestRow, detail, detailLoaded, fetchedAt: row?.fetchedAt ?? null });
  evidencePending = false;
  renderPlan();
}

function currentEvidence() {
  const view = currentView();
  if (!view || !evidenceBundle) return null;
  return matchPlan(view, evidenceBundle, { maps: matchMaps, identity: itemIdentity, core, checks: draft.checks, raceId: draft.race });
}

function evidenceChip(task) {
  const ev = evidenceMatch?.evidence?.[task.key];
  if (!ev) return '';
  if (ev.auto) return ' <span class="badge badge-evidence">✓ auto</span>';
  if (task.kind === 'craft' && (ev.skillMet || ev.recipeKnown)) {
    return ` <span class="badge badge-evidence">${ev.skillMet ? 'skill ✓' : ''}${ev.skillMet && ev.recipeKnown ? ' · ' : ''}${ev.recipeKnown ? 'recipe ✓' : ''}</span>`;
  }
  if (task.kind === 'quest' && ev.equipped) return ' <span class="badge badge-evidence">equipped</span>';
  if (ev.levelInfo === 'too-low') return ' <span class="badge badge-low">below min level</span>';
  return '';
}

function renderSyncPanel() {
  const select = $('#characterSelect');
  if (!select) return;
  // Banner repo readout, mirroring the roster's #repo-display: what the next
  // pull/commit targets, straight from the shared config.
  const repo = $('#repoDisplay');
  if (repo) repo.textContent = ghConfig.owner && ghConfig.repo ? `${ghConfig.owner}/${ghConfig.repo}` : 'Not Set';
  const rows = rosterIndex?.characters ?? [];
  select.innerHTML = '<option value="">— no character bound —</option>' + rows.map((c) =>
    `<option value="${esc(String(c.id))}" ${String(c.id) === draft.ownerRosterId ? 'selected' : ''}>${esc(rosterLabel(rosterIndex, c.id))}</option>`).join('');
  const canSave = Boolean(draft.buildId && draft.ownerRosterId && ghHasPat() && ghConfig.branch === 'main');
  $('#saveToRoster').disabled = !canSave;
  $('#pullLatest').disabled = !ghConfig.owner || !ghConfig.repo;
  $('#deleteFromRoster').disabled = !draft.ownerRosterId || !ghHasPat() || ghConfig.branch !== 'main';
  const form = $('#ghSettingsForm');
  if (form && document.activeElement?.id !== 'ghTwinkOwner' && document.activeElement?.id !== 'ghTwinkToken') {
    $('#ghTwinkOwner').value = ghConfig.owner || '';
    $('#ghTwinkRepo').value = ghConfig.repo || '';
    $('#ghTwinkBranch').value = ghConfig.branch || 'main';
    $('#ghTwinkToken').value = ghConfig.token || '';
  }
  const remote = $('#remotePlans');
  const entries = remoteRegistry && !remoteRegistry.ok ? [] : Object.entries(remoteRegistry?.registry?.plans ?? {})
    .filter(([, r]) => r && r.deleted !== true)
    .map(([rosterId, record]) => ({ rosterId, record }));
  remote.innerHTML = entries.length
    ? `<p class="meta">Remote plans (latest pull):</p>` + entries.map(({ rosterId, record }) => `
      <span class="plan-chip">
        <button type="button" data-load-remote="${esc(rosterId)}">${esc(record.title || `${record.race} ${record.classId} ${record.buildId}`)} · manual ${esc(record.manualProgress?.pct ?? 0)}%</button>
      </span>`).join('') : '';
  $$('[data-load-remote]', remote).forEach((b) => { b.onclick = () => loadRemotePlan(b.dataset.loadRemote); });
}

function loadRemotePlan(rosterId) {
  const record = remoteRegistry?.registry?.plans?.[rosterId];
  if (!record || record.deleted) return;
  const saved = planStore.upsert({
    ownerRosterId: rosterId, faction: record.faction, race: record.race,
    classId: record.classId, buildId: record.buildId,
    selections: record.selections ?? {}, checks: record.checks ?? {}, notes: record.notes ?? '',
  });
  if (!saved) { setSyncStatus('Could not load that remote plan locally.', 'error'); return; }
  draft = { ...saved, selections: { ...saved.selections }, checks: { ...saved.checks }, syncedUpdatedAt: record.updatedAt };
  const staleVersion = core?.version && record.plannerVersion && record.plannerVersion !== core.version
    ? ` Saved with planner data ${record.plannerVersion}; current planner data is ${core.version}.` : '';
  setSyncStatus(`Loaded remote plan for ${rosterId} into a local draft. Edit, then Save to roster to publish changes.${staleVersion}`, 'ok');
  showStep('plan');
}

async function saveToRoster() {
  const view = currentView();
  if (!view || !draft.ownerRosterId) { setSyncStatus('Complete steps 1–4 and bind a character first.', 'error'); return; }
  setSyncStatus('Saving to roster…');
  const result = await savePlanToRegistry({ ...draft, title: view.title }, {
    manualProgress: planProgress(view, draft.checks),
    plannerVersion: core?.version ?? null,
    expectedUpdatedAt: draft.syncedUpdatedAt,
  });
  if (result.ok) {
    if (result.record) draft.syncedUpdatedAt = result.record.updatedAt;
    setSyncStatus(result.noop ? 'Already saved — the roster registry already holds this plan.' : result.message, 'ok');
  } else {
    // The draft stays exactly as authored: a conflict or refusal never edits
    // local state. Pull latest is the recovery path for drift.
    setSyncStatus(`${result.message} Your local draft was left untouched.`, 'error');
    ghConfigError(result);
  }
  renderSyncPanel();
}

async function pullLatest() {
  setSyncStatus('Pulling latest plans…');
  const result = await pullPlansRegistry();
  remoteRegistry = result;
  if (!result.ok) { setSyncStatus(result.message, 'error'); ghConfigError(result); return; }
  const count = Object.values(result.registry.plans).filter((r) => r && !r.deleted).length;
  const local = draft.ownerRosterId ? result.registry.plans[draft.ownerRosterId] : null;
  const differs = local && local.updatedAt !== draft.syncedUpdatedAt;
  // T2.5: orphaned and stale-version plans are flagged here, never deleted.
  const report = analyzeRegistry(result.registry, {
    rosterIds: rosterIndex?.characters?.map((c) => String(c.id)),
    plannerVersion: core?.version ?? null,
  });
  const flagged = [];
  if (report.orphaned.length) flagged.push(`${report.orphaned.length} orphaned (roster row gone)`);
  if (report.staleVersion.length) flagged.push(`${report.staleVersion.length} on an older planner version`);
  if (report.unknownIdentity.length) flagged.push(`${report.unknownIdentity.length} with unknown race/build`);
  setSyncStatus((differs
    ? `Pulled ${count} plan(s). The remote plan for this character differs from your draft — load it above, or Save to roster after reviewing.`
    : `Pulled ${count} plan(s) from ${ghConfig.owner}/${ghConfig.repo}.`)
    + (flagged.length ? ` Flagged, kept: ${flagged.join('; ')}.` : ''), 'ok');
  renderSyncPanel();
}

async function deleteFromRoster() {
  if (!draft.ownerRosterId) return;
  if (!confirm(`Delete the roster plan for ${draft.ownerRosterId}? This writes a tombstone to data/twink-plans.json; your local draft is removed too.`)) return;
  const result = await deletePlanFromRegistry(draft.ownerRosterId);
  if (!result.ok) { setSyncStatus(result.message, 'error'); return; }
  if (draft.id) planStore.remove(draft.id);
  draft = { id: null, ownerRosterId: null, syncedUpdatedAt: null, faction: null, race: null, classId: null, buildId: null, selections: {}, checks: {}, notes: '' };
  setSyncStatus('Roster plan deleted (tombstone committed — deployment pending).', 'ok');
  showStep('faction');
}

// ---------- plan step ----------

function badge(risk) {
  const b = riskBadge(risk);
  return `<span class="badge badge-${b.tone}">${esc(b.label)}</span>`;
}

function riskNote(entity) {
  return entity?.risk && entity.risk !== 'none' ? ` ${badge(entity.risk)}` : '';
}

function checkRow(task, labelHtml, extraHtml = '') {
  const checked = draft.checks[task.key] === true;
  return `<label class="${checked ? 'done' : ''}">
    <input type="checkbox" data-check="${esc(task.key)}" ${checked ? 'checked' : ''}>
    <span>${labelHtml}</span>${extraHtml}
  </label>`;
}

function wireChecks(container) {
  $$('[data-check]', container).forEach((input) => {
    input.onchange = () => {
      if (input.checked) draft.checks[input.dataset.check] = true;
      else delete draft.checks[input.dataset.check];
      autosave();
      render();
    };
  });
}

function tasksOfKind(view, kind) {
  return filterTasks(view.tasks.filter((t) => t.kind === kind), taskFilter);
}

function renderPlan() {
  const el = $('#step-plan');
  const view = currentView();
  if (!view) {
    el.innerHTML = '<p>Complete steps 1–4 first.</p>';
    return;
  }
  // Evidence matching is display-only and needs the bound character's
  // synced detail. Kick off (or re-use) the load; refreshEvidence
  // re-renders when it lands. A roster change invalidates the bundle.
  if (draft.ownerRosterId && (!evidenceBundle || evidenceBundle.rosterId !== draft.ownerRosterId) && !evidencePending) {
    refreshEvidence();
  }
  evidenceMatch = currentEvidence();
  const pct = planProgress(view, draft.checks);
  const checked = (key) => draft.checks[key] === true;
  const count = (keys) => keys.length ? `${keys.filter(checked).length}/${keys.length}` : '';

  const gearRows = view.slots.map((slot) => {
    const sel = slot.options.find((o) => o.id === slot.selected) ?? null;
    const gearEvidence = evidenceMatch?.gear?.find((g) => g.slot === slot.slot);
    const selectedEvidence = gearEvidence?.selected ?? null;
    const equippedChip = selectedEvidence && (selectedEvidence.status === 'id' || selectedEvidence.status === 'name')
      ? ` <span class="badge badge-evidence">✓ equipped (${esc(selectedEvidence.status)})</span>`
      : selectedEvidence?.status === 'ambiguous' ? ' <span class="badge badge-low">⚠ duplicate name — manual</span>'
      : selectedEvidence?.status === 'set-incomplete' ? ' <span class="badge badge-low">set incomplete</span>' : '';
    return `<div class="gear-row">
      <div class="slot-head">${esc(slot.slot)}${slot.enchant ? ` <span class="enchant">✦ ${esc(slot.enchant)}</span>` : ''}${equippedChip}</div>
      <div>
        <select data-slot="${esc(slot.id)}" aria-label="${esc(slot.slot)}">
          ${slot.options.map((o) => `<option value="${esc(o.id)}" ${o.id === slot.selected ? 'selected' : ''}>${esc(o.item)}${o.factions?.length ? ` (${o.factions.join('/')})` : ''}</option>`).join('')}
        </select>
        ${sel?.source ? `<div class="gear-meta">${esc(sel.source)}${sel.acquire?.mitigation ? ` · ${esc(sel.acquire.mitigation)}` : ''}${riskNote(sel.acquire ?? {})}</div>` : ''}
      </div>
    </div>`;
  }).join('');

  const panels = {
    overview: `
      <div class="panel"><h3>Playstyle</h3><p>${esc(view.playstyle)}</p><p class="meta">${esc(view.statPriority)}</p></div>
      ${view.focusOn.length ? `<div class="panel"><h3>Focus on</h3><ul>${view.focusOn.map((f) => `<li>${esc(f)}</li>`).join('')}</ul></div>` : ''}
      ${view.keyAbilities.length ? `<div class="panel"><h3>Key abilities</h3><ul>${view.keyAbilities.map((k) => `<li><strong>${esc(k.name)}</strong>${k.note ? ` — ${esc(k.note)}` : ''}</li>`).join('')}</ul></div>` : ''}
      <div class="panel"><h3>Talents</h3><p>${esc(view.talents.summary)}</p><p class="meta">${esc(view.talents.requires)}</p>
        ${Object.entries(view.talents.trees).map(([t, es]) => `<p><strong>${esc(t)}:</strong> ${es.map((e) => `${esc(e.name)} ${e.points}/${e.max ?? '?'}`).join(' · ')}</p>`).join('')}
      </div>
      <div class="panel"><h3>Global rules</h3><ul>${view.rules.map((r) => `<li><strong>${esc(r.title)}</strong> — ${esc(r.detail)}</li>`).join('')}</ul></div>`, 
    gear: `
      <div class="panel"><h3>Gear — choose per slot</h3><div class="gear-list">${gearRows}</div></div>
      <div class="panel"><h3>Enchants</h3><div class="checks">
        ${tasksOfKind(view, 'enchant').map((t) => checkRow(t, `<strong>${esc(t.slot)}</strong> — ${esc(t.text)}`, evidenceChip(t))).join('') || '<p class="meta">No enchants listed.</p>'}
      </div></div>`,
    quests: `
      ${groupByMinLevel(tasksOfKind(view, 'quest')).map((group) => `
      <div class="panel"><h3>Quest gear route — ${esc(group.label)}</h3><div class="checks">
        ${group.tasks.map((q) => checkRow(q,
          `<strong>${esc(q.reward ?? q.rewards?.[0] ?? '')}</strong> ${esc(q.name)}${q.minLevel != null ? ` (Min ${q.minLevel})` : ''}${q.start ? ` — starts: ${esc(q.start)}` : ''}${q.zone ? ` (${esc(q.zone)})` : ''}${q.rewardNote ? ` · ${esc(q.rewardNote)}` : ''}`,
          riskNote(q) + evidenceChip(q) + (q.mitigation ? `<details class="src"><summary>XP mitigation</summary><p>${esc(q.mitigation)}</p></details>` : ''))).join('')}
      </div></div>`).join('') || '<div class="panel"><p class="meta">No quest route in the captured source for this build.</p></div>'}
      <div class="panel"><h3>Other tasks</h3><div class="checks">
        ${tasksOfKind(view, 'task').map((t) => checkRow(t, esc(t.text) + (t.sub ? ` — <span class="meta">${esc(t.sub)}</span>` : ''), riskNote(t))).join('') || '<p class="meta">No other tasks.</p>'}
      </div></div>`,
    reps: `
      <div class="panel"><h3>Reputations &amp; ranks</h3><div class="checks">
        ${tasksOfKind(view, 'rep').map((r) => checkRow(r, `<strong>${esc(r.name || r.id.replace(/-/g, ' '))}</strong>${r.minRep ? ` — ${esc(r.minRep)}` : ''}${r.minRank ? ` — ${esc(r.minRank)}` : ''}${r.rewards?.length ? ` — ${r.rewards.map((id) => esc(id)).join(', ')}` : ''}${r.contact ? ` · ${esc(r.contact)}` : ''}${r.xpNote ? ` · ${esc(r.xpNote)}` : ''}`, evidenceChip(r))).join('') || '<p class="meta">No build-specific reps; see WSG tab.</p>'}
      </div></div>
      <div class="panel"><h3>Dungeons</h3><div class="checks">
        ${tasksOfKind(view, 'dungeon').map((d) => checkRow(d, `<strong>${esc(d.name || d.id.replace(/-/g, ' '))}</strong> — ${esc(d.purposes?.join('; ') ?? d.purpose ?? '')} · ${esc(d.xpRule ?? 'helper 13+')}`)).join('') || '<p class="meta">No build-specific dungeon notes.</p>'}
      </div></div>`,
    prof: `
      <div class="panel"><h3>Crafts</h3><div class="checks">
        ${tasksOfKind(view, 'craft').map((c) => checkRow(c, `<strong>${esc(c.name)}</strong> (${esc(c.id)})${c.requires ? ` — ${esc(c.requires)}` : ''}${c.alternateRequires ? ` · alternate: ${esc(c.alternateRequires)}` : ''}${c.bop ? ' · BoP' : ' · BoE'}`, evidenceChip(c))).join('') || '<p class="meta">No build-specific crafts.</p>'}
      </div></div>`,
    wsg: `
      ${view.wsg ? `<div class="panel"><h3>War &amp; Soul Games</h3><p>${esc(view.wsg.blurb)}</p>
        <h3>Reputations</h3><ul>${view.wsg.reps.map((r) => `<li><strong>${esc(r.factionName)}</strong> (${esc(r.faction)}) — contact: ${esc(r.contact)}</li>`).join('')}</ul>
        <h3>Vendor rewards</h3><ul>${view.wsg.rewards.map((r) => `<li><strong>${esc(r.item)}</strong> (${esc(r.faction)}) — ${esc(r.rep)}, ${esc(r.cost)}</li>`).join('')}</ul>
      </div>` : ''}
      <div class="panel"><h3>Consumables</h3><div class="checks">
        ${tasksOfKind(view, 'consumable').map((c) => checkRow(c, `<strong>${esc(c.name)}</strong> — ${esc(c.detail)}${c.classRestriction ? ` (${c.classRestriction.join(', ')})` : ''}${c.factionRestriction ? ` (${c.factionRestriction})` : ''}`, riskNote(c))).join('')}
      </div></div>`,
    xp: (() => {
      const rollup = xpRollup(view, draft.checks);
      const row = (t) => checkRow(t, `<strong>${esc(t.text ?? t.name ?? t.title ?? t.id)}</strong>${t.sub ? ` — <span class="meta">${esc(t.sub)}</span>` : ''}`, riskNote(t));
      return `
      <div class="panel"><h3>XP actions — ${rollup.xpActionsRemaining} of ${rollup.xpActions} still unchecked</h3>
        <p class="meta">By risk: ${Object.entries(rollup.byRisk).filter(([, n]) => n).map(([k, n]) => `${esc(k)} ${n}`).join(' · ')}</p>
        <div class="checks">${rollup.actions.map(row).join('') || '<p class="meta">No XP-risk actions in this plan.</p>'}</div></div>
      <div class="panel"><h3>Zero-XP safe list — ${rollup.safeCount} tasks</h3>
        <div class="checks">${rollup.safe.map(row).join('') || '<p class="meta">No zero-XP tasks.</p>'}</div></div>`;
    })(),
    prep: `
      <div class="panel"><h3>Preparation</h3><div class="checks">
        ${tasksOfKind(view, 'prep').map((p) => checkRow(p, `<strong>${esc(p.title)}</strong> — ${esc(p.detail)}`, riskNote(p))).join('')}
      </div></div>
      <div class="panel"><h3>Notes</h3>
        <textarea id="planNotes" rows="5" placeholder="Build-specific notes…" aria-label="Plan notes">${esc(draft.notes)}</textarea>
        <p class="meta">Progress autosaves locally.</p>
      </div>`,
  };

  const tabKinds = {
    overview: [], gear: ['enchant'], quests: ['quest', 'task'],
    reps: ['rep', 'dungeon'], prof: ['craft'], wsg: ['consumable'], prep: ['prep'], xp: [],
  };
  const tabCount = (tabId) => {
    if (tabId === 'xp') {
      const remaining = xpRollup(view, draft.checks).xpActionsRemaining;
      return remaining ? ` (${remaining} XP actions left)` : '';
    }
    const keys = view.tasks.filter((t) => tabKinds[tabId].includes(t.kind)).map((t) => t.key);
    return keys.length ? ` (${count(keys)})` : '';
  };

  el.innerHTML = `
    <h2>${esc(core.races[draft.race]?.name ?? '')} ${esc(classData[draft.classId]?.name ?? '')} — ${esc(view.title)}</h2>
    <div class="plan-facts">
      <span class="fact"><strong>${esc(core.factions[draft.faction]?.short ?? draft.faction)}</strong></span>
      <span class="fact">Source <strong>${esc(view.source ?? '')}</strong>${view.mapsTo ? ` (maps to FTW ${esc(view.mapsTo)})` : ''}</span>
      <span class="fact">Coverage <strong>${esc(view.coverage ?? '')}</strong></span>
      <span class="fact">Plan risk ${badge(view.risk)}</span>
      <span class="fact">Progress <strong>${pct.done}/${pct.total} (${pct.pct}%)</strong></span>
      ${evidenceMatch?.available ? `<span class="fact">Evidence <strong>auto ${evidenceMatch.progress.auto.done} · combined ${evidenceMatch.progress.combined.done}/${evidenceMatch.progress.combined.total}</strong></span>
      <span class="fact">Gear equipped <strong>${evidenceMatch.progress.gear.equippedSlots}/${evidenceMatch.progress.gear.totalSlots}</strong></span>` : ''}
    </div>
    <div class="progress" role="progressbar" aria-label="Plan progress" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct.pct}"><div style="width:${pct.pct}%"></div></div>
    ${planComplete(view, draft.checks) ? '<p class="celebration" role="status">🎉 Plan complete — every task is checked. See you in the Gulch!</p>' : ''}
    <label class="filter-row">Filter tasks <input id="taskFilter" type="search" value="${esc(taskFilter)}" placeholder="text, kind, risk…" aria-label="Filter tasks"></label>
    <p class="meta" aria-live="polite">${draft.ownerRosterId ? `Evidence: ${evidencePending ? 'loading synced detail…' : evidenceMatch?.available ? `character ${esc(evidenceMatch.bundle.rosterId)}${evidenceMatch.bundle.level != null ? ` · Lv ${evidenceMatch.bundle.level}` : ''} · ${evidenceMatch.bundle.fresh === false ? 'stale (>36h)' : evidenceMatch.bundle.fetchedAt ? `synced ${esc(evidenceMatch.bundle.fetchedAt)}` : 'synced'} <button type="button" id="refreshEvidence">Refresh evidence</button>` : evidenceMatch ? `unavailable (${esc(evidenceMatch.reason)}) <button type="button" id="refreshEvidence">Retry evidence</button>` : 'loading…'}` : 'Bind a character (sync panel) to see evidence matching against synced Battle.net data.'}</p>
    ${evidenceMatch?.warnings?.length ? `<p class="meta" aria-live="polite">${evidenceMatch.warnings.map((w) => esc(w.message)).join(' ')}</p>` : ''}
    <div class="plan-tabs" role="tablist" aria-label="Plan sections">
      ${PLAN_TABS.map((t) => `<button type="button" role="tab" id="tab-${t.id}" data-tab="${t.id}" aria-selected="${t.id === planTab}" aria-controls="plan-panel" tabindex="${t.id === planTab ? '0' : '-1'}" class="${t.id === planTab ? 'active' : ''}">${esc(t.label)}${tabCount(t.id)}</button>`).join('')}
    </div>
    <div role="tabpanel" id="plan-panel" aria-labelledby="tab-${planTab}" tabindex="0">
    ${panels[planTab] ?? panels.overview}
    </div>`;

  $('#refreshEvidence', el)?.addEventListener('click', () => refreshEvidence(true));
  $$('[data-tab]', el).forEach((b) => {
    b.onclick = () => { planTab = b.dataset.tab; renderPlan(); refocusTab(b.dataset.tab); };
    // Roving-tabindex keyboard model: arrows/Home/End move between tabs
    // and activate on focus (Automatic Activation), per ARIA tabs.
    b.onkeydown = (e) => {
      const idx = PLAN_TABS.findIndex((t) => t.id === b.dataset.tab);
      let next = null;
      if (e.key === 'ArrowRight') next = PLAN_TABS[(idx + 1) % PLAN_TABS.length];
      else if (e.key === 'ArrowLeft') next = PLAN_TABS[(idx - 1 + PLAN_TABS.length) % PLAN_TABS.length];
      else if (e.key === 'Home') next = PLAN_TABS[0];
      else if (e.key === 'End') next = PLAN_TABS[PLAN_TABS.length - 1];
      if (next) { e.preventDefault(); planTab = next.id; renderPlan(); refocusTab(next.id); }
    };
  });
  $$('[data-slot]', el).forEach((select) => {
    select.onchange = () => mutate((d) => { d.selections[select.dataset.slot] = select.value; });
  });
  const filterInput = $('#taskFilter', el);
  if (filterInput) filterInput.oninput = () => {
    taskFilter = filterInput.value;
    renderPlan();
    const again = $('#taskFilter', el);
    again.focus();
    again.setSelectionRange(again.value.length, again.value.length);
  };
  wireChecks(el);
  const notes = $('#planNotes');
  if (notes) notes.onchange = () => { draft.notes = notes.value; autosave(); };
}

// renderPlan replaces the tab row's DOM, so a tab switch would drop
// focus to <body>; put it back on the newly rendered tab button.
function refocusTab(tabId) {
  const btn = $(`#tab-${tabId}`);
  if (btn) btn.focus({ preventScroll: true });
}

function exportPlan() {
  if (!draft.buildId) { alert('Complete steps 1–4 first.'); return; }
  const saved = autosave() ?? draft;
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([exportPlanJson(saved)], { type: 'application/json' }));
  a.download = `wow-twink-${saved.race}-${saved.classId}-${saved.buildId}.json`;
  a.click();
  URL.revokeObjectURL(a.href);
}

// Accepts this app's export wrapper (or bare plan JSON) and Gulch
// profile exports (T5.2). A bound character becomes the imported plan's
// owner; nothing is claimed about old localStorage, which cannot be
// read cross-origin.
function importPlan(text) {
  const result = importPlanJson(text, {
    ownerRosterId: $('#characterSelect')?.value || null,
    build: getBuild() ?? undefined,
  });
  if (!result.ok) { alert(`Import failed: ${result.error}`); return; }
  const saved = planStore.upsert(result.plan);
  if (!saved) { alert('Import failed.'); return; }
  draft = { ...saved, selections: { ...saved.selections }, checks: { ...saved.checks }, syncedUpdatedAt: null };
  showStep('plan');
}

async function init() {
  await loadSharedData();
  $$('.steps button').forEach((b) => b.onclick = () => showStep(b.dataset.step, { focus: true }));
  $('#characterSelect').onchange = async (e) => {
    draft.ownerRosterId = e.target.value || null;
    draft.syncedUpdatedAt = null;
    evidenceBundle = null; // re-fetch for the new binding
    autosave();
    renderSyncPanel();
    renderPlan();
    setHashRoute({ charId: draft.ownerRosterId });
    if (draft.ownerRosterId) {
      const filled = await prefillFromCharacter(draft.ownerRosterId);
      const warning = bindingWarningFor(draft.ownerRosterId);
      const status = [filled, warning].filter(Boolean).join(' ');
      if (status) setSyncStatus(status);
    }
  };
  $('#saveToRoster').onclick = saveToRoster;
  $('#pullLatest').onclick = pullLatest;
  $('#deleteFromRoster').onclick = deleteFromRoster;
  // GitHub settings modal (roster-index shape: gear opens, Cancel/overlay/Esc
  // close, submit saves the shared wow_gh_config store and re-renders).
  $('#ghSettingsBtn').onclick = openGhModal;
  $('#ghCancel').onclick = closeGhModal;
  $('#ghModal').onclick = (e) => { if (e.target.id === 'ghModal') closeGhModal(); };
  // About flyout: the old in-page #aboutPanel section is now a modal, opened by
  // the header button and dismissed the same way as the settings one (Close,
  // backdrop click, Escape).
  $('#aboutBtn').onclick = () => {
    $('#aboutModal').hidden = false;
    $('#aboutClose').focus();
  };
  $('#aboutClose').onclick = () => { $('#aboutModal').hidden = true; };
  $('#aboutModal').onclick = (e) => { if (e.target.id === 'aboutModal') $('#aboutModal').hidden = true; };
  window.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (!$('#ghModal').hidden) closeGhModal();
    else if (!$('#aboutModal').hidden) $('#aboutModal').hidden = true;
  });
  $('#ghSettingsForm').onsubmit = (e) => {
    e.preventDefault();
    setGhConfig({
      owner: $('#ghTwinkOwner').value.trim(),
      repo: $('#ghTwinkRepo').value.trim(),
      branch: $('#ghTwinkBranch').value.trim() || 'main',
      token: $('#ghTwinkToken').value.trim(),
    });
    closeGhModal();
    setSyncStatus('GitHub settings saved to the shared wow_gh_config store.', 'ok');
    renderSyncPanel();
  };
  await loadRosterOptions();
  // The default step must be set BEFORE applying the hash route: a
  // build route calls showStep('plan'), and doing showStep('faction')
  // afterwards hid the deep-linked plan behind the wizard's first step.
  showStep('faction');
  // Hash routes (T4.3): #char= binds, #build= opens a build, &tab=
  // selects a plan tab. Re-applied on hashchange so back/forward
  // re-enters a previous route instead of reloading. Async: a build
  // route first lazily loads its class file.
  await applyHashRoute();
  window.addEventListener('hashchange', applyHashRoute);
  $('#exportPlan').onclick = exportPlan;
  $('#importPlan').onclick = () => $('#importFile').click();
  $('#importFile').onchange = async (e) => {
    try { await importPlan(await e.target.files[0].text()); }
    catch (err) { alert(`Import failed: ${err.message}`); }
    e.target.value = '';
  };
}

init();
