#!/usr/bin/env python3
"""Deterministic checks for the sync artifacts (schema v3 sidecar, data/ layout).

The character sidecar is TWO committed surfaces since schema v3: ``data/character-data.json`` is a
MANIFEST (one row per roster id: the nine list-view fields plus a ``detail`` pointer) and
``data/character-data/<id>.json`` is one character's DETAIL document. Everything that used to read
one document reads both here — coverage, the pointer-equality rule, the orphan rule, the per-character
content checks, the foreign-URL scan, the secret scan and four per-file budgets instead of one
ceiling over a file that grew with the guild. See ``docs/tasks/refactor-design.md`` §3 and
``bnet.artifacts``' split (``manifest_row`` / ``detail_document``), whose key constants
``MANIFEST_KEYS`` / ``DETAIL_KEYS`` mirror.

Exit 0 = every clause holds; exit 1 = each failing clause was printed. The
load-bearing assertions: the map covers exactly the CURRENT roster ids, ok rows
carry real Battle.net identity, ambiguous rows carry candidates and no slug, the
sidecar contains only whitelisted normalized keys (no raw Blizzard blobs), no
credential material appears in any committed surface (including the roster and
the unit-test fixtures), NO root-level copy of characters.json /
battle-net-map.json / character-data.json exists in the worktree (a root copy is
a UI/legacy fork of the roster, not this pipeline's data), the sync workflow has no
PR/push trigger and an exact permissions block (and the only other permitted workflow,
pages.yml, is checked separately: secret-free, minimally permitted, Tailwind-built,
deployed through the official Pages actions), the pipeline runs the offline
unit tests then the modular ``python3 -m bnet sync`` entrypoint under a job
``timeout-minutes`` and commits under ``data/``, and the sync package reuses
Last-Modified conditional GETs (amendment 3: If-Modified-Since yes, the
If-None-Match flavour of task 2.4 is dead — no response ever carried an ETag).

Phase 5b added the two static icon maps (``data/class-icons.json`` and
``data/profession-icons.json``): the talent-tree envelope, keyed by Blizzard's own class /
profession name, every value ``{id: int, iconUrl}`` on the render host, duplicate JSON keys and
a byte ceiling checked, and both files joined to the foreign-URL and secret scans. The maps are
name-keyed because the UI joins them by word, so the KEY rules are gated as strictly as the URLs.

Phase 2 moved the artifacts to ``data/`` and the implementation from the two
root scripts into the ``tools/bnet/`` package, so the source-level security
checks below read that package. The invariant text was carried over unchanged;
only the file each check reads changed (and the mass-flip floor moved from an
ordering check to a single-writer check inside ``bnet.artifacts``).
"""
import json
import re
import subprocess
import sys
from pathlib import Path
from urllib.parse import urlparse

ROOT = Path(__file__).resolve().parents[2]
PKG = ROOT / "tools" / "bnet"
ROSTER = ROOT / "data" / "characters.json"
MAP = ROOT / "data" / "battle-net-map.json"
DATA = ROOT / "data" / "character-data.json"
# Schema v3: the manifest's sibling directory. One ``<id>.json`` per ok row, each named by exactly
# one manifest row. It is a DIRECTORY here, not a file, so every scan below (foreign URL, secret,
# budget, orphan) has to walk it rather than read one path.
# Named literally like the four paths above (a gate that resolved every path through the package
# could not report a package that failed to import), and pinned to ``bnet.config.DETAIL_DIR_NAME``
# by an explicit check in main() — the manifest's `detail` strings, this directory and js/data.js's
# reader are ONE rule, and a rename that reaches two of the three is exactly what that check is for.
DETAIL_DIR = DATA.parent / DATA.stem          # data/character-data/
DETAIL_DIR_NAME = DETAIL_DIR.name
TREES = ROOT / "data" / "talent-trees.json"
# Phase 5b (P5.B, notes §11): the two site-wide static icon maps.
CLASS_ICONS = ROOT / "data" / "class-icons.json"
PROFESSION_ICONS = ROOT / "data" / "profession-icons.json"
# The one hand-maintained setting the site and the nightly BOTH read (owner request 2026-11-10):
# which guild this roster keeps. Gated here because it is committed, published, and — unlike every
# other data/ file — it is never written by the sync.
GUILD_CONFIG = ROOT / "data" / "guild-config.json"
WORKFLOW = ROOT / ".github" / "workflows" / "sync-bnet.yml"
PAGES_WORKFLOW = ROOT / ".github" / "workflows" / "pages.yml"
ENV = ROOT / ".env"

SYNC_MODULES = ("__init__.py", "__main__.py", "config.py", "http.py", "roster.py",
                "autoadd.py",
                "resolve.py", "fetch.py", "artifacts.py", "sync.py")
PKG_MODULES = SYNC_MODULES + ("probe.py",)

STATUS_VOCAB = {"ok", "ambiguous", "not_found", "needs_review", "fetch_error"}
MAP_KEYS = {"rosterName", "status", "slug", "href", "bnetName", "surname",
            "matchedForm", "mappedVia", "note", "candidates"}
CANDIDATE_KEYS = {"slug", "name", "surname", "matchedForm", "href"}
MAPPED_VIA = {"direct", "guild_roster", "confirmed"}
ROSTER_FIELDS = {"id", "player", "name", "track", "role", "roleSec", "race", "class", "prof1", "prof2"}
# The validation block has two legitimate shapes (design §2, Phase 3d): the review verdict
# ``{state: validated, confirmedSlug, reviewedBy, reviewedAt}`` and the reviewer's *open report*
# ``{note, reportedBy, reportedAt}`` written by the detail modal's "report mismatch" action. The
# report carries no ``state`` key — that is what keeps the row a draft — and ``state`` stays the
# only stored lifecycle value (checked below, unchanged).
VALIDATION_KEYS = {"state", "confirmedSlug", "reviewedBy", "reviewedAt",
                   "note", "reportedBy", "reportedAt"}
# Same ceiling as ``bnet.roster.REPORT_NOTE_MAX`` and ``js/detail.js REVIEW_NOTE_MAX``: the form
# caps it, the sync caps it, and a longer note is a hand-edit rather than something the UI wrote.
REPORT_NOTE_MAX = 240
# Phase C (roster-ui-tasks.md): ``guild`` is the one OPTIONAL additive roster field — the
# guild name an auto-added row carries so the guild filter can place a character that has
# no sidecar row yet. Absent means "this row says nothing about guild"; a value must be a
# string (checked per row below), and no other key is legal.
ROSTER_KEYS = ROSTER_FIELDS | {"validation", "guild"}
# The stored lifecycle vocabulary of ``validation.state``. Only two values are ever
# written, and everything else the UI shows is derived from the map status (js/state.js
# deriveLifecycleState):
#
#   * absent/None — a draft: hand-added, or written before this block existed;
#   * ``validated`` — a human signed the identity off; sync never re-resolves the row;
#   * ``pending`` — written ONLY by the nightly auto-add (Phase C) for a Battle.net-visible
#     guild member nobody has reviewed yet. It is inert in the UI (which recognises just
#     ``validated``) and keeps the row resolvable, i.e. NOT trusted.
# Anything outside this tuple is a hand-mutation or a sync bug and fails the gate; the
# vocabulary is a module function so tools/tests/test_sidecar_phase_c.py can prove a bogus
# state still fails it rather than trusting the wording below.
ROSTER_STORED_STATES = (None, "validated", "pending")


def validation_state_ok(state):
    """True when ``validation.state`` may appear in a committed roster row."""
    return state in ROSTER_STORED_STATES


def head_roster_text(path):
    """The committed bytes of ``path`` at git HEAD, or None when git cannot answer.

    None is the skip path of the additive-only guard below, and it must never read as a
    pass: a shallow checkout, a missing git binary or a repo with no commit at all all land
    here, and the guard's whole job is to be loud about the one thing the nightly is
    allowed to do to the roster."""
    try:
        proc = subprocess.run(["git", "-C", str(ROOT), "show", f"HEAD:{path.relative_to(ROOT)}"],
                              capture_output=True, text=True, timeout=20)
    except (OSError, ValueError, subprocess.SubprocessError):
        return None
    if proc.returncode != 0 or not proc.stdout.strip():
        return None
    return proc.stdout
# Phase 1 modal rework (T1.1–T1.5) is additive: the pre-existing keys and their
# meaning are untouched, the five new keys are optional whole blocks. The
# sub-object key sets below mirror bnet.fetch's extractors exactly, so the
# sidecar the UI consumes is schema-checked at every level, not just the top.
# Schema v3 splits the sidecar record across TWO documents, so the one key set becomes two. Both
# mirror ``bnet.artifacts.MANIFEST_ROW_KEYS`` / ``DETAIL_DOC_KEYS`` — and
# tools/tests/test_sidecar_v3.py asserts they agree, for the same reason the map-entry mirror is
# asserted: a copy free to drift is a check that quietly stops meaning anything.
#
#   MANIFEST_KEYS  — ``data/character-data.json``'s ``characters[id]``: what every roster card reads
#     without a second request. ``detail`` is the pointer, present for an ok row and absent for
#     every other status.
#   DETAIL_KEYS    — ``data/character-data/<id>.json``. NO ``status`` (the manifest owns the
#     lifecycle, and ``js/data.js`` re-pins it after the merge), and none of the manifest fields:
#     a detail document that carried its own ``level`` would be a second copy free to disagree.
#
# ``raceIconUrl`` belongs to neither set on purpose (notes §10: no race media route exists on any
# namespace, so the sync writes no such key). It is still checked where it would land — a manifest
# field beside ``classIconUrl`` — and the warning below is what tells a human to widen both files at
# once if Blizzard ever ships one.
MANIFEST_KEYS = {"status", "fetchedAt", "level", "itemLevel", "guild", "activeSpec",
                 "classIconUrl", "race", "class", "detail"}
DETAIL_KEYS = {"schemaVersion", "id", "bnet", "gear", "progress", "achievementPoints",
               "stats", "talents", "professions", "reputations", "media"}
# The keys the manifest owns and a detail document must therefore never carry. Spelled out rather
# than computed as ``MANIFEST_KEYS - {detail}`` because this is the list that makes a torn or
# hand-merged document visible: a detail file that grew a ``status`` re-lifecycles a row the
# reviewer marked needs_review in every browser that opens it.
DETAIL_FORBIDDEN_KEYS = MANIFEST_KEYS | {"raceIconUrl"}
BNET_KEYS = {"name", "surname", "href"}
GEAR_KEYS = {"slot", "name", "ilvl", "iconUrl",
             "itemId", "quality", "itemClass", "itemSubclass", "enchants", "stats"}
GEAR_STAT_KEYS = {"value", "displayString", "isEquipBonus", "color"}
RGBA_KEYS = {"r", "g", "b", "a"}
ID_NAME_KEYS = {"id", "name"}
STAT_VALUE_KEYS = {"base", "effective", "value", "ratingBonus", "ratingNormalized", "id", "name"}
TALENT_SPEC_KEYS = {"specId", "specName", "spentPoints", "talents"}
TALENT_RANK_KEYS = {"rank", "talentId", "spellId", "spellName", "description", "castTime", "iconUrl"}
PROFESSIONS_KEYS = {"primaries", "secondaries"}
# Phase 4a: a profession entry gains iconUrl (notes §10, 200 for a primary AND a
# secondary id). The check stays a subset test, so rows synced before this phase
# still pass and a new row is host-gated on the icon it now carries.
PROFESSION_KEYS = {"id", "name", "tiers", "iconUrl"}
PROFESSION_TIER_KEYS = {"skillPoints", "maxSkillPoints", "tierId", "tierName", "knownRecipes"}
RECIPE_KEYS = {"id", "name"}
REPUTATION_KEYS = {"factionId", "factionName", "standing"}
STANDING_KEYS = {"raw", "value", "max", "tier", "name"}
# Phase B (roster-ui-tasks.md): ``fullRender`` is the derived + HEAD-validated
# full-body render the gear paper doll is drawn around. CONVENTION (mirrored in
# bnet.artifacts.MEDIA_KEYS and written by bnet.Fetcher):
#
#   * the key is OPTIONAL in a committed artifact — every row written before Phase B
#     has no fullRender key at all, so a gate that demanded it would red-line the
#     nightly against data that predates the feature (this checkout's
#     data/character-data.json is exactly that case);
#   * what THIS gate enforces is that ``fullRender`` is PERMITTED beside avatar/avatarSd
#     and, when it carries a value, that the value is a render-host URL and the exact
#     suffix swap of that row's own ``avatar``. PRESENCE is not gated and cannot be, from
#     the bullet above: "this writer always sets the key" is a property of bnet.Fetcher
#     (which does, on every media block it emits), not a property a committed artifact can
#     be failed for;
#   * so a value means "this run saw the render served with HTTP 200", an explicit ``null``
#     means "derived and probed, nothing served", and a MISSING key means "row predates the
#     probe" — the UI draws the generic silhouette for the last two, and neither is ever a
#     placeholder URL or a guess at one.
MEDIA_KEYS = {"avatar", "avatarSd", "fullRender"}
TREE_KEYS = {"treeId", "classId", "className", "specId", "specName", "name", "nodes"}
TREE_NODE_KEYS = {"id", "displayRow", "displayCol", "rawPositionX", "rawPositionY",
                  "unlocks", "lockedBy", "ranks"}
MAX_TREES_BYTES = 2 * 1024 * 1024
# Phase 5b (notes §11): data/class-icons.json and data/profession-icons.json share
# the talent-tree envelope ({staticNamespace, updatedAt, icons}) and one entry
# shape ({id, iconUrl}). The byte ceiling is generous by design — the observed
# documents are ~1.5 KiB (9 classes, 13 professions) — but a map that grew past
# this is either a hostile index or a sync bug duplicating entries, and the site
# fetches this file on every distribution bar it draws.
MAX_ICON_MAP_BYTES = 64 * 1024
ICON_MAP_DOC_KEYS = {"staticNamespace", "updatedAt", "icons"}
ICON_ENTRY_KEYS = {"id", "iconUrl"}
# Same ceiling as ``bnet.config.ICON_MAP_KEY_MAX``: the name is an artifact KEY,
# so it is bounded rather than truncated.
ICON_MAP_KEY_MAX = 64
# Names an icon map must never be keyed by, whatever an index claims: a JS consumer
# that copies the parsed object with ``out[k] = v`` silently sets the prototype
# instead of creating an entry for ``__proto__`` (and resolves a built-in for
# ``constructor``/``toString``). bnet.fetch.icon_map_key refuses these on the write
# side; this gate is the independent read of the same rule.
JS_OBJECT_KEY_HAZARDS = {"__proto__", "constructor", "prototype", "hasownproperty",
                         "isprototypeof", "propertyisenumerable", "tolocalestring",
                         "tostring", "valueof", "__definegetter__", "__definesetter__",
                         "__lookupgetter__", "__lookupsetter__"}
# A version-pinned Forever static namespace, the shape both maps pin to.
STATIC_NS_PIN_RE = re.compile(r"^static-[A-Za-z0-9._-]+-forever-us$")
PROGRESS_KEYS = {"raid", "mythicPlus", "pvp"}
# Keys that only exist in raw Blizzard payloads: their presence would mean the
# sync dumped unnormalized data into the public sidecar.
RAW_BLOB_KEYS = {"_links", "equipped_items", "specialization_groups", "category_progress",
                 "criteria", "enchantments", "sell_price", "header_names", "body_snippet"}
