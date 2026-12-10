#!/usr/bin/env python3
"""Stateless cellular topology checker and repo.map/1 compiler.

Python 3.9+, standard library only. Never executes target project code.
- Default (--check): read-only; verifies budgets, barrels, filename grammar,
  optional brownfield legacy LoC ratchet, and map freshness.
- --write: atomically writes .agents/maps/root.map.json and cell/domain maps,
  then still exits 1 if structural or budget rules fail.
"""
from __future__ import annotations

import argparse
import ast
import json
import math
import os
import re
import sys
from pathlib import Path
from typing import Any

DEFAULTS: dict[str, Any] = {
    'src_root': 'src',
    'cells_dir': 'features',
    'layers': ['shell', 'kernel', 'contracts', 'flows'],
    'enforce_cell_budgets': False,
    'check_filenames': True,
    'max_file_loc': 400,
    'warn_children': 12,
    'max_children': 15,
    'warn_cell_loc': 5000,
    'max_cell_loc': 10000,
    'warn_cell_tokens': 35000,
    'max_cell_tokens': 65000,
    'warn_app_loc': 30000,
    'legacy_root': None,
    'max_legacy_loc': None,
}

SOURCE_EXTS = {'.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.css', '.py'}
IGNORED_DIRS = {'.git', 'node_modules', '.venv', 'venv', 'dist', 'build', 'coverage', '__pycache__', '.agents'}
BARREL_NAMES = ('index.ts', 'index.tsx', 'index.js', '__init__.py')
ALLOWED_ROLES = ('.seam.test', '.internal', '.contract', '.test', '.spec', '.fixture')

JS_TEST_RE = re.compile(r'(\.(test|spec|fixture)\.[jt]sx?$)|(^|/)__tests__/')
PY_TEST_RE = re.compile(r'(^|/)(tests?|__tests__)/|(^|/)test_[^/]+\.py$|_test\.py$')
KEBAB_RE = re.compile(r'^[a-z0-9]+(?:-[a-z0-9]+)*$')
SNAKE_RE = re.compile(r'^[a-z0-9]+(?:_[a-z0-9]+)*$')

JS_DECL_RE = re.compile(
    r'^\s*export\s+(?:declare\s+)?(?:async\s+)?(?:const|let|function|class|type|interface|enum)\s+([A-Za-z0-9_$]+)',
    re.MULTILINE,
)
JS_BLOCK_RE = re.compile(r'export\s+(?:type\s+)?\{([^}]+)\}')
JS_STAR_RE = re.compile(r'export\s+\*\s+from\s+["\']([^"\']+)["\']')
JS_CONTRACT_RE = re.compile(r'from\s+["\']([^"\']*contracts[^"\']*)["\']')
PY_CONTRACT_RE = re.compile(r'^\s*(?:from|import)\s+([A-Za-z0-9_.]*contracts[A-Za-z0-9_.]*)', re.MULTILINE)


def to_posix(root: Path, target: Path) -> str:
    return target.relative_to(root).as_posix()


def load_config(root: Path, errors: list[str]) -> dict[str, Any]:
    cfg = dict(DEFAULTS)
    rec_path = root / '.agents' / 'foundation.json'
    if not rec_path.is_file():
        return cfg
    try:
        data = json.loads(rec_path.read_text(encoding='utf-8'))
    except (OSError, ValueError) as exc:
        errors.append(f'Invalid JSON in .agents/foundation.json: {exc}')
        return cfg
    for key in ('budgets', 'topology'):
        block = data.get(key)
        if isinstance(block, dict):
            cfg.update({k: v for k, v in block.items() if k in DEFAULTS})
    return cfg


def is_test_file(rel: str) -> bool:
    return bool(PY_TEST_RE.search(rel) if rel.endswith('.py') else JS_TEST_RE.search(rel))


