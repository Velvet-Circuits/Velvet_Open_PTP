#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""Install fixed local AppArmor path rules without changing packaged profiles."""
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

RULES = {
    "ptp4l": (
        "  /run/velvet-ptp-client/ptp4l.conf r,",
        "  /run/velvet-ptp-client/ptp4l rw,",
        "  /run/velvet-ptp-client/ptp4lro rw,",
        "  /run/velvet-ptp-client/pmc rw,",
        "  /run/phc2sys.[0-9]* rw,",
    ),
    "phc2sys": ("  /run/velvet-ptp-client/ptp4l rw,",),
    "chronyd": (
        "  /run/velvet-ptp-client/chrony/ rw,",
        "  /run/velvet-ptp-client/chrony/chronyd.pid rw,",
        "  /run/velvet-ptp-client/chrony/chronyd.sock rw,",
        # chronyc binds a distinct socket under chronyc.<pid>/<random>/sock.
        # The daemon and monitored client run under the same Chrony account.
        "  owner /run/velvet-ptp-client/chrony/chronyc.[0-9]*/[A-Za-z0-9]*/sock rw,",
    ),
}

def has_include(text, program):
    return bool(re.search(r"^\s*#?include(?:[ \t]+if[ \t]+exists)?[ \t]+<local/usr[.]sbin[.]"
                          + re.escape(program) + r">[ \t]*$", text, re.M))

def plan(root, loaded):
    profiles = []
    overrides = {}
    local = root / "local"
    if local.is_symlink() or (local.exists() and not local.is_dir()):
        raise RuntimeError("Unexpected AppArmor local directory.")
    for program, rules in RULES.items():
        if not any(f"{name} (enforce)" in loaded for name in (program, "/usr/sbin/" + program)):
            continue
        name = "usr.sbin." + program
        profile = root / name
        if not profile.is_file() or profile.is_symlink() or (root / "disable" / name).exists():
            raise RuntimeError("Unexpected or disabled AppArmor profile: " + str(profile))
        source = profile.read_text(encoding="utf-8")
        if has_include(source, program):
            override = local / name
        elif program == "phc2sys" and has_include(source, "ptp4l"):
            if not any(p.name == "usr.sbin.ptp4l" for p in profiles):
                raise RuntimeError("Shared ptp4l override requires its enforced profile to be inspected as well.")
            override = local / "usr.sbin.ptp4l"
        else:
            raise RuntimeError(str(profile) + " lacks a supported local override; inspect it manually.")
        if override.is_symlink() or (override.exists() and not override.is_file()):
            raise RuntimeError("Unexpected local override: " + str(override))
        profiles.append(profile)
        overrides.setdefault(override, [])
        for rule in rules:
            if rule not in overrides[override]:
                overrides[override].append(rule)
    return profiles, overrides

def apply(root, loaded, reload_profile):
    profiles, overrides = plan(root, loaded)
    if not profiles:
        print("No enforced ptp4l/phc2sys/chronyd profiles detected; leaving policy unchanged.")
        return
    if len(profiles) > len(overrides):
        print("phc2sys uses the shared ptp4l local AppArmor override.")
    (root / "local").mkdir(mode=0o755, exist_ok=True)
    backups = Path(tempfile.mkdtemp(prefix="velvet-ptp-apparmor-"))
    staged = {}
    try:
        for override, rules in overrides.items():
            backup = backups / override.name if override.exists() else None
            if backup is not None:
                shutil.copy2(override, backup)
            staged[override] = backup
            current = override.read_text(encoding="utf-8") if override.exists() else ""
            missing = [rule for rule in rules if rule not in current.splitlines()]
            if missing:
                with override.open("a", encoding="utf-8") as file:
                    file.write("\n# Velvet Open PTP Linux managed client: fixed local paths\n")
                    file.write("\n".join(missing) + "\n")
        # All local files, including shared includes, are complete before
        # reloading any of the affected profiles.
        for profile in profiles:
            reload_profile(profile)
    except Exception as error:
        failed = False
        for override, backup in staged.items():
            try:
                if backup is None:
                    override.unlink(missing_ok=True)
                else:
                    shutil.copy2(backup, override)
            except OSError:
                failed = True
        for profile in profiles:
            try:
                reload_profile(profile)
            except Exception:
                failed = True
        if failed:
            raise RuntimeError(f"AppArmor rollback incomplete; backups retained at {backups}") from error
        shutil.rmtree(backups)
        raise RuntimeError("AppArmor update failed; previous local overrides restored.") from error
    else:
        shutil.rmtree(backups)
        print("Velvet local AppArmor paths installed; existing enforcement remains enabled.")

def main():
    if os.geteuid() != 0 or len(sys.argv) != 1:
        raise RuntimeError("Run via sudo bash deploy/allow-ptp-apparmor.sh.")
    enabled = Path("/sys/module/apparmor/parameters/enabled")
    if not enabled.is_file() or enabled.read_text().strip() != "Y":
        print("AppArmor is not enabled; no local policy changes needed.")
        return
    loaded = set(Path("/sys/kernel/security/apparmor/profiles").read_text().splitlines())
    def reload(profile):
        subprocess.run(["/usr/sbin/apparmor_parser", "-r", "-T", str(profile)], check=True)
    # AppArmor's local directory and overrides must not be writable by
    # unprivileged users on the real deployment host.
    root = Path("/etc/apparmor.d")
    local = root / "local"
    if local.exists() and (local.is_symlink() or local.stat().st_uid != 0 or local.stat().st_mode & 0o022):
        raise RuntimeError("Unexpected AppArmor local directory ownership or permissions.")
    _, overrides = plan(root, loaded)
    for path in overrides:
        if path.exists() and (path.stat().st_uid != 0 or path.stat().st_mode & 0o022):
            raise RuntimeError("Unexpected AppArmor local override ownership or permissions: " + str(path))
    apply(root, loaded, reload)

if __name__ == "__main__":
    try:
        main()
    except (OSError, RuntimeError, subprocess.SubprocessError) as error:
        print("ERROR: " + str(error), file=sys.stderr)
        sys.exit(1)
