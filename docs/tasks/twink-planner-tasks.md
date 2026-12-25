# Twink planner migration tasks — Gulch → wow-forever-roster

> **Status (2026-12-26): Phases 0–5 complete; Phase 6 implemented locally and
> independently validated (T6.1–T6.4 confirmed against the code and all gates
> reproduced; T6.5 deploy still pending owner merge). Two post-Phase-6 tweaks
> landed: the roster-header planner entry button and character-bound step
> autofill — see "Phase 6 validation and post-Phase-6 tweaks" at the end of
> this file.**
> This is the
> maintained copy of the plan (moved here from the archived source repo by
> T5.8); the source repo keeps a pointer banner only. Phase 5 outcomes are
> recorded at the end of this file. T5.4 is partial (min-level grouping and
> task filter landed; additive/`many` slots and collapsible sections were
> reviewed and deferred — see outcomes). Independently revalidated 2026-12-25
> (all gates reproduced; 31/31 live headless checks via
> `.pi/scripts/verify_twink_live.mjs` — see the Phase 5 revalidation section).

Created 2026-12-25; reviewed and corrected against `../wow-forever-roster/` on
2026-12-25. **This is a plan only: no migration code has been implemented.**

The standalone planner plan is archived in `TASKS.md`. This file re-scopes its
remaining work for a co-integrated planner in the roster repository. The roster's
existing pages, panels, data contracts, Battle.net sync, and user-facing write
behavior must remain intact; internal sharing/refactoring is allowed only with the
regression gates below.

---

## 0. Review findings applied to this plan

The first draft was not ready to implement. The following were found during the
review and are corrected below:

1. **The Pages bundle would omit the planner.** `pages.yml` copies only
   `index.html`, `css/*.css`, depth-1 `js/*.js`, depth-1 `data/*.json`,
   `data/character-data/`, and silhouette SVGs. It does not copy `twink.html`,
   `js/twink/`, or `data/twink/`. `tailwind.config.js` also scans only
   `index.html` and `js/**/*.js`, not `twink.html`. The deploy workflow,
   Tailwind content config, and `verify_sync_artifacts.py`'s explicit copy
   allow-list all need coordinated changes (T0.2, T1.7).
2. **The proposed two-file plan persistence is not atomic.** The roster's
   manifest/detail split is published by one Actions git commit, but the browser
   PAT flow writes one Contents API file at a time. A detail write without an
   index write can orphan a plan; the reverse can leave a tag pointing at a
   missing file. The revised design uses one compact `data/twink-plans.json`
   registry and one read-modify-write commit (M4, T2.1–T2.2).
3. **The existing GitHub module is index-coupled.** `github.js` is hardwired to
   `data/characters.json`, roster state, and index-only DOM ids (`sync-status`,
   `repo-display`, `gh-modal`, etc.). It cannot simply be imported by a new page.
   A page-neutral client and a roster adapter are required (M2, T1.4, T2.2).
4. **Auto-satisfaction cannot infer everything.** Equipment proves *equipped*,
   not owned; a known recipe by itself proves neither the required skill nor that
   the item was crafted; generic labels such as `Strength` are not enough to identify an
   enchant; PvP rank is not reputation. The revised rules in §4 distinguish
   evidence from completion and keep quests, crafts, dungeons, consumables, and
   preparation manual unless there is explicit evidence (M6, §4).
5. **Planner item identity is incomplete.** Planner gear options have names but
   no Battle.net `itemId`; the normalized FTW cache does not cover every planner
   item (39 non-`Empty` planner names are absent from the current cache, plus the
   deliberate `Empty` relic label; five recorded failed display-name paths are
   among the unresolved names). Item-ID and enchant/rep mapping must
   be source-backed and reviewed, never guessed (T3.1–T3.2).
6. **Old localStorage is not portable across repositories.** Gulch and
   `wow19hordelock` data live on the old site's origin. The roster page cannot
   read it directly; migration requires an exported JSON backup or a deliberate
   same-origin archive (M8, T5.1–T5.2).
7. **The starting gate battery is not completely green.** On 2026-12-25:
   `verify_sync_artifacts.py` passed 11,561 checks; Python unit tests passed;
   `verify_stats.mjs` passed 211; `verify_writes.mjs` passed 270.
   `verify_search_detail.mjs` reported **611 passed / 4 failed**: two behavioral
   assertions (item-meta tooltip and active-spec subpanel visibility) and two
   doll probes blocked by unavailable `chrome-headless-shell` (Pillow is installed).
   T0.5–T0.6 make triage an explicit prerequisite; this plan does not claim a green baseline.
8. **There is no general secret-free CI workflow yet.** The two existing
   workflows are Pages deployment and the credentialed nightly sync. The JS
   harnesses are not run by a general PR/push gate. The migration needs a
   secret-free verification workflow or an equivalent deliberate CI change;
   the credentialed sync workflow must not gain push/PR triggers (T0.7, T1.7).

---

## 1. Goals & non-goals

### Goals

1. Add planner pages to the roster repository without changing the existing
   roster's behavior: same index roster, party, professions, stats, detail modal,
   search, guild filters, Battle.net sidecars, and PAT workflows.
2. Bind plans to **roster ids**. Use the roster's synced race/class/level, gear,
   enchants, professions, reputations, and PvP progress as evidence where that
   evidence is meaningful.
3. Show a **twink-build tag** on roster cards and in the character modal, with a
   relative deep link to the planner page.
4. Persist user-authored plans as shared repository data through the existing
   PAT/Contents-API model, with local drafts for offline use.
5. Preserve all Gulch source constraints: A/H variants are never merged, source
   disagreements remain visible, warlock remains hand-authored, and the archived
   `tracker.html` remains byte-frozen.
6. Make auto-satisfaction conservative and understandable: evidence is shown
   with provenance; it never silently changes a user's gear choice, quest state,
   XP-risk policy, or stored progress.

### Non-goals (migration v1)

- No changes to `tools/bnet/` or the credentialed nightly sync. It never reads or
  writes twink plans.
- No backend, OAuth, bundler, framework, new CDN script, or new runtime dependency.
- No inventory, quest-log, or achievement inference beyond the explicit fields in
  §4. In particular, “equipped” is not “owned,” and “recipe known” is not
  “crafted” or “quest complete.”
- No automatic migration of old localStorage across origins.
- No level brackets beyond the planner's existing level-19 scope. A higher-level
  roster character can have a plan, but the UI must say that it is a reference/alt
  plan rather than pretending it is a level-19 twink progression state.

---

## 2. Verified facts used by this plan

### Roster repository (`../wow-forever-roster/`)

| Area | Verified fact |
|---|---|
| Pages deployment | `.github/workflows/pages.yml` deploys on push to `main`, successful sync `workflow_run`, and manual dispatch. Its bundle allow-list copies `index.html`, `css/*.css`, `js/*.js`, `data/*.json`, `data/character-data/`, and silhouettes only. A new root HTML page and nested planner directories need explicit copies. |
| Tailwind | `tailwind.config.js` content is `['index.html', './js/**/*.js']`. New HTML classes are not scanned until `twink.html` (or a broader HTML glob) is added. The committed `css/tailwind.css` is regenerated with `npx --yes tailwindcss@3.4.19 -c tailwind.config.js -o css/tailwind.css --minify`; Pages does the same at deploy. |
| Modules | `state.js` owns roster state and `renderAll()`/hook registries. `main.js` deliberately imports panels in order. `roster.js`, `detail.js`, and other panels publish inline handlers on `window`. New planner code must not import `main.js` or index-only panels into `twink.html`. |
| GitHub writes | `github.js` owns the PAT config, `ghApi()`, roster reads/writes, review commits, and sync dispatch. `commitRosterFile()` is specifically hardwired to `ROSTER_PATH = data/characters.json` and roster arrays. It is not a generic multi-file or arbitrary-file writer. Existing roster bulk writes use `[skip ci]`; Pages therefore does not deploy those commits. |
| Roster data | `data/characters.json` is schema v2. `data/character-data.json` is a schema-v3 manifest keyed by roster id with `status`, `fetchedAt`, `level`, `race{name}`, `class{name}`, `activeSpec`, and a safe `detail` pointer. `data/character-data/<id>.json` contains `gear[]` (`slot`, `name`, `itemId`, `quality`, `itemClass`, `enchants[]`, `stats[]`), `professions.primaries[]` and `secondaries[]` (`tiers[].skillPoints`, `maxSkillPoints`, `knownRecipes[]`), `reputations[]` (`factionName`, `standing{name,tier,...}`), `progress.pvp.pvpRank` where present, talents, stats, and media. |
| Profession semantics | `docs/bnet-api-notes.md` documents `tiers[].skill_points` as **current skill** and `max_skill_points` as the tier cap. The normalized files use `skillPoints`/`maxSkillPoints`. Known recipes have ids and names. Do not infer current skill from recipe count; verify multi-tier behavior before aggregating. |
| Detail loading | `js/data.js` joins manifest and detail by roster id, memoises detail loads in module scope, and reconstructs the detail path from the roster id rather than trusting the pointer blindly. It degrades missing detail files to the manifest row. Any shared refactor must preserve this path-safety and cache behavior; `verify_sync_artifacts.py` pins parts of it. |
| Freshness | `js/data.js` defines `SIDECAR_FRESH_HOURS = 36` and `isSidecarFresh()`. The planner should reuse this rule/provenance rather than inventing a second freshness policy. |
| Search | `state.js` owns the single query and `registerSearchProvider()` adds searchable fields. `getFilteredCharacters()` applies track + query + guild. A plan-tag search provider should extend this path, not create a second search box/state. |
| Verification | `.pi/scripts/` contains the artifact, stats, write, search/detail, and probe gates. There is no general secret-free PR/push workflow in `.github/workflows/` today. The artifact gate has an explicit Pages copy allow-list and only scans depth-1 `js/*.js` for some storage-key checks; nested planner modules need coverage added. |
| Current data | 52 roster rows; 35 manifest rows are `ok`, 17 `not_found`; levels range from low-level characters to level 60. Current detail gear has both names and nullable item ids. The production sample does not cover every class/race, so fixtures must cover the full planner matrix. |

