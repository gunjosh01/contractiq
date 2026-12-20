"""One-command launcher: python run.py  (works from any directory, any OS)."""
import os, sys, threading, webbrowser
os.chdir(os.path.dirname(os.path.abspath(__file__))); sys.path.insert(0, os.getcwd())
if sys.version_info < (3, 8): sys.exit("Python 3.8+ required")
try:
    import uvicorn, fastapi, multipart, numpy, requests  # noqa
except ImportError:
    sys.exit("Missing packages. Run:  pip install -r requirements.txt")
PORT = int(os.environ.get("PORT", "8000"))
threading.Timer(1.5, lambda: webbrowser.open(f"http://localhost:{PORT}")).start()
uvicorn.run("app.main:app", host=os.environ.get("HOST", "127.0.0.1"), port=PORT)  # localhost only by default