ISO_RE = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$")
# Security review 2026-11-08: icons are the only third-party asset the site loads,
# and they live on exactly one Blizzard host.
ICON_URL_RE = re.compile(r"^https://render\.worldofwarcraft\.com/")
ARTIFACT_HOSTS = {"us.api.blizzard.com", "us.battle.net", "render.worldofwarcraft.com"}
PROFILE_HREF_RE = re.compile(r"^https://us\.api\.blizzard\.com/profile/wow/character/[^/?]+/?(\?.*)?$")
TOKEN_LITERAL_RE = re.compile(r"(?:Basic|Bearer)\s+(?!\$|\{\{|f\"|f')[A-Za-z0-9+/=_-]{20,}")
# --- artifact budgets (schema v3: per file, not one ceiling over a growing document) ---------
# The single 1 MiB ceiling this replaces was raised twice from a 500 KiB number with no recorded
# rationale, and organic growth is what outgrew it: one resolved character costs ~26 KB of sidecar,
# the run of 2026-11-14 produced 529,495 B for 17 resolved characters, and the roster is 35 rows —
# so a whole-guild budget is crossed by the guild getting bigger, which is a capacity question, not
# a poisoning one. The split turns it back into a per-file question, and every number below is
# quoted against the tree this gate ships with (35 roster rows, 17 ok rows, 2026-11-15):
#
#   manifest           9,966 B measured  → budget 128 KiB  (~13× headroom; gzips to 1,178 B)
#   largest detail    41,138 B measured  → budget  96 KiB  (~2.3×; gear+reputations is the fat one)
#   detail directory 446,659 B / 17 files → budget   4 MiB  (~9× at today's ok-row count)
#   map               12,879 B measured  → budget 128 KiB  (~10×; it is one row per roster id)
#
# Each budget is therefore ~2× or more above what the roster can produce today and 1–2 orders below
# what a runaway write would (a per-character blob of the raw payload is ~200 KB BEFORE the
# RAW_BLOB_KEYS check below catches it, and 35 of them blow the directory budget as well). A number
# an ok row crosses on its own is a finding about one character; a directory budget crossed is a
# finding about the run. Both fail the gate.
MAX_MANIFEST_BYTES = 128 * 1024
MAX_DETAIL_BYTES = 96 * 1024
MAX_DETAIL_DIR_BYTES = 4 * 1024 * 1024
MAX_MAP_BYTES = 128 * 1024


# --- Phase B: the render-suffix swap, read from bnet.config, not copied ----------
# The two suffixes are the sync's contract (config is the one place a patch can move
# them), so this gate reads them out of that module: a literal copy here would keep
# passing for hours after the shipped code started deriving a different URL.
def _config_string(name):
    """One ``NAME = "value"`` constant from tools/bnet/config.py, or None."""
    try:
        src = (PKG / "config.py").read_text(encoding="utf-8")
    except OSError:
        return None
    found = re.search(rf"^{name}\s*=\s*\"([^\"]*)\"", src, flags=re.M)
    return found.group(1) if found else None


AVATAR_SUFFIX = _config_string("AVATAR_ASSET_SUFFIX")
FULL_RENDER_SUFFIX = _config_string("FULL_RENDER_ASSET_SUFFIX")


def render_sibling(avatar):
    """The full-render URL this avatar implies, derived exactly as bnet.fetch does."""
    if not isinstance(avatar, str) or not AVATAR_SUFFIX or not avatar.endswith(AVATAR_SUFFIX):
        return None
    return avatar[:-len(AVATAR_SUFFIX)] + (FULL_RENDER_SUFFIX or "")

fails = []
passes = 0
warnings = []
notes = []


def check(cond, msg):
    global passes
    if cond:
        passes += 1
        print(f"  PASS {msg}")
    else:
        fails.append(msg)
        print(f"  FAIL {msg}")


def check_soft(cond, msg, warn_msg=None):
    """WARNING tier: counted and printed either way, but a violation is never fatal.

    Used exactly where a value can leave the site's frozen vocabulary without being
    bad data (notes §10: the API can name a race the roster has never used), so the
    gate surfaces it for a human and still exits 0 — a Blizzard rename is a finding,
    not an outage, and changing the roster's vocabulary is pi-warden's call, not a
    nightly's. warn_msg exists because a violation listed under the pass wording
    ("is inside the vocabulary", warned) reads as a broken gate."""
    global passes
    if cond:
        passes += 1
        print(f"  PASS {msg}")
    else:
        text = warn_msg or msg
        warnings.append(text)
        print(f"  WARN {text}")


def note(msg):
    """An informational line: printed, never counted, never fatal.

    ``check(True, msg)`` cannot fail, so it is not an assertion and counting it inflates the
    pass total a reviewer reads as coverage. Use this for a fact the gate reports (what it
    compared, how many rows) rather than a property it proved."""
    notes.append(msg)
    print(f"  NOTE {msg}")


def bail():
    """Exit 1 from an early-return point, printing the tally first.

    Every early return in main() is reached only after a check has already failed
    (unreadable roster, unparsable or wrongly-shaped artifact document). A bare
    ``return`` handed ``None`` to sys.exit, i.e. exit 0, so a forked/poisoned
    artifact set would sail through the CI gate that exists to block it — the
    fork gate below is worthless without this."""
    print(f"\n{passes} passed, {len(fails)} failed")
    for item in fails:
        print(f"  - {item}")
    return 1


def norm_slug(name):
    return "-".join(str(name).lower().split())


def walk_keys(node, out):
    if isinstance(node, dict):
        for key, value in node.items():
            out.add(str(key))
            walk_keys(value, out)
    elif isinstance(node, list):
        for item in node:
            walk_keys(item, out)


def read(path):
    return path.read_text(encoding="utf-8") if path.exists() else None


def duplicate_json_keys(text):
    """Every object key that appears twice at any depth in one JSON document.

    json.loads keeps the last of a duplicated key, so a poisoned or hand-merged
    artifact can hide an entry behind a repeat of the same name — and for the
    name-keyed icon maps that is the whole attack: ``{"Warrior": {…good…},
    "Warrior": {…beacon…}}`` reads as one clean entry. Checked on the raw text at
    every depth, because the parse has already thrown the evidence away."""
    dupes = set()

    def hook(pairs):
        seen = set()
        for key, _value in pairs:
            if key in seen:
                dupes.add(str(key))
            seen.add(key)
        return dict(pairs)

    try:
        json.loads(text, object_pairs_hook=hook)
    except ValueError:
        return set()          # the parse check owns that failure
    return dupes


def icon_map_key_ok(name):
    """The read-side mirror of ``bnet.fetch.icon_map_key``; returns the refusal reason."""
    if not isinstance(name, str) or not name.strip():
        return "is not a non-empty string"
    if len(name) > ICON_MAP_KEY_MAX:
        return f"exceeds the {ICON_MAP_KEY_MAX}-character key ceiling"
    if any(ch < " " or ch == "\x7f" for ch in name):
        return "carries a control character"
    if "://" in name:
        return "carries a URL scheme"
    if name.casefold() in JS_OBJECT_KEY_HAZARDS:
        return "is an Object.prototype property name"
    return None


def check_icon_map(label, path, expected_names, expected_source, floor=9):
    """One Phase 5b icon-map artifact: envelope, keys, values, hosts, size (§11).

    ``expected_names`` is the SOFT coverage set — the class/profession words the site
    actually renders rows for. Absent coverage is a WARNING, not a failure: a patch
    that renames or drops one class is exactly the kind of finding the nightly is for
    (the same reasoning as §10.4.3), while a missing file, a bad host or a stray key
    is a poisoned artifact and fails the gate. ``floor`` is the one hard size rule: the
    map covers the whole index (P5.B: "ALL playable classes"), so a document smaller
    than the classic class count was filtered to the roster by mistake."""
    text = read(path)
    rel = path.relative_to(ROOT)
    check(text is not None, f"{label}: {rel} exists")
    if text is None:
        return None
    try:
        doc = json.loads(text)
    except ValueError as exc:
        check(False, f"{label}: parses as JSON: {exc}")
        return None
    check(isinstance(doc, dict) and set(doc) == ICON_MAP_DOC_KEYS,
          f"{label}: top-level keys are exactly staticNamespace/updatedAt/icons "
          f"(found {sorted(doc) if isinstance(doc, dict) else type(doc).__name__})")
    if not isinstance(doc, dict):
        return text
    namespace = doc.get("staticNamespace")
    check(isinstance(namespace, str) and STATIC_NS_PIN_RE.match(namespace or "") is not None,
          f"{label}: version-pinned to a Forever static namespace ({namespace!r})")
    check(isinstance(doc.get("updatedAt"), str) and ISO_RE.match(doc["updatedAt"]),
          f"{label}: updatedAt is ISO8601 UTC")
    icons = doc.get("icons")
    check(isinstance(icons, dict) and bool(icons),
          f"{label}: icons is a non-empty object "
          f"({len(icons) if isinstance(icons, dict) else type(icons).__name__} entries)")
    if isinstance(icons, dict):
        for name, entry in icons.items():
            reason = icon_map_key_ok(name)
            check(reason is None, f"{label}: key {str(name)[:40]!r} is a usable artifact key"
                                  + (f" ({reason})" if reason else ""))
            check(isinstance(entry, dict) and set(entry) == ICON_ENTRY_KEYS,
                  f"{label}: entry {str(name)[:40]!r} has exactly the keys id/iconUrl")
            if not isinstance(entry, dict):
                continue
            # An entry exists precisely because its icon resolved, so iconUrl is
            # never null here (the per-character fields may be; this map may not).
            check(isinstance(entry.get("id"), int) and not isinstance(entry.get("id"), bool),
                  f"{label}: entry {str(name)[:40]!r} id is an int (not a bool)")
            url = entry.get("iconUrl")
            check(isinstance(url, str) and ICON_URL_RE.match(url) is not None,
                  f"{label}: entry {str(name)[:40]!r} iconUrl matches "
                  f"^https://render\\.worldofwarcraft\\.com/")
        if expected_names:
            missing = sorted(n for n in expected_names if n not in icons)
            check_soft(
                not missing,
                f"{label} cover every name the site renders rows for "
                f"({expected_source}: {len(expected_names) - len(missing)}/{len(expected_names)})",
                warn_msg=f"{label} do NOT cover {missing} from {expected_source}: the UI renders "
                         f"those rows icon-less (no placeholder is invented) — re-run the §11 sweep "
                         f"and check whether the index still lists the name")
    if isinstance(icons, dict):
        check(len(icons) >= floor,
              f"{label}: carries {len(icons)} entries — the whole index, not the guild's own "
              f"subset (floor {floor})")
    dupes = duplicate_json_keys(text)
    check(not dupes, f"{label}: no duplicated JSON key at any depth (found: {sorted(dupes)[:5]})")
    foreign = sorted({u for u in re.findall(r"https?://[^\s\"'<>\\]+", text)
                      if urlparse(u).netloc not in ARTIFACT_HOSTS})
    check(not foreign, f"{label}: contains no non-Blizzard URL (found: {foreign[:3]})")
    check(len(text) < MAX_ICON_MAP_BYTES,
          f"{label}: is under {MAX_ICON_MAP_BYTES} bytes (found {len(text)}B)")
    return text


TWINK_PLANS_MAX_BYTES = 262144
TWINK_PLANS_RECORD_KEYS = {
    "version", "ownerRosterId", "title", "faction", "race", "classId", "buildId",
    "selections", "checks", "notes", "plannerVersion", "manualProgress",
    "createdAt", "updatedAt", "deleted", "deletedAt",
}
TWINK_PLANS_ROSTER_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$")
# Narrow named-token shapes only (mirrors js/twink/plans-repo.js SECRET_PATTERNS);
# prose and long item names must not trip this.
TWINK_PLANS_SECRET_RE = re.compile(
    r"(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,}"
    r"|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,}|sk-[A-Za-z0-9_-]{20,}"
    r"|AIza[0-9A-Za-z_-]{35}|BEGIN [A-Z ]*PRIVATE KEY")


def check_twink_plans():
    """The shared twink-plan registry (Phase 2): envelope, safe keys, record
    shape, byte ceiling, no URLs, no credential-shaped strings. Deep enum/manualProgress validation lives in
    tools/validate_twink_plans.mjs (run by verify.yml); this gate only pins
    the artifact-level contract the Pages bundle ships."""
    path = ROOT / "data" / "twink-plans.json"
    text = read(path)
    check(text is not None, "twink plans: data/twink-plans.json exists")
    if text is None:
        return
    try:
        doc = json.loads(text)
    except ValueError as exc:
        check(False, f"twink plans: parses as JSON: {exc}")
        return
    check(isinstance(doc, dict) and set(doc) == {"schemaVersion", "plans"},
          "twink plans: top-level keys are exactly schemaVersion/plans")
    if not isinstance(doc, dict):
        return
    check(doc.get("schemaVersion") == 1, "twink plans: schemaVersion is 1")
    plans = doc.get("plans")
    check(isinstance(plans, dict), "twink plans: plans is an object keyed by roster id")
    if isinstance(plans, dict):
        for rid, record in plans.items():
            check(TWINK_PLANS_ROSTER_ID_RE.match(str(rid)) is not None
                  and str(rid) not in {"__proto__", "constructor", "prototype"},
                  f"twink plans: roster-id key {str(rid)[:40]!r} is a safe registry key")
            check(isinstance(record, dict) and set(record) <= TWINK_PLANS_RECORD_KEYS
                  and record.get("version") == 1,
                  f"twink plans: record {str(rid)[:40]!r} uses only known keys at version 1")
            if isinstance(record, dict) and record.get("deleted") is not True:
                check(record.get("ownerRosterId") == rid
                      and record.get("faction") in {"alliance", "horde"},
                      f"twink plans: record {str(rid)[:40]!r} is owned by its key with a known faction")
                checks = record.get("checks")
                check(isinstance(checks, dict) and all(v is True for v in checks.values())
                      if isinstance(checks, dict) else False,
                      f"twink plans: record {str(rid)[:40]!r} carries manual (true-only) checks")
    check(not duplicate_json_keys(text), "twink plans: no duplicated JSON key at any depth")
    check(not re.findall(r"https?://", text), "twink plans: records carry no URLs")
    # M12 safeguard (T2.4): plans/notes are public Pages data. Mirror of the
    # SECRET_PATTERNS scan in js/twink/plans-repo.js — the gate pins the
    # shipped artifact even if a commit bypassed the client.
    check(not TWINK_PLANS_SECRET_RE.search(text),
          "twink plans: no credential-shaped strings (public data, M12)")
    check(len(text.encode("utf-8")) <= TWINK_PLANS_MAX_BYTES,
          f"twink plans: is under the {TWINK_PLANS_MAX_BYTES}-byte ceiling (found {len(text.encode('utf-8'))}B)")


def workflow_steps(text):
    """[(name, block_text)] in file order, for the steps list of the last job.

    Dependency-free line scan rather than PyYAML: nothing about a verification
    gate may depend on a package the runner happens to have, and the only fact
    that matters here is the ORDER of the steps (verify before commit).
    """
    lines = text.splitlines()
    starts = [i for i, ln in enumerate(lines) if re.match(r"^\s*steps:\s*$", ln)]
    if not starts:
        return []
    item_indent, blocks = None, []
    for ln in lines[starts[-1] + 1:]:
        m = re.match(r"^(\s*)-\s", ln)
        if m and (item_indent is None or len(m.group(1)) == item_indent):
            if item_indent is None:
                item_indent = len(m.group(1))
            blocks.append([ln])
        elif blocks:
            blocks[-1].append(ln)
    out = []
    for block in blocks:
        head = next((ln for ln in block if re.match(r"^\s*(?:-\s+)?name:", ln)), block[0])
        out.append((head.split("name:", 1)[1].strip().strip('"').strip("'"), "\n".join(block)))
    return out


def permission_pairs(text):
    """[(scope, level)] for every ``permissions:`` block in a workflow file.

    Same dependency-free line scan as ``workflow_steps``: a verification gate may not
    depend on a package the runner lacks. Covers both the top-level and the per-job
    blocks, which is exactly the surface a least-privilege review needs.
    """
    pairs = []
    lines = text.splitlines()
    for i, ln in enumerate(lines):
        if not re.match(r"^\s*permissions:\s*$", ln):
            continue
        indent = len(ln) - len(ln.lstrip())
        for nxt in lines[i + 1:]:
            if not nxt.strip() or nxt.lstrip().startswith("#"):
                continue
            if len(nxt) - len(nxt.lstrip()) <= indent:
                break
            m = re.match(r"^\s*([a-z][a-z-]*):\s*(read|write|none)\s*$", nxt)
            if m:
                pairs.append((m.group(1), m.group(2)))
    return pairs


