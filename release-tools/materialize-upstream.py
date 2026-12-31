#!/usr/bin/env python3
"""Materialize only verified, pinned PTPSync Git blobs (no checkout filters)."""
import argparse
import hashlib
import json
from pathlib import Path, PurePosixPath
import re
import subprocess
import tempfile

UPSTREAM = "https://github.com/GridProtectionAlliance/PTPSync.git"
HEX40 = re.compile(r"[a-f0-9]{40}")

def git(repo, *args):
    return subprocess.check_output(["git", "-C", str(repo), *args])

def materialize(manifest_path, out):
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    commit = manifest["commit"]
    if manifest["repository"] != UPSTREAM or not HEX40.fullmatch(commit):
        raise ValueError("Unexpected upstream repository or commit")
    entries = manifest["files"]
    if not isinstance(entries, list) or not entries:
        raise ValueError("Empty upstream file manifest")
    out.mkdir(parents=True, exist_ok=False)
    seen = set()
    with tempfile.TemporaryDirectory(prefix="velvet-ptpsync-git-") as tmp:
        repo = Path(tmp)
        git(repo, "init", "-q")
        git(repo, "fetch", "--depth=1", "--no-tags", UPSTREAM, commit)
        if git(repo, "rev-parse", "FETCH_HEAD").decode("ascii").strip() != commit:
            raise RuntimeError("Unexpected fetched upstream commit")
        for entry in entries:
            name = entry["path"]
            rel = PurePosixPath(name)
            digest = entry["git_blob_sha1"]
            size = entry["size"]
            if (not name or rel.is_absolute() or rel.as_posix() != name
                    or any(p in (".", "..") or p.lower() == ".git" for p in rel.parts)
                    or "\\" in name or ":" in name or name.lower() in seen
                    or not HEX40.fullmatch(digest) or type(size) is not int or size < 0):
                raise ValueError(f"Invalid manifest entry: {name}")
            seen.add(name.lower())
            # Resolve the path INSIDE the exact fetched commit, then check the
            # raw bytes against the independent pinned size and Git blob hash.
            data = git(repo, "cat-file", "blob", f"{commit}:{name}")
            actual = hashlib.sha1(f"blob {len(data)}\0".encode("ascii") + data).hexdigest()
            if len(data) != size or actual != digest:
                raise RuntimeError(f"Unexpected upstream Git blob: {name}")
            dest = out.joinpath(*rel.parts)
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.write_bytes(data)
    print(f"Materialized and verified {len(seen)} upstream blobs at {commit}", flush=True)

if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--manifest", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    materialize(args.manifest.resolve(), args.out.resolve())
