#!/bin/sh
cd "$(dirname "$0")"
pip install -r requirements.txt || exit 1
pip install -r requirements-ml.txt || echo "optional models skipped"
python3 train.py
python3 run.py
