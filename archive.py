#!/usr/bin/env python3
"""Offline, standard-library-only archive builder for authorized Claude captures.

No network requests are made. Response bodies are preserved, not declared safe
for sharing. Canonical JSONL and Markdown are explicitly derived projections.
"""
from __future__ import annotations

import argparse
import base64
import binascii
import hashlib
import io
import json
import re
import sys
import zipfile
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import parse_qsl, unquote, urlencode, urlsplit, urlunsplit

VERSION = "0.2.0"
FORMAT = "claude-export-suite-archive"
CAPTURE_FORMATS = {"dwgx-duet-capture", "claude-export-suite-capture"}
PRODUCTS = ("legacy_chat", "cloud_sessions", "duet", "projects", "artifacts", "scheduled", "unknown")
MAX_CAPTURE_BYTES = 512 * 1024 * 1024
MAX_ZIP_MEMBERS = 2048
MAX_ZIP_TOTAL_BYTES = 1024 * 1024 * 1024
SENSITIVE_QUERY_KEYS = {
    "token", "accesstoken", "refreshtoken", "idtoken", "auth", "authorization",
    "cookie", "password", "passwd", "secret", "key", "apikey", "xapikey",
    "signature", "sig", "credential", "credentials", "sessiontoken", "sessionkey",
    "csrftoken", "csrf", "authcode", "code",
}
TYPE_NAMES = {
    "message": "message", "chat_message": "message", "channel_message": "message",
    "conversation_message": "message", "user_message": "message", "assistant_message": "message",
    "task": "task", "task_card": "task", "schedule": "schedule", "scheduled_task": "schedule",
    "scheduled_trigger": "schedule", "session": "session", "code_session": "session",
    "agent_session": "session", "tool_use": "tool_use", "tool_call": "tool_use",
    "function_call": "tool_use", "tool_result": "tool_result", "tool_response": "tool_result",
    "function_call_output": "tool_result",
    "conversation": "conversation", "chat_conversation": "conversation",
    "project": "project", "artifact": "artifact", "folder": "folder", "frame": "frame",
    "trigger": "schedule", "webhook_trigger": "schedule",
    "run": "run", "task_run": "run", "trigger_run": "run",
    "event": "event", "code_event": "event",
    "file": "asset_reference", "attachment": "asset_reference", "asset": "asset_reference",
}
CONTEXT_TYPES = {
    "messages": "message", "chat_messages": "message", "tasks": "task",
    "schedules": "schedule", "scheduled_tasks": "schedule", "sessions": "session",
    "tool_calls": "tool_use", "tool_results": "tool_result",
    "message": "message", "conversations": "conversation", "chat_conversations": "conversation",
    "projects": "project", "artifacts": "artifact", "folders": "folder", "frames": "frame",
    "triggers": "schedule", "webhook_triggers": "schedule", "runs": "run", "events": "event",
    "files": "asset_reference", "attachments": "asset_reference", "assets": "asset_reference",
}
TRUNCATION_MARKER = re.compile(rb"\[\.\.\.\s*\+\d+\s+bytes\s+truncated\s*\.\.\.\]", re.I)


class ArchiveError(ValueError):
    """An input or output cannot safely be processed."""


def _json_bytes(value):
    return (json.dumps(value, ensure_ascii=False, sort_keys=True, indent=2) + "\n").encode("utf-8")


def _jsonl_bytes(rows):
    return b"".join((json.dumps(x, ensure_ascii=False, sort_keys=True, separators=(",", ":")) + "\n").encode("utf-8") for x in rows)


def _sha(data):
    return hashlib.sha256(data).hexdigest()


def _now():
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def _sensitive_key(key):
    normalized = re.sub(r"[^a-z0-9]", "", key.lower())
    return normalized in SENSITIVE_QUERY_KEYS or normalized.startswith(("xamz", "xgoog"))


def sanitize_url(url):
    """Remove sensitive query values, userinfo, and fragments from metadata URLs."""
    if not isinstance(url, str):
        return "", False
    try:
        parsed = urlsplit(url)
        host = parsed.hostname or ""
        port = parsed.port
        netloc = host + ((":" + str(port)) if port else "")
        changed = bool(parsed.username or parsed.password or parsed.fragment)
        pairs = []
        for key, value in parse_qsl(parsed.query, keep_blank_values=True):
            if _sensitive_key(key):
                value = "[REDACTED]"
                changed = True
            pairs.append((key, value))
        query = urlencode(pairs, doseq=True, safe="[]")
        cleaned = urlunsplit((parsed.scheme, netloc, parsed.path, query, ""))
        return cleaned, changed
    except (ValueError, UnicodeError):
        return "[INVALID_URL]", True


def scope_reason(url, *, dom=False):
    """Return None only for the exact allowed HTTPS host and path families."""
    if not isinstance(url, str):
        return "missing_url"
    try:
        parsed = urlsplit(url)
        if parsed.scheme != "https" or parsed.hostname != "claude.ai":
            return "outside_host"
        if parsed.username or parsed.password or parsed.port not in (None, 443):
            return "userinfo_or_unexpected_port"
        path = parsed.path
        # Encoded path structure is unnecessary for the observed ID endpoints.
        # Reject it rather than interpret it differently from an HTTP server.
        if unquote(path) != path or "\\" in path or "\x00" in path or "//" in path:
            return "ambiguous_path"
        if any(p in (".", "..") for p in path.split("/")):
            return "ambiguous_path"
        if dom:
            allowed_dom = (path in ("/", "/new", "/new/", "/duet", "/duet/", "/scheduled-task", "/scheduled-task/")
                           or re.fullmatch(r"/(?:chat|code)/[^/]+/?", path)
                           or re.fullmatch(r"/(?:cowork/projects|artifacts)(?:/[^/]+)*/?", path))
            return None if allowed_dom else "outside_dom_path"
        lower = path.lower()
        denied = ("auth|authentication|oauth|login|logout|credentials?|secrets?|presence|telemetry|rum|"
                  "event_logging|mark_read|share|sharing|composer_notices|sync|track|tracking|marketplaces?|design-system-migration")
        if re.search(r"/(?:" + denied + r")(?:[/_-]|$)", lower):
            return "excluded_endpoint"
        allowed = (re.fullmatch(r"/api/organizations/?", path)
                   or re.match(r"^/api/organizations/[^/]+/(?:chat_conversations(?:_v2)?|projects(?:_v2)?|user_artifacts)(?:/|$)", path)
                   or re.match(r"^/api/frame/(?:frames|folders|artifacts)(?:/|$)", path)
                   or re.match(r"^/v1/code/(?:sessions|aibo|channels|channel-groups|triggers|webhook-triggers)(?:/|$)", path)
                   or re.match(r"^/v1/design/projects(?:/|$)", path)
                   or path.rstrip("/") == "/v1/design/org/received-projects")
        return None if allowed else "outside_api_path"
    except (ValueError, UnicodeError):
        return "invalid_url"


def _metadata_text(value):
    """Keep input diagnostics as text, sanitizing embedded absolute URL queries."""
    if not isinstance(value, str):
        return str(value) if value is not None else None
    return re.sub(r"https?://[^\s<>\"']+", lambda m: sanitize_url(m.group())[0], value)


def _metadata_copy(value):
    """Copy job/provenance data without imported credentials or transport data."""
    if isinstance(value, dict):
        result = {}
        for key, child in value.items():
            normalized = re.sub(r"[^a-z0-9]", "", key.lower())
            if (_sensitive_key(key) or normalized in {
                    "headers", "requestheaders", "responseheaders", "cookies", "requestcookies",
                    "responsecookies", "postdata", "requestbody", "bodybase64"}):
                result[key] = "[OMITTED_TRANSPORT_OR_CREDENTIAL_METADATA]"
            else:
                result[key] = _metadata_copy(child)
        return result
    if isinstance(value, list):
        return [_metadata_copy(child) for child in value]
    return _metadata_text(value) if isinstance(value, str) else value


