"""Finite, adversarial offline fixtures for archive.py; no network access."""
import base64
import hashlib
import json
import sys
import tempfile
import unittest
import warnings
import zipfile
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from archive import ArchiveError, build_archive, parse_sse, scope_reason


API = "https://claude.ai/v1/code/channels/channel_fixture/messages"


def capture(body, *, ident="cap-1", content_type="application/json", url=API, **kwargs):
    if not isinstance(body, bytes):
        body = json.dumps(body, ensure_ascii=False).encode("utf-8")
    return {"id": ident, "url": url, "method": "GET", "status": 200,
            "capture_kind": "fetch", "content_type": content_type, "complete": True,
            "body_encoding": "base64", "body_base64": base64.b64encode(body).decode("ascii"), **kwargs}


def document(captures, dom=None):
    return {"format": "dwgx-duet-capture", "version": 1,
            "captures": captures, "dom_snapshots": dom or [], "issues": []}


class ArchiveTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.input = self.root / "input.json"
        self.output = self.root / "new.zip"

        # Clean up after closing every ZipFile registered by build() (LIFO).
        self.addCleanup(self.tmp.cleanup)

    def build(self, value):
        self.input.write_text(json.dumps(value, ensure_ascii=False), encoding="utf-8")
        manifest = build_archive([self.input], self.output)
        self.zip = zipfile.ZipFile(self.output)
        self.addCleanup(self.zip.close)
        return manifest

    def rows(self, path):
        return [json.loads(line) for line in self.zip.read(path).decode("utf-8").splitlines() if line]

    def test_utf8_large_body_hash_empty_text_unknown_blocks_and_sha_list(self):
        text = "中文🌈" * 5000 + "\n<script>not executed</script>\n`````"
        data = {"messages": [{"id": "cmsg_full_identifier", "body": text},
                              {"id": "cmsg_empty", "body": "", "blocks": [{"type": "future_card", "x": 42}]}],
                "unknown_envelope": {"future": [None, False, "untouched"]}}
        body = json.dumps(data, ensure_ascii=False).encode("utf-8")
        manifest = self.build(document([capture(body)]))
        cap = self.rows("captures.jsonl")[0]
        self.assertEqual(self.zip.read(cap["raw_path"]), body)
        self.assertEqual(cap["body_sha256"], hashlib.sha256(body).hexdigest())
        entities = self.rows("entities.jsonl")
        self.assertEqual(len(entities), 2)
        self.assertEqual(entities[1]["payload"]["blocks"][0]["x"], 42)
        self.assertEqual(entities[1]["payload"]["body"], "")
        self.assertIn(text, self.zip.read("readable/transcript.md").decode())
        self.assertEqual(manifest["completeness"], "unverified")
        for line in self.zip.read("SHA256SUMS").decode().splitlines():
            digest, name = line.split("  ", 1)
            self.assertEqual(hashlib.sha256(self.zip.read(name)).hexdigest(), digest)

    def test_same_id_variants_and_missing_ids_are_not_collapsed(self):
        a = {"messages": [{"id": "msg_same", "body": "one"}, {"body": "idless"}]}
        b = {"messages": [{"id": "msg_same", "body": "two"}, {"body": "idless"}]}
        self.build(document([capture(a, ident="first"), capture(a, ident="repeat"), capture(b, ident="edited")]))
        rows = self.rows("entities.jsonl")
        self.assertEqual(len(rows), 5)  # 2 identified variants + 3 idless occurrences
        first = next(r for r in rows if r["id"] == "msg_same" and r["payload"]["body"] == "one")
        self.assertEqual(len(first["source_refs"]), 2)
        self.assertTrue(all(r["source_ref"]["json_pointer"] for r in rows))
        coverage = json.loads(self.zip.read("coverage.json"))
        self.assertEqual(coverage["entities_with_multiple_observed_variants"], 1)

    def test_sse_crlf_multidata_utf8_control_and_unterminated_tail(self):
        raw = (b"\xef\xbb\xbfid: ev1\r\nevent: message\r\n"
               + 'data: {"type":"tool_use",\r\ndata: "id":"toolu_full","text":"中🌈"}\r\n\r\n'.encode()
               + b": keepalive\r\n\r\n"
               + b"event: custom\ndata: unfinished")
        frames = parse_sse(raw)
        self.assertEqual(len(frames), 3)
        self.assertEqual(frames[0]["event_id"], "ev1")
        self.assertIn("\n", frames[0]["data"])
        self.assertEqual(frames[1]["kind"], "sse_control")
        self.assertEqual(frames[2]["kind"], "sse_tail")
        self.assertFalse(frames[2]["dispatched"])
        manifest = self.build(document([capture(raw, content_type="text/event-stream")]))
        self.assertEqual(manifest["completeness"], "partial")
        self.assertEqual(self.rows("entities.jsonl")[0]["id"], "toolu_full")
        self.assertEqual(self.rows("events.jsonl")[-1]["raw_text"], "event: custom\ndata: unfinished")

    def test_sse_empty_data_is_event_and_eof_without_blank_is_tail(self):
        frames = parse_sse(b"data:\r\n\r\nid: x\rdata: tail\r")
        self.assertTrue(frames[0]["dispatched"])
        self.assertEqual(frames[0]["data"], "")
        self.assertEqual(frames[1]["kind"], "sse_tail")
        self.assertEqual(frames[1]["raw_text"], "id: x\rdata: tail\r")

    def test_har_base64_missing_body_errors_and_transport_sanitization(self):
        body = b'{"tasks":[{"id":"u_full_task","title":"demo"}]}'
        entries = [
            {"request": {"url": API + "?access_token=DO_NOT_COPY&limit=20", "method": "GET",
                         "headers": [{"name": "Authorization", "value": "HEADER_SECRET"}],
                         "postData": {"text": "POST_SECRET"}, "cookies": [{"name": "a", "value": "COOKIE_SECRET"}]},
             "response": {"status": 200, "headers": [{"name": "Set-Cookie", "value": "SET_COOKIE_SECRET"}],
                          "content": {"mimeType": "application/json", "encoding": "base64", "text": base64.b64encode(body).decode()}}, "time": 12},
            {"request": {"url": API, "method": "GET"}, "response": {"status": 200, "content": {"mimeType": "application/json"}}},
            {"request": {"url": API, "method": "GET"}, "response": {"status": 503, "content": {"text": "unavailable"}}, "_error": "network failed"},
            {"request": {"url": API, "method": "GET"}, "response": {"status": 200, "content": {"encoding": "base64", "text": "!!!"}}},
        ]
        manifest = self.build({"log": {"entries": entries}})
        cap = self.rows("captures.jsonl")[0]
        self.assertEqual(self.zip.read(cap["raw_path"]), body)
        self.assertIn("access_token=[REDACTED]", cap["url"])
        all_data = b"\n".join(self.zip.read(n) for n in self.zip.namelist())
        for secret in (b"DO_NOT_COPY", b"HEADER_SECRET", b"POST_SECRET", b"COOKIE_SECRET", b"SET_COOKIE_SECRET"):
            self.assertNotIn(secret, all_data)
        self.assertEqual(manifest["completeness"], "partial")
        self.assertTrue(any(i["code"] == "response_body_missing" for i in self.rows("issues.jsonl")))

    def test_url_scope_is_exact_and_rejected_payload_not_archived(self):
        rejected = ["https://claude.ai.evil.test/v1/code/channels/x", "http://claude.ai/v1/code/channels/x",
                    "https://claude.ai@evil.test/v1/code/channels/x", "https://claude.ai:8443/v1/code/channels/x",
                    "https://claude.ai/v1/code/channels/../auth", "https://claude.ai/v1/code/channels/%2e%2e/auth",
                    "https://claude.ai/v1/code/aibo/presence", "https://claude.ai/v1/code/aibo/telemetry",
                    "https://claude.ai/v1/code/aibo/auth/login", "https://claude.ai/api/other"]
        self.assertTrue(all(scope_reason(url) for url in rejected))
        self.assertIsNone(scope_reason("https://claude.ai/v1/code/channel-groups"))
        self.assertIsNone(scope_reason("https://claude.ai/v1/code/sessions/cse_full/events"))
        self.build(document([capture({"secret": "OUTSIDE_BODY"}, url=url, ident=str(i)) for i, url in enumerate(rejected)]))
        self.assertFalse(any(n.startswith("raw/") for n in self.zip.namelist()))
        self.assertNotIn(b"OUTSIDE_BODY", b"".join(self.zip.read(n) for n in self.zip.namelist()))

    def test_dom_is_separate_and_filenames_do_not_trust_ids(self):
        dom = {"id": "../../bad", "kind": "dom", "at": "now", "url": "https://claude.ai/duet?pane=tasks",
               "data": {"feeds": [{"name": "Claude", "declared_set_size": 852,
                                   "articles": [{"id": "cmsg_dom", "text": "DOM_ONLY", "position": 1}]}]}}
        self.build(document([capture({"messages": [{"id": "../../evil", "body": "body"}]}, ident="../../path")], [dom]))
        self.assertEqual(len(self.rows("entities.jsonl")), 1)
        self.assertEqual(self.rows("entities.jsonl")[0]["id"], "../../evil")
        self.assertNotIn("DOM_ONLY", self.zip.read("readable/transcript.md").decode())
        self.assertTrue(all(not n.startswith("/") and ".." not in n.split("/") for n in self.zip.namelist()))
        coverage = json.loads(self.zip.read("coverage.json"))
        self.assertIsNone(coverage["dimensions"]["timeline"]["expected_total"])

    def test_collection_envelope_is_not_a_message_and_heading_is_escaped(self):
        data = {"messages": {"items": [{"type": "message", "id": "<script>bad</script>", "body": "text"}]}}
        self.build(document([capture(data)]))
        self.assertEqual(len(self.rows("entities.jsonl")), 1)
        text = self.zip.read("readable/transcript.md").decode()
        self.assertIn("ID: <script>bad</script>", text)
        self.assertNotIn("## <script>", text)

    def test_scope_isolated_and_named_projections(self):
        data = {"tasks": [{"id": "same_id", "title": "task"}],
                "schedules": [{"id": "sch1", "cron": "0 0 * * *"}],
                "sessions": [{"id": "cse1", "title": "session"}]}
        self.build(document([capture(data, url="https://claude.ai/v1/code/channels/chan_A/messages"),
                             capture(data, ident="other", url="https://claude.ai/v1/code/channels/chan_B/messages")]))
        self.assertEqual(len(self.rows("tasks.jsonl")), 2)
        self.assertEqual(len(self.rows("schedules.jsonl")), 2)
        self.assertEqual(len(self.rows("sessions.jsonl")), 2)
        self.assertEqual({e["scope"] for e in self.rows("tasks.jsonl")}, {"channel:chan_A", "channel:chan_B"})
        self.assertTrue(all(e["scope"] == e["source_ref"]["scope"] for e in self.rows("entities.jsonl")))

    def test_representation_har_truncation_size_and_code_dom(self):
        self.input.write_text(json.dumps(document([capture({"messages": []}, body_representation="xhr_text_utf8_reencoded")], [
            {"id": "code-dom", "url": "https://claude.ai/code/cse_real", "kind": "dom", "data": {"feeds": []}}
        ])), encoding="utf-8")
        har = self.root / "input.har"
        har.write_text(json.dumps({"log": {"entries": [
            {"request": {"url": API, "method": "GET"}, "response": {"status": 200, "content": {
                "mimeType": "application/json", "text": '{"messages":[]}', "size": 999, "_truncated": True}}}
        ]}}), encoding="utf-8")
        manifest = build_archive([self.input, har], self.output)
        self.zip = zipfile.ZipFile(self.output)
        self.addCleanup(self.zip.close)
        caps = self.rows("captures.jsonl")
        self.assertEqual(caps[0]["body_representation"], "xhr_text_utf8_reencoded")
        self.assertEqual(caps[1]["body_representation"], "har_text_utf8_reencoded")
        codes = {i["code"] for i in self.rows("issues.jsonl")}
        self.assertIn("source_reports_truncated", codes)
        self.assertIn("declared_body_size_mismatch", codes)
        self.assertEqual(manifest["counts"]["dom_snapshots"], 1)
        self.assertEqual(manifest["completeness"], "partial")

    def test_unknown_scope_separated_by_input_and_explicit_channel_inherited(self):
        data = {"messages": [{"id": "same", "body": "same"}]}
        self.input.write_text(json.dumps(document([capture(data, url="https://claude.ai/v1/code/channel-groups")])), encoding="utf-8")
        second = self.root / "input2.json"
        second.write_text(self.input.read_text(), encoding="utf-8")
        build_archive([self.input, second], self.output)
        with zipfile.ZipFile(self.output) as archive:
            rows = [json.loads(line) for line in archive.read("entities.jsonl").splitlines()]
        self.assertEqual({r["scope"] for r in rows}, {"input:0", "input:1"})
        payload = {"channel_id": "chan_payload", "messages": [{"id": "same", "body": "same"}]}
        third = self.root / "input3.json"
        third.write_text(json.dumps(document([capture(payload)])), encoding="utf-8")
        output2 = self.root / "second.zip"
        build_archive([third], output2)
        with zipfile.ZipFile(output2) as archive:
            entity = json.loads(archive.read("entities.jsonl").splitlines()[0])
        self.assertEqual(entity["scope"], "channel:chan_payload")
        self.assertEqual(entity["scope_basis"], "payload_channel_id")

    def test_zip_capture_input_hash_and_rejected_ambiguous_members(self):
        payload = json.dumps(document([capture({"tasks": [{"id": "t1", "title": "yes"}]})])).encode()
        source_zip = self.root / "input.zip"
        with zipfile.ZipFile(source_zip, "w", compression=zipfile.ZIP_DEFLATED) as archive:
            archive.writestr("capture.json", payload)
            archive.writestr("README.txt", "local capture")
        manifest = build_archive([source_zip], self.output)
        source = manifest["sources"][0]
        self.assertEqual(source["sha256"], hashlib.sha256(source_zip.read_bytes()).hexdigest())
        self.assertEqual(source["member_sha256"], hashlib.sha256(payload).hexdigest())
        self.assertEqual(source["member"], "capture.json")
        for index, members in enumerate((
            [("capture.json", payload), ("capture.json", payload)],
            [("a/capture.json", payload), ("b/capture.json", payload)],
            [("capture.json", payload), ("../bad", b"bad")],
            [("not-capture.json", payload)],
        )):
            bad_zip = self.root / f"bad-{index}.zip"
            failed = self.root / f"failed-{index}.zip"
            with warnings.catch_warnings():
                warnings.simplefilter("ignore", UserWarning)
                with zipfile.ZipFile(bad_zip, "w") as archive:
                    for name, data in members:
                        archive.writestr(name, data)
            with self.assertRaises(ArchiveError):
                build_archive([bad_zip], failed)
            self.assertFalse(failed.exists())
        big_zip = self.root / "large.zip"
        with zipfile.ZipFile(big_zip, "w", compression=zipfile.ZIP_DEFLATED) as archive:
            archive.writestr("capture.json", b"x" * 2000)
        with patch("archive.MAX_CAPTURE_BYTES", 1000):
            with self.assertRaises(ArchiveError):
                build_archive([big_zip], self.root / "oversize.zip")

    def test_imported_metadata_is_always_inside_markdown_fences(self):
        evil = '![remote](https://example.invalid/image)\n```\n<script>bad</script>'
        data = {evil: {"type": "message", "id": evil, "body": "safe"}}
        value = document([capture(data)])
        value["issues"] = [{"message": evil}]
        self.build(value)
        for name in ("readable/transcript.md", "ISSUES.md"):
            text = self.zip.read(name).decode()
            self.assertIn("![remote]", text)
            active = None
            for line in text.splitlines():
                if active is not None:
                    if line == active:
                        active = None
                    continue
                if line.startswith("```"):
                    active = line.rstrip("text")
                else:
                    self.assertNotIn("![remote]", line)
                    self.assertNotIn("<script>", line)
            self.assertIsNone(active)

    def test_refuses_overwrite_and_failed_build_removes_only_new_zip(self):
        self.input.write_text(json.dumps(document([])), encoding="utf-8")
        self.output.write_bytes(b"KEEP")
        with self.assertRaises(ArchiveError):
            build_archive([self.input], self.output)
        self.assertEqual(self.output.read_bytes(), b"KEEP")
        with self.assertRaises(ArchiveError):
            build_archive([self.input], self.input)
        bad_output = self.root / "failed.zip"
        self.input.write_text("not json", encoding="utf-8")
        with self.assertRaises(ArchiveError):
            build_archive([self.input], bad_output)
        self.assertFalse(bad_output.exists())


if __name__ == "__main__":
    unittest.main()
