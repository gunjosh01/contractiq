from __future__ import annotations
"""PDF extraction (page-aware) + robust clause detection."""
import re

try:
    import pymupdf as fitz  # PyMuPDF >= 1.24
except ImportError:
    try:
        import fitz
    except ImportError:  # pragma: no cover
        fitz = None

# Handles: "Article V – Confidentiality", "Section 4 – Termination", "1.1.1 Special conditions", "1) Intro"
KEYWORD = re.compile(r"^\s*((?:ARTICLE|Article|SECTION|Section|CLAUSE|Clause)\s+(?:[IVXLC]+|\d+(?:\.\d+)*))\s*[.:–—-]?\s*(.*)$")
NUMBERED = re.compile(r"^\s*(\d+(?:\.\d+){0,3})[.)]?\s+(\S.*)$")
MAX_CHARS = 1400
MAX_PAGES = 300


def extract_pages(data: bytes, filename: str) -> list[str]:
    if filename.lower().endswith(".txt"):
        return data.decode("utf-8", "ignore").split("\f")[:MAX_PAGES]
    if fitz is None:
        raise RuntimeError("PyMuPDF is not installed")
    with fitz.open(stream=data, filetype="pdf") as doc:
        if doc.needs_pass:
            raise ValueError("password-protected PDFs are not supported")
        if doc.page_count > MAX_PAGES:
            raise ValueError(f"more than {MAX_PAGES} pages")
        return [page.get_text("text")[:20000] for page in doc]


def _heading(rest: str) -> str:
    rest = rest.strip()
    return rest if 0 < len(rest) <= 70 and not rest.endswith((".", ";", ",")) else ""


def parse_clauses(pages: list[str], contract: str) -> list[dict]:
    clauses, cur = [], None

    def flush():
        nonlocal cur
        if cur and cur["text"].strip():
            clauses.extend(_split(cur, contract))
        cur = None

    for pno, page in enumerate(pages, 1):
        for line in page.splitlines():
            if not line.strip():
                continue
            m, num, head = KEYWORD.match(line), None, ""
            if m:
                num, head = m.group(1), _heading(m.group(2))
            else:
                n = NUMBERED.match(line)
                if n and not re.match(r"^\d{4}\b", line.strip()):
                    num, head = n.group(1), _heading(n.group(2))
            if num:
                flush()
                cur = {"number": num, "heading": head, "page": pno, "text": line.strip()}
            else:
                if cur is None:
                    cur = {"number": "Preamble", "heading": "Preamble", "page": pno, "text": ""}
                cur["text"] += " " + line.strip()
    flush()
    return clauses


def _split(c: dict, contract: str) -> list[dict]:
    text = re.sub(r"\s+", " ", c["text"]).strip()
    parts, buf = [], ""
    for s in re.split(r"(?<=[.;:])\s+", text):
        if len(buf) + len(s) > MAX_CHARS and buf:
            parts.append(buf); buf = ""
        buf += (" " if buf else "") + s
    parts.append(buf)
    return [{"contract": contract, "clause_number": c["number"], "clause_heading": c["heading"],
             "page_number": c["page"], "text": p} for p in parts if p]