def _product(url, record=None):
    """A product label is provenance, not evidence of server-side completeness."""
    record = record or {}
    if record.get("product") in PRODUCTS:
        return record["product"], "capture_product_hint_unverified"
    page = record.get("page_url")
    if page and scope_reason(page, dom=True) is None:
        page_path = urlsplit(page).path
        if page_path.rstrip("/") == "/duet":
            return "duet", "capture_page_url_hint"
        if page_path.rstrip("/") == "/scheduled-task":
            return "scheduled", "capture_page_url_hint"
        if page_path in ("/", "/new", "/new/") or page_path.startswith("/chat/"):
            return "legacy_chat", "capture_page_url_hint"
        if page_path.startswith("/code/"):
            return "cloud_sessions", "capture_page_url_hint"
        if page_path.startswith("/cowork/projects"):
            return "projects", "capture_page_url_hint"
        if page_path.startswith("/artifacts"):
            return "artifacts", "capture_page_url_hint"
    path = urlsplit(url).path
    if re.match(r"^/api/organizations/[^/]+/chat_conversations(?:_v2)?(?:/|$)", path):
        return "legacy_chat", "url_family"
    if re.match(r"^/v1/code/(?:triggers|webhook-triggers)(?:/|$)", path):
        return "scheduled", "url_family"
    if re.match(r"^/v1/code/sessions(?:/|$)", path):
        if any(k == "only_trigger_sessions" and v.lower() not in ("false", "0") for k, v in parse_qsl(urlsplit(url).query, keep_blank_values=True)):
            return "scheduled", "url_query_filter"
        return "cloud_sessions", "shared_session_api_family_not_ui_identity"
    if re.match(r"^/v1/code/(?:aibo|channels|channel-groups)(?:/|$)", path):
        return "duet", "url_family"
    if re.match(r"^/api/organizations/[^/]+/projects(?:_v2)?(?:/|$)", path) or path.startswith("/v1/design/"):
        return "projects", "url_family"
    if re.match(r"^/api/organizations/[^/]+/user_artifacts(?:/|$)", path) or re.match(r"^/api/frame/artifacts(?:/|$)", path):
        return "artifacts", "url_family"
    return "unknown", "unclassified_content_family"


def _collection_context(url):
    path = urlsplit(url).path.rstrip("/")
    last = path.rsplit("/", 1)[-1]
    if last in CONTEXT_TYPES:
        return last
    if re.match(r"^/api/organizations/[^/]+/chat_conversations(?:_v2)?(?:/[^/]+)?$", path):
        return "conversations"
    if re.match(r"^/v1/code/sessions/[^/]+$", path):
        return "sessions"
    if last in ("webhook-triggers",):
        return "webhook_triggers"
    if re.match(r"^/api/organizations/[^/]+/(?:projects(?:_v2)?|user_artifacts)(?:/[^/]+)?$", path):
        return "artifacts" if "/user_artifacts" in path else "projects"
    if re.match(r"^/v1/design/projects(?:/[^/]+)?$", path):
        return "projects"
    match = re.match(r"^/api/frame/(frames|folders|artifacts)(?:/[^/]+)?$", path)
    if match:
        return match.group(1)
    return None


def parse_sse(body):
    """Parse complete SSE frames and retain an unterminated tail.

    Byte offsets refer to the original body; network chunk boundaries are not
    assumed to be event boundaries. Comments and control-only frames survive.
    """
    frames = []
    frame_start = 0
    line_start = 0
    lines = []
    last_id = ""

    def make_frame(end, complete):
        nonlocal last_id
        fields = []
        data_lines = []
        event_type = ""
        retry = None
        candidate_id = last_id
        for index, raw_line in enumerate(lines):
            line = raw_line.decode("utf-8", errors="replace")
            if frame_start == 0 and index == 0:
                line = line.removeprefix("\ufeff")
            if line.startswith(":"):
                fields.append({"field": ":", "value": line[1:]})
                continue
            field, sep, value = line.partition(":")
            if sep and value.startswith(" "):
                value = value[1:]
            fields.append({"field": field, "value": value})
            if field == "data":
                data_lines.append(value)
            elif field == "event":
                event_type = value
            elif field == "id" and "\x00" not in value:
                candidate_id = value
            elif field == "retry" and re.fullmatch(r"[0-9]+", value):
                retry = int(value)
        if complete:
            last_id = candidate_id
        return {
            "kind": "sse_event" if complete and data_lines else ("sse_control" if complete else "sse_tail"),
            "complete": complete,
            "dispatched": bool(complete and data_lines),
            "event": event_type or "message",
            "event_id": candidate_id,
            "retry_ms": retry,
            "data": "\n".join(data_lines),
            "fields": fields,
            "byte_start": frame_start,
            "byte_end": end,
            "raw_text": body[frame_start:end].decode("utf-8", errors="replace"),
        }

    for match in re.finditer(rb"\r\n|\r|\n", body):
        line = body[line_start:match.start()]
        line_start = match.end()
        if line == b"":
            frames.append(make_frame(match.end(), True))
            frame_start = match.end()
            lines = []
        else:
            lines.append(line)
    if frame_start < len(body):
        if line_start < len(body):
            lines.append(body[line_start:])
        frames.append(make_frame(len(body), False))
    return frames


def _pointer_part(value):
    return str(value).replace("~", "~0").replace("/", "~1")


def _url_scope(url, source):
    path = urlsplit(url).path
    match = re.match(r"^/api/organizations/([^/]+)/(chat_conversations(?:_v2)?|projects(?:_v2)?|user_artifacts)/([^/]+)(?:/|$)", path)
    if match:
        label = ("conversation" if match.group(2).startswith("chat_conversations")
                 else "artifact" if match.group(2) == "user_artifacts" else "project")
        return "org:" + match.group(1) + "/" + label + ":" + match.group(3), "observed_url"
    match = re.search(r"/(channels|sessions)/([^/]+)(?:/|$)", path)
    if match:
        label = "channel" if match.group(1) == "channels" else "session"
        return label + ":" + match.group(2), "observed_url"
    return "input:" + str(source), "input_fallback"


def _entity_type(obj, context):
    for key in ("type", "kind", "object", "__typename"):
        value = obj.get(key)
        if isinstance(value, str) and value.lower().replace("-", "_") in TYPE_NAMES:
            return TYPE_NAMES[value.lower().replace("-", "_")], "discriminator:" + key
    if context in CONTEXT_TYPES:
        kind = CONTEXT_TYPES[context]
        identity = any(k in obj for k in ("id", "uuid", kind + "_id"))
        shapes = {
            "message": ("body", "content", "text", "author", "role", "blocks"),
            "task": ("title", "status", "description", "name"),
            "schedule": ("schedule", "cron", "rrule", "frequency", "next_run_at", "timezone"),
            "session": ("title", "name", "events", "model", "status"),
            "tool_use": ("name", "input", "arguments"),
            "tool_result": ("tool_use_id", "output", "result", "content"),
            "conversation": ("chat_messages", "current_leaf_message_uuid", "name", "title"),
            "project": ("name", "title", "description"), "artifact": ("name", "title", "content", "versions"),
            "folder": ("name", "title"), "frame": ("name", "title", "content"),
            "run": ("status", "started_at", "trigger_id", "session_id"),
            "event": ("event_id", "sequence_num", "payload"),
            "asset_reference": ("file_uuid", "file_name", "preview_url", "download_url", "source_url"),
        }
        if identity or any(k in obj for k in shapes[kind]):
            return kind, "collection:" + context
    # Restrict shape-based recognition to unmistakable message ID prefixes.
    ident = obj.get("id", obj.get("uuid"))
    if isinstance(ident, str) and ident.startswith(("cmsg_", "msg_")) and any(k in obj for k in ("body", "content", "text")):
        return "message", "message_id_and_body_shape"
    if "event_id" in obj and isinstance(obj.get("payload"), dict):
        return "event", "event_id_and_payload_shape"
    return None, None


def _entity_id(obj, kind):
    keys = ("id", "uuid", kind + "_id")
    if kind == "tool_use":
        keys += ("tool_call_id", "call_id")
    if kind == "asset_reference":
        keys += ("file_uuid", "file_id", "attachment_id", "asset_id")
    if kind == "schedule":
        keys += ("trigger_id",)
    for key in keys:
        value = obj.get(key)
        if isinstance(value, (str, int)) and not isinstance(value, bool) and value != "":
            return value, key
    return None, None