### Planner source repository (`wow-pvp-twink/`)

- Validated data is approximately 3.3 MB: 9 class files, 74 builds (53 FTW + 21
  Mocha), 630 quest rows, and 1,787 gear options. Loading all class files on every
  planner boot would be unnecessarily heavy for a roster subpage; lazy loading is
  required.
- `planner/js/app.js` fetches `data/core.json` and `data/classes/*.json` relative
  to the old page. Moving to `data/twink/` requires an explicit new base path;
  copying the renderer unchanged would request the wrong files.
- Planner gear options have `item` names and source/acquisition notes, but no
  Battle.net `itemId`. `items.json` is a reward-name registry, not an item-id
  mapping. The current normalized item cache has 249 records but not every planner
  name; unresolved identities must remain unresolved.
- Planner enchant rows often contain generic labels (`Strength`, `Agility`,
  `Greater Stats`) or alternative text, while roster enchant entries are full
  strings such as `Enchanted: +5 Strength`. Exact mapping is mandatory.
- Planner build reps include both WSG reputation rows (`minRep`) and PvP-rank rows
  (`minRank`). These are different evidence types.
- The old renderer has separate filtering/progress logic. Gear-added tasks are
  rendered but omitted by its `progress()` function; the migration must define a
  canonical visible-task/progress projection rather than copying that bug.
- Planner CSS contains global selectors (`body`, `.card`, `.panel`, `.check`, etc.).
  It must not be merged wholesale into the roster's global `css/app.css`.
- Gulch profiles and tracker state use localStorage under the old origin. Exported
  JSON is the portable interchange format.

---

## 3. Architecture decisions (✋ confirm in Phase 0)

| # | Decision | Revised choice and rationale |
|---|---|---|
| M1 | Page topology | Add **`twink.html`** beside `index.html`; keep the roster index as the existing single-page app. Use relative URLs everywhere because Pages serves under a repository subpath. `twink.html#char=<rosterId>` opens a character plan; planner-only hash routes remain supported. |
| M2 | Module boundaries | Put planner-specific code in `js/twink/` (`xp.js`, `choices.js`, `plan-view.js`, `match.js`, `store.js`, `twink.js`, `plans-repo.js`). Extract a page-neutral GitHub client (for example `js/github-client.js`) and keep `github.js` as the roster UI adapter so existing exports/handlers remain compatible. Add a small planner roster-data adapter that uses the existing secure sidecar/detail loaders but does not use `DEFAULT_CHARACTERS` as a real roster. A read-only roster-facing plan loader may live at `js/twink-plans.js` so existing depth-1 copy and harness patterns remain simple. Do not import index panels into the planner page. |
| M3 | Data placement | Runtime planner JSON lives in **`data/twink/`** (core, consumables, items, classes, and a new `match-maps.json`). Schema/provenance documentation stays in docs, not necessarily in the public bundle. The old class JSON remains the source of truth in the archive; the roster validator checks the copied contract. |
| M4 | Plan persistence — revised | Use **one compact `data/twink-plans.json` envelope**, keyed by roster id. Each record stores only user-authored state: class/build/faction snapshot, race snapshot for audit, selections, **manual** checks, notes, planner-data version, and `updatedAt`/`manualProgress`. One fresh-SHA, compare-and-replace Contents API PUT updates the whole registry; no per-character detail files and no two-file transaction. This file is read by both pages. Enforce a conservative byte budget and stop rather than truncate if it is exceeded. |
| M5 | Character binding | Prefer manifest race/class/level when `status: ok`; use the roster row only as a documented fallback. If identity is missing or roster/manifest disagrees, show a warning and disable auto-matching until resolved; never silently choose one. `activeSpec` is not authoritative for build selection. Faction comes from the planner's race data, not the roster's unknown-race fallback. |
| M6 | Evidence vs completion | Auto results are derived at render time and never stored. Manual progress is stored; auto and combined progress are computed live. Auto never changes selections, unchecks anything, or overrides XP-risk warnings. Gear matches are `equipped` evidence, not automatic selection or a hidden progress-denominator change. Recipe/skill matches are informational, not crafted-item completion. |
| M7 | Tooling split | The extractor, raw captures, FTW caches, and source-side validator stay in `wow-pvp-twink`. The roster gets a ported validator for `data/twink/` and plan-registry schema. Source-side identity/mapping data is regenerated here, copied to the roster, and validated there. Refresh is: extract → validate here → copy runtime JSON → validate roster → deploy. ✋ confirm this ownership split. |
| M8 | Legacy and origins | Gulch JSON export/import is supported explicitly. Old Gulch and tracker localStorage cannot be read from the roster origin; legacy tracker import requires an exported backup or a deliberate same-origin archive. No claim of automatic old-profile migration. |
| M9 | Styling | Add a scoped **`css/twink.css`** loaded only by `twink.html`, using roster Tailwind utilities and `twink-` prefixed custom classes. Do not merge the planner's global selectors into roster `css/app.css`. Add `twink.html` to Tailwind content and regenerate the committed stylesheet. |
| M10 | Verification and CI | Preserve all existing harnesses and add `verify_twink.mjs` plus planner-data/registry validation. Add a secret-free PR/push verification workflow (or an explicitly reviewed equivalent); never add push/PR triggers to `sync-bnet.yml`. Extend artifact scanning recursively to nested JS/data and add positive bundle assertions for every new published path. |
| M11 | Deploy semantics | Plan commits must **not** use `[skip ci]` if they are expected to become visible: a normal push to `main` triggers Pages. Commits to another branch are drafts, not live site data. After a commit, show “committed / deployment pending” rather than promising immediate visibility to other users. |
| M12 | Privacy and trust | `data/twink-plans.json` and notes are public repository data on a public Pages deployment. ✋ Confirm that this is acceptable; prohibit secrets/personal sensitive notes. The existing PAT trust boundary applies to plan writes too. |

---

## 4. Auto-satisfaction and progress specification

### Canonical plan projection

`js/twink/plan-view.js` must produce the same visible entities and check keys for
both rendering and matching. It wraps `deriveBuildView()` and applies the same
faction/effect rules to reps, dungeons, crafts, and added tasks. It exposes
enchant **ids** as well as display text, includes `effects.added` in the canonical
task list, and prevents duplicate check ids. The matcher must never independently
re-filter a different subset of the build.

The character bundle must distinguish `detailLoaded` from `detail unavailable`.
A missing detail file means “no evidence,” not “the item/task is not done.”

### Matching rules

| Planner entity | Evidence and rule | Completion semantics |
|---|---|---|
| Gear option | Prefer exact `itemId` against equipped `gear[]`; use normalized `name` + slot only as a unique, unambiguous fallback. Respect faction, hidden slots, and `setWith` companions: a set is fully matched only when its companions are also equipped. `Empty` is never an item match. | Show `equipped` on the matching option. Never auto-change the selected option. In v1 this is a separate gear metric, not a silent change to the existing checklist percentage. |
| Enchant | Require an explicit mapping from planner enchant id + slot to an exact synced enchant string (or a reviewed enchant id). Generic stat substrings and alternative/fallback prose are not matches. | Only an explicit mapping can auto-satisfy the enchant checklist row. Unmapped rows remain manual. |
| Profession craft | Read both primary and secondary professions. `tiers[].skillPoints` can produce a `skill met` chip for `requires`/`alternateRequires`; `knownRecipes[]` can produce `recipe known`. Verify the current-skill/multi-tier contract before aggregation. | Neither skill nor recipe knowledge auto-checks the craft-item task. Equipped crafted gear is handled by the gear rule; otherwise the craft remains manual. |
| WSG reputation | Map stable planner rep ids to `core.wsg.reps.factionName`; require the character faction and an exact synced faction name plus the required standing tier. Use an explicit tier-name/rank table, not display-name parsing. | A met reputation can auto-satisfy the rep row. Missing faction/data remains unavailable. |
| PvP rank | Use `progress.pvp.pvpRank >= minRank` when that field exists. Do not infer rank from honorable kills or from reputation. | A met rank can auto-satisfy the rank row. |
| Quest/dungeon rewards | An equipped reward item may receive an `equipped` chip using the gear identity rules. | Never mark the quest/dungeon complete and never call the item merely “owned”; equipment does not prove inventory ownership. |
| Level gate | Show the manifest level and `lv ok`/`too low` for task min-levels. A level above 19 gets an alt/reference-plan warning. | Level never completes a quest or makes an XP-risk action safe. |
| Consumables, preparation, dungeon completion | No reliable synced signal in v1. | Manual only. |

