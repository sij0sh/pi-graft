#!/usr/bin/env python3
"""Stateless 7-conviction repository checker.

Python 3.9+, standard library only. Read-only: never executes target project code.
Consumes scripts/topology.py in-process so topology budgets and map freshness
have a single source of truth.
"""
from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
from pathlib import Path
from typing import Any

SCRIPTS_DIR = Path(__file__).resolve().parent
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

import topology  # noqa: E402

PLACEHOLDER_RE = re.compile(r'^\s*(:|true|echo\b)|<your-|placeholder|\btodo\b', re.IGNORECASE)
TASK_HDR_RE = re.compile(r'^\[tasks\.["\']?([^"\'\]]+)["\']?\]\s*$')
SCRIPT_CALL_RE = re.compile(r'\b(?:pnpm|npm\s+run|yarn|bun\s+run)\s+(?:run\s+)?([A-Za-z0-9:_-]+)')
ENV_TEMPLATE_NAMES = {'.env.example', '.env.sample', '.env.template'}
BOUNDARY_FILES = (
    '.dependency-cruiser.cjs', '.dependency-cruiser.js', '.dependency-cruiser.json',
    'tach.toml', '.importlinter', 'tests/test_imports.py',
)
BOUNDARY_TOKENS = (
    'depcruise', 'dependency-cruiser', 'tach', 'import-linter', 'lint-imports',
    'test_imports', 'archtest', 'check-boundaries', 'check_boundaries',
)
LINTER_TOKENS = ('biome', 'ruff', 'eslint', 'clippy', 'golangci-lint', 'oxlint')
SECRET_TOKENS = ('gitleaks', 'trufflehog', 'detect-secrets', 'gitleaks-action')
CONFIG_PROTECT_TOKENS = (
    'mise.toml', 'dependency-cruiser', 'tach.toml', 'ruff.toml',
    'biome.json', '.github/workflows', 'topology.py', 'eslint.config',
)


def load_record(root: Path) -> tuple[dict[str, Any], str | None]:
    path = root / '.agents' / 'foundation.json'
    if not path.is_file():
        return {}, None
    try:
        data = json.loads(path.read_text(encoding='utf-8'))
        return (data if isinstance(data, dict) else {}), None
    except (OSError, ValueError) as exc:
        return {}, f'Invalid .agents/foundation.json: {exc}'