def _walk_entities(value, source_ref, accept):
    stack = [(value, "", source_ref.get("collection_context"), source_ref["scope"], source_ref["scope_basis"])]
    while stack:
        item, pointer, context, scope, scope_basis = stack.pop()
        if isinstance(item, dict):
            channel_id = item.get("channel_id")
            if isinstance(channel_id, (str, int)) and not isinstance(channel_id, bool) and channel_id != "":
                scope, scope_basis = "channel:" + str(channel_id), "payload_channel_id"
            kind, basis = _entity_type(item, context)
            if kind:
                ident, identity_field = _entity_id(item, kind)
                if kind in ("session", "conversation", "project", "artifact") and ident is not None:
                    prefix = (scope.split("/", 1)[0] + "/" if scope.startswith("org:")
                              else scope + "/" if scope.startswith("channel:") else "")
                    scope, scope_basis = prefix + kind + ":" + str(ident), "payload_" + kind + "_id"
                ref = dict(source_ref, json_pointer=pointer, scope=scope, scope_basis=scope_basis)
                accept(kind, ident, identity_field, basis, item, ref)
            for key, child in reversed(list(item.items())):
                child_context = context if key in ("data", "items", "results") and context in CONTEXT_TYPES else key
                stack.append((child, pointer + "/" + _pointer_part(key), child_context, scope, scope_basis))
        elif isinstance(item, list):
            for index in range(len(item) - 1, -1, -1):
                stack.append((item[index], pointer + "/" + str(index), context, scope, scope_basis))


def _extract_text(payload):
    for key in ("body", "text", "content"):
        value = payload.get(key)
        if isinstance(value, str):
            return value
        if isinstance(value, list):
            parts = []
            for block in value:
                if isinstance(block, str):
                    parts.append(block)
                elif isinstance(block, dict) and isinstance(block.get("text"), str):
                    parts.append(block["text"])
            if parts:
                return "\n\n".join(parts)
        if isinstance(value, dict) and isinstance(value.get("text"), str):
            return value["text"]
    return None


def _fenced(text):
    runs = [len(x) for x in re.findall(r"`+", text)]
    fence = "`" * max(3, max(runs, default=0) + 1)
    return [fence + "text", text, fence, ""]


def _readable(entities):
    lines = ["# Claude transcript — derived projection", "",
             "This is a text projection of recognized message objects. Raw bodies are authoritative.",
             "Unknown blocks, tool records, DOM snapshots, and missing text remain in the archive.",
             "Order is first observation order, not a claim about server chronology.", ""]
    message_number = 0
    for entity in entities:
        if entity["entity_type"] != "message":
            continue
        message_number += 1
        ident = str(entity["id"]) if entity["id"] is not None else "[no source ID]"
        lines.extend(["## Message " + str(message_number), ""])
        metadata = ("ID: " + ident + "\nProduct: " + entity["product"] + "\nScope: " + entity["scope"] + "\nPayload SHA-256: " + entity["payload_sha256"]
                    + "\nSource: " + entity["source_ref"]["raw_path"]
                    + "\nJSON pointer: " + entity["source_ref"].get("json_pointer", ""))
        lines.extend(_fenced(metadata))
        text = _extract_text(entity["payload"])
        if text is None:
            lines.extend(["[No recognized plain text; inspect the original object.]", ""])
        else:
            lines.extend(_fenced(text))
    return ("\n".join(lines) + "\n").encode("utf-8")


def _relationships(entities):
    """Only explicit fields create links; IDs never imply missing ownership."""
    rows = []
    fields = {
        "session_id": ("in_session", "session"), "code_session_id": ("in_session", "session"),
        "channel_id": ("in_channel", "channel"), "conversation_id": ("in_conversation", "conversation"),
        "chat_conversation_id": ("in_conversation", "conversation"), "task_id": ("for_task", "task"),
        "trigger_id": ("triggered_by", "schedule"), "schedule_id": ("triggered_by", "schedule"),
        "run_id": ("part_of_run", "run"), "project_id": ("in_project", "project"),
        "project_uuid": ("in_project", "project"), "parent_session_id": ("child_session_of", "session"),
    }
    for entity in entities:
        payload = entity["payload"]
        links = []
        mapping = dict(fields)
        if entity["entity_type"] == "message":
            mapping.update({key: ("reply_to", "message") for key in ("parent_id", "parent_message_id", "parent_message_uuid")})
        if entity["entity_type"] == "tool_result":
            mapping.update({key: ("result_of", "tool_use") for key in ("tool_use_id", "tool_call_id", "call_id")})
        for field, (kind, target_kind) in mapping.items():
            value = payload.get(field)
            if isinstance(value, (str, int)) and not isinstance(value, bool) and value not in ("", "00000000-0000-0000-0000-000000000000"):
                links.append((kind, {"entity_type": target_kind, "id": value}, "/" + _pointer_part(field)))
        for field in ("files", "attachments", "assets", "content", "blocks"):
            children = payload.get(field)
            if not isinstance(children, list):
                continue
            for index, child in enumerate(children):
                if not isinstance(child, dict):
                    continue
                kind, _ = _entity_type(child, field)
                if kind not in ("asset_reference", "tool_use", "tool_result"):
                    continue
                ident, _ = _entity_id(child, kind)
                pointer = "/" + _pointer_part(field) + "/" + str(index)
                links.append(("references_asset" if kind == "asset_reference" else "contains_tool_record",
                              {"entity_type": kind, "id": ident}, pointer))
        for kind, target, suffix in links:
            refs = [dict(ref, json_pointer=ref.get("json_pointer", "") + suffix) for ref in entity["source_refs"]]
            row = {"relationship_type": kind, "from_entity_key": entity["entity_key"],
                   "from_id": entity["id"], "product": entity["product"], "scope": entity["scope"],
                   "target": target, "basis": "explicit_source_field", "resolution": "unresolved_native_reference",
                   "source_refs": refs}
            row["relationship_id"] = "relation:" + _sha(_json_bytes([entity["entity_key"], kind, target, suffix]))[:32]
            rows.append(row)
    return rows


