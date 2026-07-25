from __future__ import annotations

import re
import secrets
import subprocess
import tempfile
from importlib import resources
from pathlib import Path
from typing import Optional

from .auth import _account_env
from .colors import log_working, log_success, log_error, log_warn, log_dim
from .errors import DeploymentError
from .toolchain import check_node_toolchain

WORKERS_DEV_URL_RE = re.compile(r"https?://[a-zA-Z0-9.\-]+\.workers\.dev")
# Matches: id = "abc123...", "id": "abc123...", id: "abc123...", etc.
KV_NAMESPACE_ID_RE = re.compile(r'id["\']?\s*[:=]\s*["\']([a-f0-9]{8,40})["\']', re.IGNORECASE)
KV_BINDING_NAME = "USAGE_KV"


def _random_worker_name() -> str:
    return "andro-cfw-" + secrets.token_hex(4)


def _load_template(name: str) -> str:
    return resources.files("andro_cfw.templates").joinpath(name).read_text(encoding="utf-8")


def _create_usage_kv_namespace(
    worker_name: str,
    account_label: Optional[str],
    cwd: Optional[Path] = None,
) -> Optional[str]:
    """
    Best-effort creation of a Workers KV namespace used by the deployed
    worker to power its live usage dashboard (daily request count vs.
    the Cloudflare Free plan's 100k req/day quota).

    Runs in ``cwd`` (the worker's own project directory, same as
    ``wrangler deploy`` uses) so account/context resolution behaves
    identically to the deploy step that we already know works.

    This is intentionally non-fatal: if KV creation fails for any reason
    (account limits, network issues, older wrangler versions, etc.) the
    worker still deploys fine as a plain proxy -- the dashboard just shows
    a "tracking unavailable" placeholder instead of live numbers. On
    failure, the raw wrangler output is printed (dimmed) so the cause can
    be diagnosed instead of failing completely silently.
    """
    ns_name = f"{worker_name}-usage"
    env = _account_env(account_label)

    # Try the modern syntax first (wrangler >= 3.60), then fall back to the
    # deprecated `kv:namespace create` syntax for older wrangler installs.
    attempts = [
        ["npx", "--yes", "wrangler", "kv", "namespace", "create", ns_name],
        ["npx", "--yes", "wrangler", "kv:namespace", "create", ns_name],
    ]

    last_combined = ""
    for cmd in attempts:
        try:
            result = subprocess.run(
                cmd,
                cwd=cwd,
                capture_output=True,
                text=True,
                env=env,
                timeout=120,
            )
        except Exception as exc:  # noqa: BLE001
            last_combined = f"(exception while running {' '.join(cmd)}: {exc})"
            continue

        combined = (result.stdout or "") + "\n" + (result.stderr or "")
        last_combined = combined

        if result.returncode != 0:
            continue

        match = KV_NAMESPACE_ID_RE.search(combined)
        if match:
            return match.group(1)

    log_dim("Could not determine a KV namespace ID from wrangler's output:")
    for line in last_combined.strip().splitlines()[-15:]:
        log_dim(f"  {line}")
    return None


def deploy_worker(
    worker_name: Optional[str] = None,
    account_label: Optional[str] = None,
) -> tuple[str, str]:
    """
    Build a minimal Cloudflare Worker project in a temp directory and
    deploy it with `wrangler deploy`. Returns (worker_name, worker_url).
    """
    check_node_toolchain()

    worker_name = worker_name or _random_worker_name()

    with tempfile.TemporaryDirectory(prefix="andro-cfw-") as tmp:
        tmp_path = Path(tmp)

        worker_ts = _load_template("worker.ts")
        wrangler_tmpl = _load_template("wrangler.toml.tmpl")

        # Write a minimal valid wrangler.toml *first* so that the KV
        # namespace creation step below runs inside a real worker project
        # directory -- the same context `wrangler deploy` uses -- instead
        # of an arbitrary cwd with no project/account context.
        (tmp_path / "worker.ts").write_text(worker_ts, encoding="utf-8")
        (tmp_path / "wrangler.toml").write_text(
            wrangler_tmpl.format(worker_name=worker_name, kv_section=""),
            encoding="utf-8",
        )

        log_working("Provisioning usage-dashboard storage (Workers KV)...")
        kv_id = _create_usage_kv_namespace(worker_name, account_label, cwd=tmp_path)
        if kv_id:
            kv_section = (
                f'\n[[kv_namespaces]]\nbinding = "{KV_BINDING_NAME}"\nid = "{kv_id}"\n'
            )
            (tmp_path / "wrangler.toml").write_text(
                wrangler_tmpl.format(worker_name=worker_name, kv_section=kv_section),
                encoding="utf-8",
            )
        else:
            log_warn(
                "Could not provision KV storage for the usage dashboard "
                "(this is non-fatal -- your worker will still deploy and run "
                "normally, but the browser dashboard will show a placeholder "
                "instead of live usage numbers). See the diagnostic output "
                "above for the underlying reason."
            )

        label_note = f" (account: {account_label})" if account_label else ""
        log_working(f"Deploying Cloudflare Worker '{worker_name}'{label_note}...")
        result = subprocess.run(
            ["npx", "--yes", "wrangler", "deploy"],
            cwd=tmp_path,
            capture_output=True,
            text=True,
            env=_account_env(account_label),
        )

        combined_output = result.stdout + "\n" + result.stderr

        if result.returncode != 0:
            raise DeploymentError(
                "Failed to deploy the Cloudflare Worker.\n\n"
                f"--- wrangler output ---\n{combined_output}\n"
                "Make sure you ran `andro-cfw init` and completed the Cloudflare "
                "login step, then try again."
            )

        match = WORKERS_DEV_URL_RE.search(combined_output)
        if not match:
            raise DeploymentError(
                "Worker deployed but the workers.dev URL could not be detected "
                "in wrangler's output. Check your Cloudflare dashboard "
                "(Workers & Pages) to find the URL manually.\n\n"
                f"--- wrangler output ---\n{combined_output}"
            )

        worker_url = match.group(0)
        log_success(f"Worker successfully deployed: {worker_url}")
        return worker_name, worker_url


def teardown_worker(worker_name: str, account_label: Optional[str] = None) -> None:
    """Delete a previously deployed worker (used by `andro-cfw remove`)."""
    check_node_toolchain()
    log_working(f"Deleting Cloudflare Worker '{worker_name}'...")
    subprocess.run(
        ["npx", "--yes", "wrangler", "delete", "--name", worker_name, "--force"],
        capture_output=True,
        text=True,
        env=_account_env(account_label),
    )
