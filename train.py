"""Calibration ("training") for ContractIQ.
RAG does not train a model; quality comes from retrieval settings. This script
 1. optionally downloads the embedding + reranker models (--download-models)
 2. grid-searches retrieval depth and the 'insufficient evidence' threshold on data/gold.json
 3. writes the best settings to data/config.json (loaded automatically at startup).
Run: python train.py [--download-models]"""
import itertools, json, os, sys, tempfile
if "--download-models" in sys.argv:
    from sentence_transformers import SentenceTransformer, CrossEncoder
    SentenceTransformer("BAAI/bge-small-en-v1.5"); CrossEncoder("cross-encoder/ms-marco-MiniLM-L-6-v2"); print("models cached")
from app.ingest import parse_clauses
from app.store import Store
G = json.load(open("data/gold.json")); st = Store(os.path.join(tempfile.mkdtemp(), "cal.db")); ids = {}
for name in G["contracts"]:
    ids[name] = st.add_doc("cal", name, 1, parse_clauses([open("data/" + name).read()], name))
print("embeddings:", "bge" if st.emb.model else "hashed", "| reranker:", "cross-encoder" if st.rr.model else "lexical")
best = None
for cand, top, thr in itertools.product([10, 15, 20], [3, 4, 5], [.2, .3, .4, .5, .6]):
    pos = ok = 0
    for name, qa in G["contracts"].items():
        for q, gold in qa:
            h = st.search("cal", q, [ids[name]], candidates=cand, top=top); pos += 1
            ok += bool(h) and gold in [x["number"] for x in h[:3]] and max(x["coverage"] for x in h) >= thr
    neg = sum(1 for q in G["negatives"] if not (h := st.search("cal", q, candidates=cand, top=top)) or max(x["coverage"] for x in h) < thr)
    score = (ok / pos + neg / len(G["negatives"])) / 2 - 0.001 * (cand + top) + 0.001 * thr
    if not best or score > best[0]: best = (score, cand, top, thr, ok / pos, neg / len(G["negatives"]))
_, cand, top, thr, rec, ref = best
json.dump({"candidates": cand, "top": top, "min_coverage": thr}, open("data/config.json", "w"), indent=1)
print(f"best: candidates={cand} top={top} min_coverage={thr} | answerable hit@3={rec:.2f} | correct refusals={ref:.2f}")