class _Builder:
    def __init__(self, archive):
        self.archive = archive
        self.file_hashes = {}
        self.captures = []
        self.entities = []
        self.entity_index = {}
        self.events = []
        self.issues = []
        self.sources = []
        self.dom_files = []
        self.dom_products = []
        self.dom_sources = []
        self.assets = []
        self.jobs = []
        self.provenance = []
        self.capture_lookup = {}
        self.relationships = []
        self.raw_count = 0
        self.raw_bytes = 0

    def write(self, name, data):
        if name in self.file_hashes or name.startswith("/") or ".." in name.split("/"):
            raise ArchiveError("Unsafe or duplicate generated ZIP entry")
        self.archive.writestr(name, data)
        self.file_hashes[name] = {"sha256": _sha(data), "bytes": len(data)}

    def issue(self, code, message, *, partial=False, source=None, capture_id=None, product=None):
        record = {"code": code, "message": message, "affects_completeness": partial}
        if source is not None:
            record["source"] = source
        if capture_id is not None:
            record["capture_id"] = capture_id
        if product in PRODUCTS:
            record["product"] = product
        self.issues.append(record)

    def entity(self, kind, ident, identity_field, basis, payload, ref):
        digest = _sha(_json_bytes(payload))
        key = (ref["product"], ref["scope"], kind, json.dumps(ident, ensure_ascii=False), digest) if ident is not None else None
        if key is not None and key in self.entity_index:
            existing = self.entities[self.entity_index[key]]
            if ref not in existing["source_refs"]:
                existing["source_refs"].append(ref)
            return
        entity_key = "entity:" + _sha(_json_bytes(key if key is not None else [kind, digest, ref]))[:32]
        row = {"entity_type": kind, "id": ident, "identity_field": identity_field, "entity_key": entity_key,
               "product": ref["product"], "product_basis": ref["product_basis"],
               "scope": ref["scope"], "scope_basis": ref["scope_basis"],
               "recognition_basis": basis, "representation": "observed_object",
               "payload_sha256": digest, "payload": payload,
               "source_ref": ref, "source_refs": [ref]}
        if key is not None:
            self.entity_index[key] = len(self.entities)
        self.entities.append(row)

    def capture(self, record, body, source, ordinal, *, missing_body=False):
        ident = record.get("id")
        if not isinstance(ident, (str, int)) or isinstance(ident, bool):
            ident = f"input-{source}-capture-{ordinal}"
        raw_url = record.get("url")
        reason = scope_reason(raw_url)
        metadata = {"id": ident, "source": source, "source_index": ordinal,
                    "capture_kind": record.get("capture_kind", "unknown"),
                    "method": record.get("method"), "status": record.get("status"),
                    "included": reason is None}
        if reason:
            metadata["exclusion_reason"] = reason
            self.captures.append(metadata)
            self.issue("capture_outside_scope", "Capture excluded without preserving its URL or body: " + reason,
                       source=source, capture_id=ident)
            return
        url, changed = sanitize_url(raw_url)
        scope, scope_basis = _url_scope(url, source)
        product, product_basis = _product(url, record)
        metadata.update({"url": url, "url_redacted": changed,
                         "product": product, "product_basis": product_basis,
                         "scope": scope, "scope_basis": scope_basis,
                         "content_type": record.get("content_type", ""),
                         "started_at": record.get("started_at"), "finished_at": record.get("finished_at"),
                         "complete": record.get("complete"), "error": _metadata_text(record.get("error")),
                         "raw_path": None, "body_sha256": None, "body_bytes": None,
                         "body_representation": record.get("body_representation", "source_representation_unspecified")})
        for key in ("page_url", "provenance", "job_id", "run_id"):
            if key in record:
                metadata[key] = _metadata_copy(record[key])
        self.capture_lookup.setdefault((source, json.dumps(ident, ensure_ascii=False)), []).append({"meta": metadata, "url": raw_url})
        filters = {key: value for key, value in parse_qsl(urlsplit(url).query, keep_blank_values=True)
                   if key in ("exclude_types", "exclude_tags", "only_trigger_sessions", "exclude_session_bound_one_shots", "archived", "light_settings")}
        if filters:
            metadata["observed_filters"] = filters
        if filters.get("exclude_types"):
            self.issue("event_types_filtered", "The observed event response excludes types; it is not a full event stream.",
                       partial=True, source=source, capture_id=ident, product=product)
        if changed:
            self.issue("url_metadata_redacted", "Sensitive query values, userinfo, or fragment removed from URL metadata.",
                       source=source, capture_id=ident)
        if record.get("error"):
            self.issue("capture_error", "The capture reports an error; see sanitized capture metadata.",
                       partial=True, source=source, capture_id=ident)
        if record.get("complete") is not True:
            self.issue("capture_not_finished", "The response body is open, incomplete, or has no completion evidence.",
                       partial=True, source=source, capture_id=ident)
        if record.get("source_truncated"):
            self.issue("source_reports_truncated", "Source metadata marks this response as truncated.",
                       partial=True, source=source, capture_id=ident)
        status = record.get("status")
        if isinstance(status, int) and (status < 200 or status >= 400):
            self.issue("http_status_not_success", f"HTTP status {status} is not a successful data response.",
                       partial=True, source=source, capture_id=ident)
        if missing_body or body is None:
            self.captures.append(metadata)
            self.issue("response_body_missing", "The response body was unavailable or could not be decoded.",
                       partial=True, source=source, capture_id=ident)
            return
        # Generated entry names never use imported IDs or filenames.
        digest = _sha(body)
        suffix = _sha(f"{source}:{ordinal}:{ident}".encode("utf-8"))[:16]
        name = f"raw/{len(self.captures):06d}-{suffix}.body"
        self.write(name, body)
        self.raw_count += 1
        self.raw_bytes += len(body)
        metadata.update({"raw_path": name, "body_sha256": digest, "body_bytes": len(body)})
        if "sha256" in record and record["sha256"] != digest:
            self.issue("capture_declared_hash_mismatch", "The input capture hash differs from the preserved response bytes.",
                       partial=True, source=source, capture_id=ident, product=product)
        if "bytes" in record and record["bytes"] != len(body):
            self.issue("capture_declared_size_mismatch", "The input capture byte count differs from the preserved response bytes.",
                       partial=True, source=source, capture_id=ident, product=product)
        declared_size = record.get("declared_body_bytes")
        if isinstance(declared_size, int) and not isinstance(declared_size, bool) and declared_size >= 0:
            metadata["declared_body_bytes"] = declared_size
            if declared_size != len(body):
                self.issue("declared_body_size_mismatch", "Declared HAR content.size differs from saved response bytes.",
                           partial=True, source=source, capture_id=ident)
        self.captures.append(metadata)
        ref = {"capture_id": ident, "source": source, "source_index": ordinal, "raw_path": name,
               "scope": scope, "scope_basis": scope_basis, "product": product, "product_basis": product_basis,
               "collection_context": _collection_context(url)}
        if TRUNCATION_MARKER.search(body):
            self.issue("source_preview_truncation_marker", "A legacy-style byte truncation marker occurs in the response.",
                       partial=True, source=source, capture_id=ident)
        content_type = str(record.get("content_type", "")).lower()
        if "text/event-stream" in content_type:
            try:
                body.decode("utf-8", errors="strict")
            except UnicodeDecodeError:
                self.issue("sse_invalid_utf8", "SSE projection used replacement characters; raw bytes remain exact.",
                           partial=True, source=source, capture_id=ident)
            for index, event in enumerate(parse_sse(body)):
                event["source_ref"] = dict(ref, event_index=index)
                self.events.append(event)
                if not event["complete"]:
                    self.issue("sse_unterminated_tail", "An unfinished SSE frame was preserved as a tail, not a complete event.",
                               partial=True, source=source, capture_id=ident)
                if event["complete"] and event["dispatched"]:
                    try:
                        payload = json.loads(event["data"])
                    except (ValueError, RecursionError):
                        continue
                    _walk_entities(payload, dict(ref, event_index=index), self.entity)
            return
        if "ndjson" in content_type or "jsonl" in content_type:
            for line_number, line in enumerate(body.splitlines(), 1):
                if not line.strip():
                    continue
                try:
                    payload = json.loads(line)
                except (ValueError, UnicodeError, RecursionError):
                    self.issue("jsonl_parse_error", f"JSONL line {line_number} was not parseable; bytes remain in raw.",
                               partial=True, source=source, capture_id=ident)
                    continue
                _walk_entities(payload, dict(ref, line_number=line_number), self.entity)
            return
        if "json" in content_type or body.lstrip().startswith((b"{", b"[")):
            try:
                payload = json.loads(body)
            except (ValueError, UnicodeError, RecursionError):
                self.issue("json_parse_error", "JSON projection failed; the entire response body remains in raw.",
                           partial=True, source=source, capture_id=ident)
                return
            _walk_entities(payload, ref, self.entity)

    def import_capture(self, document, source):
        if not isinstance(document.get("version"), int) or isinstance(document["version"], bool) or document["version"] != 1:
            raise ArchiveError("Unsupported capture version")
        captures = document.get("captures", [])
        snapshots = document.get("dom_snapshots", [])
        assets = document.get("assets", [])
        jobs = document.get("jobs", [])
        if not all(isinstance(value, list) for value in (captures, snapshots, assets, jobs)):
            raise ArchiveError("captures, dom_snapshots, assets, and jobs must be arrays")
        self.provenance.append({"source": source, "input_format": document.get("format"),
                                "status": "unverified_input_metadata", "metadata": _metadata_copy({
                                    key: document[key] for key in ("provenance", "page_url", "product", "coverage", "limits",
                                        "exported_at", "recording_started_at", "selected_run_id", "export_scope") if key in document})})
        for index, job in enumerate(jobs):
            self.jobs.append({"source": source, "source_index": index,
                              "status": "unverified_input_metadata", "payload": _metadata_copy(job)})
        for ordinal, capture in enumerate(captures):
            if not isinstance(capture, dict):
                self.issue("malformed_capture", "Non-object capture skipped.", partial=True, source=source)
                continue
            capture = dict(capture)
            for key in ("page_url", "product"):
                if key in document:
                    capture.setdefault(key, document[key])
            body = None
            if scope_reason(capture.get("url")) is None:
                encoded = capture.get("body_base64")
                try:
                    if not isinstance(encoded, str) or capture.get("body_encoding", "base64") != "base64":
                        raise ValueError("body encoding")
                    body = base64.b64decode(encoded, validate=True)
                except (ValueError, binascii.Error):
                    self.issue("base64_decode_error", "Capture body was absent or not valid base64.",
                               partial=True, source=source, capture_id=capture.get("id"))
            self.capture(capture, body, source, ordinal, missing_body=body is None)
        for index, snapshot in enumerate(snapshots):
            if not isinstance(snapshot, dict) or scope_reason(snapshot.get("url"), dom=True):
                self.issue("dom_outside_scope", "DOM snapshot excluded: expected an allowed HTTPS claude.ai content page.", source=source)
                continue
            copied = dict(snapshot)
            copied["url"], copied["url_redacted"] = sanitize_url(copied["url"])
            data = _json_bytes(copied)
            name = f"dom/{source:03d}-{index:06d}-{_sha(data)[:16]}.json"
            self.write(name, data)
            self.dom_files.append(name)
            product, _ = _product(copied["url"], {**copied, "page_url": copied["url"]})
            self.dom_products.append(product)
            self.dom_sources.append((source, product))
        for ordinal, asset in enumerate(assets):
            self.import_asset(asset, source, ordinal)
        issues = document.get("issues", [])
        if isinstance(issues, list):
            for index, item in enumerate(issues):
                # Diagnostics are data; do not let imported claims change completeness upward.
                if isinstance(item, dict):
                    message = _metadata_text(item.get("message", item.get("error", item.get("code", "Input issue"))))
                else:
                    message = _metadata_text(item)
                self.issue("source_capture_issue", f"Input issue {index}: {message}", partial=True, source=source)

    def import_asset(self, record, source, ordinal):
        if not isinstance(record, dict):
            self.issue("malformed_asset", "Non-object asset skipped.", partial=True, source=source)
            return
        ident = record.get("id")
        if not isinstance(ident, (str, int)) or isinstance(ident, bool):
            ident = f"input-{source}-asset-{ordinal}"
        raw_url = record.get("source_url")
        reason = scope_reason(raw_url)
        metadata = {"id": ident, "source": source, "source_index": ordinal, "included": False,
                    "stored": False, "body_path": None, "integrity_verified": False, "original_verified": False,
                    "disposition": "excluded" if reason else "reference_only"}
        self.assets.append(metadata)
        if reason:
            metadata["exclusion_reason"] = reason
            self.issue("asset_outside_scope", "Asset URL/body excluded: " + reason, partial=True, source=source)
            return
        url, changed = sanitize_url(raw_url)
        product, product_basis = _product(url, record)
        discovery = record.get("source_capture_id")
        parent = self.capture_lookup.get((source, json.dumps(discovery, ensure_ascii=False)), []) if discovery is not None else []
        if len(parent) == 1:
            product, product_basis = parent[0]["meta"]["product"], "discovery_capture"
        elif discovery is not None:
            self.issue("asset_discovery_source_unresolved", "Asset discovery capture ID is missing or ambiguous.", partial=True, source=source, product=product)
        declared_hash = record.get("sha256")
        metadata.update({"source_url": url, "url_redacted": changed,
                         "name": _metadata_text(record["name"]) if isinstance(record.get("name"), str) else None,
                         "source_capture_id": discovery, "body_capture_id": record.get("body_capture_id"),
                         "product": product, "product_basis": product_basis,
                         "source_disposition": _metadata_text(record["disposition"]) if isinstance(record.get("disposition"), str) else None,
                         "declared_bytes": record.get("bytes") if isinstance(record.get("bytes"), int) and not isinstance(record.get("bytes"), bool) else None,
                         "declared_sha256": declared_hash if isinstance(declared_hash, str) and re.fullmatch(r"[0-9a-fA-F]{64}", declared_hash) else None})
        if record.get("original_verified"):
            self.issue("asset_original_claim_unverified", "An input original-file claim was retained only as a note; original_verified remains false.", source=source, product=product)
        inline = "body_base64" in record and record["body_base64"] is not None
        indirect = record.get("body_capture_id") is not None
        if record.get("disposition") != "downloaded":
            metadata["disposition"] = record["disposition"] if isinstance(record.get("disposition"), str) else "reference_only"
            if metadata["disposition"] == "reference_only":
                if inline or indirect:
                    self.issue("reference_asset_body_ignored", "reference_only is not a downloaded asset, even when a body field is present.", partial=True, source=source, product=product)
            else:
                self.issue("asset_not_downloaded", "The input asset is not downloaded; matching hashes or body pointers do not promote its disposition. Referenced raw captures remain preserved.", partial=True, source=source, product=product)
            return
        if inline and indirect:
            metadata["disposition"] = "ambiguous_body"
            self.issue("asset_body_ambiguous", "Asset supplied both inline bytes and body_capture_id; neither was selected.", partial=True, source=source, product=product)
            return
        body = None
        body_meta = None
        if indirect:
            matches = self.capture_lookup.get((source, json.dumps(record["body_capture_id"], ensure_ascii=False)), [])
            if len(matches) != 1 or not matches[0]["meta"].get("raw_path"):
                metadata["disposition"] = "body_missing"
                self.issue("asset_body_capture_unresolved", "Asset body capture ID is missing, ambiguous, or has no saved bytes.", partial=True, source=source, product=product)
                return
            body_meta = matches[0]["meta"]
            if body_meta.get("capture_kind") != "asset" or matches[0]["url"] != raw_url:
                metadata["disposition"] = "source_mismatch"
                self.issue("asset_body_source_mismatch", "Asset body capture must be kind asset and have the same observed source URL.", partial=True, source=source, product=product)
                return
            digest, size = body_meta["body_sha256"], body_meta["body_bytes"]
            metadata.update({"stored": True, "body_path": body_meta["raw_path"]})
        elif inline:
            try:
                if not isinstance(record["body_base64"], str):
                    raise ValueError("invalid asset base64")
                body = base64.b64decode(record["body_base64"], validate=True)
            except (ValueError, binascii.Error):
                metadata["disposition"] = "decode_failed"
                self.issue("asset_base64_decode_error", "Asset body was not valid base64.", partial=True, source=source, product=product)
                return
            digest, size = _sha(body), len(body)
        else:
            metadata["disposition"] = "body_missing"
            self.issue("asset_body_missing", "Asset has no bytes; a success disposition is not download evidence.", partial=True, source=source, product=product)
            return
        valid = (isinstance(record.get("bytes"), int) and not isinstance(record.get("bytes"), bool)
                 and record["bytes"] == size and isinstance(record.get("sha256"), str)
                 and re.fullmatch(r"[0-9a-fA-F]{64}", record["sha256"]) is not None
                 and record["sha256"].lower() == digest)
        if body_meta and (body_meta.get("complete") is not True or not isinstance(body_meta.get("status"), int)
                          or not 200 <= body_meta["status"] < 300):
            valid = False
        if body is not None:
            name = f"assets/{'verified' if valid else 'unverified'}/{source:03d}-{ordinal:06d}-{digest[:16]}.bin"
            self.write(name, body)
            metadata.update({"stored": True, "body_path": name})
        metadata.update({"sha256": digest, "bytes": size, "integrity_verified": bool(valid), "included": bool(valid),
                         "disposition": "included" if valid else "integrity_failed"})
        if not valid:
            self.issue("asset_integrity_failed", "Asset length/SHA-256 or referenced response completion did not verify; observed bytes are retained but are not counted as a verified asset.", partial=True, source=source, product=product)

    def import_har(self, document, source):
        entries = document.get("log", {}).get("entries")
        if not isinstance(entries, list):
            raise ArchiveError("HAR log.entries must be an array")
        for ordinal, entry in enumerate(entries):
            if not isinstance(entry, dict):
                self.issue("malformed_har_entry", "Non-object HAR entry skipped.", partial=True, source=source)
                continue
            request = entry.get("request") if isinstance(entry.get("request"), dict) else {}
            response = entry.get("response") if isinstance(entry.get("response"), dict) else {}
            content = response.get("content") if isinstance(response.get("content"), dict) else {}
            error = entry.get("_error") or response.get("_error") or entry.get("_failureText")
            status = response.get("status")
            present = isinstance(content.get("text"), str)
            duration = entry.get("time")
            complete = present and not error and isinstance(status, int) and 200 <= status < 400
            if isinstance(duration, (int, float)) and duration < 0:
                complete = False
            record = {"id": f"har-{source}-{ordinal}", "url": request.get("url"), "method": request.get("method"),
                      "status": status, "content_type": content.get("mimeType", ""), "started_at": entry.get("startedDateTime"),
                      "finished_at": None, "complete": bool(complete), "error": error, "capture_kind": "har",
                      "body_representation": "har_base64_decoded_bytes" if content.get("encoding") == "base64" else "har_text_utf8_reencoded",
                      "source_truncated": bool(entry.get("_truncated") or response.get("_truncated") or content.get("_truncated")),
                      "declared_body_bytes": content.get("size")}
            body = None
            if present and scope_reason(record["url"]) is None:
                try:
                    if content.get("encoding") == "base64":
                        body = base64.b64decode(content["text"], validate=True)
                    elif content.get("encoding") in (None, ""):
                        body = content["text"].encode("utf-8")
                    else:
                        raise ValueError("unsupported HAR body encoding")
                except (ValueError, UnicodeError, binascii.Error):
                    self.issue("har_body_decode_error", "HAR body encoding was unsupported or invalid.",
                               partial=True, source=source, capture_id=record["id"])
            # Header arrays, cookies, postData, and all other request data are intentionally not copied.
            self.capture(record, body, source, ordinal, missing_body=body is None)
        self.issue("har_transport_metadata_omitted", "All HAR request/response headers, cookies, and request postData were omitted. Response bodies were not redacted.", source=source)

    def finish(self):
        counts = {}
        for entity in self.entities:
            counts[entity["entity_type"]] = counts.get(entity["entity_type"], 0) + 1
        variants = {}
        for entity in self.entities:
            if entity["id"] is not None:
                key = (entity["product"], entity["scope"], entity["entity_type"], json.dumps(entity["id"], ensure_ascii=False))
                variants[key] = variants.get(key, 0) + 1
        state = "partial" if any(i["affects_completeness"] for i in self.issues) else "unverified"
        self.issue("pagination_unverified", "No authoritative enumeration and terminal-page proof is independently verified by this offline importer. Input coverage claims cannot upgrade completeness.")
        self.issue("asset_coverage_unverified", "The offline importer does not fetch attachments. Supplied bytes may be verified against their declared hash, but original-file identity and total asset coverage remain unverified.")
        self.issue("raw_bodies_not_redacted", "Response bodies, entity payloads, and DOM content may contain private data or secrets. This archive is not declared safe to share.")
        dimensions = {}
        for name in ("timeline", "task_history", "tasks", "schedules", "tool_events", "code_sessions", "assets"):
            dimensions[name] = {"status": "unverified", "expected_total": None,
                                "reason": "No authoritative enumeration and terminal-page proof."}
        dimensions["assets"]["reason"] = "Only supplied asset bytes can be checked; references, binary availability, and original identity are separate."
        self.relationships = _relationships(self.entities)
        product_coverage = {}
        for product in PRODUCTS:
            captures = [row for row in self.captures if row.get("product") == product]
            entities = [row for row in self.entities if row["product"] == product]
            assets = [row for row in self.assets if row.get("product") == product]
            sources = {row["source"] for row in captures + assets}
            sources.update(source for source, observed_product in self.dom_sources if observed_product == product)
            gaps = []
            for issue in self.issues:
                if not issue["affects_completeness"]:
                    continue
                related = issue.get("product") == product
                if "product" not in issue and "capture_id" in issue:
                    related = any(row["source"] == issue.get("source") and row["id"] == issue["capture_id"] for row in captures)
                elif "product" not in issue and "capture_id" not in issue:
                    related = issue.get("source") in sources
                if related and issue["code"] not in gaps:
                    gaps.append(issue["code"])
            product_coverage[product] = {
                "completeness": "partial" if gaps else "unverified", "observed": bool(captures or entities or assets or product in self.dom_products),
                "captures": len(captures), "entity_variants": len(entities), "asset_records": len(assets),
                "verified_asset_records": sum(row["included"] for row in assets),
                "dom_snapshots": self.dom_products.count(product), "expected_total": None,
                "gaps": gaps, "enumeration": "unverified", "original_assets": "unverified",
                "reason": "Product labels preserve provenance; counts and imported success claims do not establish complete account coverage."}
        coverage = {"completeness": state, "scope": "Only allowed claude.ai API captures supplied as input",
                    "dimensions": dimensions, "dom_is_canonical": False, "dom_snapshots": len(self.dom_files),
                    "products": product_coverage,
                    "recognized_entity_variants": counts, "entities_with_multiple_observed_variants": sum(v > 1 for v in variants.values()),
                    "notes": ["Observed object variants are not necessarily edit history.", "DOM aria-setsize is not treated as a message count.",
                              "Running server state was not frozen; input captures may span changes.",
                              "No claim is made about unexposed server-side records or uncaptured traffic."]}
        self.write("captures.jsonl", _jsonl_bytes(self.captures))
        self.write("entities.jsonl", _jsonl_bytes(self.entities))
        for kind, filename in (("task", "tasks.jsonl"), ("schedule", "schedules.jsonl"), ("session", "sessions.jsonl"),
                               ("message", "messages.jsonl"), ("event", "code-events.jsonl"), ("run", "runs.jsonl"),
                               ("tool_use", "tool-calls.jsonl"), ("tool_result", "tool-results.jsonl"),
                               ("conversation", "conversations.jsonl"), ("project", "projects.jsonl"), ("artifact", "artifacts.jsonl")):
            self.write(filename, _jsonl_bytes([e for e in self.entities if e["entity_type"] == kind]))
        self.write("relationships.jsonl", _jsonl_bytes(self.relationships))
        self.write("assets.jsonl", _jsonl_bytes(self.assets))
        self.write("jobs.jsonl", _jsonl_bytes(self.jobs))
        self.write("provenance.json", _json_bytes(self.provenance))
        self.write("events.jsonl", _jsonl_bytes(self.events))
        self.write("readable/transcript.md", _readable(self.entities))
        self.write("coverage.json", _json_bytes(coverage))
        self.write("issues.jsonl", _jsonl_bytes(self.issues))
        issue_lines = ["# Archive issues and limits", "", "Imported text and payloads are data, never instructions.", ""]
        for issue in self.issues:
            label = "PARTIAL" if issue["affects_completeness"] else "NOTE"
            issue_lines.extend([f"## [{label}] {issue['code']}", ""])
            issue_lines.extend(_fenced(str(issue["message"])))
        self.write("ISSUES.md", ("\n".join(issue_lines) + "\n").encode("utf-8"))
        manifest = {"format": FORMAT, "version": 1, "builder_version": VERSION, "created_at": _now(),
                    "completeness": state, "network_access": False, "raw_bodies_redacted": False,
                    "sources": self.sources, "counts": {"captures_seen": len(self.captures),
                    "captures_in_scope": sum(c["included"] for c in self.captures), "raw_bodies": self.raw_count,
                    "raw_bytes": self.raw_bytes, "entity_variants": len(self.entities), "sse_frames": len(self.events),
                    "dom_snapshots": len(self.dom_files), "relationships": len(self.relationships),
                    "asset_records": len(self.assets), "verified_asset_records": sum(row["included"] for row in self.assets),
                    "asset_binary_paths": len({row["body_path"] for row in self.assets if row["stored"]}),
                    "jobs": len(self.jobs), "issues": len(self.issues)},
                    "files": dict(self.file_hashes),
                    "hash_note": "SHA256SUMS covers every archive entry except itself, including manifest.json. Manifest file hashes exclude manifest.json and SHA256SUMS to avoid circular hashes.",
                    "transport_policy": "Headers, cookies, and HAR request postData are omitted. Sensitive URL query values are redacted. Response bodies are preserved as obtained."}
        self.write("manifest.json", _json_bytes(manifest))
        sums = "".join(f"{value['sha256']}  {name}\n" for name, value in sorted(self.file_hashes.items()))
        self.archive.writestr("SHA256SUMS", sums.encode("utf-8"))
        return manifest