def git_ls_files(root: Path, *extra: str) -> list[str] | None:
    try:
        proc = subprocess.run(
            ['git', 'ls-files', *extra], cwd=root, capture_output=True, text=True, timeout=5,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    if proc.returncode != 0:
        return None
    return [line.strip() for line in proc.stdout.splitlines() if line.strip()]


def parse_mise(root: Path) -> dict[str, Any]:
    path = next((root / n for n in ('mise.toml', '.mise.toml') if (root / n).is_file()), None)
    info: dict[str, Any] = {'path': path, 'tools': {}, 'lockfile': False, 'tasks': {}}
    if path is None:
        return info
    section, task = '', ''
    for raw in path.read_text(encoding='utf-8', errors='replace').splitlines():
        line = raw.split(' #', 1)[0].strip()
        if not line or line.startswith('#'):
            continue
        if line.startswith('['):
            m = TASK_HDR_RE.match(line)
            if m:
                section, task = 'task', m.group(1)
                info['tasks'].setdefault(task, {'run': '', 'depends': []})
            else:
                section, task = line.strip('[]').strip(), ''
            continue
        key, sep, val = line.partition('=')
        if not sep:
            continue
        k, v = key.strip().strip('"\''), val.strip()
        if section == 'tools':
            info['tools'][k] = v.strip('"\'')
        elif section == 'settings' and k == 'lockfile':
            info['lockfile'] = v.lower() == 'true'
        elif section == 'task' and task:
            if k == 'run':
                info['tasks'][task]['run'] = v.strip('"\'')
            elif k == 'depends':
                deps = [d.strip().strip('"\'') for d in v.strip('[]').split(',') if d.strip()]
                info['tasks'][task]['depends'] = deps
    return info


def parse_pkg_scripts(root: Path) -> dict[str, str]:
    path = root / 'package.json'
    if not path.is_file():
        return {}
    try:
        scripts = json.loads(path.read_text(encoding='utf-8')).get('scripts')
        return {k: str(v) for k, v in scripts.items()} if isinstance(scripts, dict) else {}
    except (OSError, ValueError):
        return {}


def expand_pkg_cmd(cmd: str, scripts: dict[str, str], seen: set[str] | None = None) -> str:
    seen = set() if seen is None else seen
    parts = [cmd]
    for name in SCRIPT_CALL_RE.findall(cmd):
        if name in scripts and name not in seen:
            seen.add(name)
            parts.append(expand_pkg_cmd(scripts[name], scripts, seen))
    return ' && '.join(p for p in parts if p)


def effective_task(name: str, tasks: dict[str, Any], pkg: dict[str, str], seen: set[str] | None = None) -> str:
    seen = set() if seen is None else seen
    if name in seen or name not in tasks:
        return ''
    seen.add(name)
    entry = tasks[name]
    chunks = [expand_pkg_cmd(entry.get('run', ''), pkg)] if entry.get('run') else []
    for dep in entry.get('depends', []):
        chunks.append(effective_task(dep, tasks, pkg, seen))
    return ' && '.join(c for c in chunks if c)


def is_real_cmd(cmd: str) -> bool:
    return bool(cmd.strip()) and not PLACEHOLDER_RE.search(cmd)


def read_workflows(root: Path) -> dict[str, str]:
    found: dict[str, str] = {}
    wf_dir = root / '.github' / 'workflows'
    if wf_dir.is_dir():
        for p in sorted(wf_dir.iterdir()):
            if p.suffix in ('.yml', '.yaml') and p.is_file():
                found[p.relative_to(root).as_posix()] = p.read_text(encoding='utf-8', errors='replace')
    gitlab = root / '.gitlab-ci.yml'
    if gitlab.is_file():
        found['.gitlab-ci.yml'] = gitlab.read_text(encoding='utf-8', errors='replace')
    return found


def check_runtime_parity(root: Path, mise: dict[str, Any], pkg: dict[str, str], wfs: dict[str, str]) -> list[str]:
    errs: list[str] = []
    if mise['path'] is None:
        return ['Missing mise.toml (pinned runtime and task entrypoint).']
    if not mise['tools']:
        errs.append('mise.toml declares no pinned tools under [tools].')
    for tool, ver in mise['tools'].items():
        if 'latest' in ver.lower():
            errs.append(f'mise.toml pins {tool} to "{ver}" instead of a fixed version.')
    if not mise['lockfile']:
        errs.append('mise.toml missing [settings] lockfile = true.')
    if not (root / 'mise.lock').is_file():
        errs.append('Missing committed mise.lock.')
    for name in ('setup', 'lint', 'test', 'check'):
        cmd = effective_task(name, mise['tasks'], pkg)
        if not is_real_cmd(cmd):
            errs.append(f'mise.toml task "{name}" is missing or a placeholder.')
    if not wfs:
        errs.append('No CI workflow found (.github/workflows/*.yml or .gitlab-ci.yml).')
    else:
        ci_text = '\n'.join(wfs.values())
        runs_check = 'mise run check' in ci_text
        runs_both = 'mise run lint' in ci_text and 'mise run test' in ci_text
        if not (runs_check or runs_both):
            errs.append('CI workflow does not invoke `mise run check` (or both `mise run lint` and `mise run test`).')
    return errs


def check_hexagonal_boundaries(root: Path, mise: dict[str, Any], pkg: dict[str, str]) -> list[str]:
    errs: list[str] = []
    found_cfg = [p for p in BOUNDARY_FILES if (root / p).is_file()]
    if not found_cfg:
        for p in root.rglob('*'):
            if any(part in topology.IGNORED_DIRS for part in p.parts) or not p.is_file():
                continue
            low = p.name.lower()
            if 'archtest' in low or 'check-boundar' in low or 'check_boundar' in low:
                found_cfg.append(p.relative_to(root).as_posix())
                break
    if not found_cfg:
        errs.append(
            'No boundary config or import-rule test found '
            '(dependency-cruiser, tach, import-linter, test_imports.py).'
        )
    wired_cmds = ' && '.join(
        effective_task(n, mise['tasks'], pkg) for n in ('arch', 'check', 'test')
    ).lower()
    if not any(tok in wired_cmds for tok in BOUNDARY_TOKENS) and not any(
        'test_imports.py' in p and 'unittest' in wired_cmds for p in found_cfg
    ):
        errs.append('Boundary checker is not wired into `mise run arch` or `mise run check`.')
    return errs


def check_topology_budgets(root: Path, mise: dict[str, Any], pkg: dict[str, str], topo: dict[str, Any]) -> list[str]:
    errs = [e for e in topo['errors'] if 'is stale.' not in e]
    cfg = topology.load_config(root, [])
    if not topo['units']:
        files, _ = topology.walk_source_files(root, root, check_dirs=False)
        for p in files:
            rel = topology.to_posix(root, p)
            if topology.is_test_file(rel):
                continue
            loc, _, _ = topology.measure_file(p)
            if loc > int(cfg['max_file_loc']):
                errs.append(f'File ceiling exceeded: {rel} has {loc} LoC (max {cfg["max_file_loc"]}).')
        return errs
    wired = ' && '.join(effective_task(n, mise['tasks'], pkg) for n in ('arch', 'check')).lower()
    if 'topology.py' not in wired:
        errs.append('Cellular layout detected, but `topology.py` is not wired into `arch` or `check`.')
    return errs


def check_derived_maps(
    root: Path, mise: dict[str, Any], pkg: dict[str, str], topo: dict[str, Any]
) -> tuple[str, list[str]]:
    if not topo['units']:
        return 'na', ['Non-cellular layout; root.map.json not required.']
    errs = [e for e in topo['errors'] if 'is stale.' in e]
    if not (root / '.agents' / 'maps' / 'root.map.json').is_file() and not errs:
        errs.append('Missing .agents/maps/root.map.json. Run `python3 scripts/topology.py --write`.')
    write_cmd = effective_task('maps:write', mise['tasks'], pkg)
    if not is_real_cmd(write_cmd):
        errs.append('Missing `maps:write` task in mise.toml.')
    return ('fail' if errs else 'pass'), errs


def check_static_hygiene(root: Path, mise: dict[str, Any], pkg: dict[str, str]) -> list[str]:
    errs: list[str] = []
    check_cmd = ' && '.join(effective_task(n, mise['tasks'], pkg) for n in ('lint', 'check', 'test')).lower()
    if not any(tok in check_cmd for tok in LINTER_TOKENS):
        errs.append('No recognized formatter/linter (biome, ruff, eslint, clippy, golangci-lint) wired into lint/check.')
    if (root / 'tsconfig.json').is_file():
        full = ' && '.join(effective_task(n, mise['tasks'], pkg) for n in ('check', 'build', 'lint')).lower()
        if 'tsc' not in full:
            errs.append('TypeScript project missing `tsc --noEmit` in check/build.')
        if 'knip' not in full:
            errs.append('TypeScript project missing `knip` dead-code check in check.')
    return errs


def check_secrets_hygiene(root: Path, mise: dict[str, Any], pkg: dict[str, str], wfs: dict[str, str]) -> list[str]:
    errs: list[str] = []
    gi = root / '.gitignore'
    if not gi.is_file() or '.env' not in gi.read_text(encoding='utf-8', errors='replace'):
        errs.append('.gitignore is missing or does not ignore .env files.')
    tracked = git_ls_files(root)
    if tracked is None:
        errs.append('Git repository unavailable; cannot verify tracked .env or artifact hygiene.')
    else:
        for rel in tracked:
            name = Path(rel).name
            if (name == '.env' or name.startswith('.env.')) and name not in ENV_TEMPLATE_NAMES:
                errs.append(f'Tracked secret env file in git index: {rel}')
            if rel.startswith('.agents/artifacts/'):
                errs.append(f'Tracked ephemeral artifact in git index: {rel}')
    wired = (
        ' '.join(effective_task(n, mise['tasks'], pkg) for n in ('secrets', 'check'))
        + '\n'
        + '\n'.join(wfs.values())
    ).lower()
    if not any(tok in wired for tok in SECRET_TOKENS):
        errs.append('No content-level secret scanner (gitleaks, trufflehog, detect-secrets) wired in tasks or CI.')
    return errs


def check_tamper_resistance(root: Path, mise: dict[str, Any], pkg: dict[str, str], wfs: dict[str, str]) -> list[str]:
    errs: list[str] = []
    tracked_gate = git_ls_files(root, '.agents/artifacts/guard/gate.json')
    if tracked_gate:
        errs.append('Tracked .agents/artifacts/guard/gate.json creates a stale permanent pass; remove from git.')
    guard_cmd = effective_task('guard', mise['tasks'], pkg)
    ci_text = '\n'.join(wfs.values())
    has_ci_guard = is_real_cmd(guard_cmd) and ('mise run guard' in ci_text or 'ci-guard' in ci_text)
    co_path = next((root / p for p in ('.github/CODEOWNERS', 'CODEOWNERS') if (root / p).is_file()), None)
    has_codeowners = False
    if co_path is not None:
        co_text = co_path.read_text(encoding='utf-8', errors='replace')
        has_codeowners = any(tok in co_text for tok in CONFIG_PROTECT_TOKENS)
    if not (has_ci_guard or has_codeowners):
        errs.append('No tamper resistance: wire `mise run guard` in CI or protect linter/boundary configs in CODEOWNERS.')
    return errs


def run(root: Path) -> dict[str, Any]:
    record, rec_err = load_record(root)
    na_set = set(record.get('na') or []) if isinstance(record.get('na'), list) else set()
    mise = parse_mise(root)
    pkg = parse_pkg_scripts(root)
    wfs = read_workflows(root)
    topo = topology.run(root, write=False)

    raw_checks: list[tuple[str, str, list[str]]] = []
    if rec_err:
        raw_checks.append(('foundation-record', 'fail', [rec_err]))

    def add(cid: str, errs: list[str], forced_status: str | None = None) -> None:
        if cid in na_set:
            raw_checks.append((cid, 'na', ['Marked n/a in .agents/foundation.json.']))
        elif forced_status is not None:
            raw_checks.append((cid, forced_status, errs))
        else:
            raw_checks.append((cid, 'fail' if errs else 'pass', errs))

    add('runtime-parity', check_runtime_parity(root, mise, pkg, wfs))
    add('hexagonal-boundaries', check_hexagonal_boundaries(root, mise, pkg))
    add('topology-budgets', check_topology_budgets(root, mise, pkg, topo))
    map_status, map_errs = check_derived_maps(root, mise, pkg, topo)
    add('derived-maps', map_errs, forced_status=map_status)
    add('static-hygiene', check_static_hygiene(root, mise, pkg))
    add('secrets-hygiene', check_secrets_hygiene(root, mise, pkg, wfs))
    add('tamper-resistance', check_tamper_resistance(root, mise, pkg, wfs))

    convictions = [{'id': cid, 'status': st, 'details': det} for cid, st, det in raw_checks]
    failed = [c['id'] for c in convictions if c['status'] == 'fail']
    return {
        'schema': 'convictions.check/1',
        'root': str(root),
        'ok': not failed,
        'failed': failed,
        'convictions': convictions,
    }


def print_table(result: dict[str, Any]) -> None:
    print(f'\nConvictions ({result["root"]})\n{"-" * 64}')
    for c in result['convictions']:
        tag = c['status'].upper().ljust(4)
        print(f'[{tag}] {c["id"]}')
        for detail in c['details']:
            print(f'       - {detail}')
    print('-' * 64)
    print('PASS' if result['ok'] else f'FAIL ({len(result["failed"])} failing: {", ".join(result["failed"])})')


def main() -> int:
    parser = argparse.ArgumentParser(description='Stateless 7-conviction repository checker.')
    parser.add_argument('--root', default='.', help='Project root directory')
    parser.add_argument('--json', action='store_true', help='Emit machine-readable JSON')
    args = parser.parse_args()
    result = run(Path(args.root).resolve())
    if args.json:
        print(json.dumps(result, indent=2))
    else:
        print_table(result)
    return 0 if result['ok'] else 1


if __name__ == '__main__':
    sys.exit(main())
