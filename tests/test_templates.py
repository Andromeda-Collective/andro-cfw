import pytest
from andro_cfw.deploy import _load_template


def test_worker_template_file_validity():
    content = _load_template("worker.ts")
    assert isinstance(content, str)
    assert len(content) > 100

    # Verify essential endpoints, exports, and handlers exist
    assert "export default {" in content
    assert "async fetch(" in content
    assert "api.telegram.org" in content
    assert "CORS_HEADERS" in content
    assert "/webhook" in content
    assert "/start" in content
    assert "/ping" in content
    assert "/status" in content

    # v3.0.1: live usage dashboard + KV-backed request tracking
    assert "USAGE_KV" in content
    assert "renderDashboard" in content
    assert "DAILY_QUOTA" in content

    # v0.3.4: live-polling stats + recent-requests feed
    assert "/api/usage" in content
    assert "redactPath" in content
    assert "RECENT_LIMIT" in content
    assert "setInterval(poll" in content


def test_wrangler_toml_template_has_kv_placeholder():
    tmpl = _load_template("wrangler.toml.tmpl")
    assert "{worker_name}" in tmpl
    assert "{kv_section}" in tmpl