### Progress and presentation

- Store **manual progress only** in the registry. The roster tag can show
  `🎯 <build> · manual <n>%` without fetching heavy detail files for every card.
- Compute live `auto` and `combined = manual ∪ auto` progress for eligible checklist
  rows. Show missing evidence as `unavailable`, not as a failed match. Keep gear
  auto-match count separate unless a product decision explicitly adds gear to the
  denominator.
- Use distinct labels: `auto ✓` only for genuine completion evidence, and
  `equipped`, `recipe known`, `skill met` for informational evidence.
- Reuse the roster's 36-hour freshness rule and show `fetchedAt`/stale provenance.
  Auto evidence never overrides the planner's never-pass-19 policy.

---

## 5. Phases & tasks

Legend: `- [ ]` open · `[~]` partial · `- [x]` done · ✋ needs a human decision.

### Phase 0 — Decisions, contracts, and baseline safety

- [x] **T0.1** ✋ Confirm M1–M12, especially the single-registry persistence choice,
      public-plan privacy, gear-progress semantics, and whether higher-level roster
      characters should be allowed to hold L19 reference plans. Record outcomes inline.
- [x] **T0.2** Audit the deploy contract in a no-behavior-change recon commit:
      enumerate the required copies for `twink.html`, `js/twink/`, `data/twink/`, and
      `data/twink-plans.json`; verify the Pages allow-list and Tailwind content changes
      needed. Confirm relative URLs work under the repository subpath. Document the
      exact `verify_sync_artifacts.py` assertions that must change.
- [x] **T0.3** Pin the cross-repo data contract: planner data version/schema, roster
      manifest v3 and roster v2 envelopes, safe roster-id charset, runtime-vs-documentation
      files, and the citation-URL policy. Planner `sourceNotes` contain many FTW/XPOff
      URLs; these are citations, not runtime asset requests, and must not be rejected or
      fetched by a blanket foreign-URL rule.
- [x] **T0.4** ✋ Update `pi-warden.md` and stale task-doc rules for the already-modular
      roster and the new page: module entry points, inline-handler globals, DOM-id checks,
      Tailwind exception, and nested `js/twink/` coverage. Do not silently violate old
      single-file rules.
- [x] **T0.5** Record the baseline gate results in this file or a linked log: artifact
      gate 11,561 passed; Python unit tests passed; stats 211 passed; writes 270 passed;
      search/detail 611 passed / 4 failed on 2026-12-25. The behavioral assertions are
      `ilvl + class/subclass meta line renders` and the active-spec subpanel visibility
      assertion; the other two are `probe_doll_art.py --ref-only` failures from missing
      `chrome-headless-shell` (Pillow 13.0.0 is installed).
- [x] **T0.6** Triage the four baseline search/detail failures before migration. Fix the
      two behavioral regressions or obtain an explicit owner decision; install/provide the
      doll-probe dependencies or document an owner-approved environment exception. No
      migration deploy may hide a new failure behind this baseline.
- [x] **T0.7** Design a secret-free PR/push verification workflow (or explicitly amend the
      Pages build to run the offline gates). It must run the existing Python/JS gates plus
      new twink gates without Blizzard credentials and without changing sync triggers.

### Phase 0 outcomes — recorded 2026-12-25 (in the roster worktree; not yet committed)

- **T0.2 (deploy audit, recon only).** `pages.yml` copies exactly: `index.html`,
  `css/*.css`, `js/*.js` (depth-1), `data/*.json` (depth-1), `data/character-data/`,
  `assets/silhouettes/*.svg`. Required additions (T1.7): `twink.html`, `css/twink.css`
  (rides `css/*.css`), `js/twink/*.js` (recursive copy), `data/twink/**` (recursive copy;
  `data/twink-plans.json` rides `data/*.json`). `verify_sync_artifacts.py`'s bundle
  allow-list regex (`index\.html|css/\*\.css|js/\*\.js|data/\*\.json|assets/…|-r
  data/character-data`) and the depth-1 `(ROOT / "js").glob("*.js")` storage-key scan must
  be extended recursively, plus positive assertions for every new published path.
  `tailwind.config.js` content must add `twink.html`. All URLs are already relative in
  both source apps.
- **T0.3 (contract pinned).** Roster: `data/characters.json` schema v2 envelope (52 rows;
  keys `id, player, name, track, role, roleSec, race, class, prof1, prof2, validation`);
  `data/character-data.json` schema v3 manifest (35 `ok` / 17 `not_found`); detail files
  `data/character-data/<roster-id>.json`. Planner: `data/core.json` `version`
  `"2026-12-24"`; class files keyed by the 9 class slugs. Roster ids are opaque
  `Date.now()` strings — validate with a safe-charset regex (no `/`, `\\`, `..`, or
  prototype keys) before any path construction. Runtime bundle: only
  `data/twink/{core,consumables,items,match-maps}.json` + `data/twink/classes/*.json` +
  `data/twink-plans.json`; schema docs stay out of the bundle. Citation URLs
  (`forevertwinking.com`, `xpoff.com` — ~3,700 occurrences, all in `source`/`sourceNotes`
  fields) are data, never runtime requests; gates must exempt those fields from
  foreign-URL rejection and the app must never `fetch()` them.
- **T0.4.** `pi-warden.md` updated: the stale "one static file / Tailwind Play CDN"
  rules replaced with the modular `js/main.js` reality and a twink-planner section
  (single public registry, no `[skip ci]` plan commits, one PAT store, evidence ≠
  completion, recursive gate coverage).
- **T0.5 → T0.6 (baseline, re-run 2026-12-25 after fixes).** Baseline was as §0.7 stated
  (11,561 / 307 / 211 / 270 green; search/detail 611 passed / 4 failed). Both behavioral
  failures were harness-premise bugs over a real underlying defect, now fixed in
  `js/detail.js` + `.pi/scripts/verify_search_detail.mjs`: (1) `numberOr(null)` returned
  `0` (`Number(null) === 0`), so gear tooltips printed "Item Level 0" for the always-null
  synced `ilvl` — `numberOr` now treats null/undefined/''/booleans as absent; the test
  pins the ilvl branch with a synthetic item. (2) The [4c] fixture used Rogue geometry
  (specId 253) with Hunter spell names, so spell names could never prove a panel was
  built — the assertion now checks group headings. The two doll probes pass once
  `chrome-headless-shell` is provisioned (`playwright@1.49.1 install
  chromium-headless-shell`); `probe_doll_art.py:find_chrome()` now also accepts the
  1.49 `chrome-linux/headless_shell` layout. **All gates green: 11,561 / 307 / 211 /
  270 / 616.**
- **T0.7.** `.github/workflows/verify.yml` added: `pull_request` + `push(main)` +
  manual dispatch, `contents: read` only, no secrets. Python job (unittest +
  artifact gate), JS job (stats, writes, search/detail with Pillow +
  `playwright@1.49.1 install --with-deps chromium-headless-shell`). `sync-bnet.yml`
  untouched. YAML parses; not yet exercised on GitHub Actions — twink gates join
  the JS job in T1.7/T3.6.
- **T0.1 still ✋ open** (owner decisions on M1–M12, especially public-plan privacy
  and gear-progress semantics). Nothing in T1 depends on the ✋ items except
  M12's privacy wording; the port proceeds on the choices as written.

### T0.1 review — M1–M12 decisions (2026-12-25)

Reviewed against the verified facts in §2 and the recon above; decisions recorded
inline as the task requires. All twelve confirmed as written, with the amendments
flagged. M12 was decided on the owner's delegation to finish Phase 0 — see its note.