# --- Phase B/E: the stylesheet url() rule, scoped to the reference that needs scoping --------
# A CSS background is the one asset reference nothing resolves at run time: a missing <img>
# 404s visibly, a missing background-image simply paints nothing. So the doll's own silhouette
# must resolve on disk AND sit on the published asset path. Every OTHER url() a stylesheet may
# grow — an inline url(data:…) SVG, an @font-face src, an asset dir a later phase publishes —
# is an ordinary reference, and demanding that it also live under assets/silhouettes/ would
# red-line the next legitimate edit. The three helpers below therefore split the two halves of
# the rule: what a stylesheet references, which of those references is the doll, and which of
# them names a file at all.
URL_CALL_RE = re.compile(r"url\(\s*([^)\s]+)\s*\)")
DOLL_FIGURE_RULE_RE = re.compile(r"\.wow-doll-figure\b[^{}]*\{([^{}]*)\}", re.S)
DOLL_FIGURE_BACKGROUND_RE = re.compile(r"background(?:-image)?\s*:\s*([^;{}]*)")
NOT_A_FILE_REF_RE = re.compile(r"^(?:data:|blob:|about:|https?:|//|#)", re.I)


def css_url_refs(css_text):
    """Every url() argument in a stylesheet, quotes stripped, in document order."""
    return [m.group(1).strip("\"'") for m in URL_CALL_RE.finditer(css_text)]


def doll_figure_background_refs(css_text):
    """The url() arguments of the background declarations inside ``.wow-doll-figure``."""
    return [ref
            for body in DOLL_FIGURE_RULE_RE.findall(css_text)
            for decl in DOLL_FIGURE_BACKGROUND_RE.findall(body)
            for ref in css_url_refs(decl)]


def css_ref_target(ref):
    """The file a url() argument names, or None when it names nothing on disk.

    ``data:``, ``blob:``, absolute URLs, protocol-relative refs and bare ``#fragment`` targets
    carry no path this gate could stat, and a trailing ``#fragment`` or ``?query`` on an asset
    ref (an SVG clip id, a cache-buster) is not part of the filename either. Those are exempt
    from the resolve-on-disk half; nothing here can guess at a file they meant."""
    if NOT_A_FILE_REF_RE.match(ref or ""):
        return None
    path_part = re.split(r"[?#]", ref, maxsplit=1)[0]
    return (ROOT / "css" / path_part).resolve() if path_part else None


def body_of(text, pattern):
    """The text of one def block, for scope-accurate source checks."""
    m = re.search(pattern, text, flags=re.S)
    return m.group(1) if m else ""


def js_object_keys(text, const_name):
    """String keys of a JS object literal, for the pi-warden vocabulary gate.

    The vocabularies are read out of the modules that own them rather than being
    copied into this script: a copy here would be a second list free to drift, and
    the whole point of the WARNING tier is that a drift shows up as a WARN naming the
    offending value instead of as a red nightly or a silently vacuous check."""
    block = body_of(text or "", rf"(?:export\s+)?const\s+{const_name}\s*=\s*\{{(.*?)\n\}}")
    return set(re.findall(r'^\s*"([^"]+)"\s*:', block, flags=re.M))


CLASS_VOCAB = js_object_keys(read(ROOT / "js" / "util.js"), "CLASS_COLORS")
RACE_VOCAB = js_object_keys(read(ROOT / "js" / "editchar.js"), "FOREVER_RACE_CLASSES")


def detail_ref_for(rid):
    """The one detail-pointer rule, read as data: ``character-data/<this row's id>.json``.

    Built from the directory name and the row's own id and from nothing else, so it cannot be
    written as ``..``, ``%2e%2e``, a backslash path, an absolute URL or somebody else's filename —
    the comparison is against a value this script constructed, never against the authored string.
    It is the read-side mirror of ``bnet.artifacts.detail_ref`` and of js/data.js's
    ``characterDetailPath``; ``DETAIL_DIR_NAME`` is pinned to ``bnet/config.py`` below so the three
    cannot drift apart.
    """
    return f"{DETAIL_DIR_NAME}/{rid}.json"



def check_detail_document(rid, doc):
    """Every per-character content rule, run against ONE schema-v3 detail document.

    This is the block that used to sit inside the ``characters`` loop over the single v2 sidecar,
    moved whole: gear item keys, the T1.1 tooltip fields, the stats blocks, talent groups,
    professions with their tiers and recipes, reputations with their standings, the media block and
    its derived full render — same rules, same host checks, same omissions. Relocation, not
    relaxation: what changed is WHERE it reads (``data/character-data/<id>.json`` instead of a key
    of one growing document) and the label each finding carries (``detail <id>`` instead of
    ``data entry <id>``), so a failing character names the file a reviewer has to open.

    The nine manifest-owned fields (``status``, ``fetchedAt``, ``level``, ``itemLevel``, ``guild``,
    ``activeSpec``, ``classIconUrl``, ``race``, ``class``) are NOT checked here: they are gated on
    the manifest row, and a detail document that grew one is refused by ``DETAIL_FORBIDDEN_KEYS``
    rather than by a second copy that is free to disagree with the first.
    """
    bnet = doc.get("bnet")
    check(isinstance(bnet, dict) and set(bnet) <= BNET_KEYS and bool(bnet.get("href")),
          f"detail {rid} (ok) has a normalized bnet identity")
    gear = doc.get("gear")
    check(isinstance(gear, list), f"detail {rid} (ok) gear is a list")
    for item in gear or []:
        if not isinstance(item, dict) or not set(item) <= GEAR_KEYS:
            check(False, f"detail {rid} gear item carries only the v2 keys "
                         f"plus the T1.1 tooltip fields")
            continue
        icon = item.get("iconUrl")
        # null is the documented outcome when an item-media doc 404s
        # (notes §8: single reference-doc failures are non-fatal). A value
        # off the render host is H2: a persisted attacker URL would be
        # loaded by every visitor's browser and re-fetched nightly.
        check(icon is None or (isinstance(icon, str) and ICON_URL_RE.match(icon)),
              f"detail {rid} gear iconUrl matches ^https://render\\.worldofwarcraft\\.com/ or null")
        # T1.1 tooltip fields (notes §9.4): id/quality stay scalar, class
        # references are {id, name}, enchants are strings, stats carry the
        # RGBA display colour verbatim. No gem/socket keys exist anywhere
        # (amendment 2), so none may appear.
        check(item.get("itemId") is None or (isinstance(item.get("itemId"), int)
              and not isinstance(item.get("itemId"), bool)),
              f"detail {rid} gear itemId is null or an int")
        check(item.get("quality") is None or isinstance(item.get("quality"), str),
              f"detail {rid} gear quality is null or a string enum")
        for ref_key in ("itemClass", "itemSubclass"):
            ref = item.get(ref_key)
            check(ref is None or (isinstance(ref, dict) and set(ref) <= ID_NAME_KEYS),
                  f"detail {rid} gear {ref_key} is null or {{id, name}}")
        enchants = item.get("enchants")
        check(isinstance(enchants, list) and all(isinstance(x, str) for x in enchants),
              f"detail {rid} gear enchants is a list of strings")
        gear_stats = item.get("stats") or []
        check(all(isinstance(s, dict) and set(s) <= GEAR_STAT_KEYS for s in gear_stats),
              f"detail {rid} gear stats carry only value/displayString/isEquipBonus/color")
        check(all(s.get("color") is None or (isinstance(s.get("color"), dict) and set(s["color"]) <= RGBA_KEYS)
                  for s in gear_stats if isinstance(s, dict)),
              f"detail {rid} gear stat colors are null or RGBA")
    progress = doc.get("progress")
    if progress is not None:
        check(isinstance(progress, dict) and set(progress) <= PROGRESS_KEYS and bool(progress),
              f"detail {rid} progress only has data-bearing keys (omit-when-empty)")
    # --- Phase 1 additive blocks (T1.2–T1.5) ------------------------- #
    stats_block = doc.get("stats")
    if stats_block is not None:
        check(isinstance(stats_block, dict) and bool(stats_block),
              f"detail {rid} stats is a non-empty object when present")
        bad_stats = sorted(
            key for key, value in (stats_block or {}).items()
            if not ((isinstance(value, (int, float)) and not isinstance(value, bool))
                    or (isinstance(value, dict) and bool(value) and set(value) <= STAT_VALUE_KEYS)))
        check(not bad_stats,
              f"detail {rid} stats values are numbers or normalized groups (bad: {bad_stats[:5]})")
    talents_block = doc.get("talents")
    if talents_block is not None:
        check(isinstance(talents_block, list) and bool(talents_block),
              f"detail {rid} talents is a non-empty list when present")
        for spec_group in talents_block or []:
            check(isinstance(spec_group, dict) and set(spec_group) <= TALENT_SPEC_KEYS,
                  f"detail {rid} talent group carries only specId/specName/spentPoints/talents")
            selected = (spec_group.get("talents") or []) if isinstance(spec_group, dict) else []
            check(all(isinstance(t, dict) and set(t) <= TALENT_RANK_KEYS for t in selected),
                  f"detail {rid} selected talents carry only the T1.3 fields")
            check(all(t.get("iconUrl") is None
                      or (isinstance(t.get("iconUrl"), str) and ICON_URL_RE.match(t["iconUrl"]))
                      for t in selected if isinstance(t, dict)),
                  f"detail {rid} selected-talent iconUrls are null or on the render host")
    professions = doc.get("professions")
    if professions is not None:
        check(isinstance(professions, dict) and set(professions) <= PROFESSIONS_KEYS
              and bool(professions.get("primaries") or professions.get("secondaries")),
              f"detail {rid} professions has only primaries/secondaries and carries data")
        for side in ((professions or {}).get("primaries") or []) + ((professions or {}).get("secondaries") or []):
            check(isinstance(side, dict) and set(side) <= PROFESSION_KEYS,
                  f"detail {rid} profession carries only id/name/tiers/iconUrl")
            # Phase 4a (notes §10): the icon is a response-derived URL like
            # every other one in this artifact, so null (doc 404) or the
            # render host, never the attacker's string (H2).
            if isinstance(side, dict):
                prof_icon = side.get("iconUrl")
                check(prof_icon is None or (isinstance(prof_icon, str) and ICON_URL_RE.match(prof_icon)),
                      f"detail {rid} profession iconUrl is null or matches "
                      f"^https://render\\.worldofwarcraft\\.com/")
            for tier in (side.get("tiers") or []) if isinstance(side, dict) else []:
                check(isinstance(tier, dict) and set(tier) <= PROFESSION_TIER_KEYS,
                      f"detail {rid} profession tier carries only the T1.4 fields")
                for recipe in (tier.get("knownRecipes") or []) if isinstance(tier, dict) else []:
                    check(isinstance(recipe, dict) and set(recipe) <= RECIPE_KEYS,
                          f"detail {rid} known recipe carries only id/name")
    reputations = doc.get("reputations")
    if reputations is not None:
        check(isinstance(reputations, list) and bool(reputations),
              f"detail {rid} reputations is a non-empty list when present")
        for rep in reputations or []:
            check(isinstance(rep, dict) and set(rep) <= REPUTATION_KEYS,
                  f"detail {rid} reputation carries only factionId/factionName/standing")
            standing = rep.get("standing") if isinstance(rep, dict) else None
            check(isinstance(standing, dict) and set(standing) == STANDING_KEYS,
                  f"detail {rid} reputation standing keeps raw/value/max/tier/name")
    media = doc.get("media")
    if media is not None:
        check(isinstance(media, dict) and set(media) <= MEDIA_KEYS,
              f"detail {rid} media carries only avatar/avatarSd/fullRender "
              f"(no inset/headshot exist)")
        for media_key in (MEDIA_KEYS & set(media or {})):
            media_url = media[media_key]
            check(media_url is None or (isinstance(media_url, str) and ICON_URL_RE.match(media_url)),
                  f"detail {rid} media.{media_key} is null or on the render host")
        # Phase B, read as the convention above says: absent is legal (the row
        # predates the probe), null is a probed refusal, a URL must be the
        # render host AND the exact suffix swap of THIS row's avatar. A
        # fullRender that is not its own avatar's sibling is either a hand-edit
        # or a sync bug pointing every doll at one character's render.
        if "fullRender" in media and media["fullRender"] is not None:
            render_url = media["fullRender"]
            if not FULL_RENDER_SUFFIX:
                # ``check`` records and keeps going, so an unguarded
                # ``render_url.endswith(FULL_RENDER_SUFFIX)`` here would raise TypeError
                # the moment config.py stops declaring the suffix and take the whole
                # gate (and with it the Actions step) down instead of reporting the one
                # thing that broke. The missing constant is its own FAIL below.
                check(False,
                      f"detail {rid} media.fullRender could not be suffix-checked: "
                      "FULL_RENDER_ASSET_SUFFIX is missing from tools/bnet/config.py")
            else:
                check(isinstance(render_url, str)
                      and render_url.endswith(FULL_RENDER_SUFFIX),
                      f"detail {rid} media.fullRender ends in {FULL_RENDER_SUFFIX!r}")
                check(isinstance(render_url, str)
                      and isinstance(media.get("avatar"), str)
                      and render_url == render_sibling(media["avatar"]),
                      f"detail {rid} media.fullRender is the suffix swap of its own "
                      "avatar")