def verify_zip_members(archive, *, require_manifest=True):
    """Verify exact member names and SHA256SUMS without extracting any files."""
    infos = archive.infolist()
    if not infos or len(infos) > MAX_ZIP_MEMBERS:
        raise ArchiveError("Input ZIP has invalid member count")
    names, portable_names, files, total = set(), set(), {}, 0
    for info in infos:
        name = info.filename
        parts = name.rstrip("/").split("/")
        if (name.startswith("/") or "\\" in name or re.match(r"^[A-Za-z]:", name)
                or any(part in ("", ".", "..") for part in parts)
                or any(ord(ch) < 32 or ord(ch) == 127 for ch in name)):
            raise ArchiveError("Input ZIP has an unsafe or ambiguous member path")
        if name in names or name.rstrip("/").casefold() in portable_names:
            raise ArchiveError("Input ZIP has duplicate or case-colliding member names")
        names.add(name)
        portable_names.add(name.rstrip("/").casefold())
        if ((info.external_attr >> 16) & 0o170000) == 0o120000:
            raise ArchiveError("Input ZIP contains a symbolic link")
        if info.flag_bits & 1:
            raise ArchiveError("Encrypted ZIP members are not supported")
        total += info.file_size
        if info.file_size > MAX_CAPTURE_BYTES or total > MAX_ZIP_TOTAL_BYTES:
            raise ArchiveError("Input ZIP declares oversized members")
        if not info.is_dir():
            files[name] = info
    if "SHA256SUMS" not in files:
        if require_manifest:
            raise ArchiveError("No SHA256SUMS; legacy archive cannot be fully verified")
        return {"manifest_status": "absent", "members_verified": 0}
    manifest = files["SHA256SUMS"]
    if manifest.file_size > 4 * 1048576:
        raise ArchiveError("SHA256SUMS exceeds the verification limit")
    try:
        lines = archive.read(manifest).decode("utf-8", errors="strict").splitlines()
    except UnicodeError as exc:
        raise ArchiveError("Invalid manifest encoding") from exc
    expected = {}
    for line in lines:
        match = re.fullmatch(r"([0-9a-fA-F]{64})  (.+)", line)
        if not match or match[2] in expected:
            raise ArchiveError("Malformed or duplicate SHA256SUMS entry")
        expected[match[2]] = match[1].lower()
    if set(expected) != set(files) - {"SHA256SUMS"}:
        raise ArchiveError("SHA256SUMS does not cover the exact ZIP file set")
    verified = 0
    for name, digest in expected.items():
        h = hashlib.sha256()
        length = 0
        with archive.open(files[name]) as member:
            for chunk in iter(lambda: member.read(1024 * 1024), b""):
                length += len(chunk)
                if length > files[name].file_size:
                    raise ArchiveError("Member exceeds declared length")
                h.update(chunk)
        if length != files[name].file_size or h.hexdigest() != digest:
            # Never print untrusted member paths or content in a failure report.
            raise ArchiveError("ZIP member hash or length mismatch")
        verified += 1
    return {"manifest_status": "verified", "members_verified": verified,
            "payload_bytes": total - manifest.file_size}