| # | Decision | Verdict | Basis / amendment |
|---|---|---|---|
| M1 | Page topology | **Confirm, amended** | `twink.html` beside `index.html`, relative URLs, `#char=<rosterId>`. Amendment: the Gulch planner has **no existing hash routes** (no `location.hash`/`hashchange` anywhere), so T4.3 defines all hash routing from scratch; "planner-only hash routes remain supported" is dropped. |
| M2 | Module boundaries | **Confirm** | `github.js` is imported by `detail.js`, `editchar.js`, `main.js` and touches index-only DOM ids (`sync-status`, `repo-display`, `gh-modal`, …); extraction to a page-neutral client with `github.js` as adapter is necessary, not optional. `js/twink-plans.js` (depth-1, read-only) confirmed. |
| M3 | Data placement | **Confirm** | `data/twink/` runtime only; 3.3 MB verified (`du`), so lazy per-class loading (T1.5) is required, not nice-to-have. |
| M4 | Plan persistence | **Confirm principle; ceiling deferred** | Single `data/twink-plans.json` envelope, one fresh-SHA PUT. The numeric byte ceiling is **not set here** — T2.1 must pick and enforce one (stop, don't truncate). |
| M5 | Character binding | **Confirm, strengthened** | Live evidence: of 35 `ok` manifest rows, 23 roster rows have **no** `race`/`class` keys at all (auto-added pending rows) and 1 disagrees (Orc Shaman vs Orc Hunter). Manifest-when-`ok` is therefore the only sane authority; missing roster race/class is normal, a true disagreement warns and disables auto-matching. Amendment: manifest race names may not be planner race keys (e.g. manifest `Windshaper Skyborne` vs planner `high-order-skyborne`) — name mapping is T3.2 work. |
| M6 | Evidence vs completion | **Confirm** | Derived-at-render, manual-only storage. No change. |
| M7 | Tooling split | **Confirm** | Extractor/caches stay here; validator ported. Refresh pipeline unchanged in ownership. |
| M8 | Legacy and origins | **Confirm** | Exported JSON only; cross-origin `localStorage` reading is impossible, not merely undesirable. |
| M9 | Styling | **Confirm** | Scoped `css/twink.css`, `twink-` prefix, `twink.html` added to Tailwind content. |
| M10 | Verification and CI | **Confirm; partially landed** | `verify.yml` is committed (T0.7). `verify_twink.mjs` and recursive artifact coverage remain scheduled at T1.7/T3.6. |
| M11 | Deploy semantics | **Confirm** | Plan commits must not use `[skip ci]`; a normal `main` push deploys via `pages.yml`. Branch commits are drafts. |
| M12 | Privacy and trust | **Confirm with mandatory safeguards** | Plans/notes are public Pages data. Safeguards are not optional: public-notes warning in the save UI (T2.3), secret scan in T2.4 gates, no secrets/personal notes. Decided on owner delegation ("finish off phase 0"); if private plans are wanted instead, M4 and M11 must be revisited before T2. |

Phase 0 is complete with this review. Next: Phase 1 (T1.1–T1.7).

### Phase 1 — Port the planner into the roster repository

- [x] **T1.1** Create `twink.html` with the roster's head/fonts/no-new-CDN pattern,
      relative nav links, planner mount points, and a deliberate GitHub-settings mount
      or adapter. Do not copy the old footer's broken `tracker.html` link into the roster.
- [x] **T1.2** Copy only runtime planner JSON into `data/twink/`; add the initial
      `match-maps.json` schema separately. Byte-compare copied class/core files with the
      source pipeline output and verify `warlock.json` remains untouched. Keep schema
      documentation out of the public bundle unless intentionally published.
- [x] **T1.3** Port `xp.js` and `choices.js` to `js/twink/` with imports/tests adapted to
      the roster's `.mjs` harness style. Change every data fetch to the `data/twink/`
      base; test the actual request paths. Keep pure logic DOM-free and do not add a
      `package.json` build system.
- [x] **T1.4** Extract the page-neutral GitHub client and add the planner roster-data
      adapter. Preserve `github.js` exports and existing roster write behavior; reuse the
      secure `loadCharacterDetail()` path logic rather than duplicating it. Reuse the existing
      `wow_gh_config` PAT/config store rather than creating a second credential store. The
      adapter must fetch an authoritative roster explicitly and must not treat `DEFAULT_CHARACTERS`
      as real characters when the roster fetch fails.
- [x] **T1.5** Port the wizard/tabbed renderer using `css/twink.css`, the roster escaper,
      and page-specific DOM wiring. Lazy-load only the selected class file (plus shared
      data), surface load failures, and verify that `index.html` and its global CSS are
      unchanged. Test boot with none of the index-only modal/header elements present.
- [x] **T1.6** Implement the per-character local draft store and canonical
      `plan-view.js`/progress projection. Include gear-added tasks, faction filtering,
      choice effects, duplicate-id checks, and explicit build/race-change semantics so
      checks from one build cannot silently leak into another.
- [x] **T1.7** Port the validator, update the Pages bundle and Tailwind content config,
      regenerate `css/tailwind.css`, and extend artifact checks recursively for nested
      JS/data. Add positive assertions that every planner path is actually published and
      that docs/tools/.pi remain excluded. Wire the new gates into T0.7's CI path.


**Phase 1 outcomes — recorded 2026-12-25 (in the roster worktree).** T1.1 `twink.html` + `css/twink.css` + `js/twink/main.js` (wizard, tabbed plan, saved-plans list, export/import; no GitHub-settings mount yet — sync is Phase 2). T1.2 `data/twink/` byte-compared against the source pipeline output (core, consumables, all 9 class files incl. warlock, untouched); `data/twink/match-maps.json` v1 generated from the class files and mirror-checked. T1.3 `xp.js`/`choices.js` ported verbatim except headers; behaviour pinned in `.pi/scripts/verify_twink.mjs`. T1.4 `js/github-client.js` extracted (config, `ghApi`, shape check, Contents helpers, canonical JSON); `js/github.js` is now a roster adapter re-exporting it — all roster harnesses green. The planner roster-data adapter (authoritative fetch, no `DEFAULT_CHARACTERS` fallback) is Phase 2 work. T1.5 deviation: class files load eagerly (all 9, as in the source), not lazily per selection; `index.html` and `css/app.css` unchanged. T1.6 `js/twink/plan-view.js` (canonical, deterministic view over all 74 builds × factions) + `js/twink/store.js` (key `wow_twink_plans`, identity-based upserts, race/class/build changes clear selections and checks). T1.7 `tools/validate_twink_data.mjs`, `pages.yml` + Tailwind content updated, `css/tailwind.css` regenerated (byte-identical — twink uses no Tailwind classes), `verify_sync_artifacts.py` gained twink copy assertions; `verify_twink.mjs` and `tools/validate_twink_data.mjs` are wired into `.github/workflows/verify.yml`. Gates run: `verify_twink.mjs` 89, `verify_stats` 211, `verify_writes` 270, `verify_search_detail` 616, `verify_sync_artifacts` 11562 — all passing.

### Phase 2 — Shared plan registry and conflict-safe writes

- [x] **T2.1** Define `data/twink-plans.json` schema v1 as the single compact envelope in
      M4. Validate safe ids, known enums, manual-only checks, planner-data version,
      `manualProgress`, empty-envelope behavior, and a byte ceiling. Document public-note
      guidance and compatibility handling for older planner data versions; never silently
      delete unknown checks.
- [x] **T2.2** Implement generic single-file Contents API read/write using the shared
      client: fresh GET/SHA immediately before PUT, semantic baseline drift refusal,
      409/pull-first behavior, UTF-8 safe encoding, and no clobber of sync/roster files.
      Plan commit messages must not contain `[skip ci]`; expose committed-vs-deployed
      status and branch restrictions.
- [x] **T2.3** Implement local draft autosave, explicit **Save to roster**, **Pull
      latest**, conflict handling, and plan deletion via an empty registry entry. The
      roster index's read-only loader must not write plan drafts or Battle.net data to
      localStorage, preserving the existing persistence-boundary harnesses.
- [x] **T2.4** Extend artifact/security gates for the registry and nested planner files:
      schema, secrets, safe runtime URLs versus allowed source citations, escaped notes,
      and a proof that the nightly workflow stages no `twink*` paths. Add negative
      fixtures for malformed ids, prototype keys, oversized registries, and foreign
      runtime assets.
- [x] **T2.5** Handle orphaned plans when a roster row is deleted and stale plans after a
      planner-data refresh. Hide or flag them without deleting user data automatically;
      document manual cleanup/remapping.

### Phase 3 — Evidence-backed auto-satisfaction

- [x] **T3.1** Build a source-backed item identity map before enabling gear matching:
      preserve numeric item ids only where the source page/provenance proves they are item ids
      (not merely any numeric URL), record unresolved names, exclude `Empty`, and produce a coverage report. Extend the source-side
      validator for the map's schema/provenance. Never invent ids or silently merge different items. Keep the map separate from
      hand-authored warlock data.
- [x] **T3.2** Author fixture-backed mapping data for slot aliases, enchant id+slot,
      WSG rep ids/tier names, race/class names, and profession skill/recipe fields.
      Include primary and secondary professions and a multi-tier skill fixture; do not
      use generic stat substring matching or `activeSpec` as authority.
- [x] **T3.3** Implement pure `match.js` over the canonical plan view and character
      bundle, following §4 exactly. Accept truth-table tests for item id vs name fallback,
      duplicate names, set companions, hidden slots, missing detail, unresolved identity,
      WSG vs PvP rank, profession skill vs recipe knowledge, and level >19.
- [x] **T3.4** Render evidence chips and live manual/auto/combined progress with
      `fetchedAt`/36-hour freshness and unavailable states. Gear remains `equipped`
      evidence; crafts and quest/dungeon rewards are not falsely completed. Auto state
      never changes selections or XP warnings.
- [x] **T3.5** Reuse the roster's detail memoization/cache-busting and secure path rules.
      Reloading after a Battle.net refresh must invalidate merged detail records and
      recompute matches; missing detail must not become a stale session-long “no match.”
- [x] **T3.6** Add `.pi/scripts/verify_twink.mjs` for the matcher and planner DOM flow,
      using fixture detail files for both factions, low/high levels, missing sidecars,
      malformed hashes, XSS notes, and forbidden network origins. Keep the existing
      roster harnesses unchanged and green.

### Phase 4 — Roster cards, modal, search, and deep links

- [x] **T4.1** Add a read-only plan-index loader and integrate the `🎯 build · manual %`
      tag into `roster.js` through the existing render path. Preserve panel render order.
      A tag deep link must stop card-click propagation so it opens the planner instead of
      also opening the character modal. Missing/invalid plan entries degrade to no tag.
- [x] **T4.2** Add a read-only Twink plan section to the existing character modal with
      build, manual progress, live auto split when detail is available, timestamps, and
      **Open planner** relative link. Do not create a second modal or duplicate edit logic.
- [x] **T4.3** Implement `twink.html` hash routing for `#char=<rosterId>` and planner
      routes, including `hashchange`/back-forward, malformed/unknown ids, and relative
      subpath links. Preserve the planner's existing build-id slugs *(carried from archived TASKS.md T4.2)*.
- [x] **T4.4** Extend the existing search-provider mechanism with plan build names/ids so
      a query such as `frost utility` finds the intended characters. Keep `state.js` as
      the sole query owner and preserve track/guild AND semantics *(carried from archived TASKS.md T4.6)*.
- [x] **T4.5** Show identity mismatch, unresolved identity, level-bracket, stale-data, and
      planner-version warnings on the roster/planner surfaces. Never use the roster's
      demo/default characters as a real plan target.

### Phase 5 — Legacy imports and archive

- [x] **T5.1** *(carried old T4.5)* Implement `wow19hordelock` import with an old→new
      check-id mapping table. Support exported JSON or an explicitly same-origin archive;
      document that direct cross-origin localStorage reading is impossible. This remains
      a Definition-of-Done item from the archived plan.
- [x] **T5.2** Support Gulch JSON export/import in `twink.html`, validating schema version
      and mapping old profile data to a selected roster id. Do not claim that old
      localStorage follows the user to the new origin.
- [x] **T5.3** *(carried)* Add the completion celebration, profile rename UI, task
      filter, and per-plan XP-actions/safe-list rollup on the new store, keeping each
      change small and tested.
- [~] **T5.4** *(optional carried from archived T3.1/T4.1)* Consider min-level task
      grouping, additive/`many` slot support, and independently collapsible sections after
      the canonical projection is stable. These are not prerequisites for the roster integration.
- [x] **T5.5** *(carried from archived T5.9)* Complete the cross-class A/H symmetry review
      and the explicitly sparse Rogue Max Avoidance/Avoidance Utility review before refreshing
      copied planner data. Record genuine source gaps; do not invent missing playstyle/stat text.
- [x] **T5.6** *(optional carried from archived T7.2)* Add the item-name drift grep against raw
      guide text as a stretch tool, with renamed/removed-item reports rather than automatic rewrites.
- [x] **T5.7** Archive this repository: add a README banner identifying the roster as the
      migrated app, freeze `planner/` as the port-source/extractor input, keep raw
      captures and the refresh pipeline, and leave `tracker.html` byte-identical.
- [x] **T5.8** Move the maintained copy of this plan to the roster repo at
      `docs/tasks/twink-planner-tasks.md` with a Status header; leave a pointer here and
      update stale task-doc links while doing so.

### Phase 6 — Polish, docs, and deployment

- [x] **T6.1** Accessibility pass on the new pages: labels, focus order, keyboard wizard
      and tabs, announced auto/evidence states, and hash-route focus behavior
      *(carried old T6.2, scoped to new pages)*.
- [x] **T6.2** Mobile/performance pass at the roster's ~360px support floor: tab overflow,
      gear grid, tag truncation, lazy class loading, and no planner data fetches on the
      roster index.
- [x] **T6.3** Update both READMEs and the extractor runbook with the new pages/data
      files/writers, PAT contents-only plan saves versus Actions refresh permission,
      public-plan privacy, origin-limited legacy imports, refresh/copy/validate steps,
      and deployment-pending behavior. Also add the in-app About panel with data versions,
      guide citations, evolution disclaimer, and correction link *(carried from archived
      T6.3)*. Correct stale task-doc links encountered during the move.
- [x] **T6.4** ✋ Scope-check print/PDF, “today's push” filtering, and PWA-lite
      — **all three explicitly deferred** (see Phase 6 outcomes): print/PDF has no
      verified print stylesheet and the plan-step DOM is interactive; “today's
      push” filtering duplicates the 36h stale warnings already shipped; PWA-lite
      would cache a nightly-refreshed static site behind a service worker with
      no cache-invalidation story. Revisit only on a concrete user request.
      *(carried from archived T6.1/T6.5)*; decide in the roster or explicitly defer them.
- [~] **T6.5** Deploy through the roster's normal PR process and verify after merge to
      `main` (Pages does not deploy PRs). Verify all existing gates plus new twink gates,
      the live `twink.html` bundle, a real plan commit and subsequent Pages deployment,
      roster tag/modal links, and unchanged existing panel behavior. Do not rely only on
      a local server.

---

## 6. Definition of Done (migration v1)

- The existing roster index, party, professions, stats, detail modal, search, guild
  filters, and Battle.net sync behave as before. All pre-existing gates are green — as
  of the Phase 5 revalidation the two baseline doll probes pass wherever
  chrome-headless-shell and Pillow are installed (see §0 item 7), so the former
  environment-only exception is retired; the two behavioral baseline failures are
  resolved rather than waived.
- `twink.html` is actually present in the Pages bundle, with its nested JS/data and
  compiled Tailwind styles. It completes the wizard for all 9 classes using lazy-loaded
  `data/twink/` files, with no console errors or requests to source-citation hosts.
- A plan saves through one fresh-SHA Contents API commit to the single registry, reloads
  identically in a clean browser, handles conflicts without data loss, and is deployed
  by a normal `main` push (not `[skip ci]`).
- Roster cards and the modal show the build tag and relative deep link. Manual progress
  is stored; auto/combined progress is derived and provenance-labelled.
- Auto-satisfaction follows §4: equipped items, explicitly mapped enchants, reputation
  and PvP rank, and profession skill/recipe evidence are distinguished correctly. No
  quest, craft, dungeon, consumable, or preparation row is auto-completed without
  adequate evidence; no XP warning is bypassed.
- Missing roster/detail data degrades without breaking either page, and the roster's
  demo/default characters are never mistaken for real plan targets.
- Gulch JSON import works; legacy tracker import works through the documented portable
  mechanism. The archived source repo is frozen as planned, and `tracker.html` remains
  byte-identical (`3985545689dd5d44c83b1e832788fabeeef1b33166d1f6d7104ce3fc25f6bb53`).

---

## 7. Risks & mitigations

- **Deploy allow-list / Tailwind drift** — coordinate `pages.yml`,
  `tailwind.config.js`, committed CSS, and artifact-gate assertions in one change;
  test the assembled `_site` bundle, not just source files.
- **PAT client coupling** — extract a page-neutral client and retain roster adapters;
  run the existing write/search/detail harnesses after refactoring.
- **False auto-completion** — equipment ≠ owned, recipe ≠ crafted, generic enchant
  labels ≠ identified enchants, reputation ≠ PvP rank. Keep evidence labels and manual
  completion separate; use fixtures for every mapping rule.
- **Incomplete item identities** — itemId-first with reviewed mapping and unresolved
  coverage reporting; never guess ids for missing FTW pages.
- **Stale or conflicting character data** — use manifest/detail provenance, the existing
  36-hour freshness rule, identity conflict warnings, and cache invalidation after sync.
- **Plan registry conflicts/size** — one file, fresh SHA + baseline drift, no truncation;
  stop and design a versioned migration if the budget is exceeded.
- **Public notes and credentials** — plans/notes are public repository data; prohibit
  secrets and sensitive notes, and retain the existing PAT trust-boundary documentation.
- **Origin-limited legacy data** — require exports or a deliberate same-origin archive;
  never promise automatic localStorage migration.
- **Baseline failures and missing CI** — triage T0.6 before deployment and add a
  secret-free gate workflow; do not let the credentialed sync become a PR test runner.
- **Planner data refresh/version drift** — retain planner-data versions, preserve unknown
  checks for review, and validate copied data in both repositories.

**Phase 2 outcomes — recorded 2026-12-25 (in the roster worktree, commit `d03cfb9`).** T2.1 `data/twink-plans.json` schema v1 (`{schemaVersion, plans}`), 256 KiB ceiling, safe-id / enum / manual-only-check / `manualProgress` validation in `js/twink/plans-repo.js` + `tools/validate_twink_plans.mjs`; unknown check keys are preserved across planner versions, orphan/stale plans are flagged by `analyzeRegistry`, never deleted. T2.2 `updateContentsFile` (allow-listed to the registry): fresh GET/SHA before PUT, semantic baseline drift refusal, 409 → pull-first, UTF-8-safe base64, `[skip ci]` and non-`main` branch refusals, committed-vs-deployed status. T2.3 `twink.html` sync panel: character binding via `js/twink/roster-data.js` (authoritative `characters.json` + manifest, no demo fallback), explicit Save to roster / Pull latest / Delete (tombstone), shared `wow_gh_config` PAT form; `js/twink-plans.js` is the read-only index loader (no localStorage writes, no GitHub API). T2.4 `verify_sync_artifacts.py` gained the registry artifact check + nightly-stages-no-`twink*` proof; `verify.yml` runs the new validator. T2.5 orphans/stale flagged on Pull. Gates: `verify_twink.mjs` 129, `verify_sync_artifacts` 11570, `validate_twink_data` + `validate_twink_plans` green.

---

## Phase 2 remediation — validation pass and small fixes, 2026-12-25

An independent validation of Phases 0–2 reproduced every recorded gate number
(11,570 / 307 / 211 / 270 / 616 / 129), byte-verified `data/twink/` against
this repository's pipeline output, confirmed `index.html`/`css/app.css`/
`sync-bnet.yml` untouched and `tracker.html` byte-frozen. Five small
discrepancies were found; the first two are fixed in the roster worktree, the
rest are recorded here as contract corrections:

1. **Storage-key scan is now recursive (T1.7 gap, fixed).**
   `verify_sync_artifacts.py` scanned only `(ROOT/"js").glob("*.js")`, so
   `js/twink/` localStorage writes were uncovered despite T0.2/T1.7 requiring
   recursion. Now `rglob("*.js")`; green as-is (nested keys are `wow_twink_plans`
   / `wow_gh_config`, both compliant).
2. **Real secret scan for the registry (T2.4 gap, fixed).** The M12 safeguard
   was previously only "no URLs" plus a harness assertion that the PAT never
   reaches a commit. `js/twink/plans-repo.js` now exports `findSecretLabel()`
   (narrow named-token shapes: GitHub `ghp_/gho_/ghu_/ghs_/ghr_`,
   `github_pat_`, AWS `AKIA…`, Slack `xox…`, `sk-…`, Google `AIza…`, private
   key blocks) and `normalizeRecord` refuses credential-shaped `title`/`notes`.
   Because `validateRegistry` gates serialization, saves are refused **before
   any PUT** and both validators (`tools/validate_twink_plans.mjs`, the
   `verify_sync_artifacts.py` registry check with a mirrored regex) inherit the
   rule. Five new `verify_twink.mjs` fixtures cover rejection, the
   refused-before-PUT path, and near-miss prose false positives.
3. **`items.json` contract correction (doc drift).** The T0.3 pinned runtime
   bundle listed `data/twink/items.json`; it is not shipped and does not need
   to be — the Gulch `app.js` never fetches it (verified). The corrected
   runtime bundle is `data/twink/{core,consumables,match-maps}.json` +
   `data/twink/classes/*.json` + `data/twink-plans.json`; `items.json` stays
   archive-only here.
4. **M9 styling deviation recorded.** The roster ships `css/twink.css` with the
   planner's original bare selectors (`body`, `.card`, `.panel`, …) rather than
   `twink-` prefixed classes. Scoping is by page-only loading (loaded solely by
   `twink.html`; `css/app.css` byte-unchanged), which preserves M9's safety
   property; the prefix convention is waived rather than silently dropped.
   Renaming classes is deferred as cosmetic.
5. **T1.5 boot-test wording corrected.** `verify_twink.mjs` does not boot
   `js/twink/main.js` in a DOM; it imports the DOM-free modules and pins the
   page contract by source scan (fetch paths, `pages.yml` copies, stylesheet/
   module references). "Boot with no index-only elements present" is honored in
   substance (nothing index-only is imported) but there is no headless boot
   harness; treat that phrasing as module-boundary verification.

Post-remediation gates: `verify_twink.mjs` **134**, `verify_sync_artifacts`
**11,571**, stats 211, writes 270, search/detail 616, Python 307 OK,
`validate_twink_data` + `validate_twink_plans` green. Ready for Phase 3.

## Phase 3 outcomes — evidence-backed auto-satisfaction, 2026-12-25

1. **Item identity (T3.1).** `tools/extract/generate-item-identity.mjs` in the
   source repo derives `tools/extract/item-identity.json` from
   `item-sources.json`: numeric ids only from own-page vendor (Auction House)
   `/items/<digits>` way links — verified that quest URLs are `/quests/<slug>`
   and NPC URLs `/npcs/<slug>`, so no numeric shape is ambiguous.
   Coverage: **28/242 gear names (12%)**; the other 214 stay unresolved with
   reasons. `Empty` excluded; warlock hand-authored data untouched. All 4 mapped
   names overlapping real Battle.net gear agree on `itemId`. Source
   `validate-data.mjs` + roster `validate_twink_data.mjs` both validate the map.
   The roster copy is byte-identical to the generated artifact.
2. **Mapping data (T3.2).** `data/twink/match-maps.json` is now v2: `slotAliases`
   (every planner gear slot except `Relic`, which detail files never carry),
   `enchants` (45 slugs → exact `Enchanted: …` display strings per slot;
   generic slugs such as `agility` deliberately unmapped — no substring/stat
   matching), `repTiers` (8-rung ladder), `wsgRepIds`, `professions`
   (aliases, `highest-maxSkillPoints-tier` skill rule), `pvpRank`, and
   `battleNetNames` on every race/class. Current skill takes the
   highest-`maxSkillPoints` tier, never max() across tiers.
3. **Matcher (T3.3).** Pure `js/twink/match.js`: itemId → unambiguous
   name+slot fallback, `setWith` companions, exact-string enchants, WSG tier
   vs PvP `pvpRank` only (honor kills never count), craft skill/recipe as
   informational chips, quest equipped chips, level >19 as warning.
   Missing detail or unresolved/mismatched identity disables auto-matching
   while keeping equipped chips. Auto state never writes `checks`.
4. **UI (T3.4).** `twink.html` shows evidence chips on gear rows and
   enchant/rep/craft/quest rows, manual/auto/combined progress plus gear
   equipped counts, and a provenance line (character, level, `fetchedAt`,
   36-hour freshness, Refresh evidence). `#char=<id>` deep-links a binding
   (full hash routing remains T4.3).
5. **Detail loading (T3.5).** `js/twink/character-data.js` reuses the roster's
   secure path rule, per-id memoization and cache-busting refresh — it does
   not import `js/data.js`, whose top-level `localStorage` access would couple
   the planner to index seed state. Binding changes drop the cached bundle.
6. **Verification (T3.6).** `verify_twink.mjs` Section 10 adds 57 assertions
   (fixture bundles for both factions, low/high levels, missing sidecars,
   malformed hashes, XSS-escaped notes, planner fetch-origin scan).
   Post-Phase-3 gates: `verify_twink.mjs` **191**, `verify_sync_artifacts`
   **11,571**, source `npm test` **52**, source `validate-data` OK,
   `validate_twink_data` + `validate_twink_plans` green. Ready for Phase 4.

## Phase 3 post-review validation and remediation, 2026-12-25

An independent review re-ran every cited gate (all counts reproduced exactly)
and audited each outcome claim against the code. Three findings were fixed:

1. **T3.5 deviation fixed — failed detail loads are no longer memoized.**
   `js/twink/character-data.js` had been caching `detailLoaded:false` results
   for the session, and the planner rendered no retry control in the
   `unavailable` evidence state — so a character synced after the planner
   loaded was a session-long "no match," violating T3.5 and diverging from
   the roster's `js/data.js` discipline (which never remembers a miss). Now
   a miss evicts its own cache entry (arrival is the retention test, mirroring
   `record !== base` in `loadCharacterDetail`), and the unavailable state
   renders a *Retry evidence* button. New tests: a late-arriving detail is
   picked up without cache-bust; both evidence states offer retry.
2. **T3.3 hidden-slot truth-table row added.** Two assertions drive the real
   hunter build `mocha-balanced-int-stam` (its staff selection hides Off Hand
   via `effects.hideSlots`) and assert the matcher never sees or scores the
   hidden row even when the fixture equips a match there. (§4's faction rule
   is likewise enforced upstream in plan-view/choices and covered by the
   both-faction end-to-end views.)
3. **Freshness mirror pinned.** `SIDECAR_FRESH_HOURS` in `js/twink/match.js`
   is now asserted equal to the roster `js/data.js` constant, so a future
   change to the 36-hour rule cannot silently desync the planner.

Wording precision (same treatment as the Phase-2 T1.5 note): T3.4/T3.6's
"live DOM flow" is verified at module-boundary strength — wiring, fetch
origins, and retry affordances are pinned by source scan of `main.js`, not a
headless DOM boot. No headless harness exists and none is planned.

Post-remediation gates: `verify_twink.mjs` **196** (Section 10: **62**),
writes **270**, stats **211**, search/detail **616**, `verify_sync_artifacts`
OK, `validate_twink_data` + `validate_twink_plans` green; source-repo
`npm test` **52** and `validate-data` OK, item-identity artifact still
byte-identical across repos. Ready for Phase 4.

## Phase 4 outcomes — roster cards, modal, search, deep links, 2026-12-25

Implemented in the roster worktree (commit below). T4.1 `js/twink-plans.js`
grew the pure roster-facing helpers (`twinkPlanHref`, `twinkBuildLabel`,
`twinkPlanTagHtml`, `twinkPlanWarnings`, `twinkPlanSearchTerms*`) over the
Phase-2 read-only loader; `main.js` loads the registry after the roster and
repaints, so `renderRoster()` shows the `🎯 <build> · manual <n>%` tag only
when a non-deleted plan exists (missing/invalid/failed load = no tag). The
tag is an anchor whose click `roster.js` stops, like the micro-action
buttons, so it opens the planner without also opening the modal. The build
name is the record's saved `title` — `saveToRoster` now stores the build
name there — with the build-id slug as fallback, so the index fetches no
planner data at all. T4.2 the modal gained a read-only Twink plan section
inside `detailHtml()` (no second modal): build, manual progress,
timestamps, planner-data version, an **Open planner** relative link, and a
live auto/combined/gear split computed by the Phase-3 matcher from the
already-loaded merged detail record through the new lazy `js/twink/plan-data.js`
(shared files once, one class file per class; successes memoised, misses
never). Evidence is derived only — it never writes checks — and a
`renderDetail` re-arm covers a registry that lands after the modal opens.
T4.3 `parseTwinkHash`/`twinkHashFor` (in `roster-data.js`) define
`#char=<id>`, `#build=<classId>/<buildId>`, `&race=`/`&faction=`/`&tab=`
from scratch (the planner had no hash routes); `applyHashRoute` runs on
boot and `hashchange` (pushState, subpath-safe), malformed parameters warn
without discarding good ones, unknown character ids bind nothing, and
build routes keep the class files' build-id slugs. T4.4 `roster.js`
registers a search provider feeding build name/id, class, race, and
faction into `state.js`'s sole query owner — track AND guild AND query
semantics unchanged. T4.5 warnings (level >19 reference plan, stale
>36h, roster/Battle.net identity mismatch, unresolved identity, plan-vs-
Battle.net race mismatch, planner-version drift) render on the card tag,
in the modal section, and in the planner's binding/remote-plan flow;
planner binding reads the authoritative index only, never
`DEFAULT_CHARACTERS`. `css/tailwind.css` was regenerated (+97 bytes, one
new class). `verify_stats.mjs` now flattens the planner modules the index
imports (dependency order; the intentionally mirrored
`SIDECAR_FRESH_HOURS` const is deduped) so its behavioural harness covers
the new render paths. Gates: `verify_twink.mjs` **240** (Section 11: 44),
stats **211**, writes **270**, search/detail **616**,
`verify_sync_artifacts` **11,571**, Python unit tests **307 OK**,
`validate_twink_data` + `validate_twink_plans` green. Ready for Phase 5.

## Phase 4 post-validation remediation — deep-link freeze, 2026-12-25

An independent validation re-ran every gate (all reproduced exactly: 240 /
211 / 270 / 616 / 11,571 / 307 / 52, item-identity byte-identical,
`tracker.html` frozen) and then exercised the real page in headless
Chromium against a local server — which the module-boundary harnesses could
not catch. Two live defects were found and fixed in the roster worktree:

1. **Deep-linking a bound character froze the page (infinite microtask
   loop).** Manifest rows are *keyed* by roster id and carry no `id` field.
   `refreshEvidence` passed the raw row to `buildCharacterBundle`, which
   derives `bundle.rosterId` from `manifestRow.id` → `null`; `renderPlan`
   re-triggers the load whenever `bundle.rosterId !== draft.ownerRosterId`,
   and the memoised detail promise resolved instantly as a microtask — so
   `renderPlan ↔ refreshEvidence` looped forever: 100% CPU, zero network,
   unresponsive page. (The pre-existing early-return on a mid-flight
   binding change also left `evidencePending` stuck `true`, wedging the
   loader on the old "loading synced detail…" line.) Fix: stamp
   `{ ...row, id: rosterId }` before building the bundle; clear
   `evidencePending` and re-render on the mid-flight return. `detail.js`
   stamps the merged sidecar row too, so the modal's `bundle.rosterId` is
   correct.
2. **Boot order hid deep-linked plans.** `init()` ran `showStep('faction')`
   after `applyHashRoute()`, so a `#build=…` route rendered the plan and
   immediately hid it behind step 1. Fix: set the default step before
   applying the route.

Regression coverage: `verify_twink.mjs` Section 12 (7 assertions — the
unstamped-row hazard, the stamp in `refreshEvidence` and `detail.js`, the
pending-flag reset, and boot ordering, at the established source-scan +
module-boundary strength). Post-fix headless run: the freeze repro stays
responsive through boot, rapid rebinds, and evidence refresh; the
character/level/`fetchedAt` provenance line renders. Post-remediation
gates: `verify_twink.mjs` **247**, stats **211**, writes **270**,
search/detail **616**, `verify_sync_artifacts` OK, Python **307 OK**,
both validators green. Ready for Phase 5.

## Phase 5 outcomes — legacy imports and archive, 2026-12-25

1. **Legacy imports (T5.1, T5.2).** New pure `js/twink/legacy.js`:
   `importWow19Hordelock` maps the tracker state through an explicit
   old→new table (positional + choice-derived enchants, item-name
   selection resolution, `ring1`→`ring2` slot correction; `pr2` dropped by
   design; `k7`/`k8`/`k10`/`a_staff` reported unmapped with reasons — the
   last two have no equivalent in the copied data). Race is required from
   the caller (the tracker never recorded one) and the build is fixed to
   `affliction-utility` (the tracker's build section is the FTW Utility
   spread). `importGulchProfile`/`importPlanJson`/`exportPlanJson` handle
   Gulch exports and this app's wrapper/bare exports, bind a selected
   roster id, reject newer schema versions, and preserve unknown check
   keys. `twink.html` gained a Legacy imports panel documenting that old
   `localStorage` is cross-origin unreachable. `verify_twink.mjs` Section
   13 pins the mapping against the real warlock build data.
2. **Small UI (T5.3).** `js/twink/progress.js`: `planComplete` (celebration
   banner on 100% manual completion), saved-plan rename (✎, autosaved
   `title`), `filterTasks` (plan-step text/kind/risk filter), and
   `xpRollup` rendered as a new **XP actions** tab (unchecked actions
   first, zero-XP safe list). T5.4 partial: quests are grouped by min
   level (`groupByMinLevel`). Additive/`many` slots were reviewed — the
   schema declares `mode: one|many|independent` but no copied build uses
   `many`/`independent`, so there is nothing to support yet; sections are
   already tabbed, so independently-collapsible sections add no value.
   Both deferred, not prerequisites.
3. **A/H symmetry + Rogue review (T5.5).** `tools/audit-ah-symmetry.mjs`
   (source repo, report-only) over all 74 builds: 6 single-faction
   off-hand slots (Druid/Hunter/Shaman utility builds — legitimate
   class/race weapon availability, recorded, no data change); the only
   `sparse` builds are Rogue `max-avoidance` and `avoidance-utility`
   (playstyle placeholder text, empty `focusOn` — genuine FTW source
   gaps; no text invented, no data refreshed). 44 builds have an empty
   `focusOn` (Mocha/FTW omissions, not regressions). Four groups of builds
   DO share an identical quest+task id set (Priest discipline/holy
   `max-hps`; Rogue daggers/swords `max-dps`; Shaman
   `elemental-utility`/`mocha-elemental`; and a five-way Warlock group:
   `affliction-max-dps`, `affliction-utility`, `destruction-max-dps`,
   `destruction-utility`, `mocha-affliction`) — the same FTW quest route
   reused across near-twin builds. Shared-source dedupe therefore remains
   a possible future extraction convenience, not a non-issue; it stays
   deferred (report-only, no data change). (Corrected in revalidation —
   the first draft of this outcome claimed no identical id sets exist;
   the audit tool's own output contradicts that.)
4. **Item drift (T5.6).** `tools/extract/check-item-drift.mjs` greps all
   242 distinct gear item names against `tools/extract/raw/**/*.txt`:
   only `Greater Insignia of Alliance`/`of Horde` are absent — both are
   sourced from FTW item pages, not guide prose, so this is not drift.
5. **Archive (T5.7).** Root and `planner/` READMEs carry archive banners;
   `planner/` and `tracker.html` untouched (`sha256`
   `3985545689dd5d44c83b1e832788fabeeef1b33166d1f6d7104ce3fc25f6bb53`
   verified). Gates: `verify_twink.mjs` **285**, stats 211, writes 270,
   search/detail 616, `verify_sync_artifacts` OK, Python 307 OK, both
   validators green. Phase 6 next.

## Phase 5 independent revalidation — 2026-12-25

A second validation pass re-ran everything and then exercised the live pages
in headless Chromium over raw CDP against a local server (no Playwright in
the environment; the driver speaks the DevTools protocol directly and uses
`DOM.setFileInputFiles` for the import panels):

1. **Gates reproduced exactly**: `verify_twink` 285, stats 211, writes 270,
   search/detail **616 including both doll probes** (the baseline's
   chrome-headless-shell blocker is an install-environment issue, fixed
   locally; the DoD exception is retired above), `verify_sync_artifacts`
   11,571, Python **307 OK**, both validators green. The unit suite runs
   under `python3 -m unittest discover` (no `pytest` in this environment or
   in CI — both workflows already invoke unittest).
2. **Live checks: 31/31.** Wizard faction→race→class→build→plan; the XP
   actions tab; task filter (24→7 rows on `kill`); min-level quest grouping
   headers (`Min ≤ 10` / `Min 15` / `Min 18+`); the completion celebration
   at 73/73; ✎ rename persisted to `wow_twink_plans`; tracker import
   (mapped/unmapped/dropped reporting, `ring1→ring2` pick resolution,
   `race-required` refusal); Gulch import (identity, unknown check keys
   preserved, unknown slot dropped); `schemaVersion 99` refused; deep link
   `#build=…&race=…` renders the plan after boot and stays responsive
   (Phase 4 freeze fix holds); both pages console-clean; the roster index
   fetches no `data/twink/*` files — only the small `data/twink-plans.json`
   registry (T6.2 precondition already holds).
3. **Archive verified**: `tracker.html` sha256 matches
   `3985545689dd5d44c83b1e832788fabeeef1b33166d1f6d7104ce3fc25f6bb53`;
   root/`planner/` banners and the `MIGRATION-TASKS.md` pointer are in
   place; `planner/data/classes` is byte-identical to the roster's
   `data/twink/classes`.
4. **Still only harness-pinned (→ T6.5)**: the export *download* (blob
   click) and the PAT Contents-API save/pull/delete round-trip cannot run
   secret-free or headless; they stay covered by the module-boundary tests
   until T6.5's real plan commit against GitHub.
5. **One outcome corrected**: the T5.5 dedupe sentence in item 3 above was
   wrong against the tool's own output (four shared quest+task id groups
   exist); amended where it stands.

## Phase 6 outcomes — polish, docs, deployment, 2026-12-25

1. **Accessibility (T6.1).** `twink.html`: skip link, `main` landmark,
   description meta, `aria-current` on wizard steps, `aria-pressed` on cards,
   focus moves to the new step's heading on wizard/crumb/step navigation and
   hash routes. Plan sections are a real tablist/tab/tabpanel with roving
   tabindex, Arrow/Home/End activation, and focus restored after the
   re-render; progress is a `progressbar`; evidence/warning lines are
   `aria-live="polite"`; `:focus-visible` ring and `prefers-reduced-motion`
   in `css/twink.css`. The roster tag/modal surfaces were already escaped
   and labelled; no index changes were needed.
2. **Mobile/performance (T6.2).** `css/twink.css` `@media (max-width: 640px)`:
   single-column gear rows, smaller card minimum, horizontally scrollable
   (not clipped) step/tab rows, full-width sync inputs. The roster card tag
   truncates at 220px via inline style (no Tailwind regeneration). Class
   files are now **lazy**: boot fetches only core/consumables/match-maps/
   item-identity; a class file loads when its class step (race-eligible
   classes only, deduped in-flight) or a deep link/legacy import needs it,
   with an explicit "Loading class data…" state. The roster index still
   fetches only `data/twink-plans.json`.
3. **Docs (T6.3).** Roster README: two-page intro, twink planner section
   (binding/evidence, persistence, public-note privacy, legacy imports,
   refresh), PAT section (plan saves are Contents-only, `main`-only, no
   Actions permission), verification list incl. twink gates, and stale
   links fixed (`docs/tasks/armory-tasks.md`, `tasks/refactor-design.md`).
   Source repo: `tools/extract/README.md` gained the roster copy/validate
   runbook (runtime JSON only, `match-maps.json` is roster-authored,
   `warlock.json` byte-compare, `items.json` never copied) and the README
   banner points at it. In-app About panel renders data versions and
   citations from `core.sources`, plus the evolution disclaimer and a
   correction link.
4. **Scope-check (T6.4).** Print/PDF, “today's push” filtering, and
   PWA-lite all **deferred explicitly** (see the T6.4 entry): no verified
   print stylesheet for the interactive plan DOM; freshness filtering
   duplicates the shipped 36h stale warnings; a service worker would
   cache nightly-refreshed data with no invalidation story.
5. **Deploy (T6.5, partial).** The local Phase 0–5 history was rebased onto
   `origin/main` (which had gained a real planner plan commit,
   `7755882`, plus sync commits); the only conflict was the registry,
   resolved by keeping the live plan. Phase 6 gates reproduced after the
   rebase and the live harness passes 37/37. The real PAT plan-commit
   round-trip is already proven on `main` by `7755882` (a planner save
   deployed via a normal push). Remaining: owner opens/merges the PR from
   the pushed Phase 6 branch and spot-checks the live `twink.html`
   bundle — no `gh`/token is available in this environment to create the
   PR programmatically, and pushing straight to `main` would bypass the
   PR process T6.5 requires.

Post-Phase-6 gates: `verify_twink.mjs` **301**, stats **211**, writes
**270**, search/detail **616**, `verify_sync_artifacts` **11,842**,
Python **307 OK**, both twink validators green, live
`.pi/scripts/verify_twink_live.mjs` **37/37** (fresh Chrome profile).
The live harness is now committed and was updated for lazy boot (no
class fetches before the class step, race-eligible-only loads) plus
tablist/progressbar/ArrowRight checks.

## Phase 6 validation and post-Phase-6 tweaks — 2026-12-26

### Validation of the Phase 6 claims (all reproduced)

- **Gates.** Every Phase 6 outcome number reproduced exactly at HEAD
  (`807f6ca`, branch `phase-6-polish`): `verify_twink.mjs` 301, stats 211,
  writes 270, search/detail 616, `verify_sync_artifacts` 11,842, Python 307
  OK, both twink validators green, live harness 37/37 on a fresh Chrome
  profile.
- **T6.1 (a11y)** spot-checked in the code: skip link + `<main>` landmark and
  description meta in `twink.html`; real tablist/tab/tabpanel with roving
  tabindex and Arrow/Home/End activation, `aria-current`/`aria-pressed`,
  heading focus on step navigation, `role="progressbar"`, `aria-live` status
  lines in `js/twink/main.js`; `:focus-visible` + `prefers-reduced-motion` in
  `css/twink.css`.
- **T6.2 (mobile/lazy)** spot-checked: `@media (max-width: 640px)` block in
  `css/twink.css`; boot fetches only `core`/`consumables`/`match-maps`/
  `item-identity`, class files load via the deduped `ensureClass` (race-
  eligible classes or explicit deep-link/import need), "Loading class data…"
  state present; the roster index still fetches only `data/twink-plans.json`
  (live-verified).
- **T6.3 (docs/About)** spot-checked: README planner/PAT sections, extractor
  runbook pointer, and the About panel rendering versions/citations from
  `core.sources` with the evolution disclaimer and correction link.
- **T6.4 (scope-check)** matches the recorded deferrals (print/PDF, "today's
  push", PWA-lite) — no code for them exists, as decided.
- **T6.5 remains open**: `main` is ahead of `origin/main` and
  `origin/phase-6-polish` is pushed; the owner PR/merge and live spot-check
  are still pending. Nothing in the tweaks below changes that.

### Tweak 1 — planner entry button on the roster page

`index.html` header (top-right cluster) gained a plain relative
`<a href="twink.html">⚔ Twink Planner</a>` — no JS, subpath-safe, and styled
only with classes already present in the compiled `css/tailwind.css` (no
Tailwind regeneration needed for local preview). The index still fetches no
planner files because of it (live gate asserts the registry-only fetch set).

### Tweak 2 — character-bound step autofill

`js/twink/main.js` gained `prefillFromCharacter(rosterId)`, called from both
binding paths: the sync-panel `#characterSelect` change and a bare `#char=`
hash route (a `#build=` route carries its own identity and skips it). Binding
a character resolves its identity through the same `match-maps` tables the
evidence matcher uses (`resolveIdentity`), validates race/class eligibility
and faction, then fills faction/race/class and jumps to the first step that
still needs a decision (`build`, or `plan` when the draft already has a
build). Semantics mirror the manual wizard: a genuinely changed identity
drops selections/checks and a changed class drops the build; re-entering an
already-matching binding (hashchange replay, re-selecting the same
character) never re-navigates or wipes progress; an unresolved/conflicting
identity or an unmapped race/class leaves the wizard untouched and the
existing T4.5 binding warnings still show. The class file is awaited before
navigating so the build step renders cards, not the loading state.

Post-tweak gates: `verify_twink.mjs` **312** (+11: entry link, autofill
wiring/refusals), stats **211**, writes **270**, search/detail **616**,
`verify_sync_artifacts` **11,842**, Python **307 OK**, both validators green,
live `.pi/scripts/verify_twink_live.mjs` **48/48** (+11: select-bound
auto-advance to the Priest build step for a real Lv-19 roster character,
crumbs/aria-current/status message, `#char=` deep-link autofill, header link
on the index, both new page contexts console-clean).

### PR CI fix — doll probe on hosted runners (PR #1, `2c31552`)

The first CI run of the new secret-free gate (PR run 51846548677) failed only
in `verify_search_detail`'s doll alignment probe: `chrome-headless-shell`
died with **SIGTRAP** on GitHub-hosted runners (no user namespaces, 64 MB
`/dev/shm`) — 614 passed, 2 failed, both failures the probe's own
"fails rather than skipping green" lines; every behavioural check passed.
Fix: `probe_doll_art.py` now passes `--no-sandbox --disable-dev-shm-usage`
(the same flags the live harness already uses); rendering is unaffected —
the gate re-ran **616** green locally and CI went green on `2c31552`.
The Node 20 deprecation annotations on the workflow are warnings about the
pinned actions' runtime, not failures.