def check_filename(rel: str) -> str | None:
    path = Path(rel)
    name, ext = path.name, path.suffix
    if ext == '.py' and name in ('__init__.py', 'conftest.py'):
        return None
    stem = name[: -len(ext)]
    for role in ALLOWED_ROLES:
        if stem.endswith(role):
            stem = stem[: -len(role)]
            break
    if ext == '.py':
        if not SNAKE_RE.match(stem):
            return f'Filename grammar violation: {rel} (expected snake_case[.role].py)'
        return None
    if not KEBAB_RE.match(stem):
        return f'Filename grammar violation: {rel} (expected kebab-case[.role]{ext})'
    return None


def walk_source_files(root: Path, folder: Path, check_dirs: bool) -> tuple[list[Path], list[str]]:
    files: list[Path] = []
    bad_dirs: list[str] = []
    if not folder.is_dir():
        return files, bad_dirs
    for dirpath, dirnames, filenames in os.walk(folder):
        dirnames[:] = sorted(d for d in dirnames if d not in IGNORED_DIRS)
        cur = Path(dirpath)
        if check_dirs:
            for d in dirnames:
                if d != '__tests__' and not (KEBAB_RE.match(d) or SNAKE_RE.match(d)):
                    bad_dirs.append(f'Directory grammar violation: {to_posix(root, cur / d)}')
        for name in sorted(filenames):
            p = cur / name
            if p.suffix in SOURCE_EXTS:
                files.append(p)
    return files, bad_dirs


def measure_file(path: Path) -> tuple[int, int, str]:
    raw = path.read_text(encoding='utf-8', errors='replace')
    comment_prefix = '#' if path.suffix == '.py' else '//'
    loc = sum(1 for line in raw.splitlines() if (s := line.strip()) and not s.startswith(comment_prefix))
    tokens = math.ceil(len(raw.encode('utf-8')) / 4)
    return loc, tokens, raw


def parse_py_barrel(raw: str) -> list[str]:
    try:
        tree = ast.parse(raw)
    except SyntaxError:
        return []
    for node in tree.body:
        target = None
        value = None
        if isinstance(node, ast.Assign) and len(node.targets) == 1 and isinstance(node.targets[0], ast.Name):
            target, value = node.targets[0].id, node.value
        elif isinstance(node, ast.AnnAssign) and isinstance(node.target, ast.Name):
            target, value = node.target.id, node.value
        if target == '__all__' and isinstance(value, (ast.List, ast.Tuple)):
            names = [e.value for e in value.elts if isinstance(e, ast.Constant) and isinstance(e.value, str)]
            return sorted(set(names))
    symbols = [
        node.name
        for node in tree.body
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)) and not node.name.startswith('_')
    ]
    return sorted(set(symbols))


def parse_js_barrel(raw: str) -> list[str]:
    symbols: set[str] = set(JS_DECL_RE.findall(raw))
    for block in JS_BLOCK_RE.findall(raw):
        for part in block.split(','):
            cleaned = re.sub(r'^\s*type\s+', '', part).strip()
            if cleaned:
                alias = re.split(r'\s+as\s+', cleaned, flags=re.IGNORECASE)[-1].strip()
                if alias:
                    symbols.add(alias)
    for star in JS_STAR_RE.findall(raw):
        symbols.add(f'* from {star}')
    return sorted(symbols)


def parse_barrel(root: Path, cell_dir: Path) -> tuple[str | None, list[str]]:
    barrel = next((cell_dir / name for name in BARREL_NAMES if (cell_dir / name).is_file()), None)
    if barrel is None:
        return None, []
    raw = barrel.read_text(encoding='utf-8', errors='replace')
    exports = parse_py_barrel(raw) if barrel.suffix == '.py' else parse_js_barrel(raw)
    return to_posix(root, barrel), exports


