from __future__ import annotations
import hashlib, hmac, os, re, secrets, time, uuid, logging
from collections import defaultdict, deque
from typing import List, Optional
from fastapi import FastAPI, File, UploadFile, Request, Response, HTTPException
from fastapi.responses import FileResponse, JSONResponse, HTMLResponse
from fastapi.staticfiles import StaticFiles
from starlette.middleware.trustedhost import TrustedHostMiddleware
from pydantic import BaseModel, Field
from .ingest import extract_pages, parse_clauses
from .store import Store
from . import llm, analysis

log = logging.getLogger("contractiq")
BASE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.join(BASE, "..", "static")
DATA = os.path.join(BASE, "..", "data")
MAX_BYTES = 20 * 1024 * 1024
MAX_DOCS = int(os.environ.get("CIQ_MAX_DOCS", "25"))
RETENTION_DAYS = int(os.environ.get("CIQ_RETENTION_DAYS", "30"))
SECURE_COOKIE = os.environ.get("CIQ_HTTPS") == "1"
HOSTS = os.environ.get("CIQ_ALLOWED_HOSTS", "localhost,127.0.0.1,testserver").split(",")

# docs/openapi disabled: smaller attack surface
app = FastAPI(title="ContractIQ", docs_url=None, redoc_url=None, openapi_url=None)
app.add_middleware(TrustedHostMiddleware, allowed_hosts=HOSTS)
store = Store()
store.purge(RETENTION_DAYS)


def _secret() -> bytes:
    if os.environ.get("CIQ_SECRET"): return os.environ["CIQ_SECRET"].encode()
    os.makedirs(DATA, exist_ok=True); p = os.path.join(DATA, ".secret")
    if not os.path.exists(p):
        with os.fdopen(os.open(p, os.O_WRONLY | os.O_CREAT, 0o600), "w") as f: f.write(secrets.token_hex(32))
    return open(p).read().strip().encode()
SECRET = _secret()
sign = lambda v: hmac.new(SECRET, v.encode(), hashlib.sha256).hexdigest()[:32]


def owner(req: Request, res: Response) -> str:
    """Signed, unguessable per-browser identity. Forged/tampered cookies are discarded."""
    c = req.cookies.get("ciq_uid", "")
    uid, _, sig = c.partition(".")
    if re.fullmatch(r"[0-9a-f]{32}", uid) and hmac.compare_digest(sig, sign(uid)):
        return uid
    uid = secrets.token_hex(16)
    res.set_cookie("ciq_uid", f"{uid}.{sign(uid)}", httponly=True, samesite="strict", secure=SECURE_COOKIE, max_age=60 * 60 * 24 * 30)
    return uid


# ---------- security middleware ----------
hits: dict = defaultdict(deque)
LIMITS = {"/api/upload": (10, 60), "/api/ask": (30, 60), "default": (120, 60)}


def limited(ip: str, path: str) -> bool:
    n, win = LIMITS.get(path, LIMITS["default"]); q = hits[(ip, path if path in LIMITS else "default")]; now = time.time()
    while q and q[0] < now - win: q.popleft()
    if len(q) >= n: return True
    q.append(now); return False


def csp_for(html_path: str) -> str:
    """Per-page CSP: inline scripts allowed only by hash, no remote scripts, no framing."""
    h = open(html_path, encoding="utf-8").read()
    hashes = " ".join(f"'sha256-{__import__('base64').b64encode(hashlib.sha256(m.encode()).digest()).decode()}'" for m in re.findall(r"<script>(.*?)</script>", h, re.S))
    return ("default-src 'self'; script-src 'self' %s; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; "
            "img-src 'self' data:; media-src 'self'; worker-src 'self' blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'" % hashes)
PAGES = {"/": "index.html", "/index.html": "index.html", "/app": "app.html", "/app.html": "app.html"}
CSP = {n: csp_for(os.path.join(ROOT, n)) for n in ("index.html", "app.html")}


@app.middleware("http")
async def guard(req: Request, call_next):
    ip = req.client.host if req.client else "?"
    p = req.url.path
    if p.startswith("/api/"):
        if limited(ip, p): return JSONResponse({"detail": "Too many requests. Wait a minute and try again."}, 429)
        if req.method in ("POST", "PUT", "DELETE", "PATCH"):
            if req.headers.get("x-requested-with") != "ContractIQ":  # CSRF: browsers can't send this cross-site without CORS preflight
                return JSONResponse({"detail": "Missing CSRF header."}, 403)
            origin = req.headers.get("origin")
            if origin and re.sub(r"^https?://", "", origin) != req.headers.get("host"):
                return JSONResponse({"detail": "Cross-origin request blocked."}, 403)
            if int(req.headers.get("content-length") or 0) > MAX_BYTES * 5 + 1_000_000:
                return JSONResponse({"detail": "Request too large."}, 413)
    try:
        res = await call_next(req)
    except Exception:
        log.exception("unhandled error")  # details go to the server log only, never to the client
        res = JSONResponse({"detail": "Internal error."}, 500)
    res.headers.update({"X-Content-Type-Options": "nosniff", "X-Frame-Options": "DENY", "Referrer-Policy": "no-referrer",
                        "Permissions-Policy": "camera=(), microphone=(), geolocation=()", "Cross-Origin-Opener-Policy": "same-origin"})
    if p in PAGES: res.headers["Content-Security-Policy"] = CSP[PAGES[p]]
    if p.startswith("/api/"): res.headers["Cache-Control"] = "no-store"
    if SECURE_COOKIE: res.headers["Strict-Transport-Security"] = "max-age=31536000; includeSubDomains"
    return res


