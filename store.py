from __future__ import annotations
"""Persistent storage (SQLite) + hybrid retrieval (vector + BM25, RRF) + cross-encoder reranking."""
import math, os, re, sqlite3, uuid, hashlib
from collections import Counter
import numpy as np

DB = os.environ.get("CIQ_DB", os.path.join(os.path.dirname(__file__), "..", "data", "contractiq.db"))
STOP = set("a an the of to in on for and or is are be by with as at from that this it its what which who how when if any shall will may can do does under my i we you your much many whom terms".split())
import json
_cp = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "data", "config.json")
CFG = json.load(open(_cp)) if os.path.exists(_cp) else {}
def _stem(w):
    if w.endswith("ations") and len(w) > 8: w = w[:-6] + "at"
    elif w.endswith("ation") and len(w) > 7: w = w[:-5] + "at"
    else:
        for suf in ("ings", "ing", "ed", "es", "s"):
            if w.endswith(suf) and len(w) - len(suf) >= 4: w = w[: -len(suf)]; break
    return w[:-1] if len(w) > 4 and w.endswith("e") else w
tok = lambda s: [_stem(w) for w in re.findall(r"[a-z0-9]+", s.lower()) if w not in STOP]
_G = {"pay": "payment paid payable fee salary invoice compensation wage remuneration price cost", "terminate": "termination end cancel cancellation resign expire dismiss",
      "notice": "notify written days prior", "renew": "renewal extend extension automatic successive", "liable": "liability indemnify damages loss responsible cap",
      "confidential": "secret nondisclosure disclose proprietary", "compete": "competition competitor exclusive restrict", "law": "governing jurisdiction governed court",
      "long": "term duration period year month", "duration": "term period year month", "own": "ownership assign intellectual property work product",
      "change": "modify amend amendment revise unilateral", "penalty": "liquidated damages forfeit fine", "late": "interest overdue fee",
      "cap": "limit limitation maximum exceed", "work": "services deliver perform duties"}
SYN = {}
for k, v in _G.items():
    grp = {_stem(w) for w in [k] + v.split()}
    for w in grp: SYN.setdefault(w, set()).update(grp)
def expand(q): return q + " " + " ".join(sorted({x for w in tok(q) for x in SYN.get(w, ())}))
def wscore(q, text):
    qw, tw = set(tok(q)), set(tok(text))
    return sum(1 if w in tw else 0.4 if SYN.get(w, set()) & tw else 0 for w in qw) / (len(qw) or 1)
def coverage(q, text):
    qw, tw = set(tok(q)), set(tok(text))
    return len([w for w in qw if w in tw or SYN.get(w, set()) & tw]) / (len(qw) or 1)


class Embedder:
    """sentence-transformers (BGE) when installed, otherwise a deterministic hashed bag-of-words fallback."""
    dim = 384

    def __init__(self):
        self.model = None
        if os.environ.get("CIQ_EMBED", "auto") != "hash":
            try:
                from sentence_transformers import SentenceTransformer
                self.model = SentenceTransformer(os.environ.get("CIQ_EMBED_MODEL", "BAAI/bge-small-en-v1.5"))
            except Exception:
                self.model = None

    def encode(self, texts: list[str]) -> np.ndarray:
        if self.model:
            return np.asarray(self.model.encode(texts, normalize_embeddings=True), dtype="float32")
        out = np.zeros((len(texts), self.dim), dtype="float32")
        for i, t in enumerate(texts):
            for w in tok(t):
                out[i, int(hashlib.md5(w.encode()).hexdigest(), 16) % self.dim] += 1
            n = np.linalg.norm(out[i]); out[i] /= n or 1
        return out


class Reranker:
    def __init__(self):
        self.model = None
        if os.environ.get("CIQ_RERANK", "auto") != "off":
            try:
                from sentence_transformers import CrossEncoder
                self.model = CrossEncoder("cross-encoder/ms-marco-MiniLM-L-6-v2")
            except Exception:
                self.model = None

    def score(self, q: str, texts: list[str]) -> list[float]:
        if self.model:
            return [float(s) for s in self.model.predict([(q, t) for t in texts])]
        return [wscore(q, t) for t in texts]


def bm25(query: str, docs: list[list[str]], k1=1.5, b=0.75) -> list[float]:
    N, avg = len(docs), (sum(map(len, docs)) / len(docs) if docs else 1)
    df = Counter(w for d in docs for w in set(d))
    scores = []
    for d in docs:
        tf, s = Counter(d), 0.0
        for w in tok(query):
            if w in tf:
                idf = math.log(1 + (N - df[w] + .5) / (df[w] + .5))
                s += idf * tf[w] * (k1 + 1) / (tf[w] + k1 * (1 - b + b * len(d) / avg))
        scores.append(s)
    return scores