def measure_unit(root: Path, name: str, folder: Path, max_file_loc: int, check_names: bool) -> dict[str, Any]:
    files, bad_names = walk_source_files(root, folder, check_dirs=check_names)
    loc = test_loc = tokens = 0
    contract_refs: set[str] = set()
    oversized: list[tuple[str, int]] = []
    for file_path in files:
        rel = to_posix(root, file_path)
        if check_names:
            err = check_filename(rel)
            if err:
                bad_names.append(err)
        file_loc, file_tokens, raw = measure_file(file_path)
        tokens += file_tokens
        if is_test_file(rel):
            test_loc += file_loc
            continue
        loc += file_loc
        if file_loc > max_file_loc:
            oversized.append((rel, file_loc))
        pattern = PY_CONTRACT_RE if file_path.suffix == '.py' else JS_CONTRACT_RE
        contract_refs.update(pattern.findall(raw))
    return {
        'id': name,
        'path': to_posix(root, folder),
        'files': len(files),
        'loc': loc,
        'test_loc': test_loc,
        'tokens': tokens,
        'contract_refs': sorted(contract_refs),
        'oversized': oversized,
        'bad_names': bad_names,
    }


def discover_structure(root: Path, cfg: dict[str, Any]) -> tuple[str, list[tuple[str, Path, list[tuple[str, Path]]]]]:
    domains_dir = root / 'domains'
    if domains_dir.is_dir():
        domains = []
        for dom in sorted(p for p in domains_dir.iterdir() if p.is_dir() and (p / 'cells').is_dir()):
            cells = [(c.name, c) for c in sorted(p for p in (dom / 'cells').iterdir() if p.is_dir())]
            domains.append((dom.name, dom, cells))
        if domains:
            return 'domains', domains
    cells_root = root / 'cells'
    if cells_root.is_dir():
        cells = [(c.name, c) for c in sorted(p for p in cells_root.iterdir() if p.is_dir())]
        return 'cells', [('', cells_root, cells)]
    features_root = root / str(cfg['src_root']) / str(cfg['cells_dir'])
    if features_root.is_dir():
        cells = [(c.name, c) for c in sorted(p for p in features_root.iterdir() if p.is_dir())]
        return 'features', [('', features_root, cells)]
    return 'features', []


def sync_json(root: Path, target: Path, payload: dict[str, Any], write: bool, written: list[str], errors: list[str]) -> None:
    rel = to_posix(root, target)
    serialized = json.dumps(payload, indent=2) + '\n'
    if write:
        target.parent.mkdir(parents=True, exist_ok=True)
        tmp = target.with_suffix(target.suffix + '.tmp')
        tmp.write_text(serialized, encoding='utf-8')
        os.replace(tmp, target)
        written.append(rel)
        return
    existing = target.read_text(encoding='utf-8') if target.is_file() else ''
    if existing != serialized:
        errors.append(f'{rel} is stale. Run `python3 scripts/topology.py --write` and commit.')


def evaluate_cell(root: Path, cell_id: str, cell_dir: Path, cfg: dict[str, Any], write: bool,
                  written: list[str], warnings: list[str], errors: list[str]) -> dict[str, Any]:
    unit = measure_unit(root, cell_id, cell_dir, int(cfg['max_file_loc']), bool(cfg['check_filenames']))
    entry, exports = parse_barrel(root, cell_dir)
    if not entry:
        errors.append(f"Cell '{cell_id}' is missing a public barrel ({', '.join(BARREL_NAMES)}).")
    errors.extend(unit['bad_names'])
    for rel, floc in unit['oversized']:
        errors.append(f"File ceiling exceeded: {rel} has {floc} LoC (max {cfg['max_file_loc']}).")

    cell_map = {
        'schema': 'repo.map/1',
        'kind': 'cell',
        'id': cell_id,
        'path': unit['path'],
        'budgets': {'max_children': 0, 'max_loc': cfg['max_cell_loc'], 'max_tokens': cfg['max_cell_tokens']},
        'metrics': {'files': unit['files'], 'loc': unit['loc'], 'test_loc': unit['test_loc'],
                    'tokens': unit['tokens'], 'child_count': 0},
        'surface': {'entry': entry, 'exports': exports, 'contract_refs': unit['contract_refs']},
    }
    sync_json(root, cell_dir / 'cell.map.json', cell_map, write, written, errors)

    if unit['loc'] > cfg['max_cell_loc'] or unit['tokens'] > cfg['max_cell_tokens']:
        msg = (
            f"Cell '{cell_id}' exceeds cap ({unit['loc']} LoC / {unit['tokens']} tokens; "
            f"limit {cfg['max_cell_loc']} / {cfg['max_cell_tokens']}). Split into domains/<name>/cells/*."
        )
        (errors if cfg['enforce_cell_budgets'] else warnings).append(msg)
    elif unit['loc'] > cfg['warn_cell_loc'] or unit['tokens'] > cfg['warn_cell_tokens']:
        warnings.append(
            f"Cell '{cell_id}' crossed Stage-1 tripwire ({unit['loc']} LoC / {unit['tokens']} tokens). "
            'Plan workspace cell extraction.'
        )

    unit['entry'] = entry
    unit['exports_count'] = len(exports)
    unit['map_path'] = f"{unit['path']}/cell.map.json"
    return unit


