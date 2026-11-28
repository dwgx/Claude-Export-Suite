"""Synthetic cross-product fixtures. No account data and no network calls."""
import base64
import hashlib
import json
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from archive import ArchiveError, build_archive, scope_reason

ORIGIN = "https://claude.ai"
CHAT = ORIGIN + "/api/organizations/org_fixture/chat_conversations/conv_fixture"
SESSIONS = ORIGIN + "/v1/code/sessions"
ASSET = CHAT + "/files/file_fixture"


def capture(payload, *, ident="fixture-capture", url=CHAT, **extra):
    body = payload if isinstance(payload, bytes) else json.dumps(payload, ensure_ascii=False).encode()
    return {"id": ident, "url": url, "method": "GET", "status": 200, "complete": True,
            "capture_kind": "fetch", "content_type": "application/json", "body_encoding": "base64",
            "body_base64": base64.b64encode(body).decode(), **extra}


def document(captures=(), assets=(), **extra):
    return {"format": "claude-export-suite-capture", "version": 1, "captures": list(captures),
            "assets": list(assets), "dom_snapshots": [], "jobs": [], "issues": [], **extra}


def asset(body=b"synthetic asset\x00\xff", **extra):
    return {"id": "asset_fixture", "source_url": ASSET, "name": "../../untrusted-name.bin",
            "bytes": len(body), "sha256": hashlib.sha256(body).hexdigest(),
            "body_base64": base64.b64encode(body).decode(), "disposition": "downloaded",
            "original_verified": False, **extra}


class SuiteArchiveTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.input = self.root / "synthetic-input.json"
        self.output = self.root / "new-output.zip"

        # Clean up after closing every ZipFile registered by build() (LIFO).
        self.addCleanup(self.temp.cleanup)

    def build(self, value):
        self.input.write_text(json.dumps(value, ensure_ascii=False), encoding="utf-8")
        result = build_archive([self.input], self.output)
        self.archive = zipfile.ZipFile(self.output)
        self.addCleanup(self.archive.close)
        return result

    def rows(self, name):
        return [json.loads(line) for line in self.archive.read(name).splitlines() if line]

    def test_content_url_families_and_new_exclusions(self):
        allowed = ["/api/organizations", "/api/organizations/org_fixture/chat_conversations_v2?offset=20",
                   "/api/organizations/org_fixture/projects_v2/project_fixture",
                   "/api/organizations/org_fixture/user_artifacts/artifact_fixture",
                   "/api/frame/frames/external", "/api/frame/folders", "/api/frame/artifacts",
                   "/v1/code/sessions", "/v1/code/triggers", "/v1/code/webhook-triggers",
                   "/v1/design/projects?page_size=20", "/v1/design/org/received-projects?totals_only"]
        denied = ["/api/organizations/org_fixture", "/api/organizations/org_fixture/settings",
                  "/api/organizations/org_fixture/chat_conversations/conv_fixture/mark_read",
                  "/api/frame/track", "/v1/code/aibo/composer_notices", "/v1/code/sessions/id/share",
                  "/v1/code/aibo/credentials", "/v1/code/aibo/marketplaces", "/v1/code/aibo/sync",
                  "/v1/design/me", "/v1/design/design-system-migration/run", "/org/received-projects",
                  "/api/frame/frames/%2fexternal", "/api/frame/frames//external"]
        for path in allowed:
            self.assertIsNone(scope_reason(ORIGIN + path), path)
        for path in denied:
            self.assertIsNotNone(scope_reason(ORIGIN + path), path)
        self.build(document([capture(b"EXCLUDED_PAYLOAD", url=ORIGIN + path, ident=str(i)) for i, path in enumerate(denied)]))
        self.assertNotIn(b"EXCLUDED_PAYLOAD", b"".join(self.archive.read(name) for name in self.archive.namelist()))

    def test_products_and_original_session_ids_are_preserved(self):
        captures = [
            capture({"uuid": "conv_fixture", "chat_messages": [{"uuid": "same", "content": "chat"}]}, product="legacy_chat"),
            capture({"id": "session_fixture-with-hyphen", "name": "cloud", "messages": [{"id": "same", "body": "cloud"}]},
                    ident="cloud", url=SESSIONS + "/session_fixture-with-hyphen"),
            capture({"id": "cse_fixture-with-hyphen", "name": "duet", "messages": [{"id": "same", "body": "duet"}]},
                    ident="duet", url=SESSIONS + "/cse_fixture-with-hyphen", page_url=ORIGIN + "/duet"),
            capture({"data": [{"id": "trigger_fixture", "cron": "0 0 * * *"}]}, ident="schedule", url=ORIGIN + "/v1/code/triggers"),
            capture({"id": "project_fixture", "name": "project"}, ident="project", url=ORIGIN + "/v1/design/projects/project_fixture"),
            capture({"id": "artifact_fixture", "name": "artifact"}, ident="artifact", url=ORIGIN + "/api/frame/artifacts/artifact_fixture"),
        ]
        result = self.build(document(captures))
        self.assertEqual(result["format"], "claude-export-suite-archive")
        sessions = self.rows("sessions.jsonl")
        self.assertEqual({row["id"] for row in sessions}, {"session_fixture-with-hyphen", "cse_fixture-with-hyphen"})
        self.assertEqual({row["product"] for row in self.rows("messages.jsonl")}, {"legacy_chat", "cloud_sessions", "duet"})
        self.assertEqual(len(self.rows("projects.jsonl")), 1)
        self.assertEqual(len(self.rows("artifacts.jsonl")), 1)
        coverage = json.loads(self.archive.read("coverage.json"))
        for product in ("legacy_chat", "cloud_sessions", "duet", "projects", "artifacts", "scheduled"):
            self.assertTrue(coverage["products"][product]["observed"])
            self.assertEqual(coverage["products"][product]["completeness"], "unverified")

    def test_all_branches_unknown_blocks_and_explicit_tool_links_survive(self):
        payload = {"uuid": "conv_fixture", "current_leaf_message_uuid": "leaf_active", "chat_messages": [
            {"uuid": "root_fixture", "parent_message_uuid": None, "content": "root"},
            {"uuid": "leaf_active", "parent_message_uuid": "root_fixture", "content": [
                {"type": "tool_use", "id": "call_fixture", "name": "synthetic", "input": {"x": 1}},
                {"type": "tool_result", "tool_use_id": "call_fixture", "content": "result"},
                {"type": "unknown_future_block", "all_fields": [1, False, None]}],
             "files": [{"file_uuid": "file_fixture", "file_name": "asset.bin", "preview_url": ASSET}]},
            {"uuid": "leaf_sibling", "parent_message_uuid": "root_fixture", "content": "sibling"},
        ]}
        self.build(document([capture(payload)]))
        messages = self.rows("messages.jsonl")
        self.assertEqual({row["id"] for row in messages}, {"root_fixture", "leaf_active", "leaf_sibling"})
        active = next(row for row in messages if row["id"] == "leaf_active")
        self.assertEqual(active["payload"]["content"][2]["all_fields"], [1, False, None])
        relations = self.rows("relationships.jsonl")
        self.assertEqual(sum(row["relationship_type"] == "reply_to" for row in relations), 2)
        self.assertTrue(any(row["relationship_type"] == "result_of" and row["target"]["id"] == "call_fixture" for row in relations))
        self.assertTrue(any(row["relationship_type"] == "references_asset" for row in relations))
        self.assertTrue(all(row["source_refs"][0]["json_pointer"] for row in relations))

    def test_filtered_code_events_remain_partial_and_empty_messages_survive(self):
        payload = {"data": [{"event_id": "event_fixture", "payload": {"type": "assistant", "message": {"content": []}}}], "next_cursor": "future_fixture"}
        self.build(document([capture(payload, url=SESSIONS + "/session_fixture/events?exclude_types=user%2Cassistant")]))
        self.assertEqual(len(self.rows("code-events.jsonl")), 1)
        self.assertEqual(self.rows("messages.jsonl")[0]["payload"]["content"], [])
        coverage = json.loads(self.archive.read("coverage.json"))
        self.assertEqual(coverage["completeness"], "partial")
        self.assertEqual(coverage["products"]["cloud_sessions"]["completeness"], "partial")
        self.assertEqual(coverage["products"]["scheduled"]["completeness"], "unverified")
        raw = self.archive.read(self.rows("captures.jsonl")[0]["raw_path"])
        self.assertEqual(json.loads(raw)["next_cursor"], "future_fixture")

    def test_inline_assets_verify_bytes_and_reference_only_never_counts(self):
        body = b"synthetic asset\x00\xff"
        records = [asset(body, original_verified=True), asset(b"", id="empty_fixture"),
                   asset(body, id="reference_fixture", disposition="reference_only")]
        manifest = self.build(document(assets=records))
        assets = self.rows("assets.jsonl")
        self.assertEqual(manifest["counts"]["verified_asset_records"], 2)
        self.assertEqual(self.archive.read(assets[0]["body_path"]), body)
        self.assertEqual(self.archive.read(assets[1]["body_path"]), b"")
        self.assertFalse(assets[2]["included"])
        self.assertIsNone(assets[2]["body_path"])
        self.assertTrue(all(not item["original_verified"] for item in assets))
        self.assertTrue(all(".." not in name.split("/") for name in self.archive.namelist()))

    def test_body_capture_reference_reuses_raw_and_checks_parent_provenance(self):
        body = b"asset captured once"
        binary = capture(body, ident="binary_fixture", url=ASSET, capture_kind="asset", content_type="application/octet-stream")
        record = asset(body, source_capture_id="parent_fixture", body_capture_id="binary_fixture")
        del record["body_base64"]
        manifest = self.build(document([capture({}, ident="parent_fixture", product="duet"), binary], [record]))
        rows = self.rows("captures.jsonl")
        saved = self.rows("assets.jsonl")[0]
        self.assertEqual(saved["body_path"], rows[1]["raw_path"])
        self.assertEqual(saved["product"], "duet")
        self.assertEqual(saved["bytes"], len(body))
        self.assertEqual(saved["sha256"], hashlib.sha256(body).hexdigest())
        self.assertEqual(manifest["counts"]["verified_asset_records"], 1)
        self.assertFalse(any(name.startswith("assets/") for name in self.archive.namelist()))

    def test_broken_ambiguous_mismatched_asset_references_are_gaps(self):
        body = b"fixture"
        captures = [capture(body, ident="same_fixture", url=ASSET, capture_kind="asset"),
                    capture(body, ident="same_fixture", url=ASSET, capture_kind="asset"),
                    capture(body, ident="wrong_kind", url=ASSET),
                    capture(body, ident="wrong_url", url=CHAT + "/files/different_fixture", capture_kind="asset"),
                    capture(body, ident="incomplete", url=ASSET, capture_kind="asset", complete=False)]
        records = []
        for ident in ("missing_fixture", "same_fixture", "wrong_kind", "wrong_url", "incomplete"):
            record = asset(body, id=ident, body_capture_id=ident)
            del record["body_base64"]
            records.append(record)
        records.append(asset(body, id="two_bodies", body_capture_id="same_fixture"))
        manifest = self.build(document(captures, records))
        self.assertEqual(manifest["counts"]["verified_asset_records"], 0)
        self.assertEqual(manifest["completeness"], "partial")
        codes = {row["code"] for row in self.rows("issues.jsonl")}
        self.assertTrue({"asset_body_capture_unresolved", "asset_body_source_mismatch", "asset_body_ambiguous", "asset_integrity_failed"} <= codes)

    def test_bad_asset_hash_and_size_preserve_observed_bytes_without_success(self):
        body = b"hash mismatch fixture"
        record = asset(body, sha256="0" * 64, bytes=len(body) + 1)
        manifest = self.build(document(assets=[record]))
        saved = self.rows("assets.jsonl")[0]
        self.assertEqual(self.archive.read(saved["body_path"]), body)
        self.assertIn("/unverified/", saved["body_path"])
        self.assertFalse(saved["included"])
        self.assertEqual(saved["sha256"], hashlib.sha256(body).hexdigest())
        self.assertEqual(manifest["counts"]["verified_asset_records"], 0)
        self.assertEqual(manifest["completeness"], "partial")

    def test_asset_outside_scope_does_not_archive_url_or_bytes(self):
        records = [asset(b"OUTSIDE_ASSET_BYTES", source_url="https://other.invalid/asset?token=OUTSIDE_TOKEN")]
        self.build(document(assets=records))
        combined = b"".join(self.archive.read(name) for name in self.archive.namelist())
        self.assertNotIn(b"OUTSIDE_ASSET_BYTES", combined)
        self.assertNotIn(b"OUTSIDE_TOKEN", combined)
        self.assertNotIn(b"other.invalid", combined)
        self.assertFalse(self.rows("assets.jsonl")[0]["included"])

    def test_non_downloaded_dispositions_cannot_be_promoted_by_matching_capture_bytes(self):
        body = b'{"metadata":"not a downloaded original"}'
        dispositions = ("metadata_only", "unsupported_origin_or_path", "download_failed", "cancelled", "pending", "included")
        records = []
        for disposition in dispositions:
            record = asset(body, id=disposition, disposition=disposition, body_capture_id="metadata_fixture")
            del record["body_base64"]
            records.append(record)
        manifest = self.build(document([capture(body, ident="metadata_fixture", url=ASSET, capture_kind="asset")], records))
        saved = self.rows("assets.jsonl")
        self.assertEqual([row["disposition"] for row in saved], list(dispositions))
        self.assertEqual([row["source_disposition"] for row in saved], list(dispositions))
        self.assertTrue(all(not row["included"] and not row["integrity_verified"] for row in saved))
        self.assertEqual(manifest["counts"]["verified_asset_records"], 0)
        self.assertEqual(self.archive.read(self.rows("captures.jsonl")[0]["raw_path"]), body)
        self.assertEqual(manifest["completeness"], "partial")

    def test_job_provenance_is_preserved_sanitized_and_cannot_upgrade_coverage(self):
        value = document([capture({"chat_messages": []})], jobs=[{"id": "job_fixture", "status": "completed",
            "url": CHAT + "?token=URL_SECRET", "request_headers": {"Authorization": "HEADER_SECRET"},
            "request_body": "BODY_SECRET", "future_field": {"n": 7}}],
            provenance={"source": "synthetic", "authorization": "PROVENANCE_SECRET", "future": [1, 2]},
            coverage={"overall": "complete", "message_count": 999999})
        manifest = self.build(value)
        self.assertEqual(manifest["completeness"], "unverified")
        self.assertEqual(self.rows("jobs.jsonl")[0]["payload"]["future_field"], {"n": 7})
        provenance = json.loads(self.archive.read("provenance.json"))[0]
        self.assertEqual(provenance["metadata"]["coverage"]["overall"], "complete")
        self.assertEqual(provenance["status"], "unverified_input_metadata")
        combined = b"".join(self.archive.read(name) for name in self.archive.namelist())
        for value in (b"URL_SECRET", b"HEADER_SECRET", b"BODY_SECRET", b"PROVENANCE_SECRET"):
            self.assertNotIn(value, combined)

    def test_dom_scopes_are_separate_from_entities_and_do_not_establish_totals(self):
        pages = [ORIGIN + "/chat/conv_fixture", ORIGIN + "/code/session_fixture", ORIGIN + "/duet",
                 ORIGIN + "/cowork/projects", ORIGIN + "/artifacts", ORIGIN + "/scheduled-task"]
        dom = [{"id": str(i), "url": url, "data": {"declared_set_size": 999, "text": "DOM fixture"}} for i, url in enumerate(pages)]
        self.build(document(dom_snapshots=dom))
        coverage = json.loads(self.archive.read("coverage.json"))
        self.assertEqual(len(self.rows("entities.jsonl")), 0)
        for product in ("legacy_chat", "cloud_sessions", "duet", "projects", "artifacts", "scheduled"):
            self.assertEqual(coverage["products"][product]["dom_snapshots"], 1)
            self.assertIsNone(coverage["products"][product]["expected_total"])

    def test_unsupported_version_and_malformed_assets_fail_without_output(self):
        for value in (document(version=2), document(version=True), {**document(), "assets": {"not": "an array"}}):
            self.input.write_text(json.dumps(value), encoding="utf-8")
            with self.assertRaises(ArchiveError):
                build_archive([self.input], self.output)
            self.assertFalse(self.output.exists())


if __name__ == "__main__":
    unittest.main()
