#!/usr/bin/env python3
"""Repo-local guardrail and CI feedback loop runner.

Python 3.9+, standard library only.
Runs:
1. All 7 convictions via sibling check_convictions.py.
2. Local `mise run check` (with recursion guard).
3. GitHub Actions status, failed jobs/steps, annotations, and job logs for pushed HEAD commits.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

SCRIPTS_DIR = Path(__file__).resolve().parent
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

import check_convictions  # noqa: E402

RECURSION_ENV = 'FOUNDATION_GUARDRAILS_RUNNING'
GITHUB_REMOTE_RE = re.compile(r'github\.com[:/]([^/\s]+)/([^/\s]+?)(?:\.git)?$')
FAIL_CONCLUSIONS = {'failure', 'timed_out', 'cancelled', 'action_required', 'stale'}
API_HEADERS = {
    'Accept': 'application/vnd.github+json',
    'User-Agent': 'foundation-check-guardrails',
}
ANSI_RE = re.compile(r'\x1b\[[0-9;?]*[ -/]*[@-~]')
LOG_TS_RE = re.compile(r'^\ufeff?\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z ')
LOG_TAIL_LINES = 30
LOG_ERROR_LINES = 20


def git_cmd(root: Path, *args: str) -> tuple[int, str]:
    try:
        proc = subprocess.run(
            ['git', *args], cwd=root, capture_output=True, text=True, timeout=10,
        )
        return proc.returncode, proc.stdout.strip()
    except (OSError, subprocess.SubprocessError):
        return 1, ''


def parse_github_remote(url: str) -> tuple[str, str] | None:
    m = GITHUB_REMOTE_RE.search(url.strip())
    return (m.group(1), m.group(2)) if m else None


def run_mise_check(root: Path, skip: bool) -> tuple[str, list[str]]:
    if skip:
        return 'skip', ['Skipped via --skip-mise.']
    if os.environ.get(RECURSION_ENV) == '1':
        return 'skip', ['Recursion guard active; skipping nested `mise run check`.']
    mise = check_convictions.parse_mise(root)
    if 'check' not in mise['tasks']:
        return 'na', ['No `check` task defined in mise.toml.']
    if shutil.which('mise') is None:
        return 'fail', ['`mise` binary not found on PATH.']
    env = dict(os.environ)
    env[RECURSION_ENV] = '1'
    try:
        proc = subprocess.run(
            ['mise', 'run', 'check'], cwd=root, env=env, capture_output=True, text=True,
        )
    except (OSError, subprocess.SubprocessError) as exc:
        return 'fail', [f'Failed to run `mise run check`: {exc}']
    if proc.returncode == 0:
        return 'pass', []
    combined = ((proc.stdout or '') + '\n' + (proc.stderr or '')).strip().splitlines()
    tail = combined[-20:] if combined else [f'`mise run check` exited with code {proc.returncode}.']
    return 'fail', [f'`mise run check` failed (exit {proc.returncode}):', *tail]


def github_api_get(endpoint: str, use_gh: bool) -> tuple[Any | None, str | None]:
    if use_gh:
        try:
            proc = subprocess.run(
                ['gh', 'api', endpoint], capture_output=True, text=True, timeout=20,
            )
        except (OSError, subprocess.SubprocessError) as exc:
            return None, f'Failed to run `gh api {endpoint}`: {exc}'
        if proc.returncode != 0:
            msg = (proc.stderr or proc.stdout).strip()
            first = msg.splitlines()[0] if msg else f'exit {proc.returncode}'
            return None, f'`gh api {endpoint}` failed: {first}; check `gh auth status` (needs Actions: read).'
        try:
            return json.loads(proc.stdout), None
        except ValueError as exc:
            return None, f'Invalid JSON from `gh api {endpoint}`: {exc}'
    url = f'https://api.github.com/{endpoint.lstrip("/")}'
    req = urllib.request.Request(url, headers=API_HEADERS)
    try:
        with urllib.request.urlopen(req, timeout=20) as resp:
            return json.loads(resp.read().decode('utf-8')), None
    except urllib.error.HTTPError as exc:
        if exc.code in (401, 403, 404):
            return None, (
                f'GitHub API returned HTTP {exc.code} for {endpoint}; '
                'run `gh auth login` to inspect private repository CI.'
            )
        return None, f'GitHub API error (HTTP {exc.code}) for {endpoint}.'
    except (OSError, ValueError) as exc:
        return None, f'Failed to query GitHub API ({endpoint}): {exc}'


def clean_log_lines(raw: str) -> list[str]:
    return [LOG_TS_RE.sub('', ANSI_RE.sub('', line)).rstrip() for line in raw.splitlines()]


def fetch_failed_job_log(owner: str, repo: str, job_id: int, job_name: str) -> list[str]:
    try:
        proc = subprocess.run(
            ['gh', 'api', '--allow-escape-sequences', f'repos/{owner}/{repo}/actions/jobs/{job_id}/logs'],
            capture_output=True, text=True, timeout=30,
        )
    except (OSError, subprocess.SubprocessError):
        return []
    if proc.returncode != 0 or not proc.stdout.strip():
        return []
    lines = [ln for ln in clean_log_lines(proc.stdout) if ln.strip()]
    errors = [ln for ln in lines if '##[error]' in ln][:LOG_ERROR_LINES]
    tail = lines[-LOG_TAIL_LINES:]
    out = [f'  log for job "{job_name}":']
    if errors:
        out.append('  ##[error] lines:')
        out.extend(f'    {ln}' for ln in errors)
    out.append(f'  last {len(tail)} lines:')
    out.extend(f'    {ln}' for ln in tail)
    return out


def collect_failure_details(
    owner: str, repo: str, failed_runs: list[dict[str, Any]], use_gh: bool,
) -> list[str]:
    details: list[str] = []
    for run_info in failed_runs:
        name = run_info.get('name', 'unnamed')
        concl = run_info.get('conclusion', 'failure')
        url = run_info.get('html_url', '')
        details.append(f'Workflow "{name}" finished with {concl}' + (f' ({url})' if url else ''))
        run_id = run_info.get('id')
        if run_id is None:
            continue
        jobs_data, err = github_api_get(f'repos/{owner}/{repo}/actions/runs/{run_id}/jobs?per_page=100', use_gh)
        if err:
            details.append(f'  {err}')
            continue
        jobs = jobs_data.get('jobs', []) if isinstance(jobs_data, dict) else []
        for job in jobs:
            if job.get('conclusion') not in FAIL_CONCLUSIONS:
                continue
            j_name = job.get('name', 'unnamed')
            j_url = job.get('html_url', '')
            details.append(f'  job "{j_name}" [{job.get("conclusion")}]' + (f' ({j_url})' if j_url else ''))
            for step in job.get('steps') or []:
                if step.get('conclusion') in FAIL_CONCLUSIONS:
                    details.append(f'    step {step.get("number", "?")} "{step.get("name", "unnamed")}" [{step.get("conclusion")}]')
            job_id = job.get('id')
            if not isinstance(job_id, int):
                continue
            # Job id doubles as check-run id; annotations are best-effort (needs Checks: read).
            ann_data, _ = github_api_get(f'repos/{owner}/{repo}/check-runs/{job_id}/annotations', use_gh)
            if isinstance(ann_data, list):
                for ann in ann_data:
                    if ann.get('annotation_level') != 'failure':
                        continue
                    loc = f'{ann.get("path", "")}:{ann.get("start_line", "")}'
                    msg = str(ann.get('message', '')).strip().splitlines()[0] if ann.get('message') else ''
                    details.append(f'    annotation {loc}: {msg}')
            if use_gh:
                details.extend(fetch_failed_job_log(owner, repo, job_id, j_name))
    return details


def check_ci_feedback(
    root: Path,
    skip: bool,
    wait: bool = True,
    timeout_s: int = 300,
    poll_interval_s: float = 10.0,
) -> tuple[str, list[str]]:
    if skip:
        return 'skip', ['Skipped via --skip-ci.']
    if not check_convictions.read_workflows(root):
        return 'na', ['No CI workflow found.']
    rc, status_out = git_cmd(root, 'status', '--porcelain')
    if rc != 0:
        return 'na', ['Git repository unavailable; skipping CI feedback check.']
    if status_out:
        return 'skip', ['Working tree has uncommitted changes; push to verify CI.']
    rc_sha, sha = git_cmd(root, 'rev-parse', 'HEAD')
    if rc_sha != 0 or not sha:
        return 'na', ['Could not determine HEAD commit SHA.']
    rc_br, remote_branches = git_cmd(root, 'branch', '-r', '--contains', sha)
    if rc_br != 0 or not remote_branches:
        return 'skip', [f'HEAD ({sha[:12]}) is not pushed to a remote branch yet; push to verify CI.']
    rc_url, remote_url = git_cmd(root, 'remote', 'get-url', 'origin')
    gh_repo = parse_github_remote(remote_url) if rc_url == 0 else None
    if gh_repo is None:
        return 'na', ['Non-GitHub remote; inspect CI status via your provider CLI/API.']

    owner, repo = gh_repo
    use_gh = shutil.which('gh') is not None
    deadline = time.monotonic() + max(0, timeout_s)
    endpoint = f'repos/{owner}/{repo}/actions/runs?head_sha={sha}&per_page=100'

    while True:
        payload, err = github_api_get(endpoint, use_gh)
        if err or not isinstance(payload, dict):
            return 'fail', [err or f'Unexpected GitHub API response for {endpoint}.']
        runs = payload.get('workflow_runs') or []
        if not runs:
            return 'na', [f'No GitHub Actions runs reported for {sha[:12]}.']
        pending = [r for r in runs if r.get('status') != 'completed']
        if not pending:
            failed = [r for r in runs if r.get('conclusion') in FAIL_CONCLUSIONS]
            if failed:
                return 'fail', collect_failure_details(owner, repo, failed, use_gh)
            return 'pass', [f'{len(runs)} workflow run(s) passed for {sha[:12]}.']
        names = ', '.join(str(r.get('name', 'unnamed')) for r in pending)
        if not wait or time.monotonic() >= deadline:
            return 'fail', [f'CI still in progress for {sha[:12]}: {names}']
        time.sleep(min(poll_interval_s, max(0.0, deadline - time.monotonic())))


def run(
    root: Path,
    skip_mise: bool = False,
    skip_ci: bool = False,
    wait_ci: bool = True,
    ci_timeout: int = 300,
    poll_interval: float = 10.0,
) -> dict[str, Any]:
    conv = check_convictions.run(root)
    conv_details: list[str] = []
    for c in conv['convictions']:
        if c['status'] == 'fail':
            conv_details.append(f'{c["id"]}: ' + '; '.join(c['details']))
    stages = [
        {'id': 'convictions', 'status': 'pass' if conv['ok'] else 'fail', 'details': conv_details},
    ]
    mise_status, mise_details = run_mise_check(root, skip=skip_mise)
    stages.append({'id': 'mise-check', 'status': mise_status, 'details': mise_details})
    ci_status, ci_details = check_ci_feedback(
        root, skip=skip_ci, wait=wait_ci, timeout_s=ci_timeout, poll_interval_s=poll_interval,
    )
    stages.append({'id': 'ci-feedback', 'status': ci_status, 'details': ci_details})
    failed = [s['id'] for s in stages if s['status'] == 'fail']
    return {
        'schema': 'guardrails.check/1',
        'root': str(root),
        'ok': not failed,
        'failed': failed,
        'stages': stages,
        'convictions': conv['convictions'],
    }


def print_table(result: dict[str, Any]) -> None:
    print(f'\nGuardrails ({result["root"]})\n{"-" * 64}')
    for s in result['stages']:
        tag = s['status'].upper().ljust(4)
        print(f'[{tag}] {s["id"]}')
        for detail in s['details']:
            print(f'       - {detail}')
    print('-' * 64)
    print('PASS' if result['ok'] else f'FAIL ({len(result["failed"])} failing: {", ".join(result["failed"])})')


def main() -> int:
    parser = argparse.ArgumentParser(description='Repo-local guardrail and CI feedback runner.')
    parser.add_argument('--root', default='.', help='Project root directory')
    parser.add_argument('--json', action='store_true', help='Emit machine-readable JSON')
    parser.add_argument('--skip-mise', action='store_true', help='Skip running `mise run check`')
    parser.add_argument('--skip-ci', action='store_true', help='Skip GitHub CI feedback check')
    parser.add_argument('--no-wait', action='store_true', help='Do not wait for in-progress CI runs')
    parser.add_argument('--ci-timeout', type=int, default=300, help='Max seconds to wait for CI (default: 300)')
    args = parser.parse_args()
    result = run(
        Path(args.root).resolve(),
        skip_mise=args.skip_mise,
        skip_ci=args.skip_ci,
        wait_ci=not args.no_wait,
        ci_timeout=args.ci_timeout,
    )
    if args.json:
        print(json.dumps(result, indent=2))
    else:
        print_table(result)
    return 0 if result['ok'] else 1


if __name__ == '__main__':
    sys.exit(main())
