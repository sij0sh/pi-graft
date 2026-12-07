#!/usr/bin/env python3
"""Stateless remember Fact-Plugin for pi-graft.v1 custom entries (Python 3.11+ stdlib only).

Reads the canonical `pi-graft.v1` type plus the legacy `pi-reel.v1` type.
"""
from __future__ import annotations

import json
import sys
from typing import Any

PROTOCOL_SCHEMA = 1
CUSTOM_TYPE = "pi-graft.v1"
LEGACY_CUSTOM_TYPES = ("pi-reel.v1",)
ACCEPTED_CUSTOM_TYPES = (CUSTOM_TYPE, *LEGACY_CUSTOM_TYPES)
ROLE_RANK = {"target": 0, "dependency": 1, "test": 2, "reference": 3}
AGENT_STATE_PREFIXES = (".agents/", ".claude/", ".pi/", ".codex/", ".gemini/")

DELTAS_COLUMNS = {
    "recording_id": "TEXT",
    "session": "TEXT",
    "entry_id": "TEXT",
    "coverage_start_id": "TEXT",
    "coverage_end_id": "TEXT",
    "has_human_turn": "INTEGER",
    "git_head": "TEXT",
    "producer_model": "TEXT",
    "topics": "JSON",
    "goal": "TEXT",
    "next_step": "TEXT",
    "timestamp": "TEXT",
    "cite": "TEXT",
}

ITEMS_COLUMNS = {
    "id": "TEXT",
    "kind": "TEXT",
    "status": "TEXT",
    "authority": "TEXT",
    "text": "TEXT",
    "reason": "TEXT",
    "paths": "JSON",
    "session": "TEXT",
    "git_head": "TEXT",
    "timestamp": "TEXT",
    "cite": "TEXT",
}


def _norm_path(raw: Any) -> str:
    if not isinstance(raw, str):
        return ""
    cleaned = raw.strip().replace("\\", "/")
    while cleaned.startswith("./"):
        cleaned = cleaned[2:]
    if not cleaned or cleaned.startswith("../"):
        return ""
    if any(cleaned.startswith(prefix) for prefix in AGENT_STATE_PREFIXES):
        return ""
    return cleaned[:240]


def _clean_paths(raw: Any) -> list[str]:
    if not isinstance(raw, list):
        return []
    seen: set[str] = set()
    out: list[str] = []
    for item in raw:
        p = _norm_path(item)
        if p and p not in seen:
            seen.add(p)
            out.append(p)
    return out


def _lineage_depth(session: str | None, parent_map: dict[str, str]) -> int:
    """Distance from root session (S1=0, S2=1, ...), cycle-safe."""
    if not session:
        return 0
    depth = 0
    seen: set[str] = {session}
    cur = parent_map.get(session)
    while isinstance(cur, str) and cur and cur not in seen and depth < 32:
        seen.add(cur)
        depth += 1
        cur = parent_map.get(cur)
    return depth


# Fork watermark: a full-state copy of the parent ledger, not a new delta.
SEED_PRODUCER = "pi-graft/splice-seed"


def _valid_payload(payload: Any) -> bool:
    # Optional `recover_hints` (schema v1, pi-graft >= 0.2.1) is momentary fork
    # input, not durable knowledge: accepted, intentionally not indexed.
    # Splice seeds are skipped: re-ingesting them duplicates deltas and
    # overwrites every carried item's provenance with the synthetic seed.
    return (
        isinstance(payload, dict)
        and payload.get("producer_model") != SEED_PRODUCER
        and payload.get("schema_version") == 1
        and isinstance(payload.get("coverage_end_id"), str)
        and bool(payload.get("coverage_end_id"))
        and isinstance(payload.get("rolling_state"), dict)
    )