def main():
    # --- module sources ------------------------------------------------------ #
    sources = {name: read(PKG / name) for name in PKG_MODULES}
    missing = [n for n, t in sources.items() if t is None]
    check(not missing, f"tools/bnet/ package is complete (missing: {missing})")
    if missing:
        print(f"\n0 passed, {len(missing)} failed")
        return 1
    SYNC_TEXT = "".join(sources[n] for n in SYNC_MODULES)     # the shipped sync surface
    PKG_TEXT = "".join(sources[n] for n in PKG_MODULES)
    CFG, HTTP, ROSTER_MOD, AUTOADD, RESOLVE, FETCH, ARTIFACTS, SYNC = (
        sources["config.py"], sources["http.py"], sources["roster.py"], sources["autoadd.py"],
        sources["resolve.py"], sources["fetch.py"], sources["artifacts.py"], sources["sync.py"])

    # --- fork gate: no root-level copies of the three data files -------------- #
    # Phase 2 moved the roster and both artifacts under data/. A root-level copy of
    # any of these three names in the worktree means this checkout is a UI/legacy
    # fork of the roster: the pre-migration toolchain (and the Phase 3 UI prototype)
    # read and write them at the root, so the sync would publish data/ while a stale
    # duplicate kept being served, and the two copies would diverge silently. The
    # single source of truth is data/<name>; a root copy fails the gate.
    for stale in ("characters.json", "battle-net-map.json", "character-data.json"):
        check(not (ROOT / stale).exists(),
              f"no root-level {stale} in the worktree — its presence means a UI/legacy fork "
              f"of the roster (data/{stale} is the single source of truth)")

    # --- roster baseline ---------------------------------------------------- #
    roster_text = read(ROSTER)
    check(roster_text is not None, "data/characters.json exists")
    if roster_text is None:
        print(f"\n0 passed, 1 failed")
        return 1
    roster_doc = json.loads(roster_text)
    check(isinstance(roster_doc, dict),
          "roster is the v2 object (the v1 bare array is forbidden after the migration commit)")
    roster = roster_doc.get("characters") if isinstance(roster_doc, dict) else None
    check(isinstance(roster, list) and bool(roster), "roster characters is a non-empty list")
    check(set(roster_doc) == {"schemaVersion", "characters"}, "roster top-level keys are exactly schemaVersion/characters")
    check(roster_doc.get("schemaVersion") == 2, "roster schemaVersion == 2")
    reported_ids = set()      # rows carrying an open reviewer note; filled below, read per entry
    for rec in roster or []:
        check(isinstance(rec, dict) and isinstance(rec.get("id"), str) and bool(rec["id"]),
              f"roster record has a string id ({rec.get('id')})")
        check(set(rec) <= ROSTER_KEYS,
              f"roster {rec.get('id')} carries only the ten original fields plus the optional "
              "validation block and the optional guild key")
        v = rec.get("validation")
        if v is not None:
            check(isinstance(v, dict) and set(v) <= VALIDATION_KEYS,
                  f"roster {rec.get('id')} validation block has no unknown keys")
            if not isinstance(v, dict):
                # A FAIL is already on the record above; reading ``.get`` off whatever the row
                # actually held would abort the whole gate instead of reporting it, so the
                # three rules below are skipped for this row and said out loud.
                note(f"roster {rec.get('id')} validation is {type(v).__name__}, not an object: the "
                     "stored-state, note-ceiling and §2 reported-id rules cannot read it")
            else:
                check(validation_state_ok(v.get("state")),
                      f"roster {rec.get('id')} validation.state {v.get('state')!r} is inside the "
                      f"stored vocabulary {list(ROSTER_STORED_STATES)} (validated = a human signed "
                      "it off, pending = the nightly auto-add's unreviewed placeholder)")
                # The note ceiling and the §2 reported-id set belong to the VALIDATION block,
                # not to the optional guild key. Phase C left them inside ``if "guild" in rec:``,
                # which made both rules dead for the 21/21 committed rows that carry no guild and
                # crashed this script outright on the schema-legal shape "guild present, no
                # validation block". Both shapes are pinned by
                # tools/tests/test_sidecar_phase_c.py, which runs this file end to end.
                review_note = v.get("note")
                if review_note is not None:
                    check(isinstance(review_note, str)
                          and 0 < len(review_note.strip()) <= REPORT_NOTE_MAX,
                          f"roster {rec.get('id')} validation.note is a non-empty string of at most "
                          f"{REPORT_NOTE_MAX} characters")
                # An open report: not validated, and carrying a usable note. The sync turns exactly
                # this into a map needs_review row on every run (bnet.roster.reported_note /
                # bnet.resolve.reported_note_entry), and the map-side mirror below keeps the two
                # documents honest about it.
                if v.get("state") != "validated" and isinstance(review_note, str) \
                        and review_note.strip():
                    reported_ids.add(rec["id"])
        if "guild" in rec:
            # Optional and additive: absent stays legal forever (every row written before
            # Phase C has no such key), a value must be a string, and only an empty one is
            # tolerated-with-a-warning rather than failed because the UI reads "" as
            # guildless exactly as it reads an absent key.
            check(rec["guild"] is None or isinstance(rec["guild"], str),
                  f"roster {rec.get('id')} guild is absent, null or a string "
                  f"(found {type(rec['guild']).__name__})")
            if isinstance(rec["guild"], str):
                check_soft(bool(rec["guild"].strip()),
                           f"roster {rec.get('id')} guild string is not blank",
                           f"roster {rec.get('id')} carries a blank guild string; the UI treats it "
                           f"the same as no guild at all")
    roster_ids = [rec["id"] for rec in roster]
    by_id = {rec["id"]: rec for rec in roster}
    collision_ids = {rid for norm, ids
                     in {n: [r["id"] for r in roster if norm_slug(r["name"]) == n]
                         for n in {norm_slug(r["name"]) for r in roster}}.items()
                     if len(ids) > 1 for rid in ids}
    # the trust rule the sync implements, mirrored here so data and code agree
    trusted_slug = {}
    for rec in roster:
        v = rec.get("validation") or {}
        if v.get("state") == "validated" or v.get("confirmedSlug"):
            trusted_slug[rec["id"]] = v.get("confirmedSlug")

    # --- Phase C: the nightly may only APPEND to the roster ------------------- #
    # data/characters.json has three writers (a hand edit, the site's Contents-API commit,
    # and — since Phase C — the nightly auto-add of visible guild members). The sync's half
    # of that contract is one sentence: it never removes, reorders or rewrites a row. Git
    # HEAD is the independent witness, so the guard compares the committed rows with the
    # ones now on disk: same rows, same order, same keys in the same order, same values, and
    # anything extra appended at the end. When git cannot answer (no history, no binary, a
    # shallow export) this prints a WARN and skips — never a silent pass.
    head_text = head_roster_text(ROSTER)
    if head_text is None:
        check_soft(False,
                   "unused",
                   "git HEAD:data/characters.json is unavailable: the additive-only roster guard "
                   "(no removals, no reorders, no mutations) WAS NOT RUN — this is not a pass")
    else:
        try:
            head_doc = json.loads(head_text)
            head_rows = head_doc.get("characters") if isinstance(head_doc, dict) else None
        except ValueError:
            head_rows = None
        check(isinstance(head_rows, list),
              "git HEAD:data/characters.json parses as a v2 roster document")
        if isinstance(head_rows, list):
            check(len(roster) >= len(head_rows),
                  f"the roster did not shrink ({len(head_rows)} rows at HEAD, {len(roster)} now)")
            first_difference = None
            for index, before in enumerate(head_rows[:len(roster)]):
                after = roster[index]
                if before != after or list(before or []) != list(after or []):
                    first_difference = index
                    break
            if first_difference is None:
                # The loop above either broke with a difference (a FAIL) or walked every HEAD
                # row without one, so there is nothing left to assert here — reporting the
                # comparison as a fact keeps the pass total counting assertions only.
                note(f"every roster row committed at HEAD is unchanged and in order "
                     f"({len(head_rows)} at HEAD, {len(roster)} on disk, "
                     f"{len(roster) - len(head_rows)} appended)")
            else:
                check(False,
                      f"roster row index {first_difference} differs from git HEAD — the sync may "
                      f"only append: HEAD "
                      f"{json.dumps(head_rows[first_difference], ensure_ascii=False)[:160]} vs disk "
                      f"{json.dumps(roster[first_difference], ensure_ascii=False)[:160]}")
            appended = roster[len(head_rows):] if len(roster) >= len(head_rows) else []
            head_ids = [r.get("id") for r in head_rows if isinstance(r, dict)]
            check(all(isinstance(r, dict) and r.get("id") not in head_ids for r in appended),
                  "appended roster rows carry ids that are new against HEAD (no id is reused)")

    # --- both artifacts parse ----------------------------------------------- #
    map_text, data_text = read(MAP), read(DATA)
    check(map_text is not None, "data/battle-net-map.json exists")
    check(data_text is not None, "data/character-data.json exists")
    if fails:
        return bail()
    try:
        map_doc = json.loads(map_text)
        data_doc = json.loads(data_text)
        parses = True
    except ValueError as exc:
        parses = False
        check(False, f"artifacts parse as JSON: {exc}")
    if not parses:
        return bail()

    # --- map schema ----------------------------------------------------------- #
    check(map_doc.get("schemaVersion") == 2, "map schemaVersion == 2")
    check(isinstance(map_doc.get("updatedAt"), str) and ISO_RE.match(map_doc["updatedAt"]),
          "map updatedAt is ISO8601 UTC")
    entries = map_doc.get("entries")
    check(isinstance(entries, dict), "map entries is an object")
    if not isinstance(entries, dict):
        return bail()
    check(set(entries) == set(roster_ids),
          f"map covers exactly the current roster ids (map={len(entries)} roster={len(roster_ids)}; "
          f"missing={sorted(set(roster_ids) - set(entries))[:3]} stale={sorted(set(entries) - set(roster_ids))[:3]})")
    for rid, entry in entries.items():
        if not isinstance(entry, dict):
            check(False, f"map entry {rid} is an object")
            continue
        check(set(entry) == MAP_KEYS, f"map entry {rid} has exactly the v2 key set")
        status = entry.get("status")
        check(status in STATUS_VOCAB, f"map entry {rid} status '{status}' in vocabulary")
        check(isinstance(entry.get("candidates"), list), f"map entry {rid} candidates is a list (v2 required)")
        if rid in by_id:
            check(entry.get("rosterName") == by_id[rid]["name"], f"map entry {rid} rosterName matches characters.json")
        # Defence in depth: even a non-ok row must never publish an off-host href.
        check(entry.get("href") is None or PROFILE_HREF_RE.match(entry["href"]) is not None,
              f"entry {rid} href is null or a Blizzard profile URL (no persisted foreign href)")
        for cand in entry.get("candidates") or []:
            check(isinstance(cand, dict) and set(cand) <= CANDIDATE_KEYS,
                  f"map entry {rid} candidate has only slug/name/surname/matchedForm/href")
            if isinstance(cand, dict):
                check(cand.get("href") is None or PROFILE_HREF_RE.match(cand["href"] or "") is not None,
                      f"map entry {rid} candidate href is null or a Blizzard profile URL")
        if status == "ok":
            check(isinstance(entry.get("slug"), str) and bool(entry["slug"]), f"ok entry {rid} has a slug")
            check(isinstance(entry.get("href"), str)
                  and PROFILE_HREF_RE.match(entry["href"]) is not None,
                  f"ok entry {rid} href matches the frozen profile URL shape (H2)")
            check(entry.get("mappedVia") in MAPPED_VIA, f"ok entry {rid} mappedVia is valid")
            check(isinstance(entry.get("bnetName"), str) and bool(entry["bnetName"]),
                  f"ok entry {rid} carries the payload name")
            # Never auto-pick: more than one plausible profile is never an ok row.
            check(len(entry.get("candidates") or []) < 2,
                  f"ok entry {rid} does not auto-pick between multiple candidates")
        elif status == "ambiguous":
            check(entry.get("slug") is None, f"ambiguous entry {rid} keeps slug null (nothing was picked)")
            check(entry.get("href") is None, f"ambiguous entry {rid} publishes no identity href")
            check(len(entry.get("candidates") or []) >= 1,
                  f"ambiguous entry {rid} carries at least one candidate for the reviewer")
        else:
            check(isinstance(entry.get("note"), str) and bool(entry["note"].strip()),
                  f"non-ok entry {rid} carries a human-readable note")
        if rid in collision_ids:
            check(status != "ok", f"duplicate-normalization id {rid} is not auto-mapped (policy)")
        if rid in reported_ids:
            # Design §2, mirrored here exactly as the trust rule above is: a row a reviewer
            # reported must not be published as a settled ``ok`` identity. ``slug`` may survive —
            # the sync keeps the resolved identity so clearing the report costs nothing but a
            # commit — and the note itself is required of every non-ok row above.
            check(status == "needs_review",
                  f"reported id {rid} is needs_review in the map, not {status} (the note rule of §2)")
        if rid in trusted_slug and status == "ok":
            # Design §3: a confirmedSlug is authoritative; sync never re-resolves it.
            if trusted_slug[rid]:
                check(entry.get("slug") == trusted_slug[rid],
                      f"trusted id {rid} keeps the user-confirmed slug")
            check(entry.get("mappedVia") == "confirmed" and entry.get("note") == "user-confirmed",
                  f"trusted id {rid} ok row is marked confirmed / user-confirmed")

    # --- character-data: the schema v3 MANIFEST -------------------------------- #
    # The envelope is unchanged from v2 — same four keys, same ``characters`` map keyed by roster id
    # — and only ``schemaVersion`` moves, because v3 is a layout change: each row keeps the fields it
    # had and the heavy ones move next door. The map (data/battle-net-map.json) and the roster
    # (data/characters.json) stay at v2 and are gated at v2 above: bumping them by association would
    # tell every reader the identity contract changed when it did not.
    check(data_doc.get("schemaVersion") == 3,
          "data schemaVersion == 3 (the manifest + data/character-data/ detail split)")
    check(isinstance(data_doc.get("syncedAt"), str) and ISO_RE.match(data_doc["syncedAt"]),
          "data syncedAt is ISO8601 UTC")
    check(set(data_doc) == {"schemaVersion", "syncedAt", "triggeredBy", "characters"},
          "data top-level keys are exactly schemaVersion/syncedAt/triggeredBy/characters")
    check(isinstance(data_doc.get("triggeredBy"), str) and bool(data_doc["triggeredBy"].strip()),
          f"data triggeredBy is a non-empty provenance string ({data_doc.get('triggeredBy')!r})")
    characters = data_doc.get("characters")
    check(isinstance(characters, dict) and set(characters) == set(roster_ids),
          "data covers exactly the current roster ids")
    if not isinstance(characters, dict):
        return bail()
    for rid, char in characters.items():
        if not isinstance(char, dict):
            check(False, f"manifest row {rid} is an object")
            continue
        check(set(char) <= MANIFEST_KEYS,
              f"manifest row {rid} carries only the list-view keys "
              f"(found {sorted(set(char) - MANIFEST_KEYS) or 'none unknown'})")
        status = char.get("status")
        check(status in STATUS_VOCAB, f"manifest row {rid} status '{status}' in vocabulary")
        check(isinstance(char.get("fetchedAt"), str) and ISO_RE.match(char["fetchedAt"]),
              f"manifest row {rid} fetchedAt is ISO8601")
        # THE detail-equality rule, and deliberately not a pattern match.
        #
        # An ok row's pointer must equal the path derived from THIS row's own id, and a row of any
        # other status must carry no pointer at all (not null, not ""). Comparing instead of matching
        # is the whole safety property, and it is one rule with three readers: bnet.artifacts.detail_ref
        # writes it, js/data.js characterDetailPath rebuilds it and refuses a row whose authored value
        # disagrees, and this line refuses a committed manifest that does. A shape/regex test cannot be
        # made airtight (``..`` is trivial to refuse, ``%2e%2e`` and ``a\\..\\x`` are not dot-dot
        # segments to a naive split while the URL parser walks them out of data/), and no shape test
        # at all notices a row that points at ANOTHER character's file — which is the interesting
        # poisoning, because every field in that document is a Blizzard-derived string that renders.
        if status == "ok":
            check(char.get("detail") == detail_ref_for(rid),
                  f"manifest row {rid} (ok) points at exactly its own detail file "
                  f"({char.get('detail')!r} != {detail_ref_for(rid)!r})")
        else:
            check("detail" not in char,
                  f"manifest row {rid} ({status}) carries no detail pointer — a row that was never "
                  f"enriched has no detail document to name, and a null or empty string is a value a "
                  f"reader would still try to fetch (found {char.get('detail')!r})")
        if status == "ok":
            # --- Phase 4a additive keys (notes §10) -------------------------- #
            # race/class are read off the already-fetched profile (§3.1), so a row
            # that carries one must carry the complete reference: a half-populated
            # {id: null} would render "null" where the UI needs a badge. The sync
            # omits the key instead (bnet.fetch.extract_identity), and a name that
            # leaves the site's frozen vocabulary is a WARNING, not a failure — a
            # patch that renames a race is a finding for a human, not an outage.
            for id_key, vocab, vocab_name in (("race", RACE_VOCAB, "FOREVER_RACE_CLASSES"),
                                              ("class", CLASS_VOCAB, "CLASS_COLORS")):
                ref = char.get(id_key)
                if ref is None:
                    continue
                check(isinstance(ref, dict) and set(ref) == ID_NAME_KEYS
                      and isinstance(ref.get("id"), int) and not isinstance(ref.get("id"), bool)
                      and isinstance(ref.get("name"), str) and bool(ref["name"].strip()),
                      f"manifest row {rid} {id_key} is {{id: int, name: non-empty str}} when present")
                name = ref.get("name") if isinstance(ref, dict) else None
                if isinstance(name, str) and name.strip():
                    check_soft(
                        name in vocab,
                        f"manifest row {rid} {id_key} name {name!r} is inside the frozen "
                        f"{vocab_name} vocabulary (pi-warden)",
                        warn_msg=f"manifest row {rid} {id_key} name {name!r} is OUTSIDE the frozen "
                                 f"{vocab_name} vocabulary (pi-warden): the UI loses its colour and "
                                 f"filter for it, so this needs a deliberate roster change, not a "
                                 f"silent sync edit")
            # Both icon keys get the same gate, so a future patch that opens the race
            # route needs no new check. §10 says the sync writes no raceIconUrl today,
            # which is asserted separately — as a WARNING, because the correct response
            # to Blizzard shipping a race icon is to widen the sync, not to red-line
            # the nightly that noticed.
            for icon_key in ("classIconUrl", "raceIconUrl"):
                if icon_key in char:
                    icon_value = char[icon_key]
                    check(icon_value is None or (isinstance(icon_value, str) and ICON_URL_RE.match(icon_value)),
                          f"manifest row {rid} {icon_key} is null or on the render host")
            check_soft("raceIconUrl" not in char,
                       f"manifest row {rid} carries no raceIconUrl, as §10 requires",
                       warn_msg=f"manifest row {rid} carries a raceIconUrl although §10 found no race "
                                f"media route on any namespace: re-run the §10 sweep, and only then "
                                f"teach bnet.fetch to write it")
    # --- the detail directory: coverage, orphans, envelopes --------------------- #
    # A manifest row is a PROMISE that a file exists and is about that character, so the directory is
    # gated as part of the artifact rather than as a filesystem accident. Three failure shapes, all of
    # them writes that can genuinely end up committed:
    #
    #   * a pointer with no file (a run that died between the manifest and its detail files, or a
    #     deploy that copied data/*.json and missed the subdirectory — the exact depth-1 glob
    #     .github/workflows/pages.yml used before this split);
    #   * an orphan: a file no manifest row names. That is a torn write by definition — the nightly
    #     prunes the detail file of an id it removed or demoted in the same commit that rewrites the
    #     manifest — and it is also the shape of a hand-dropped file. Either way somebody's gear list
    #     is being served to anyone who guesses the URL, under a manifest that says nothing about it;
    #   * a document whose own ``id`` disagrees with its filename, i.e. the file the row points at is
    #     not about that character.
    detail_docs, detail_texts = {}, {}
    named = {rid for rid, row in characters.items()
             if isinstance(row, dict) and isinstance(row.get("detail"), str)}
    on_disk = sorted(DETAIL_DIR.glob("*.json")) if DETAIL_DIR.is_dir() else []
    check(DETAIL_DIR.is_dir() or not named,
          f"{DETAIL_DIR.relative_to(ROOT)} exists (every manifest row that names a detail file needs it)")
    orphans = [path.name for path in on_disk if path.stem not in named]
    check(not orphans,
          f"data/character-data/ holds no file that is not named by exactly one manifest row "
          f"(orphan = torn write: {orphans[:5]}); the nightly prunes these in the same commit")
    check(sorted(p.stem for p in on_disk) == sorted(named),
          f"every manifest detail pointer has a file and every file has a pointer "
          f"(pointers={len(named)} files={len(on_disk)}; "
          f"missing={sorted(named - {p.stem for p in on_disk})[:5]} "
          f"extra={sorted({p.stem for p in on_disk} - named)[:5]})")
    for rid in sorted(named):
        path = DETAIL_DIR / f"{rid}.json"
        text = read(path)
        rel = path.relative_to(ROOT)
        check(text is not None, f"detail {rid}: the file its manifest row names ({rel}) exists")
        if text is None:
            continue
        try:
            doc = json.loads(text)
        except ValueError as exc:
            check(False, f"detail {rid}: parses as JSON: {exc}")
            continue
        check(isinstance(doc, dict), f"detail {rid}: is a JSON object")
        if not isinstance(doc, dict):
            continue
        detail_texts[rid] = text
        detail_docs[rid] = doc
        check(doc.get("schemaVersion") == 3,
              f"detail {rid}: schemaVersion == 3 ({doc.get('schemaVersion')!r})")
        check(str(doc.get("id")) == str(rid),
              f"detail {rid}: its own id equals the roster id and the filename stem "
              f"(found {doc.get('id')!r})")
        check(set(doc) <= DETAIL_KEYS,
              f"detail {rid}: keys are exactly the detail halves of the sidecar record "
              f"(found {sorted(set(doc) - DETAIL_KEYS) or 'none unknown'})")
        # A detail document that carries lifecycle or list-view fields is a SECOND copy of a value the
        # manifest owns — and the browser merges detail over the row, so the copy is what would show.
        bleed = sorted(set(doc) & DETAIL_FORBIDDEN_KEYS)
        check("status" not in doc,
              f"detail {rid}: carries NO status — the manifest row is what decides a row's lifecycle, "
              f"and js/data.js re-pins it after the merge for exactly this reason")
        check(not bleed,
              f"detail {rid}: carries none of the manifest-owned fields {sorted(DETAIL_FORBIDDEN_KEYS)} "
              f"(found {bleed})")
    for rid, doc in detail_docs.items():
        check_detail_document(rid, doc)

    # Raw-blob rejection now spans BOTH halves: the manifest and every detail document. Walking the
    # parsed documents rather than the manifest alone is what keeps the rule honest — every key that
    # used to be scanned lives in a detail file today.
    blob_keys = set()
    walk_keys(characters, blob_keys)
    for doc in detail_docs.values():
        walk_keys(doc, blob_keys)
    offenders = blob_keys & RAW_BLOB_KEYS
    check(not offenders, f"no raw Blizzard payload keys leaked into the sidecar (found: {sorted(offenders)})")
    # H2: no URL of any kind may reach an artifact unless its host is ours. This
    # scans the raw text, so it also catches a foreign URL smuggled into a note —
    # over the map, the manifest and EVERY detail file: the split multiplied the
    # committed surfaces, and a scan that only read the manifest would wave through
    # a beacon parked in one character's reputation name.
    for label, text in [("data/battle-net-map.json", map_text),
                        ("data/character-data.json", data_text)] + [
                           (f"data/character-data/{rid}.json", detail_texts[rid])
                           for rid in sorted(detail_texts)]:
        foreign = sorted({u for u in re.findall(r"https?://[^\s\"'<>\\]+", text)
                          if urlparse(u).netloc not in ARTIFACT_HOSTS})
        check(not foreign, f"{label} contains no non-Blizzard URL (found: {foreign[:3]})")
    # Per-file budgets (see MAX_MANIFEST_BYTES for the measured numbers behind each).
    check(len(map_text) < MAX_MAP_BYTES,
          f"data/battle-net-map.json is under {MAX_MAP_BYTES} bytes (found {len(map_text)}B)")
    check(len(data_text) < MAX_MANIFEST_BYTES,
          f"data/character-data.json (manifest) is under {MAX_MANIFEST_BYTES} bytes "
          f"(found {len(data_text)}B)")
    for rid in sorted(detail_texts):
        check(len(detail_texts[rid]) < MAX_DETAIL_BYTES,
              f"detail {rid} is under {MAX_DETAIL_BYTES} bytes (found {len(detail_texts[rid])}B)")
    detail_dir_bytes = sum(len(t) for t in detail_texts.values())
    check(detail_dir_bytes < MAX_DETAIL_DIR_BYTES,
          f"data/character-data/ totals under {MAX_DETAIL_DIR_BYTES} bytes across "
          f"{len(detail_texts)} file(s) (found {detail_dir_bytes}B)")

    # --- data/talent-trees.json (T1.3) -------------------------------------- #
    # Shared spec-tree geometry, version-pinned to the static namespace it was
    # fetched from and keyed by spec id — the one file that must NOT be embedded
    # per character, and whose every iconUrl is H2-checked like the sidecar's.
    trees_text = read(TREES)
    check(trees_text is not None, "data/talent-trees.json exists")
    if trees_text is not None:
        trees_doc = None
        try:
            trees_doc = json.loads(trees_text)
        except ValueError as exc:
            check(False, f"data/talent-trees.json parses as JSON: {exc}")
        if isinstance(trees_doc, dict):
            check(set(trees_doc) == {"staticNamespace", "updatedAt", "specs"},
                  "talent-trees top-level keys are exactly staticNamespace/updatedAt/specs")
            check(isinstance(trees_doc.get("staticNamespace"), str)
                  and trees_doc["staticNamespace"].startswith("static-"),
                  f"talent-trees is version-pinned to the static namespace ({trees_doc.get('staticNamespace')!r})")
            check(isinstance(trees_doc.get("updatedAt"), str) and ISO_RE.match(trees_doc["updatedAt"]),
                  "talent-trees updatedAt is ISO8601 UTC")
            specs = trees_doc.get("specs")
            check(isinstance(specs, dict) and bool(specs),
                  "talent-trees specs is a non-empty object keyed by spec id")
            for spec_id, tree in (specs or {}).items():
                if not isinstance(tree, dict):
                    check(False, f"talent-trees spec {spec_id} is an object")
                    continue
                check(set(tree) <= TREE_KEYS and isinstance(tree.get("nodes"), list) and bool(tree["nodes"]),
                      f"talent-trees spec {spec_id} carries identity plus at least one node")
                check(str(tree.get("specId")) == str(spec_id),
                      f"talent-trees spec {spec_id} key matches its payload specId")
                for node in tree.get("nodes") or []:
                    check(isinstance(node, dict) and set(node) <= TREE_NODE_KEYS,
                          f"talent-trees spec {spec_id} node keys are geometry/prerequisites/ranks only")
                    ranks = (node.get("ranks") or []) if isinstance(node, dict) else []
                    check(all(isinstance(r, dict) and set(r) <= TALENT_RANK_KEYS for r in ranks),
                          f"talent-trees spec {spec_id} node {node.get('id') if isinstance(node, dict) else '?'} "
                          f"ranks carry only the T1.3 fields")
                    check(all(r.get("iconUrl") is None
                              or (isinstance(r.get("iconUrl"), str) and ICON_URL_RE.match(r["iconUrl"]))
                              for r in ranks if isinstance(r, dict)),
                          f"talent-trees spec {spec_id} node rank iconUrls are null or on the render host")
        trees_foreign = sorted({u for u in re.findall(r"https?://[^\s\"'<>\\]+", trees_text)
                                if urlparse(u).netloc not in ARTIFACT_HOSTS})
        check(not trees_foreign, f"data/talent-trees.json contains no non-Blizzard URL (found: {trees_foreign[:3]})")
        check(len(trees_text) < MAX_TREES_BYTES,
              f"data/talent-trees.json is under {MAX_TREES_BYTES} bytes (found {len(trees_text)}B)")

    # --- data/class-icons.json + data/profession-icons.json (P5.B, notes §11) --- #
    # The two site-wide static icon maps. Same envelope as the talent trees, keyed
    # by Blizzard's OWN class / profession name, because the UI joins by word, not
    # by id: a distribution bar, a profession tag and a party slot each start from a
    # name. That makes the key as much of an attack surface as the value, so both
    # halves are gated here and every URL is the same render host the sidecar uses.
    roster_class_words = {rec["class"] for rec in roster if isinstance(rec.get("class"), str)}
    roster_prof_words = {w for rec in roster for w in (rec.get("prof1"), rec.get("prof2"))
                         if isinstance(w, str) and w.strip() and w.strip().casefold() != "none"}
    # Both maps cover the WHOLE index rather than this guild (P5.B), so the size
    # floor is the nine classic classes: nine playable classes (§5) and thirteen
    # professions (§11) are what the two indexes return today.
    class_icons_text = check_icon_map("class icon map", CLASS_ICONS,
                                      roster_class_words | CLASS_VOCAB,
                                      "roster class columns + pi-warden CLASS_COLORS",
                                      floor=9)          # §5: playable-class/index returns 9
    check_twink_plans()
    profession_icons_text = check_icon_map("profession icon map", PROFESSION_ICONS,
                                           roster_prof_words, "roster prof1/prof2 columns",
                                           floor=9)     # the roster alone names 9 distinct professions

    # --- data/guild-config.json (the guild scope, owner request 2026-11-10) ------------ #
    # Both readers derive from this one file, so the gate is where they are pinned together: the
    # browser (js/data.js → state.setGuildScopeDefault) limits what is LISTED, and the nightly
    # (bnet.config.included_guild → Sync.discover_guilds) limits what may ARRIVE. A typo here is
    # invisible in code review and loud in the UI, so the shape and the path are gated rather than
    # trusted, and a name the roster has never seen is a NOTE (a real state after a guild rename) and
    # never a silent pass.
    guild_config_text = read(GUILD_CONFIG)
    check(guild_config_text is not None,
          "data/guild-config.json exists (the committed guild scope both readers share)")
    guild_scope_name = ""
    if guild_config_text is not None:
        try:
            guild_doc = json.loads(guild_config_text)
        except ValueError as exc:
            guild_doc = None
            check(False, f"data/guild-config.json parses as JSON: {exc}")
        if isinstance(guild_doc, dict):
            check(set(guild_doc) == {"schemaVersion", "includedGuild"},
                  f"guild-config.json carries exactly schemaVersion + includedGuild ({sorted(guild_doc)})")
            check(guild_doc.get("schemaVersion") == 1,
                  f"guild-config.json schemaVersion == 1 ({guild_doc.get('schemaVersion')!r})")
            included = guild_doc.get("includedGuild")
            check(isinstance(included, str),
                  f"guild-config.json includedGuild is a string ({type(included).__name__})")
            if isinstance(included, str):
                guild_scope_name = included.strip()
                check(included == guild_scope_name,
                      "guild-config.json includedGuild carries no surrounding whitespace "
                      "(the readers trim, but a padded committed value reads like a mistake)")
        else:
            check(False, "data/guild-config.json is a JSON object")
    # The name has to be one this roster could contain, or the scope hides the entire roster and the
    # only clue is a note in the filter row. Soft, because "the guild renamed itself overnight" is a
    # fact about Blizzard, not about this file.
    seen_guilds = {rec.get("guild") for rec in characters.values() if isinstance(rec, dict)}
    seen_guilds |= {rec.get("guild") for rec in roster if isinstance(rec, dict)}
    seen_guilds = {g.strip() for g in seen_guilds if isinstance(g, str) and g.strip()}

    # --- the guild-name table, and this script's own copy of the rule ------------------ #
    # Same argument the fixture makes: the nightly answers "does this name select the included
    # guild?" in Python, the site answers it in JS, and this gate answers it again to judge the
    # committed value. A fourth hand-rolled rule would be the drift nobody can see — a plain
    # casefold here once called a slug-form scope "unmatched" while both readers agreed fine. So the
    # copy is pinned to the same table the two readers are, and then used.
    def name_rule(a, b):
        left = "".join(ch for ch in str(a or "").strip().casefold() if ch.isalnum())
        right = "".join(ch for ch in str(b or "").strip().casefold() if ch.isalnum())
        return left != "" and left == right

    name_table_path = ROOT / "tools" / "tests" / "fixtures" / "guild-name-cases.json"
    name_table_text = read(name_table_path)
    check(name_table_text is not None,
          "tools/tests/fixtures/guild-name-cases.json exists (the guild-name contract)")
    name_cases = []
    if name_table_text is not None:
        try:
            name_cases = json.loads(name_table_text).get("cases") or []
        except ValueError as exc:
            check(False, f"the guild-name table parses as JSON: {exc}")
        check(isinstance(name_cases, list) and len(name_cases) >= 8,
              f"the guild-name table has cases to pin a rule ({len(name_cases) if isinstance(name_cases, list) else 'not a list'})")
        shaped = [c for c in name_cases if isinstance(c, dict) and "a" in c and "b" in c
                  and isinstance(c.get("equal"), bool) and str(c.get("why") or "")]
        check(len(shaped) == len(name_cases),
              f"every case carries a, b, a boolean equal and a why ({len(shaped)}/{len(name_cases)})")
        check(any(c["equal"] for c in shaped) and any(not c["equal"] for c in shaped),
              "the table pins both answers, so a rule that always returns one still fails")
        check(any("-" in str(c["a"]) or " " in str(c["a"]) for c in shaped if c["equal"]),
              "the table pins the slug/display pair, which is the whole reason the rule squashes")
        for case in shaped:
            check(name_rule(case["a"], case["b"]) == case["equal"],
                  f"this gate's own rule answers the table on {case['a']!r}/{case['b']!r} "
                  f"({case['why']})")
        # Both readers must actually consume it; a table nothing reads is a comment with an extension.
        check("guild-name-cases.json" in read(ROOT / "tools" / "tests" / "test_sidecar_phase_c.py"),
              "the sync's tests pin bnet.sync.same_guild to the guild-name table")
        check("guild-name-cases.json" in read(ROOT / ".pi" / "scripts" / "verify_search_detail.mjs"),
              "the browser harness pins js/state.js guildNameEquals to the guild-name table")

    if guild_scope_name:
        matched = sorted(g for g in seen_guilds if name_rule(guild_scope_name, g))
        check_soft(bool(matched),
                   f"the configured guild is one the roster/sidecars report ({guild_scope_name!r} selects "
                   f"{matched or 'nothing'} of {sorted(seen_guilds) or 'no guild names'})",
                   f"guild scope names {guild_scope_name!r}, which no sidecar or roster row reports under "
                   f"the shared name rule today — the site lists only the no-guild rows until someone "
                   f"joins ({sorted(seen_guilds) or 'none'})")
    # One path, two readers: a rename that reaches one side and not the other silently unscopes the
    # nightly (site keeps scoping, sync keeps adding other guilds' members).
    check('GUILD_CONFIG_FILE = DATA_DIR / "guild-config.json"' in CFG
          and "def included_guild(" in CFG,
          "bnet.config owns the guild-config path and the only reader of it")
    check("config.included_guild(" in SYNC,
          "the sync scopes its auto-add through config.included_guild (no second reader)")
    js_data = read(ROOT / "js" / "data.js")
    check("GUILD_CONFIG_PATH = 'data/guild-config.json'" in js_data
          and "setGuildScopeDefault(" in js_data,
          "js/data.js loads the same data/guild-config.json the sync reads")

    # --- secret scan ------------------------------------------------------------- #
    secrets = []
    if ENV.exists():
        for line in read(ENV).splitlines():
            _, _, value = line.partition("=")
            value = value.strip().strip('"').strip("'")
            if len(value) >= 6:
                secrets.append(value)
    scanned = {f"tools/bnet/{name}": text for name, text in sources.items()}
    # The unit tests run in CI with the credentials in the environment, and the
    # roster is the one data/ file a maintainer edits by hand: both are committed
    # surfaces, so both join the leak scan (a pasted secret in a fixture would
    # otherwise reach main through a path no gate read).
    scanned.update({f"tools/tests/{p.name}": read(p)
                    for p in sorted((ROOT / "tools" / "tests").glob("*.py"))})
    scanned.update({".github/workflows/sync-bnet.yml": read(WORKFLOW),
                    ".github/workflows/pages.yml": read(PAGES_WORKFLOW),
                    "tools/migrate_v2.py": read(ROOT / "tools" / "migrate_v2.py"),
                    # The v3 migration is committed tooling that touches the same artifacts, so it
                    # is scanned like the writer it reuses (the package itself is above).
                    "tools/migrate_v3.py": read(ROOT / "tools" / "migrate_v3.py"),
                    "data/guild-config.json": guild_config_text,
                    "data/characters.json": roster_text,
                    "data/battle-net-map.json": map_text,
                    "data/character-data.json": data_text,
                    "data/talent-trees.json": trees_text,
                    # Phase 5b: both icon maps are committed, publicly served, and
                    # written from response data, so they join every scan below.
                    "data/class-icons.json": class_icons_text,
                    "data/profession-icons.json": profession_icons_text,
                    # Schema v3: every detail document is its own committed, publicly served file,
                    # written from the same response data as the manifest row it belongs to. One
                    # entry per file (not one blob), so a hit names the character rather than a
                    # directory — and a file that vanished between the coverage rules above and here
                    # reads as a missing-text failure below rather than silently skipping.
                    **{f"data/character-data/{rid}.json": detail_texts[rid] for rid in sorted(detail_texts)}})
    for label, text in scanned.items():
        check(text is not None, f"{label} exists for the secret scan")
        if text is None:
            continue
        for secret in secrets:
            check(secret not in text, f"{label} contains no .env secret value")
        # The transport legitimately names the Authorization header; the committed
        # workflow and artifacts must not mention it at all.
        if not label.startswith("tools/"):
            check("Authorization" not in text, f"{label} contains no Authorization literal")
        check(not TOKEN_LITERAL_RE.search(text), f"{label} contains no hardcoded Basic/Bearer token value")

    # --- workflow shape ------------------------------------------------------------ #
    wf = scanned[".github/workflows/sync-bnet.yml"]
    if wf:
        # Comments legitimately discuss why there are no PR triggers; scan only
        # the YAML syntax, never the prose.
        trigger_section = "\n".join(ln for ln in wf.split("jobs:", 1)[0].splitlines()
                                    if not ln.lstrip().startswith("#"))
        check("schedule:" in trigger_section and "0 6 * * *" in trigger_section,
              "workflow schedules nightly at 06:00")
        check("workflow_dispatch:" in trigger_section, "workflow allows manual dispatch")
        check("pull_request" not in trigger_section, "workflow has no pull_request trigger")
        # Phase 2 (T2.4): the nightly stages an explicit allow-list of sync
        # artifacts only. It must never stage twink* paths — plans are written
        # by the planner's own Contents-API commit, not by the sync.
        staged = [ln for ln in wf.splitlines() if re.match(r"^\s*git add", ln)]
        check(bool(staged) and not any("twink" in ln for ln in staged),
              "nightly sync stages no twink* paths (plans are committed by the planner only)")
        check(not re.search(r"^\s*push:", trigger_section, flags=re.M), "workflow has no push trigger")
        check("lookup_name" in trigger_section and "force" in trigger_section,
              "workflow exposes lookup_name and force inputs")
        perms = re.search(r"^permissions:\n((?:[ \t]+\S.*\n)+)", wf, flags=re.M)
        check(perms is not None and [ln.strip() for ln in perms.group(1).splitlines() if ln.strip()] == ["contents: write"],
              "permissions block is exactly contents: write")
        check("secrets.BLIZZARD_CLIENT_ID" in wf and "secrets.BLIZZARD_CLIENT_SECRET" in wf,
              "both Blizzard secrets are referenced")
        env_lines = [ln for ln in wf.splitlines() if "secrets." in ln]
        check(all(re.match(r"^\s+BLIZZARD_CLIENT_(ID|SECRET):\s*\$\{\{\s*secrets\.", ln) for ln in env_lines),
              "every secrets.* reference is a BLIZZARD_* env assignment")
        check("skip ci]" in wf, "commit message carries [skip ci]")
        check("bnet-sync-bot" in wf, "commit step uses the bot identity")
        check("concurrency" in wf and "sync-bnet" in wf, "workflow declares the sync-bnet concurrency group")
        check("python3 -m bnet sync" in wf, "workflow runs the modular module entrypoint (python3 -m bnet sync)")
        check("PYTHONPATH=tools" in wf or re.search(r"working-directory:\s*tools", wf) is not None,
              "workflow makes the bnet package importable (PYTHONPATH=tools or working-directory: tools)")
        check("tools/sync_bnet.py" not in wf, "workflow no longer invokes the deleted tools/sync_bnet.py")
        add_lines = [ln for ln in wf.splitlines() if re.match(r"^\s*git add ", ln)]
        check(any("data/battle-net-map.json" in ln and "data/character-data.json" in ln for ln in add_lines),
              f"commit step adds both data/ artifacts ({add_lines})")
        # P5.B: the nightly must publish the two icon maps too, or the committed
        # files drift from the namespace the pair was written against (and the UI
        # joins them by name on every distribution bar).
        check(any("data/class-icons.json" in ln and "data/profession-icons.json" in ln for ln in add_lines),
              f"commit step adds both Phase 5b icon maps ({add_lines})")
        check(not re.search(r"git add (?:battle-net-map|character-data)\.json", wf),
              "commit step no longer adds the old root paths")

    # --- machine-owned commit scope: sync may commit ONLY data/ artifacts ------------ #
    # (the Phase 2 guard 'index.html unmodified vs HEAD' is obsolete since Phase 3
    # legitimately develops the UI; what must hold is that the sync workflow never
    # commits UI files — only the two data/ artifacts.)
    if wf:
        bad_adds = [ln for ln in wf.splitlines()
                    if re.match(r"^\s*git add ", ln)
                    and re.search(r"index\.html|\bjs/|\bcss/", ln)]
        check(not bad_adds, f"sync workflow never commits UI files ({bad_adds})")
        # Phase C (owner decision): the nightly is an approved ADDITIVE writer of the
        # roster, so the auto-added rows it resolved must reach main in the same commit as
        # the map and sidecar that cover them — otherwise the coverage gate
        # (set(map entries) == set(roster ids)) red-lines the very next run. The additive
        # invariant is gated above, against git HEAD, not here.
        check(any("data/characters.json" in ln for ln in add_lines),
              f"commit step adds the roster the auto-add may have grown ({add_lines})")
        # The scope is a human decision, so the nightly may read it and must never write it: a run
        # that adjusted its own filter could quietly narrow what a reviewer is able to see.
        check(not any("guild-config.json" in ln for ln in add_lines),
              f"the sync never commits the guild scope ({add_lines})")
        # …and an allowlist is only an allowlist if it stages nothing broader: `git add -A` or
        # `git add data/` satisfies the line above and commits the human's setting from a nightly run.
        # Schema v3 turns one sidecar file into a manifest PLUS a directory, and a DELETION is now
        # part of publishing it: when an id is demoted out of ``ok`` (or leaves the roster),
        # bnet.artifacts prunes its detail file in the same write, and the commit has to carry that
        # removal. A plain ``git add <dir>`` stages new and modified files but NOT deletions, so main
        # would keep serving the old gear list under a manifest that no longer names it — the orphan
        # the directory rule above fails the tree for. So exactly one path is staged with ``-A``, and
        # it is staged with its OWN targets, so the flag can only ever reach that directory.
        detail_adds = [ln for ln in add_lines
                       if "-A" in ln.split() and "data/character-data" in ln]
        check(bool(detail_adds),
              f"the commit step stages the detail directory with -A, so a pruned detail file is "
              f"part of the publication ({add_lines})")
        if detail_adds:
            # …and the WHY sits next to the flag, because ``-A`` in a workflow that holds a secret is
            # exactly the line a later reviewer would otherwise widen to ``git add -A .``.
            lines = wf.splitlines()
            index = lines.index(detail_adds[0])
            comment_block = []
            for previous in reversed(lines[:index]):
                if previous.lstrip().startswith("#"):
                    comment_block.append(previous.strip())
                elif previous.strip():
                    break
            reason = " ".join(reversed(comment_block)).lower()
            check("prun" in reason or "delet" in reason,
                  "the -A on the detail directory carries a comment saying why (a pruned detail "
                  f"file is part of the publication); nearest comment: {reason[:160]!r}")
        broad = []
        for ln in add_lines:
            args = ln.split("git add", 1)[1].split("#")[0].split()
            flags = [tok for tok in args if tok.startswith("-")]
            targets = [tok for tok in args if not tok.startswith('-')]
            # A directory-wide flag is allowed for precisely the detail directory and its manifest,
            # and for nothing else: no bare ``-A``, no ``-A .``, no ``-A data/``, and no target that
            # could reach the human-owned guild-config.json or a UI file.
            permitted_all_scope = bool(targets) and all(
                t in ("data/character-data", "data/character-data.json") for t in targets)
            if any(t in (".", "data") or t.endswith("/") for t in targets):
                broad.append(ln.strip())
            elif any(f in ("-A", "--all") for f in flags) and not permitted_all_scope:
                broad.append(ln.strip())
        check(not broad, f"the commit step stages explicit files only (the detail directory's -A "
                         f"excepted), no directory-wide add ({broad})")
    # Who may touch the path at all. A substring test for ".write" on the same line would pass
    # json.dump(doc, open(config.GUILD_CONFIG_FILE, "w")) and would pass p = config.GUILD_CONFIG_FILE
    # on one line followed by p.write_text(...) on the next — i.e. it would pass the two things it
    # claims to forbid. Naming the file is the surface, so the gate is on naming it.
    namers = [n for n in PKG_MODULES if "GUILD_CONFIG_FILE" in sources[n]]
    check(namers == ["config.py"],
          f"only bnet/config.py names the guild-config path at all ({namers})")
    writer_lines = [ln.strip() for ln in sources["config.py"].splitlines()
                    if "GUILD_CONFIG_FILE" in ln
                    and re.search(r"\.write|open\(|json\.dump|touch\(|mkdir", ln)]
    check(not writer_lines,
          f"bnet/config.py touches the guild-config path read-only ({writer_lines})")
    # Nothing in the browser may persist a data path anywhere. Storage keys are how a committed file
    # quietly becomes a second source of truth, so the gate is on the keys themselves rather than on a
    # guess at the shape of a write call: a key with a slash or a .json suffix means some module keeps
    # a copy of a committed artifact in localStorage.
    storage_keys = set()
    # Recursive: js/twink/*.js (the planner's own store.js) writes localStorage
    # too, and the persistence-boundary rule applies to nested modules.
    for js_module in sorted((ROOT / "js").rglob("*.js")):
        text = read(js_module) or ""
        for verb in ("setItem", "getItem", "removeItem"):
            # Parsed rather than regexed: the key is the first quoted argument, and there is no
            # reason to nest three quote styles inside one pattern to read it.
            for chunk in text.split(verb + "(")[1:]:
                stripped = chunk.lstrip()
                quote = stripped[:1]
                if quote in ("'", '"'):
                    storage_keys.add(stripped[1:].split(quote, 1)[0])
    check(not {k for k in storage_keys if ".json" in k or "/" in k},
          f"no js/ module uses a data path as a storage key ({sorted(storage_keys)})")

    # --- Phase C: the auto-add is pure, additive and sequenced before the write -------- #
    check(re.search(r"def plan\(roster_records, guilds", AUTOADD) is not None
          and "resolve.member_norm_key" in AUTOADD and "resolve.norm_slug" in AUTOADD,
          "bnet.autoadd exposes the pure plan and mirrors resolve.member_norm_key / norm_slug")
    check('AUTO_STATE = "pending"' in AUTOADD and '"track": AUTO_TRACK' in AUTOADD
          and 'AUTO_TRACK = "alts"' in AUTOADD,
          "an auto-added row is track alts with validation.state pending (the Phase C spec)")
    check("def write_roster(" in ARTIFACTS and '"schemaVersion": SCHEMA_VERSION' in
          body_of(ARTIFACTS, r"\ndef write_roster\((.*?)\n(?=\ndef |\Z)"),
          "the roster is written through the schemaVersion-2 envelope by artifacts.py")
    check("def roster_append_refusal(" in ARTIFACTS
          and "would mutate roster row" in ARTIFACTS
          and "would remove roster rows" in ARTIFACTS,
          "artifacts.py owns the additive-only roster guard (no mutation, no removal)")
    check("artifacts.roster_append_refusal(roster_before, roster_records)" in SYNC,
          "the sync proves the append additive against the rows it started with")
    check(SYNC.index("artifacts.roster_append_refusal(") < SYNC.index("artifacts.write_pair("),
          "a non-additive roster is refused before the artifact pair is written")
    check(SYNC.index("artifacts.write_pair(") < SYNC.index("artifacts.write_roster("),
          "the roster is only written once the artifact pair it must stay consistent with has landed")
    check("self.resolver.guild_lever(work, [r[\"id\"] for r in rows])" in SYNC,
          "auto-added ids are resolved through the guild lever in the same run that created them")

    # --- caching mechanism (amendment 3) --------------------------------------------- #
    check("If-Modified-Since" in SYNC_TEXT, "sync package sends If-Modified-Since")
    check("If-None-Match" not in SYNC_TEXT,
          "sync package never sends If-None-Match (no response has ever carried an ETag)")

    # --- budgets ---------------------------------------------------------------------- #
    check(re.search(r"MAX_REQUESTS\s*=\s*2500", CFG) is not None, "sync per-run cap stays MAX_REQUESTS = 2500")
    check(re.search(r"REQUEST_BUDGET\s*=\s*300", CFG) is not None, "probe budget stays REQUEST_BUDGET = 300")
    check("config.MAX_REQUESTS" in HTTP, "the request cap is enforced from the single config value")

    # --- H1: credentialed requests are host-pinned and never follow redirects -------- #
    origin = re.search(r"ALLOWED_API_ORIGIN_RE\s*=\s*re\.compile\((.*?)\)\n", CFG, flags=re.S)
    allow = origin.group(1) if origin else ""
    check(origin is not None and "https" in allow and "us\\.battle\\.net" in allow
          and "us\\.api\\.blizzard\\.com" in allow and "^" in allow,
          "config defines an anchored https host allowlist for both Blizzard origins")
    get_body = body_of(HTTP, r"\n    def get\(self, url\):(.*?)\n    def ")
    check(get_body != "" and "require_allowed_url(" in get_body,
          "Client.get enforces the host allowlist before any credentialed send")
    mint_body = body_of(HTTP, r"\n    def mint_token\(self, reason\):(.*?)\n    def ")
    check(mint_body != "" and "require_allowed_url(config.TOKEN_URL" in mint_body,
          "token mint (the other credentialed send path) is allowlist-checked too")
    check("urllib.request.urlopen(" not in PKG_TEXT,
          "no request bypasses the hardened opener (no bare urlopen left anywhere in the package)")
    check(re.search(r"class\s+_NoRedirectHandler\(urllib\.request\.HTTPRedirectHandler\)", HTTP) is not None,
          "http defines a redirect-suppressing HTTPRedirectHandler subclass")
    check(re.search(r"def redirect_request\([^)]*\):\s*\n\s+return None", HTTP) is not None,
          "redirect_request returns None, so a 3xx is reported instead of followed with credentials")
    check("NO_REDIRECT_OPENER.open(" in HTTP, "send() dispatches through the no-redirect opener")

    # --- Phase B: the uncredentialed HEAD path, host-pinned like everything else --- #
    # A derived URL is the one value in this pipeline that no endpoint ever returned,
    # so the probe that turns it into a publishable render is a security-relevant send:
    # it must be a real HEAD, must go out uncredentialed (the token belongs to the two
    # API origins, and the render host is neither), must be pinned to the render host
    # before the socket opens, and must count against the same per-run cap.
    head_body = body_of(HTTP, r"\n    def head\(self, url\):(.*?)\nclass ProbeResponse:")
    check(head_body != "" and 'method="HEAD"' in head_body,
          "Client.head sends an actual HEAD, not a GET with the body discarded")
    check(head_body != "" and "send(request)" in head_body,
          "the HEAD probe goes through send(), so the no-redirect opener owns it")
    check(head_body != "" and "require_allowed_asset_url(" in head_body,
          "the HEAD probe is host-pinned to the asset allowlist before it is sent")
    # Quoted, because the method's own docstring is the place that explains the rule
    # and the word may appear there in prose; a header entry is what would matter.
    check(head_body != "" and '"Authorization"' not in head_body and "Bearer " not in head_body
          and "mint_token" not in head_body,
          "no credential is ever attached to, and no token minted for, a render-host HEAD")
    check(head_body != "" and "config.MAX_REQUESTS" in head_body
          and "config.USER_AGENT" in head_body and "config.REQUEST_SPACING_S" in head_body,
          "the HEAD probe honours the per-run cap, the UA and the pacing like a GET does")
    check(AVATAR_SUFFIX and FULL_RENDER_SUFFIX,
          f"the render-suffix swap is declared in config and read here "
          f"(avatar={AVATAR_SUFFIX!r} -> render={FULL_RENDER_SUFFIX!r})")
    derive_body = body_of(FETCH, r"\ndef derive_full_render_url\(avatar_url\):(.*?)\ndef ")
    check(derive_body != "" and "config.AVATAR_ASSET_SUFFIX" in derive_body
          and "config.FULL_RENDER_ASSET_SUFFIX" in derive_body
          and "safe_artifact_url(" in derive_body,
          "derive_full_render_url is a config-declared suffix swap whose result clears the H2 validator")
    check(derive_body != "" and ".endswith(" in derive_body and "return None" in derive_body,
          "a suffix miss returns None — the derivation cannot invent a URL")
    probe_body = body_of(FETCH, r"\n    def full_render_url\(self, avatar_url, character_id=None\):(.*?)\n    def ")
    check(probe_body != "" and "self.client.head(" in probe_body and "== 200" in probe_body,
          "only an explicit HTTP 200 on the derived URL publishes media.fullRender")
    check('media_block["fullRender"] = self.full_render_url(' in FETCH,
          "media.fullRender is written in the media enrichment path, next to the avatar "
          "it was derived from (URL or explicit null, never a placeholder)")

    # --- H2: response-derived URLs are validated before they are persisted ----------- #
    check('startswith("http")' not in SYNC_TEXT,
          "canonical_href no longer accepts any string that starts with http")
    href_guard = body_of(FETCH, r"\ndef canonical_href\(payload\):(.*?)\ndef ")
    check(href_guard != "" and "PROFILE_HREF_RE.match(" in href_guard,
          "canonical_href validates against the profile URL shape")
    check('safe_artifact_url(href, "href")' in ARTIFACTS,
          "shared validator gates every href write site (map entry builder)")
    check('safe_artifact_url(icon, "iconUrl")' in FETCH,
          "shared validator gates the iconUrl write site (render host only)")
    # --- Phase 4a: the two new icon routes are config-declared and share that gate --- #
    # notes §10: profession and playable-class icons both answer at the
    # /data/wow/media/<kind>/{id} prefix form, so the paths belong in config (one
    # place to re-verify after a patch) and the values go through icon_for, which is
    # the function that applies safe_artifact_url and the cache/dedup rules.
    check('PROFESSION_MEDIA_PATH = "/data/wow/media/profession/{profession_id}"' in CFG,
          "profession icon route is the config-declared /media prefix form (§10)")
    check('PLAYABLE_CLASS_MEDIA_PATH = "/data/wow/media/playable-class/{class_id}"' in CFG,
          "playable-class icon route is the config-declared /media prefix form (§10)")
    check(not re.search(r"RACE_MEDIA_PATH|PLAYABLE_RACE", CFG)
          and '"raceIconUrl"' not in FETCH,
          "no race-media endpoint or write site exists in the shipped code (§10 proved every "
          "shape unrouted, so the sync publishes no raceIconUrl key at all)")
    icon_gate = body_of(FETCH, r"\n    def static_media_icon\(self, path, surface, w, \*\*identifiers\):(.*?)\n    def ")
    check("self.icon_for(" in icon_gate,
          "the new icon routes reach the shared icon_for gate (cache reuse + H2 validator), "
          "instead of each writing a URL of its own")
    check('out["classIconUrl"] = self.class_icon(' in FETCH,
          "the class icon is written where the profile identity was extracted, not elsewhere")
    check('malformed' in body_of(FETCH, r"\ndef extract_identity\(profile\):(.*?)\ndef "),
          "extract_identity reports malformed race/class refs instead of storing or dumping them")
    # --- Phase 5b: the two static icon maps are config-declared and gated ------- #
    # Same discipline as §10's icon routes: paths live in config, the fetch goes
    # through the shared media gate (so safe_artifact_url is the only writer of a
    # URL), refusals are reported per entry, and the artifact envelope is written in
    # exactly one place.
    check('CLASS_ICON_FILE = DATA_DIR / "class-icons.json"' in CFG
          and 'PROFESSION_ICON_FILE = DATA_DIR / "profession-icons.json"' in CFG,
          "both icon-map artifact paths are declared in config (one place to re-verify after a patch)")
    check('PROFESSION_INDEX = "/data/wow/profession/index"' in CFG,
          "the profession dictionary index route is config-declared (§11: static ns, names and ids only)")
    check('"profession_index"' in CFG,
          "the profession index joins the schema-drift tripwires like every other load-bearing surface")
    check(re.search(r"ICON_MAP_KEY_MAX\s*=\s*64", CFG) is not None,
          "the icon-map key ceiling is the single config value (64)")
    check(re.search(r"def write_icon_map\(path, static_namespace, icons, \*, dry_run\):", ARTIFACTS) is not None
          and re.search(r"def load_previous_icon_map\(path\):", ARTIFACTS) is not None,
          "artifacts.py owns the icon-map envelope (single writer, the talent-tree pattern)")
    check("fetch.icon_entry(value)" in ARTIFACTS and "fetch.icon_map_key(name)" in ARTIFACTS,
          "a carried-over icon entry is re-validated (render-host gate + key gate) before it is rewritten")
    icon_map_body = body_of(FETCH, r"\n    def icon_map\(self, \*,(.*?)\n    def ")
    check(icon_map_body != "" and "self.static_media_icon(" in icon_map_body,
          "both icon maps fetch through the shared §10 media gate (cache reuse + H2 validator) "
          "instead of writing a URL of their own")
    check(icon_map_body != "" and icon_map_body.count("note_icon_map_failure") >= 3,
          "every refused icon-map entry gets its own reported line (the feature_failures pattern)")
    check("return {}, 0, 0" in icon_map_body,
          "a failed index read yields an empty map, which the caller never writes over the committed file")
    check(re.search(r"def icon_map_key\(raw\):", FETCH) is not None
          and "JS_OBJECT_KEY_HAZARDS" in FETCH and "config.ICON_MAP_KEY_MAX" in FETCH
          and '"://" in name' in FETCH,
          "an index name passes an artifact-key gate (bounded, printable, no Object.prototype hazard) "
          "before it can become a map key")
    check(re.search(r"def icon_entry\(value\):", FETCH) is not None
          and body_of(FETCH, r"\ndef icon_entry\(value\):(.*?)\ndef ").count("safe_artifact_url") == 1,
          "icon entries are gated by the shared safe_artifact_url validator")
    check("self.refresh_icon_maps(" in SYNC and "if not icons:" in SYNC,
          "the sync rebuilds both maps once per run, after the pair lands, and never writes an empty one")

    check(re.search(r"def redact_foreign_urls\(text\):", HTTP) is not None
          and re.search(r"def redact\(value\):\s*\n\s*if isinstance\(value, str\):\s*\n\s*return redact_foreign_urls\(", HTTP)
          is not None,
          "redact() withholds non-Blizzard URLs from notes, logs and artifacts alike")

    # --- H3: derived credential forms are registered with the redactor --------------- #
    check(re.search(r"class Redactor:.*?\n    def register\(self, value\):", HTTP, flags=re.S) is not None,
          "Redactor exposes a public register() for derived credential forms")
    forms_body = body_of(HTTP, r"\ndef register_mint_forms\(client_id, client_secret\):(.*?)\ndef ")
    check(forms_body != "" and "REDACTOR.register(basic)" in forms_body,
          "the base64 client_id:client_secret pair is registered with the redactor")
    check(forms_body != "" and "quote_plus" in forms_body, "URL-encoded credential forms are registered too")
    check("register_mint_forms(" in mint_body, "sync token mint registers its derived forms")
    probe_mint = body_of(HTTP, r"class ProbeHttp:.*?\n    def mint_token\(self, reason\):(.*?)\n    def ")
    check("register_mint_forms(" in probe_mint, "probe token mint registers its derived forms too")

    # --- H4: mass-flip floor blocks the write ---------------------------------------- #
    floor = re.search(r"ok_prev\s*>=\s*3.*?ok_now\s*\*\s*2\s*<\s*ok_prev", ARTIFACTS, flags=re.S)
    check(floor is not None, "mass-flip floor (ok_prev >= 3 and ok_now * 2 < ok_prev) is present in the writer")
    write_pair = body_of(ARTIFACTS, r"\ndef write_pair\((.*?)\n(?=\ndef |\Z)")
    check(write_pair != "" and "mass_flip" in write_pair
          and write_pair.index("mass_flip") < write_pair.index("write_map("),
          "the floor is evaluated before the artifacts are written (inside the single writer)")
    # The orchestrator still pre-checks so the refusal prints with its run summary,
    # but it asks the artifacts layer for the verdict: the ok_prev/ok_now counting
    # existing twice is how a caller-side floor silently drifts from the real one.
    check("artifacts.mass_flip_refusal(" in SYNC and "ok_prev" not in SYNC,
          "the H4 criterion is computed in exactly one place (sync.py counts no ok rows itself)")
    check("amendment 8" in ARTIFACTS,
          "the floor documents the upstream-404 rationale it exists for (amendment 8)")

    # --- single writer of both artifacts --------------------------------------------- #
    writers = [n for n in PKG_MODULES if n != "artifacts.py"
               and ("config.MAP_FILE" in sources[n] or "config.DATA_FILE" in sources[n]
                    or "config.DETAIL_DIR" in sources[n])]
    check(not writers,
          f"artifacts.py is the only module that writes the data artifacts, the manifest included "
          f"(writers: {writers})")
    # One rule, three readers, ONE name: bnet.config owns the detail directory, the manifest's
    # ``detail`` strings and js/data.js's rebuild all come from it, and a rename that reaches two of
    # the three is a manifest of 404s. The gate therefore pins the constant, the path built from it,
    # the string the writer emits, and the reader's copy of the directory name.
    check(re.search(r'DETAIL_DIR_NAME\s*=\s*"character-data"', CFG) is not None
          and re.search(r"DETAIL_DIR\s*=\s*DATA_DIR\s*/\s*DETAIL_DIR_NAME", CFG) is not None
          and re.search(r'DATA_FILE\s*=\s*DATA_DIR\s*/\s*f"\{DETAIL_DIR_NAME\}\.json"', CFG) is not None,
          "config.py declares DETAIL_DIR, DETAIL_DIR_NAME and DATA_FILE from ONE constant "
          "(the manifest path and the directory it names cannot be moved separately)")
    check(DETAIL_DIR_NAME == "character-data" and DETAIL_DIR.name == DETAIL_DIR_NAME,
          f"this gate reads the detail directory the package writes ({DETAIL_DIR_NAME!r})")
    # The id is used as a FILESYSTEM path component as well as a URL, and roster.py only requires a
    # non-empty string, so the writer checks the charset instead of trusting the auto-adder's habit of
    # 13 digits. Pinned here, and pinned equal to the reader's charset below: a guard on one side only
    # is a manifest the writer emits and the browser refuses (or the reverse).
    check('def detail_ref(rid):' in ARTIFACTS
          and 'DETAIL_ID_RE = re.compile(r"[A-Za-z0-9_-]{1,64}")' in ARTIFACTS
          and 'if not DETAIL_ID_RE.fullmatch(text)' in ARTIFACTS
          and 'f"{config.DETAIL_DIR_NAME}/{text}.json"' in ARTIFACTS,
          "bnet.artifacts owns the detail-pointer string: built from config's directory name and a "
          "roster id that must match a single safe path segment (never caller-supplied text, never an "
          "unvalidated id as a path component)")
    js_detail = read(ROOT / "js" / "data.js") or ""
    check("const DETAIL_SUBDIR = 'character-data';" in js_detail
          and "DETAIL_DIR + DETAIL_SUBDIR + '/' + encodeURIComponent(String(id)) + '.json'" in js_detail,
          "js/data.js rebuilds the same detail path from the same directory name the writer uses, "
          "and refuses a manifest value that disagrees with the id-derived path")
    js_id_class = re.search(r"\[A-Za-z0-9_-\]\{(\d+),(\d+)\}", js_detail)
    check(js_id_class is not None
          and js_id_class.group(0) == re.search(r"\[A-Za-z0-9_-\]\{(\d+),(\d+)\}", ARTIFACTS).group(0),
          "the writer's id charset and js/data.js's accepted detail basename are the SAME class "
          "(a guard on one side only is a manifest the writer emits and the browser refuses)")
    check("def write_json(path, payload):" in ARTIFACTS and "http.redact(payload)" in ARTIFACTS,
          "the artifact writer passes every value through redact() before it hits disk")

    # --- lifecycle: trusted slugs are never re-resolved ------------------------------- #
    check(re.search(r"def confirmed_slug\(rec\):", ROSTER_MOD) is not None
          and re.search(r"def is_trusted\(rec\):", ROSTER_MOD) is not None,
          "roster exposes the confirmedSlug / validated trust helpers")
    check("roster.is_trusted(rec)" in RESOLVE and "roster.trusted_slug(rec, prev)" in RESOLVE,
          "resolve consults the trust rule before any name resolution")
    check('note="user-confirmed"' in RESOLVE, "a trusted row keeps the confirmed slug with note user-confirmed")
    check(re.search(r"def roster_records\(document\):", ROSTER_MOD) is not None
          and '"characters"' in ROSTER_MOD,
          "roster reads both the v1 array and the v2 {schemaVersion, characters} envelope")

    # --- lifecycle: a reviewer's note forces needs_review -------------------------------------- #
    note_body = body_of(ROSTER_MOD, r"\ndef reported_note\(rec\):(.*?)\ndef ")
    check(re.search(r"def reported_note\(rec\):", ROSTER_MOD) is not None
          and 'v.get("state") == "validated"' in note_body,
          "roster reads validation.note, and a validated row clears the report")
    entry_body = body_of(RESOLVE, r"\ndef reported_note_entry\(rec, entry\):(.*?)\n# ")
    check(re.search(r"def reported_note_entry\(rec, entry\):", RESOLVE) is not None
          and 'rec, "needs_review"' in entry_body and 'note=note' in entry_body
          and 'slug=entry.get("slug")' in entry_body,
          "resolve forces a reported row to needs_review, note passed through and slug kept")
    check("self.resolver.apply_reported_notes(work, ordered_ids)" in SYNC,
          "the nightly sync applies the reported-note rule on every run")
    check("resolve.reported_note_entry(rows[0], entry)" in SYNC,
          "the single-row lookup path applies the same rule (a lookup is a sync run too)")
    check(re.search(r"REPORT_NOTE_MAX\s*=\s*240", ROSTER_MOD) is not None
          and re.search(r"REVIEW_NOTE_MAX = 240", read(ROOT / "js" / "detail.js") or "") is not None,
          "the note cap is 240 in the sync and in the UI form that writes it")

    # --- lifecycle: ambiguous verdicts exist and are candidate-bearing ---------------- #
    check('def ambiguous_entry(' in ARTIFACTS and '"ambiguous"' in ARTIFACTS,
          "artifacts define the ambiguous verdict (slug null, candidates populated)")
    check("artifacts.ambiguous_entry(" in RESOLVE, "resolve emits ambiguous verdicts instead of picking")
    check("def candidate_entry(" in ARTIFACTS and '"candidates": list(candidates or [])' in ARTIFACTS,
          "every map entry emits the v2 candidates list")

    # --- provenance -------------------------------------------------------------------- #
    check('def triggered_by(' in ARTIFACTS and 'GITHUB_EVENT_NAME' in ARTIFACTS and 'GITHUB_ACTOR' in ARTIFACTS,
          "triggeredBy resolves schedule / GITHUB_ACTOR / manual from the runner environment")
    check("triggered_by_value=artifacts.triggered_by()" in SYNC,
          "the sync run records provenance on the sidecar it writes")

    # --- workflow: verify gate runs between sync and commit -------------------------- #
    if wf:
        steps = workflow_steps(wf)
        joined = [f"{name}\n{body}" for name, body in steps]
        test_at = next((i for i, t in enumerate(joined) if "unittest" in t or "test_bnet_phase2" in t), None)
        sync_at = next((i for i, t in enumerate(joined) if "-m bnet sync" in t), None)
        verify_at = next((i for i, t in enumerate(joined) if "verify_sync_artifacts.py" in t), None)
        commit_at = next((i for i, t in enumerate(joined) if "git commit" in t), None)
        check(test_at is not None, "workflow runs the offline unit tests as a step")
        check(sync_at is not None, "workflow has a step that runs python3 -m bnet sync")
        check(verify_at is not None, "workflow runs .pi/scripts/verify_sync_artifacts.py as a step")
        check(commit_at is not None, "workflow has a commit step")
        check(test_at is not None and sync_at is not None and verify_at is not None and commit_at is not None
              and test_at < sync_at < verify_at < commit_at,
              f"step order is test -> sync -> verify -> commit (got test={test_at} sync={sync_at} "
              f"verify={verify_at} commit={commit_at})")
        if test_at is not None:
            # The unit tests are the one step that must never need a credential:
            # they exercise the redactor/allowlist offline, before the sync step is
            # ever handed the Blizzard secrets.
            check("secrets." not in joined[test_at] and "if:" not in joined[test_at]
                  and "continue-on-error" not in joined[test_at],
                  "the unit-test step is unconditional, skippable-by-nothing and secret-free")
        timeout = re.search(r"^(\s*)timeout-minutes:(\s*)(\d+)\s*$", wf, flags=re.M)
        check(timeout is not None and int(timeout.group(3)) == 15 and len(timeout.group(1)) == 4,
              f"the sync job declares job-level timeout-minutes: 15 so a hung run cannot hold "
              f"the concurrency group forever (found: {timeout.group(0).strip() if timeout else 'none'})")
        if verify_at is not None:
            check("if:" not in joined[verify_at] and "continue-on-error" not in joined[verify_at],
                  "the verify gate cannot be skipped or tolerated (no if:/continue-on-error)")

    # --- pages.yml: the static deploy workflow (design §4) -------------------------- #
    # Phase 4 replaces the Tailwind Play CDN with a Pages deploy. This workflow holds
    # no credential, so its own posture is the reviewable surface: no PR trigger, the
    # three deploy-pages scopes and nothing else, one pinned build step, an explicit
    # allow-list bundle, and the official upload/deploy actions.
    pages = scanned[".github/workflows/pages.yml"]
    if pages is not None:
        # Comments explain why the deploy reacts to a push; scan the YAML only.
        ptrig = "\n".join(ln for ln in pages.split("jobs:", 1)[0].splitlines()
                          if not ln.lstrip().startswith("#"))
        check("pull_request" not in ptrig, "pages.yml has no pull_request trigger")
        check(re.search(r"^\s*push:", ptrig, flags=re.M) is not None
              and re.search(r"branches:\s*\[main\]", ptrig) is not None,
              "pages.yml deploys on push to main (the path the sync's [skip ci] commit skips)")
        check("workflow_run:" in ptrig and 'workflows: ["Sync Battle.net data"]' in ptrig
              and re.search(r"types:\s*\[completed\]", ptrig) is not None
              and len(re.findall(r"branches:\s*\[main\]", ptrig)) >= 2,
              "pages.yml chains off the sync-bnet workflow_run (completed, main)")
        check("workflow_dispatch:" in ptrig, "pages.yml allows manual dispatch")
        check("secrets." not in pages and "secrets:" not in pages,
              "pages.yml references no secret: a static build needs none")
        pairs = set(permission_pairs(pages))
        allowed = {("contents", "read"), ("pages", "write"), ("id-token", "write")}
        check(bool(pairs) and pairs <= allowed,
              f"pages.yml permissions are minimal ({sorted(allowed)} at most; found {sorted(pairs)})")
        check(("pages", "write") in pairs and ("id-token", "write") in pairs,
              "pages.yml grants the pages:write + id-token:write actions/deploy-pages authenticates with")
        check(("contents", "write") not in pairs and "permissions: write" not in pages
              and "read-all" not in pages,
              "pages.yml can never push: no contents:write and no permissions shorthand")
        check(re.search(r"npx --yes tailwindcss@3\.4\.\d+", pages) is not None,
              "pages.yml builds with the pinned v3 Tailwind CLI (v3-style tailwind.config.js)")
        check("-c tailwind.config.js" in pages and "-o css/tailwind.css" in pages
              and "--minify" in pages,
              "the Tailwind step compiles tailwind.config.js to css/tailwind.css with --minify")
        check(re.search(r"wc -c < css/tailwind\.css", pages) is not None and "10240" in pages,
              "a stub-sized stylesheet fails the build instead of deploying an unstyled site")
        check(re.search(r"^\s*path:\s*_site\s*$", pages, flags=re.M) is not None
              and not re.search(r"^\s*path:\s*\.\s*$", pages, flags=re.M),
              "the Pages artifact is the assembled _site bundle, never the repository root")
        # Phase B: assets/silhouettes/*.svg is the one published asset path, and it is
        # published as a flat glob of SVGs only — the allow-list gains that exact shape and
        # nothing wider, so a future `cp -r assets _site/assets` (or any other asset tree)
        # still trips this check.
        copied = [ln.strip() for ln in pages.splitlines() if re.match(r"^\s*cp ", ln)]
        # Phase 1 (Gulch -> twink): the bundle gains twink.html, js/twink/*.js and the
        # data/twink/ tree (depth-1 JSON + classes/*.json). The allow-list names those
        # exact shapes and nothing wider — a recursive `cp -r data/twink` would publish
        # the tree by accident rather than by decision, so it is not permitted here.
        check(bool(copied)
              and all(re.search(r"(index\.html|twink\.html|css/\*\.css|js/\*\.js"
                                r"|js/twink/\*\.js|data/\*\.json"
                                r"|data/twink/\*\.json|data/twink/classes/\*\.json"
                                r"|assets/silhouettes/\*\.svg"
                                r"|-r data/character-data _site/data)", ln) for ln in copied),
              f"the bundle copies only index.html, twink.html, css/, js/, js/twink/, data/, "
              f"data/twink/, data/twink/classes/, data/character-data/ and "
              f"assets/silhouettes/*.svg ({copied})")
        # Schema v3, and the one failure mode the allow-list above cannot catch on its own:
        # ``cp data/*.json _site/data/`` is a DEPTH-1 glob. It copies the manifest and stops — a
        # directory called ``character-data`` is not a ``*.json`` — so without the explicit recursive
        # copy the site would deploy a manifest whose every ``detail`` pointer 404s, and every modal
        # would silently lose its gear, stats, talents, professions, reputations and renders. No gate
        # but this one notices: the manifest alone is valid, the site alone is servable, and the
        # degradation is designed to be quiet.
        check(any(re.search(r"cp\s+-r\s+data/character-data\s+_site/data", ln) for ln in copied),
              f"pages.yml copies the per-character detail directory (the depth-1 data/*.json glob "
              f"cannot reach it) ({copied})")
        check(any(re.search(r"cp\s+data/twink/\*\.json\s+_site/data/twink", ln) for ln in copied)
              and any(re.search(r"cp\s+data/twink/classes/\*\.json\s+_site/data/twink/classes", ln) for ln in copied),
              f"pages.yml copies the twink planner data (core/consumables/match-maps + classes/) "
              f"({copied})")
        # The listing that publishes the bundle has to stay meaningful under the split: it is the only
        # place a reader of the deploy log can see WHICH detail files shipped, which is what an
        # orphan-or-missing report is argued from.
        check(re.search(r"find\s+_site\s+-type\s+f\s*\|\s*sort", pages) is not None,
              "pages.yml still lists the assembled bundle's files (find _site -type f | sort)")
        for forbidden in ("docs", "tools", ".pi", "armory-tasks.md", "pi-warden.md"):
            check(not re.search(rf"cp[^\n]*{re.escape(forbidden)}", pages),
                  f"the bundle never publishes the maintainer-facing {forbidden}/")
        # Phase B, the one failure mode the copy allow-list above cannot catch on its own: the
        # doll's silhouette is a CSS background layer rather than an <img>, so nothing resolves it
        # at run time — a missing <img> 404s visibly, a missing background-image simply paints
        # nothing. Renaming generic.svg, or moving it off the published asset path, would ship a
        # site of empty paper-doll boxes with every other gate green. The published-path half of
        # that rule therefore belongs to the doll's own background reference and to nothing else
        # (E2); every other url() in a shipped stylesheet is held to resolve on disk, if it names
        # a file at all.
        css_sheets = {sheet.name: read(sheet) or ""
                      for sheet in sorted((ROOT / "css").glob("*.css"))}
        css_urls = sorted({ref for text in css_sheets.values() for ref in css_url_refs(text)})
        check(bool(css_urls), "the shipped stylesheets reference at least one asset url")
        published_dir = (ROOT / "assets" / "silhouettes").resolve()
        for ref in css_urls:
            target = css_ref_target(ref)
            if target is None:
                continue
            check(target.is_file(), f"css url({ref}) resolves to a file that exists")
        # The doll's own reference, read out of the rule that uses it rather than guessed from
        # the file list: keeping it tied to ``.wow-doll-figure`` is what stops the published-path
        # gate from going vacuous if someone moves the background somewhere the gate cannot see.
        doll_refs = sorted({ref for text in css_sheets.values()
                            for ref in doll_figure_background_refs(text)})
        check(bool(doll_refs),
              "the paper doll still paints a CSS background silhouette "
              "(.wow-doll-figure declares a background url, so the published-path rule below "
              "has something to check)")
        for ref in doll_refs:
            target = css_ref_target(ref)
            check(target is not None and target.suffix == ".svg"
                  and target.parent == published_dir,
                  f"the doll silhouette url({ref}) sits on the assets/silhouettes/ path the copy "
                  "step publishes")
        check("actions/upload-pages-artifact@v" in pages and "actions/deploy-pages@v" in pages
              and "actions/configure-pages@v" in pages,
              "deploy goes through the official configure-pages + upload-pages-artifact + deploy-pages actions")
        check(re.search(r"environment:\s*\n\s+name:\s*github-pages", pages) is not None
              and "steps.deployment.outputs.page_url" in pages and "needs: build" in pages,
              "the deploy job waits for build, uses the github-pages environment and exports page_url")
        job_names = re.findall(r"^  ([a-zA-Z][\w-]*):\s*$", pages.split("jobs:", 1)[1], flags=re.M)
        timeouts = re.findall(r"^    timeout-minutes:\s*(\d+)\s*$", pages, flags=re.M)
        check(len(job_names) >= 2 and len(timeouts) == len(job_names),
              f"every pages.yml job declares timeout-minutes (jobs={job_names}, timeouts={timeouts})")
        check("head_sha" in pages and re.search(r"default branch", pages, flags=re.I) is not None,
              "pages.yml documents why a workflow_run deploy takes the default-branch head "
              "(the synced commit) rather than workflow_run.head_sha")
        # Step order across the workflow: compile, then gate the compile, then stage
        # the bundle, then hand it to Pages. A swapped pair (upload before build) would
        # publish the committed stub instead of the generated stylesheet.
        def at(pattern):
            m = re.search(pattern, pages, flags=re.M)
            return pages[:m.start()].count("\n") if m else None
        tw_at, gate_at, stage_at, upload_at, deploy_at = (
            at(r"npx --yes tailwindcss@"), at(r"wc -c < css/tailwind\.css"),
            at(r"mkdir -p _site"), at(r"actions/upload-pages-artifact@"),
            at(r"actions/deploy-pages@"))
        check(None not in (tw_at, gate_at, stage_at, upload_at, deploy_at)
              and tw_at < gate_at < stage_at < upload_at < deploy_at,
              f"step order is tailwind -> size gate -> stage -> upload -> deploy "
              f"(got {tw_at}, {gate_at}, {stage_at}, {upload_at}, {deploy_at})")

    # The vocabulary gate must be able to see anything at all: a silently empty
    # vocabulary would soft-pass every row forever, so it is a hard requirement.
    check(bool(CLASS_VOCAB) and bool(RACE_VOCAB),
          f"pi-warden vocabularies loaded from js/ (classes={len(CLASS_VOCAB)}, "
          f"races={len(RACE_VOCAB)})")
    print(f"\n{passes} passed, {len(fails)} failed")
    if notes:
        print(f"{len(notes)} NOTE(S) (reported facts, not counted as assertions):")
        for item in notes:
            print(f"  ~ {item}")
    if warnings:
        print(f"{len(warnings)} WARNING(s) (advisory, not failures):")
        for item in warnings:
            print(f"  ! {item}")
    if fails:
        print("FAILED CHECKS:")
        for item in fails:
            print(f"  - {item}")
    return 1 if fails else 0


if __name__ == "__main__":
    sys.exit(main())