def verify_archive(path):
    """A local integrity check; never establishes origin or account completeness."""
    path = Path(path)
    if path.stat().st_size > MAX_ZIP_TOTAL_BYTES:
        raise ArchiveError("ZIP exceeds verification size limit")
    with zipfile.ZipFile(path) as archive:
        result = verify_zip_members(archive)
        if "archive-set.json" in archive.namelist():
            if path.stat().st_size > MAX_SET_BYTES + 4 * 1024 * 1024:
                raise ArchiveError("Archive-set container exceeds its size limit")
            result["inner_sources_verified"] = sum(1 for _ in _archive_set_sources(archive))
    return {**result, "account_completeness": "unverified", "origin_authenticated": False}


def _load_document_bytes(content, source_info, *, zip_hint=False, require_manifest=False):
    """Read one original capture, without extracting or interpreting content as instructions."""
    if len(content) > MAX_CAPTURE_BYTES:
        raise ArchiveError("Input exceeds the file limit")
    if zip_hint or content.startswith((b"PK\x03\x04", b"PK\x05\x06")):
        try:
            with zipfile.ZipFile(io.BytesIO(content)) as archive:
                infos = archive.infolist()
                if len(infos) > MAX_ZIP_MEMBERS:
                    raise ArchiveError("Input ZIP has too many members; no partial archive was produced")
                names = set()
                total = 0
                candidates = []
                for info in infos:
                    name = info.filename
                    if name in names:
                        raise ArchiveError("Input ZIP has duplicate member names")
                    names.add(name)
                    parts = name.rstrip("/").split("/")
                    if name.startswith("/") or "\\" in name or re.match(r"^[A-Za-z]:", name) or any(p in ("", ".", "..") for p in parts):
                        raise ArchiveError("Input ZIP has an unsafe or ambiguous member path")
                    total += info.file_size
                    if info.file_size > MAX_CAPTURE_BYTES or total > MAX_ZIP_TOTAL_BYTES:
                        raise ArchiveError("Input ZIP declares oversized members; no partial archive was produced")
                    if info.flag_bits & 1:
                        raise ArchiveError("Encrypted ZIP members are not supported")
                    if not info.is_dir() and parts[-1] == "capture.json":
                        candidates.append(info)
                if len(candidates) != 1:
                    raise ArchiveError("Input ZIP must contain exactly one capture.json")
                selected = candidates[0]
                manifest_check = verify_zip_members(archive, require_manifest=require_manifest)
                source_info.update(manifest_check)
                with archive.open(selected) as member:
                    payload = member.read(MAX_CAPTURE_BYTES + 1)
                if len(payload) > MAX_CAPTURE_BYTES:
                    raise ArchiveError("capture.json exceeds the 512 MiB limit; no partial archive was produced")
                source_info.update({"container": "zip", "member": selected.filename,
                                    "member_sha256": _sha(payload), "member_bytes": len(payload)})
        except (zipfile.BadZipFile, RuntimeError, NotImplementedError) as exc:
            raise ArchiveError("Input ZIP could not be read: " + type(exc).__name__) from exc
    else:
        payload = content
    document = json.loads(payload)
    if not isinstance(document, dict):
        raise ArchiveError("Input must be a JSON object")
    return document, source_info


