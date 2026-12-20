"""Raw source snapshots: saved for replay and evals, and used to skip unchanged sources.

Keys look like ``snapshots/venue_site/<sourceId>/<sha256>.html``: the name is the hash of the
content, so saving the same page twice writes the same object. Next to them,
``snapshots/venue_site/<sourceId>/latest.json`` records the hash of the last listing page we
processed, which is how a pass knows a source hasn't changed, and
``show-pages.json`` remembers what each show's own page said (see ``read_show_pages``).

(The contract has no tool for telling the API "I fetched this source, here is its hash", so
the agent keeps that pointer itself. See the README, "Contract notes".)
"""

import hashlib
import json
from pathlib import Path
from typing import TYPE_CHECKING, Any, Protocol, cast

if TYPE_CHECKING:  # imported only while type checking, like `import type` in TS
    from mypy_boto3_s3 import S3Client

SNAPSHOT_PREFIX = "snapshots"


class SnapshotStore(Protocol):
    def put(self, key: str, body: bytes, content_type: str) -> None: ...

    def get(self, key: str) -> bytes | None: ...


def sha256_hex(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def extension_for(content_type: str) -> str:
    """Pick a file extension from a Content-Type header."""
    ct = content_type.lower()
    if "calendar" in ct:
        return "ics"
    if "json" in ct:
        return "json"
    if "xml" in ct or "rss" in ct:
        return "xml"
    return "html"


def snapshot_key(source_type: str, source_id: str, body: bytes, content_type: str) -> str:
    name = f"{sha256_hex(body)}.{extension_for(content_type)}"
    return f"{SNAPSHOT_PREFIX}/{source_type}/{source_id}/{name}"


def latest_key(source_type: str, source_id: str) -> str:
    return f"{SNAPSHOT_PREFIX}/{source_type}/{source_id}/latest.json"


def read_latest_hash(store: SnapshotStore, source_type: str, source_id: str) -> str | None:
    raw = store.get(latest_key(source_type, source_id))
    if raw is None:
        return None
    data: dict[str, Any] = json.loads(raw)
    value = data.get("contentHash")
    return value if isinstance(value, str) else None


def write_latest(
    store: SnapshotStore, source_type: str, source_id: str, content_hash: str, snapshot: str
) -> None:
    body = json.dumps({"contentHash": content_hash, "snapshotKey": snapshot}).encode()
    store.put(latest_key(source_type, source_id), body, "application/json")


def show_pages_key(source_type: str, source_id: str) -> str:
    return f"{SNAPSHOT_PREFIX}/{source_type}/{source_id}/show-pages.json"


# The keys that are overwritten in place; every other snapshot key names its own content.
MUTABLE_NAMES = ("latest.json", "show-pages.json")


def read_show_pages(store: SnapshotStore, source_type: str, source_id: str) -> dict[str, Any]:
    """Per show URL: the hash of its card when its page was read, and what the page said.

        {"https://venue/event/x/": {"card": "<sha256>", "details": {"description": ...}}}

    Values are plain JSON; the caller checks their shape. A missing or broken file is empty.
    """
    raw = store.get(show_pages_key(source_type, source_id))
    try:
        data: Any = json.loads(raw) if raw is not None else {}
    except json.JSONDecodeError:
        return {}
    return cast("dict[str, Any]", data) if isinstance(data, dict) else {}


def write_show_pages(
    store: SnapshotStore, source_type: str, source_id: str, pages: dict[str, Any]
) -> None:
    body = json.dumps(pages, indent=1, sort_keys=True).encode()
    store.put(show_pages_key(source_type, source_id), body, "application/json")


class LocalSnapshotStore:
    """Snapshots in a local folder (dry runs). Same keys as S3, as relative paths."""

    def __init__(self, root: Path) -> None:
        self.root = root

    def put(self, key: str, body: bytes, content_type: str) -> None:
        path = self.root / key
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(body)

    def get(self, key: str) -> bytes | None:
        path = self.root / key
        return path.read_bytes() if path.exists() else None


class MemorySnapshotStore:
    """Snapshots in a dict (tests and evals)."""

    def __init__(self) -> None:
        self.objects: dict[str, bytes] = {}

    def put(self, key: str, body: bytes, content_type: str) -> None:
        self.objects[key] = body

    def get(self, key: str) -> bytes | None:
        return self.objects.get(key)


class S3SnapshotStore:
    """Snapshots in the artifacts bucket. The bucket's lifecycle rule expires them."""

    def __init__(self, bucket: str, client: "S3Client") -> None:
        self.bucket = bucket
        self._s3 = client

    def put(self, key: str, body: bytes, content_type: str) -> None:
        # Content-addressed keys never change content, so an existing object is left alone.
        # endswith() takes a tuple too: true if the key ends with any of them.
        if not key.endswith(MUTABLE_NAMES) and self._exists(key):
            return
        self._s3.put_object(Bucket=self.bucket, Key=key, Body=body, ContentType=content_type)

    def get(self, key: str) -> bytes | None:
        try:
            response = self._s3.get_object(Bucket=self.bucket, Key=key)
        except self._s3.exceptions.NoSuchKey:
            return None
        return response["Body"].read()

    def _exists(self, key: str) -> bool:
        try:
            self._s3.head_object(Bucket=self.bucket, Key=key)
        except self._s3.exceptions.ClientError:
            return False
        return True