def check_branching(scope_id: str, count: int, cfg: dict[str, Any], warnings: list[str], errors: list[str]) -> None:
    if count > cfg['max_children']:
        msg = f"{scope_id} has {count} children (max_children {cfg['max_children']}). Group into domains/."
        (errors if cfg['enforce_cell_budgets'] else warnings).append(msg)
    elif count >= cfg['warn_children']:
        warnings.append(f"{scope_id} has {count} children (warn_children {cfg['warn_children']}). Plan grouping.")


def run(root: Path, write: bool) -> dict[str, Any]:
    errors: list[str] = []
    warnings: list[str] = []
    written: list[str] = []
    cfg = load_config(root, errors)

    src_root = root / str(cfg['src_root'])
    layers = []
    for layer_name in cfg['layers']:
        layer_dir = src_root / layer_name
        if not layer_dir.is_dir():
            continue
        unit = measure_unit(root, layer_name, layer_dir, int(cfg['max_file_loc']), check_names=False)
        for rel, floc in unit['oversized']:
            errors.append(f"File ceiling exceeded: {rel} has {floc} LoC (max {cfg['max_file_loc']}).")
        layers.append(unit)

    mode, groups = discover_structure(root, cfg)
    root_children: list[dict[str, Any]] = []
    all_cells: list[dict[str, Any]] = []

    if mode == 'domains':
        check_branching('app-root', len(groups), cfg, warnings, errors)
        for dom_name, dom_dir, cells in groups:
            check_branching(f'domain/{dom_name}', len(cells), cfg, warnings, errors)
            dom_cells = [
                evaluate_cell(root, f'{dom_name}-{cname}', cdir, cfg, write, written, warnings, errors)
                for cname, cdir in cells
            ]
            all_cells.extend(dom_cells)
            dom_files = sum(c['files'] for c in dom_cells)
            dom_loc = sum(c['loc'] for c in dom_cells)
            dom_tokens = sum(c['tokens'] for c in dom_cells)
            dom_map = {
                'schema': 'repo.map/1',
                'kind': 'domain',
                'id': dom_name,
                'path': to_posix(root, dom_dir),
                'budgets': {'max_children': cfg['max_children'], 'max_loc': cfg['max_cell_loc'],
                            'max_tokens': cfg['max_cell_tokens']},
                'metrics': {'files': dom_files, 'loc': dom_loc, 'tokens': dom_tokens, 'child_count': len(dom_cells)},
                'children': [
                    {'id': c['id'], 'kind': 'cell', 'path': c['path'], 'map_path': c['map_path'],
                     'loc': c['loc'], 'tokens': c['tokens'], 'exports_count': c['exports_count']}
                    for c in dom_cells
                ],
            }
            sync_json(root, dom_dir / 'domain.map.json', dom_map, write, written, errors)
            root_children.append({
                'id': dom_name, 'kind': 'domain', 'path': to_posix(root, dom_dir),
                'map_path': f'{to_posix(root, dom_dir)}/domain.map.json',
                'loc': dom_loc, 'tokens': dom_tokens, 'exports_count': sum(c['exports_count'] for c in dom_cells),
            })
    else:
        flat_cells = groups[0][2] if groups else []
        check_branching('app-root', len(flat_cells), cfg, warnings, errors)
        for cname, cdir in flat_cells:
            cell = evaluate_cell(root, cname, cdir, cfg, write, written, warnings, errors)
            all_cells.append(cell)
            root_children.append({
                'id': cell['id'], 'kind': 'cell', 'path': cell['path'], 'map_path': cell['map_path'],
                'loc': cell['loc'], 'tokens': cell['tokens'], 'exports_count': cell['exports_count'],
            })

    if cfg['legacy_root'] and isinstance(cfg['max_legacy_loc'], int):
        legacy_dir = root / str(cfg['legacy_root'])
        legacy_unit = measure_unit(root, 'legacy', legacy_dir, 10**9, check_names=False)
        if legacy_unit['loc'] > cfg['max_legacy_loc']:
            errors.append(
                f"Legacy LoC ratchet breached: {legacy_unit['loc']} > {cfg['max_legacy_loc']} in {cfg['legacy_root']}"
            )

    all_units = layers + all_cells
    total_files = sum(u['files'] for u in all_units)
    total_loc = sum(u['loc'] for u in all_units)
    total_tokens = sum(u['tokens'] for u in all_units)
    if total_loc > cfg['warn_app_loc']:
        warnings.append(f"App reached {total_loc} LoC (tripwire {cfg['warn_app_loc']}). Consider workspace cells.")

    if layers or all_cells:
        root_map = {
            'schema': 'repo.map/1',
            'kind': 'root',
            'id': 'app-root',
            'path': '.',
            'budgets': {'max_children': cfg['max_children'], 'max_loc': cfg['max_cell_loc'],
                        'max_tokens': cfg['max_cell_tokens']},
            'metrics': {'files': total_files, 'loc': total_loc, 'tokens': total_tokens,
                        'child_count': len(root_children)},
            'layers': {
                layer['id']: {'path': layer['path'], 'files': layer['files'], 'loc': layer['loc'],
                              'test_loc': layer['test_loc'], 'tokens': layer['tokens']}
                for layer in layers
            },
            'children': root_children,
        }
        sync_json(root, root / '.agents' / 'maps' / 'root.map.json', root_map, write, written, errors)

    return {
        'schema': 'topology.check/1',
        'ok': not errors,
        'mode': mode,
        'written': written,
        'summary': {'files': total_files, 'loc': total_loc, 'tokens': total_tokens, 'cells': len(all_cells)},
        'units': [
            {'label': f"cell/{u['id']}" if u in all_cells else u['id'], 'loc': u['loc'],
             'test_loc': u['test_loc'], 'tokens': u['tokens'], 'files': u['files']}
            for u in all_units
        ],
        'warnings': warnings,
        'errors': errors,
    }