def page(name: str):
    return FileResponse(os.path.join(ROOT, name), headers={"Content-Security-Policy": CSP[name]})


@app.get("/")
def landing(): return page("index.html")
@app.get("/app.html")
def workspace2(): return page("app.html")
@app.get("/app")
def workspace(): return page("app.html")
@app.get("/favicon.ico")
def favicon(): return Response(status_code=204)
@app.exception_handler(404)
async def nf(req: Request, exc):
    if req.url.path.startswith("/api/"): return JSONResponse({"detail": "Not found."}, 404)
    return HTMLResponse('<body style="font-family:sans-serif;padding:60px;background:#f7eee3"><h2>Page not found</h2><p>Start the app with <code>python run.py</code> and open <a href="/">http://localhost:8000</a>. '
                        'The landing page links only work when served by the app, not when opened as a file.</p></body>', 404)


@app.get("/api/health")
def health(): return {"ok": True, "calibrated": os.path.exists(os.path.join(DATA, "config.json")), "embeddings": "bge" if store.emb.model else "hashed-fallback", "reranker": "cross-encoder" if store.rr.model else "lexical-fallback",
                      "llm": "openai" if os.environ.get("OPENAI_API_KEY") else "ollama-or-extractive"}


SAFE = re.compile(r"[^A-Za-z0-9._ \-()]")


@app.post("/api/upload")
async def upload(req: Request, res: Response, files: List[UploadFile] = File(...)):
    uid, out = owner(req, res), []
    if len(files) > 5: raise HTTPException(400, "Upload at most 5 files at a time.")
    for f in files:
        name = SAFE.sub("_", os.path.basename(f.filename or "contract.pdf"))[:100] or "contract.pdf"
        if len(store.docs(uid)) >= MAX_DOCS:
            out.append({"name": name, "error": f"Library limit of {MAX_DOCS} contracts reached. Delete one first."}); continue
        if not name.lower().endswith((".pdf", ".txt")):
            out.append({"name": name, "error": "Only PDF or TXT files are supported."}); continue
        data = await f.read(MAX_BYTES + 1)  # bounded read
        if len(data) > MAX_BYTES or (name.lower().endswith(".pdf") and not data.startswith(b"%PDF-")):
            out.append({"name": name, "error": "Not a valid PDF under 20 MB."}); continue
        try:
            pages = extract_pages(data, name); clauses = parse_clauses(pages, name)
        except Exception as e:
            log.warning("parse failed: %s", type(e).__name__)
            out.append({"name": name, "error": "Could not read this file. It may be corrupted, encrypted, or over 300 pages."}); continue
        if not clauses:
            out.append({"name": name, "error": "No text found. Scanned PDFs need OCR first."}); continue
        out.append({"name": name, "id": store.add_doc(uid, name, len(pages), clauses[:3000]), "clauses": len(clauses)})
    resp = JSONResponse(out)
    if "set-cookie" in res.headers: resp.headers.append("set-cookie", res.headers["set-cookie"])
    return resp


ID = re.compile(r"[0-9a-f]{10}")
@app.get("/api/docs")
def docs(req: Request, res: Response): return store.docs(owner(req, res))
@app.delete("/api/docs/{did}")
def delete(did: str, req: Request, res: Response):
    if not ID.fullmatch(did): raise HTTPException(404, "Not found.")
    store.delete(owner(req, res), did); return {"ok": True}


class Ask(BaseModel):
    question: str = Field(min_length=2, max_length=500)
    doc_ids: Optional[List[str]] = Field(default=None, max_length=10)


@app.post("/api/ask")
def ask(b: Ask, req: Request, res: Response):
    if b.doc_ids and not all(ID.fullmatch(i) for i in b.doc_ids): raise HTTPException(400, "Bad contract id.")
    hits = store.search(owner(req, res), b.question, b.doc_ids)
    return {**llm.answer(b.question, hits), "disclaimer": analysis.DISCLAIMER}


def _doc_chunks(uid, did):
    c = store.chunks(uid, [did]) if ID.fullmatch(did) else []
    if not c: raise HTTPException(404, "Contract not found.")
    return c


@app.get("/api/risks/{did}")
def risks(did: str, req: Request, res: Response): return {"risks": analysis.risk_scan(_doc_chunks(owner(req, res), did)), "disclaimer": analysis.DISCLAIMER}
@app.get("/api/summary/{did}")
def summary(did: str, req: Request, res: Response): return analysis.summarize(_doc_chunks(owner(req, res), did))
@app.get("/api/clauses/{did}")
def clauses(did: str, req: Request, res: Response): return [{k: c[k] for k in ("number", "heading", "page", "text")} for c in _doc_chunks(owner(req, res), did)]


class Cmp(BaseModel):
    doc_ids: List[str] = Field(min_length=2, max_length=5)


@app.post("/api/compare")
def compare(b: Cmp, req: Request, res: Response):
    uid = owner(req, res)
    if not all(ID.fullmatch(i) for i in b.doc_ids): raise HTTPException(400, "Bad contract id.")
    by = {d["name"]: store.chunks(uid, [d["id"]]) for d in store.docs(uid) if d["id"] in b.doc_ids}
    if len(by) < 2: raise HTTPException(400, "Select at least two of your contracts.")
    rows = analysis.compare(by)
    return {"rows": rows, "commentary": analysis.compare_commentary(rows), "disclaimer": analysis.DISCLAIMER}


# static assets (landing, workspace, engine.js, vendor/, teaser.mp4) at the site root; mounted last so API routes win
app.mount("/", StaticFiles(directory=ROOT), name="static")
