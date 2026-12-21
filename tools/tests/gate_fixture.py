"""Deterministic character artifacts for tests that execute the real sync gate.

The committed roster and Battle.net sidecars are machine-owned and can legitimately be
between a tracker edit and the next sync. Tests for the gate must not inherit that state:
a stale id or a newly validated row would fail the unit-test step before the sync had a
chance to reconcile it. This helper replaces only the character-owned files in a copied
repository with a small, internally consistent fixture. Source, workflow, and reference
data remain the files under test.
"""

import shutil
from pathlib import Path

from bnet import artifacts, resolve

FIXED_TIME = "2026-01-01T00:00:00Z"
GUILD_NAME = "Flowmasters"
VALIDATED_OK_ID = "1000000000001"
DIRECT_OK_ID = "1000000000002"
NOT_FOUND_ID = "1000000000003"


def write_json(path, payload):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(artifacts.dumps(payload), encoding="utf-8")


def roster_row(rid, name, track, role, role_sec, race, character_class, prof1, prof2, **extra):
    row = {
        "id": rid,
        "player": "fixture",
        "name": name,
        "track": track,
        "role": role,
        "roleSec": role_sec,
        "race": race,
        "class": character_class,
        "prof1": prof1,
        "prof2": prof2,
    }
    row.update(extra)
    return row


def install_gate_fixture(tree):
    """Replace ``tree/data`` character artifacts with three consistent synthetic rows.

    The fixture contains one validated/confirmed ok row, one unvalidated/direct ok row,
    and one not-found row. Those shapes cover the gate tests without depending on any
    real character remaining in the guild roster.
    """
    tree = Path(tree)
    rows = [
        roster_row(
            VALIDATED_OK_ID, "Alpha One", "flowmasters", "DPS", "Healer",
            "Tauren", "Druid", "Mining", "Herbalism",
            validation={
                "state": "validated",
                "confirmedSlug": "alpha-one",
                "reviewedBy": "fixture",
                "reviewedAt": FIXED_TIME,
            },
        ),
        roster_row(
            DIRECT_OK_ID, "Beta Two", "family", "Tank", "DPS",
            "Undead", "Mage", "Alchemy", "Enchanting", guild=GUILD_NAME,
        ),
        roster_row(
            NOT_FOUND_ID, "Gamma Three", "alts", "None", "None",
            "Orc", "Warrior", "Blacksmithing", "Skinning",
        ),
    ]

    entries = {}
    records = {}
    for row in rows:
        rid = row["id"]
        if rid == NOT_FOUND_ID:
            entries[rid] = artifacts.map_entry(
                row, "not_found", note="synthetic fixture: unresolved")
            records[rid] = {"status": "not_found", "fetchedAt": FIXED_TIME}
            continue

        slug = resolve.norm_slug(row["name"])
        href = resolve.character_url(slug)
        validated = rid == VALIDATED_OK_ID
        first, surname = row["name"].split(" ", 1)
        payload = {"name": first, "surname": surname}
        entries[rid] = artifacts.ok_entry(
            row,
            slug=slug,
            href=href,
            payload=payload,
            matched_form="lower_hyphen",
            mapped_via="confirmed" if validated else "direct",
            note="user-confirmed" if validated else None,
        )
        full = {
            "status": "ok",
            "fetchedAt": FIXED_TIME,
            "level": 60,
            "itemLevel": 250,
            "bnet": {"name": first, "surname": surname, "href": href},
            "gear": [{
                "slot": "Head", "name": "Helm", "ilvl": 250, "iconUrl": None,
                "itemId": 1, "quality": "epic", "itemClass": None,
                "itemSubclass": None, "enchants": [], "stats": [],
            }],
            "stats": {"strength": {"base": 10, "effective": 12}},
            "talents": [{"specId": 102, "specName": "Balance",
                         "spentPoints": 31, "talents": []}],
            "professions": {"primaries": [{
                "id": 164, "name": "Blacksmithing", "tiers": [], "iconUrl": None,
            }], "secondaries": []},
            "reputations": [{
                "factionId": 1, "factionName": "Darnassus",
                "standing": {"raw": 6000, "value": 6000, "max": 12000,
                             "tier": 4, "name": "Honored"},
            }],
            "media": {
                "avatar": "https://render.worldofwarcraft.com/forever-us/character/1/9-avatar.jpg",
                "avatarSd": None,
                "fullRender": None,
            },
        }
        if rid == DIRECT_OK_ID:
            full["guild"] = GUILD_NAME
        records[rid] = full

    write_json(tree / "data" / "characters.json",
               {"schemaVersion": 2, "characters": rows})
    write_json(tree / "data" / "battle-net-map.json", {
        "schemaVersion": 2,
        "updatedAt": FIXED_TIME,
        "entries": entries,
    })

    manifest_rows, details = artifacts.split_characters(records)
    write_json(tree / "data" / "character-data.json",
               artifacts.manifest_document(
                   manifest_rows,
                   triggered_by_value="fixture",
                   synced_at=FIXED_TIME,
               ))

    detail_dir = tree / "data" / "character-data"
    shutil.rmtree(detail_dir, ignore_errors=True)
    detail_dir.mkdir(parents=True)
    for rid, document in details.items():
        write_json(detail_dir / f"{rid}.json", document)

    # Keep the configured guild represented in the synthetic roster. This is fixture
    # data only; the real guild configuration is never read or written by the tests.
    write_json(tree / "data" / "guild-config.json", {
        "schemaVersion": 1,
        "includedGuild": GUILD_NAME,
    })