def print_table(result: dict[str, Any]) -> None:
    for path in result['written']:
        print(f'Updated {path}')
    if result['units']:
        bar = '-' * 68
        print(f'\nTopology Summary ({result["mode"]})\n{bar}')
        print(f'{"Unit":<26} {"LoC":>7} {"Test":>7} {"Est.Tok":>9} {"Files":>6}\n{bar}')
        for u in result['units']:
            print(f'{u["label"]:<26} {u["loc"]:>7} {u["test_loc"]:>7} {u["tokens"]:>9} {u["files"]:>6}')
        s = result['summary']
        print(f'{bar}\n{"TOTAL":<26} {s["loc"]:>7} {"":>7} {s["tokens"]:>9} {s["files"]:>6}\n')
    for w in result['warnings']:
        print(f'WARN: {w}', file=sys.stderr)
    for e in result['errors']:
        print(f'FAIL: {e}', file=sys.stderr)


def main() -> int:
    parser = argparse.ArgumentParser(description='Stateless cellular topology checker and repo.map/1 compiler.')
    parser.add_argument('--root', default='.', help='Project root directory')
    parser.add_argument('--write', action='store_true', help='Regenerate repo.map/1 files atomically')
    parser.add_argument('--json', action='store_true', help='Emit machine-readable JSON envelope')
    args = parser.parse_args()
    result = run(Path(args.root).resolve(), write=args.write)
    if args.json:
        print(json.dumps(result, indent=2))
    else:
        print_table(result)
    return 0 if result['ok'] else 1


if __name__ == '__main__':
    sys.exit(main())