def reduce_entries(
    entries: list[dict[str, Any]],
    parent_sessions: dict[str, str],
) -> dict[str, Any]:
    valid = [
        row
        for row in entries
        if isinstance(row, dict)
        and row.get("custom_type") in ACCEPTED_CUSTOM_TYPES
        and _valid_payload(row.get("payload"))
    ]

    # Fold oldest ancestor first, then chronological order within each session.
    valid.sort(
        key=lambda r: (
            _lineage_depth(r.get("session"), parent_sessions),
            str(r.get("timestamp") or ""),
            int(r.get("order") or 0),
        )
    )

    delta_rows: list[dict[str, Any]] = []
    decisions: dict[str, dict[str, Any]] = {}
    pitfalls: dict[str, dict[str, Any]] = {}
    invariants: dict[str, dict[str, Any]] = {}
    dead_ends: dict[str, dict[str, Any]] = {}
    key_files: dict[str, tuple[str, int]] = {}
    topic_counts: dict[str, tuple[int, int]] = {}
    latest_rolling: dict[str, Any] | None = None
    latest_meta: dict[str, Any] = {}

    for idx, row in enumerate(valid):
        data = row["payload"]
        session = row.get("session")
        ts = row.get("timestamp")
        cite = row.get("cite")
        ref = row.get("ref")
        git_head = data.get("git_head") if isinstance(data.get("git_head"), str) else None
        has_human_turn = bool(data.get("has_human_turn"))
        rs = data.get("rolling_state") or {}
        topics = [
            t.strip().lower()
            for t in (data.get("topics") or [])
            if isinstance(t, str) and t.strip()
        ]

        delta_rows.append(
            {
                "recording_id": row.get("recording_id"),
                "session": session,
                "entry_id": row.get("entry_id"),
                "coverage_start_id": data.get("coverage_start_id"),
                "coverage_end_id": data.get("coverage_end_id"),
                "has_human_turn": 1 if has_human_turn else 0,
                "git_head": git_head,
                "producer_model": data.get("producer_model"),
                "topics": topics,
                "goal": str(rs.get("goal") or "").strip(),
                "next_step": str(rs.get("next_step") or "").strip(),
                "timestamp": ts,
                "cite": cite,
            }
        )

        for topic in topics:
            count, _ = topic_counts.get(topic, (0, -1))
            topic_counts[topic] = (count + 1, idx)

        for dec in data.get("decisions") or []:
            if not isinstance(dec, dict):
                continue
            did = str(dec.get("id") or "").strip()
            stmt = str(dec.get("statement") or "").strip()
            status = str(dec.get("status") or "active").strip().lower()
            if not did or not stmt or status not in ("active", "superseded", "rejected"):
                continue
            supersedes = str(dec.get("supersedes") or "").strip()
            if supersedes and supersedes in decisions and decisions[supersedes]["status"] == "active":
                decisions[supersedes]["status"] = "superseded"
            prev = decisions.get(did)
            merged_paths = _clean_paths((prev["paths"] if prev else []) + (dec.get("paths") or []))
            decisions[did] = {
                "id": did,
                "kind": "decision",
                "status": status,
                "authority": "human" if has_human_turn else (prev["authority"] if prev else "assistant"),
                "text": prev["text"] if prev else stmt,
                "reason": None,
                "paths": merged_paths,
                "session": session,
                "git_head": git_head,
                "timestamp": ts,
                "cite": cite,
                "ref": ref,
            }

        for pit in data.get("pitfalls") or []:
            if not isinstance(pit, dict):
                continue
            stmt = str(pit.get("statement") or "").strip()
            if not stmt:
                continue
            prev = pitfalls.get(stmt)
            pitfalls[stmt] = {
                "id": f"P{len(pitfalls) + 1}" if not prev else prev["id"],
                "kind": "pitfall",
                "status": "active",
                "authority": "assistant",
                "text": stmt,
                "reason": None,
                "paths": _clean_paths((prev["paths"] if prev else []) + (pit.get("paths") or [])),
                "session": session,
                "git_head": git_head,
                "timestamp": ts,
                "cite": cite,
                "ref": ref,
            }

        for inv in data.get("invariants") or []:
            if isinstance(inv, str):
                stmt, raw_paths, raw_auth = inv.strip(), [], "human" if has_human_turn else "assistant"
            elif isinstance(inv, dict):
                stmt = str(inv.get("statement") or "").strip()
                raw_paths = inv.get("paths") or []
                raw_auth = str(inv.get("authority") or ("human" if has_human_turn else "assistant"))
            else:
                continue
            if not stmt:
                continue
            if raw_auth not in ("human", "assistant"):
                raw_auth = "human" if has_human_turn else "assistant"
            # Mirror TS cleanAuthority + human-authority lock: an invariant is
            # demoted to a pitfall only when it is non-human AND the entry had
            # no human turn; explicit assistant invariants from a human-turn
            # entry stay invariants (authority "assistant"), as in TS.
            if raw_auth != "human" and not has_human_turn and stmt not in invariants:
                prev = pitfalls.get(stmt)
                pitfalls[stmt] = {
                    "id": f"P{len(pitfalls) + 1}" if not prev else prev["id"],
                    "kind": "pitfall",
                    "status": "active",
                    "authority": "assistant",
                    "text": stmt,
                    "reason": None,
                    "paths": _clean_paths((prev["paths"] if prev else []) + raw_paths),
                    "session": session,
                    "git_head": git_head,
                    "timestamp": ts,
                    "cite": cite,
                    "ref": ref,
                }
                continue
            prev = invariants.get(stmt)
            invariants[stmt] = {
                "id": f"I{len(invariants) + 1}" if not prev else prev["id"],
                "kind": "invariant",
                "status": "active",
                "authority": "human" if raw_auth == "human" or (prev and prev["authority"] == "human") else "assistant",
                "text": stmt,
                "reason": None,
                "paths": _clean_paths((prev["paths"] if prev else []) + raw_paths),
                "session": session,
                "git_head": git_head,
                "timestamp": ts,
                "cite": cite,
                "ref": ref,
            }

        for dead in data.get("dead_ends") or []:
            if not isinstance(dead, dict):
                continue
            approach = str(dead.get("approach") or "").strip()
            reason = str(dead.get("reason") or "").strip()
            if not approach or not reason:
                continue
            prev = dead_ends.get(approach)
            dead_ends[approach] = {
                "id": f"X{len(dead_ends) + 1}" if not prev else prev["id"],
                "kind": "dead_end",
                "status": "active",
                "authority": "assistant",
                "text": approach,
                "reason": reason,
                "paths": _clean_paths((prev["paths"] if prev else []) + (dead.get("paths") or [])),
                "session": session,
                "git_head": git_head,
                "timestamp": ts,
                "cite": cite,
                "ref": ref,
            }

        for kf in data.get("key_files") or []:
            if not isinstance(kf, dict):
                continue
            path = _norm_path(kf.get("path"))
            role = str(kf.get("role") or "reference").strip().lower()
            if path:
                key_files[path] = (role if role in ROLE_RANK else "reference", idx)

        latest_rolling = rs
        latest_meta = {"session": session, "timestamp": ts, "cite": cite, "ref": ref}

    all_items = [
        *invariants.values(),
        *decisions.values(),
        *pitfalls.values(),
        *dead_ends.values(),
    ]

    item_rows = [
        {k: item.get(k) for k in ITEMS_COLUMNS}
        for item in all_items
    ]

    leads: list[dict[str, Any]] = []
    for item in all_items:
        kind = item["kind"]
        category = "pitfall" if kind == "dead_end" else kind
        text = (
            f"Dead end: {item['text']} ({item['reason']})"
            if kind == "dead_end" and item.get("reason")
            else item["text"]
        )
        leads.append(
            {
                "category": category,
                "status": item["status"],
                "text": text,
                "paths": item["paths"],
                "cite": item.get("cite"),
                "ref": item.get("ref"),
                "session": item.get("session"),
                "timestamp": item.get("timestamp"),
            }
        )

    if latest_rolling:
        for open_item in latest_rolling.get("open_issues") or []:
            if isinstance(open_item, str) and open_item.strip():
                leads.append(
                    {
                        "category": "task",
                        "status": "active",
                        "text": open_item.strip(),
                        "paths": [],
                        "cite": latest_meta.get("cite"),
                        "ref": latest_meta.get("ref"),
                        "session": latest_meta.get("session"),
                        "timestamp": latest_meta.get("timestamp"),
                    }
                )

    ranked_files = [
        path
        for path, _ in sorted(
            key_files.items(),
            key=lambda kv: (ROLE_RANK.get(kv[1][0], 4), -kv[1][1], kv[0]),
        )
    ][:16]

    ranked_topics = [
        topic
        for topic, _ in sorted(
            topic_counts.items(),
            key=lambda kv: (-kv[1][0], -kv[1][1], kv[0]),
        )
    ][:12]

    verified_pitfalls = [
        {
            "text": item["text"],
            "paths": item["paths"],
            "timestamp": item.get("timestamp"),
            "cite": item.get("cite"),
        }
        for item in pitfalls.values()
        if item["paths"]
    ][:8]

    return {
        "schema_version": PROTOCOL_SCHEMA,
        "tables": {
            "graft_deltas": {"columns": DELTAS_COLUMNS, "rows": delta_rows},
            "graft_items": {"columns": ITEMS_COLUMNS, "rows": item_rows},
        },
        "leads": leads,
        "checkpoint_hints": {
            "files": ranked_files,
            "verified_pitfalls": verified_pitfalls,
            "topics": ranked_topics,
        },
    }


def main() -> int:
    raw = sys.stdin.read()
    request = json.loads(raw) if raw.strip() else {}
    if not isinstance(request, dict) or request.get("schema_version") != PROTOCOL_SCHEMA:
        sys.stderr.write(f"unsupported protocol schema_version: {request.get('schema_version')!r}\n")
        return 2
    entries = request.get("entries") or []
    parent_sessions = request.get("parent_sessions") or {}
    if not isinstance(entries, list) or not isinstance(parent_sessions, dict):
        sys.stderr.write("invalid plugin request: expected entries[] and parent_sessions{}\n")
        return 2
    result = reduce_entries(entries, parent_sessions)
    sys.stdout.write(json.dumps(result, ensure_ascii=True) + "\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

