"""Allowlisted Markdown loading and heading-aware, deterministic chunking."""
from __future__ import annotations

import hashlib
import json
import re
from dataclasses import dataclass
from pathlib import Path

from app.knowledge.config import PROJECT_ROOT

CATEGORIES = frozenset({"persona", "trading_methodology", "blockchain", "project"})
TOKEN_RE = re.compile(r"[\u4e00-\u9fff]|[A-Za-z0-9_]+|[^\s]", re.UNICODE)
HEADING_RE = re.compile(r"^(#{1,6})\s+(.+?)\s*$")


@dataclass(frozen=True)
class Source:
    document_id: str
    category: str
    path: Path
    source: str


@dataclass(frozen=True)
class Document:
    document_id: str
    category: str
    source: str
    path: Path
    title: str
    content: str
    version: str


@dataclass(frozen=True)
class Chunk:
    chunk_id: str
    document_id: str
    category: str
    source: str
    section: str
    version: str
    content: str


def load_manifest(path: Path, root: Path = PROJECT_ROOT) -> list[Source]:
    raw = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(raw, list) or not raw:
        raise ValueError("Knowledge manifest must be a nonempty list.")
    sources: list[Source] = []
    ids: set[str] = set()
    paths: set[Path] = set()
    for item in raw:
        if not isinstance(item, dict) or set(item) != {"document_id", "category", "path", "source"}:
            raise ValueError("Invalid knowledge source entry.")
        doc_id, category, relative, source = (item[key] for key in
                                               ("document_id", "category", "path", "source"))
        if (not isinstance(doc_id, str) or not re.fullmatch(r"[a-z0-9][a-z0-9_-]{2,80}", doc_id)
                or doc_id in ids or category not in CATEGORIES or not isinstance(source, str) or not source.strip()
                or not isinstance(relative, str) or not relative.endswith(".md")):
            raise ValueError("Invalid or duplicate knowledge source.")
        full = (root / relative).resolve()
        if not full.is_relative_to(root.resolve()):
            raise ValueError("Knowledge path escapes project root.")
        if full in paths:
            raise ValueError("Duplicate knowledge source path.")
        ids.add(doc_id)
        paths.add(full)
        sources.append(Source(doc_id, category, full, source))
    return sources


def load_markdown(source: Source) -> Document:
    raw = source.path.read_text(encoding="utf-8-sig").replace("\r\n", "\n").strip()
    if not raw or "\x00" in raw or len(raw) > 1_000_000:
        raise ValueError(f"Invalid Markdown document: {source.path}")
    title = next((m.group(2).strip() for line in raw.splitlines()
                  if (m := HEADING_RE.match(line)) and len(m.group(1)) == 1), None)
    if not title:
        raise ValueError(f"Markdown document lacks an H1 title: {source.path}")
    version = hashlib.sha256(raw.encode()).hexdigest()
    return Document(source.document_id, source.category, source.source,
                    source.path, title, raw, version)


def _section_blocks(content: str) -> list[tuple[str, str]]:
    sections: list[tuple[str, str]] = []
    headings: list[str] = []
    lines: list[str] = []
    fenced = False
    for line in content.splitlines():
        if line.lstrip().startswith(("```", "~~~")):
            fenced = not fenced
        match = None if fenced else HEADING_RE.match(line)
        if match:
            if lines:
                sections.append((" / ".join(headings), "\n".join(lines).strip()))
            level, title = len(match.group(1)), match.group(2).strip()
            headings = headings[:level - 1] + [title]
            lines = [line]
        else:
            lines.append(line)
    if lines:
        sections.append((" / ".join(headings), "\n".join(lines).strip()))
    return [(section, body) for section, body in sections if body]


def chunk_document(document: Document, size: int = 550, overlap: int = 80) -> list[Chunk]:
    if size < 100 or overlap < 0 or overlap >= size:
        raise ValueError("Chunk overlap must be smaller than chunk size.")
    chunks: list[Chunk] = []
    for section, body in _section_blocks(document.content):
        spans = list(TOKEN_RE.finditer(body))
        if not spans:
            continue
        step = size - overlap
        for start in range(0, len(spans), step):
            end = min(start + size, len(spans))
            content = body if len(spans) <= size else (
                f"Section: {section}\n" + body[spans[start].start():spans[end - 1].end()]
            )
            digest = hashlib.sha256(f"{document.document_id}\0{section}\0{content}".encode()).hexdigest()
            chunks.append(Chunk(f"ck_{digest}", document.document_id, document.category,
                                document.source, section or document.title, document.version, content))
            if end >= len(spans):
                break
    if not chunks:
        raise ValueError(f"Document has no indexable content: {document.path}")
    return chunks