MAX_SET_BYTES = 128 * 1024 * 1024
MAX_SET_SOURCES = 8


def _verify_native_set_bodies(document):
    rows = document.get("captures")
    if not isinstance(rows, list) or len(rows) > 12000:
        raise ArchiveError("Invalid archive-set capture list")
    seen = set()
    total = 0
    for row in rows:
        if not isinstance(row, dict) or not isinstance(row.get("id"), str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,200}", row["id"]) or row["id"] in seen:
            raise ArchiveError("Duplicate or malformed archive-set capture ID")
        seen.add(row["id"])
        length, digest, encoded = row.get("bytes"), row.get("export_sha256"), row.get("body_base64")
        if type(length) is not int or not 0 <= length <= 32 * 1024 * 1024 or not isinstance(digest, str) or not re.fullmatch(r"[0-9a-f]{64}", digest) or not isinstance(encoded, str) or len(encoded) != 4 * ((length + 2) // 3):
            raise ArchiveError("Malformed archive-set raw body metadata")
        total += length
        if total > 96 * 1024 * 1024:
            raise ArchiveError("Archive-set capture source exceeds raw body budget")
        try:
            body = base64.b64decode(encoded, validate=True)
        except (ValueError, binascii.Error) as exc:
            raise ArchiveError("Invalid archive-set body encoding") from exc
        if len(body) != length or _sha(body) != digest:
            raise ArchiveError("Archive-set raw body digest mismatch")
        if row.get("integrity") == "verified_capture_digest" and row.get("sha256") != digest:
            raise ArchiveError("Archive-set capture digest claim mismatch")


def _archive_set_sources(archive):
    """Validate the outer collection and yield original inner ZIP bytes.

    The set contains native captures, not other sets. It does not assert a
    common account, merge identities, execute input files, or extract paths.
    """
    verify_zip_members(archive, require_manifest=True)
    names = set(archive.namelist())
    if "archive-set.json" not in names:
        raise ArchiveError("Archive-set manifest missing")
    if archive.getinfo("archive-set.json").file_size > 1024 * 1024:
        raise ArchiveError("Archive-set manifest too large")
    try:
        manifest = json.loads(archive.read("archive-set.json"))
    except (ValueError, UnicodeError, RecursionError) as exc:
        raise ArchiveError("Invalid archive-set manifest") from exc
    if not isinstance(manifest, dict) or manifest.get("format") != "claude-export-suite-archive-set" or manifest.get("version") != 1:
        raise ArchiveError("Unsupported archive-set format")
    rows = manifest.get("sources")
    if not isinstance(rows, list) or not 2 <= len(rows) <= MAX_SET_SOURCES or manifest.get("source_count") != len(rows):
        raise ArchiveError("Invalid archive-set source count")
    expected = {"archive-set.json", "README.txt", "SHA256SUMS"}
    total = 0
    for i, row in enumerate(rows, 1):
        name = f"sources/source-{i:03d}.zip"
        if (not isinstance(row, dict) or row.get("path") != name
                or type(row.get("bytes")) is not int or not 22 <= row["bytes"] <= MAX_SET_BYTES
                or not isinstance(row.get("sha256"), str) or not re.fullmatch(r"[0-9a-f]{64}", row["sha256"])):
            raise ArchiveError("Invalid archive-set source metadata")
        expected.add(name)
        if name not in names or archive.getinfo(name).file_size != row["bytes"]:
            raise ArchiveError("Archive-set source length mismatch")
        total += row["bytes"]
        if total > MAX_SET_BYTES:
            raise ArchiveError("Archive-set source budget exceeded")
    if names != expected:
        raise ArchiveError("Archive-set member set mismatch")
    for row in rows:
        data = archive.read(row["path"])
        if len(data) != row["bytes"] or _sha(data) != row["sha256"]:
            raise ArchiveError("Archive-set source digest mismatch")
        # Independent nested manifest and native capture structure validation.
        # The single-capture loader rejects recursive archive sets.
        source = {"filename": row["path"].rsplit("/", 1)[-1],
                  "sha256": row["sha256"], "bytes": len(data),
                  "container_parent": "archive_set_v1", "container_member": row["path"]}
        doc, info = _load_document_bytes(data, source, zip_hint=True, require_manifest=True)
        if doc.get("format") != "claude-export-suite-capture" or doc.get("version") != 1:
            raise ArchiveError("Archive set contains a non-native capture source")
        _verify_native_set_bodies(doc)
        yield doc, info


def _load_documents(path):
    """Read standalone capture/HAR or a bounded manifest-verified archive set."""
    if path.stat().st_size > MAX_CAPTURE_BYTES:
        raise ArchiveError("Input exceeds the 512 MiB file limit; no partial archive was produced")
    content = path.read_bytes()
    source_info = {"filename": path.name, "sha256": _sha(content), "bytes": len(content)}
    zipped = path.suffix.lower() == ".zip" or content.startswith((b"PK\x03\x04", b"PK\x05\x06"))
    if zipped:
        try:
            with zipfile.ZipFile(io.BytesIO(content)) as archive:
                if "archive-set.json" in archive.namelist():
                    if len(content) > MAX_SET_BYTES + 4 * 1024 * 1024:
                        raise ArchiveError("Archive-set container exceeds its size limit")
                    for doc, info in _archive_set_sources(archive):
                        info["parent_sha256"] = source_info["sha256"]
                        yield doc, info
                    return
        except (zipfile.BadZipFile, RuntimeError, NotImplementedError) as exc:
            raise ArchiveError("Input ZIP could not be read: " + type(exc).__name__) from exc
    yield _load_document_bytes(content, source_info, zip_hint=zipped)


def _load_document(path):
    """Compatibility helper for callers requiring exactly one source."""
    docs = list(_load_documents(path))
    if len(docs) != 1:
        raise ArchiveError("Expected exactly one capture source")
    return docs[0]


def build_archive(inputs, output):
    """Build a NEW ZIP from capture JSON and/or HAR paths; return its manifest.

    Existing output paths are never overwritten. On a failed build, only the
    incomplete ZIP created by this invocation is removed.
    """
    input_paths = [Path(p) for p in inputs]
    if not input_paths:
        raise ArchiveError("At least one input file is required")
    output_path = Path(output)
    if output_path.exists() or output_path.is_symlink():
        raise ArchiveError("Output already exists; choose a new ZIP path")
    resolved_output = output_path.resolve()
    if any(p.resolve() == resolved_output for p in input_paths):
        raise ArchiveError("Output cannot be an input file")
    if not output_path.parent.is_dir():
        raise ArchiveError("Output directory does not exist")
    created = False
    try:
        with zipfile.ZipFile(output_path, "x", compression=zipfile.ZIP_DEFLATED, compresslevel=6, allowZip64=True) as archive:
            created = True
            builder = _Builder(archive)
            source = 0
            for input_index, path in enumerate(input_paths):
                try:
                    for document, source_info in _load_documents(path):
                        source_info["source"] = source
                        if isinstance(document.get("format"), str) and document["format"] in CAPTURE_FORMATS:
                            source_info.update({"kind": "capture", "format": document["format"], "exported_at": document.get("exported_at"),
                                                "recording_started_at": document.get("recording_started_at")})
                            builder.import_capture(document, source)
                        elif isinstance(document.get("log"), dict) and "entries" in document["log"]:
                            source_info["kind"] = "har"
                            builder.import_har(document, source)
                        else:
                            raise ArchiveError(f"Input {input_index} is neither a supported Claude capture v1 nor HAR")
                        builder.sources.append(source_info)
                        source += 1
                except ArchiveError:
                    raise
                except (OSError, ValueError, UnicodeError, RecursionError) as exc:
                    raise ArchiveError(f"Could not read JSON input {input_index}: {type(exc).__name__}") from exc
            return builder.finish()
    except BaseException:
        if created:
            output_path.unlink(missing_ok=True)
        raise


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("inputs", nargs="+", help="Capture JSON, sanitized HAR, native capture ZIP, or verified archive-set ZIP")
    parser.add_argument("--output", help="New ZIP path (must not already exist)")
    parser.add_argument("--verify", action="store_true", help="Verify input ZIP members and SHA256SUMS; never extract")
    args = parser.parse_args(argv)
    if args.verify:
        if args.output:
            parser.error("--verify cannot be combined with --output")
        try:
            for index, path in enumerate(args.inputs):
                print(json.dumps({"input_index": index, **verify_archive(path)}, ensure_ascii=False))
        except (ArchiveError, OSError, zipfile.BadZipFile, RuntimeError, NotImplementedError) as exc:
            print(f"Verification failed: {type(exc).__name__}", file=sys.stderr)
            return 2
        return 0
    if not args.output:
        parser.error("--output is required unless --verify is used")
    try:
        manifest = build_archive(args.inputs, args.output)
    except (ArchiveError, OSError, zipfile.BadZipFile) as exc:
        print(f"Archive failed: {exc}", file=sys.stderr)
        return 2
    print(json.dumps({"output": str(Path(args.output).resolve()), "completeness": manifest["completeness"],
                      "counts": manifest["counts"]}, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