class Store:
    def __init__(self, path=DB):
        os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
        self.db = sqlite3.connect(path, check_same_thread=False)
        self.db.row_factory = sqlite3.Row
        self.db.executescript("""
        CREATE TABLE IF NOT EXISTS docs(id TEXT PRIMARY KEY, owner TEXT, name TEXT, pages INT, kind TEXT, created TEXT DEFAULT CURRENT_TIMESTAMP);
        CREATE TABLE IF NOT EXISTS chunks(id INTEGER PRIMARY KEY AUTOINCREMENT, doc_id TEXT, owner TEXT, number TEXT, heading TEXT, page INT, text TEXT, vec BLOB);
        CREATE INDEX IF NOT EXISTS ix_c ON chunks(owner, doc_id);""")
        self.emb, self.rr = Embedder(), Reranker()

    def purge(self, days):
        old = "SELECT id FROM docs WHERE created < datetime('now', ?)"
        ids = [r[0] for r in self.db.execute(old, (f"-{int(days)} days",))]
        for i in ids:
            self.db.execute("DELETE FROM chunks WHERE doc_id=?", (i,)); self.db.execute("DELETE FROM docs WHERE id=?", (i,))
        self.db.commit()

    def add_doc(self, owner, name, pages, clauses, kind="Contract") -> str:
        did = uuid.uuid4().hex[:10]
        vecs = self.emb.encode([f"{c['clause_heading']} {c['text']}" for c in clauses]) if clauses else []
        self.db.execute("INSERT INTO docs(id,owner,name,pages,kind) VALUES(?,?,?,?,?)", (did, owner, name, pages, kind))
        self.db.executemany("INSERT INTO chunks(doc_id,owner,number,heading,page,text,vec) VALUES(?,?,?,?,?,?,?)",
                            [(did, owner, c["clause_number"], c["clause_heading"], c["page_number"], c["text"], v.tobytes()) for c, v in zip(clauses, vecs)])
        self.db.commit()
        return did

    def docs(self, owner):  # isolation: every query is scoped by owner
        return [dict(r) for r in self.db.execute("SELECT d.*, (SELECT COUNT(*) FROM chunks WHERE doc_id=d.id) n FROM docs d WHERE owner=? ORDER BY created DESC", (owner,))]

    def delete(self, owner, did):
        self.db.execute("DELETE FROM chunks WHERE owner=? AND doc_id=?", (owner, did))
        self.db.execute("DELETE FROM docs WHERE owner=? AND id=?", (owner, did)); self.db.commit()

    def chunks(self, owner, doc_ids=None):
        q, args = "SELECT c.*, d.name contract FROM chunks c JOIN docs d ON d.id=c.doc_id WHERE c.owner=?", [owner]
        if doc_ids:
            q += f" AND c.doc_id IN ({','.join('?' * len(doc_ids))})"; args += list(doc_ids)
        return [dict(r) for r in self.db.execute(q + " ORDER BY c.doc_id, c.id", args)]

    def search(self, owner, query, doc_ids=None, candidates=CFG.get("candidates", 15), top=CFG.get("top", 4)):
        rows = self.chunks(owner, doc_ids)
        if not rows:
            return []
        M = np.vstack([np.frombuffer(r["vec"], dtype="float32") for r in rows])
        xq = expand(query)
        vs = M @ self.emb.encode([xq])[0]
        bs = bm25(xq, [tok(r["heading"] + " " + r["text"]) for r in rows])
        rrf = Counter()
        for scores in (vs, bs):  # Reciprocal Rank Fusion
            for rank, i in enumerate(np.argsort(-np.asarray(scores))[:candidates]):
                rrf[int(i)] += 1 / (60 + rank)
        cand = [i for i, _ in rrf.most_common(candidates)]
        rs = self.rr.score(query, [(rows[i]["heading"] + " " + rows[i]["text"]) for i in cand])
        out = []
        for i, s in sorted(zip(cand, rs), key=lambda x: -x[1])[:top]:
            r = {k: v for k, v in rows[i].items() if k != "vec"}
            r["rerank"] = round(s, 3)
            r["coverage"] = round(coverage(query, r["text"] + " " + r["heading"]), 2)
            out.append(r)
        return out
