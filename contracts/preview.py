"""Read-only first pass for an exported hmtp:commerce:1 JSON file."""
import json
import sys
from hashlib import sha256
from pathlib import Path

required = {"products", "docs", "customers", "cash", "history"}
optional = set("agents ops moves returns suppliers batches journals vouchers taxes cheques requests".split())


def unique_fields(pairs):
    obj = {}
    for key, value in pairs:
        if key in obj:
            raise ValueError("duplicate JSON field")
        obj[key] = value
    return obj


def preview(raw):
    root = json.loads(raw, object_pairs_hook=unique_fields)
    if not isinstance(root, dict) or not isinstance(root.get("branches", []), list):
        raise ValueError("invalid workspace")
    if root.get("branchId") not in (None, "", "HQ"):
        raise ValueError("unexpected root branch")
    seen = {"HQ"}
    results = []
    for index, data in enumerate([root, *root.get("branches", [])]):
        if not isinstance(data, dict) or not isinstance(data.get("settings"), dict):
            raise ValueError("invalid branch settings")
        branch = data.get("branchId") if index else "HQ"
        if index:
            if not isinstance(branch, str) or not branch.strip() or branch in seen or data.get("branches", []) != []:
                raise ValueError("duplicate, missing or nested branch")
            seen.add(branch)
        revision = data.get("revision")
        if type(revision) is not int or not 0 <= revision <= 9007199254740991:
            raise ValueError("invalid revision")
        counts = {}
        for name in sorted(required | (optional & data.keys())):
            rows = data.get(name)
            if not isinstance(rows, list):
                raise ValueError("invalid collection " + name)
            ids = set()
            for row in rows:
                key = row.get("id") if isinstance(row, dict) else None
                if not isinstance(key, str) or not key.strip() or key in ids:
                    raise ValueError("invalid or duplicate record in " + name)
                ids.add(key)
            counts[name] = len(rows)
        results.append({"branch": branch, "revision": revision, "counts": counts,
                        "reviewFields": sorted(data.keys() - counts.keys() -
                                               {"branches", "settings", "revision", "branchId"})})
    return {"sha256": sha256(raw).hexdigest(), "branches": results}


if __name__ == "__main__":
    try:
        print(json.dumps(preview(Path(sys.argv[1]).read_bytes()), indent=2))
    except (ValueError, OSError, IndexError, RecursionError):
        sys.exit("Preview failed. Preserve the source and review its format and record IDs.")
