# ContractIQ
AI-powered contract Q&A, risk flags, summaries and comparison with page-level citations.

## Run
    pip install -r requirements.txt   # optional: pip install -r requirements-ml.txt
    uvicorn app.main:app --reload      # open http://localhost:8000
Open `static/index.html` through any web server or IDE preview, or run the server below. The workspace runs fully in the browser (no Python needed). With the Python server it switches to server mode automatically.

## Optional LLM (otherwise answers are extractive, still cited)
    export OPENAI_API_KEY=sk-...        # or run Ollama: ollama pull llama3.1

## Test / evaluate
    pytest -q
    python -m eval.evaluate

## Pipeline
PDF (PyMuPDF, per page) -> clause parser (Article/Section/1.1.1) -> metadata chunks (contract, clause, heading, page) -> embeddings (BGE, falls back to hashed BoW) -> SQLite persistence -> hybrid BM25 + vector (RRF, top 15) -> cross-encoder rerank (top 4) -> grounded answer with citations; refuses when evidence coverage < 0.3.

## Notes
- Documents are isolated per browser via an httpOnly cookie; every query is scoped by owner. Add real auth before multi-user deployment.
- Storage is SQLite for zero setup; swap `Store` for ChromaDB or pgvector when scaling.
- Risk flags are preliminary AI-assisted observations, not legal advice.
