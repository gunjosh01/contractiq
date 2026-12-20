@echo off
cd /d "%~dp0"
where python >nul 2>nul && (set PY=python) || (set PY=py)
echo === Installing core packages ===
%PY% -m pip install -r requirements.txt
if errorlevel 1 (echo. & echo Install failed. Make sure Python 3.8+ is installed from python.org and "Add to PATH" was ticked. & pause & exit /b 1)
echo === Optional: better AI models (skip with Ctrl+C if slow) ===
%PY% -m pip install -r requirements-ml.txt || echo Skipped optional models - the app still works.
echo === Calibrating ===
%PY% train.py
echo === Starting ContractIQ at http://localhost:8000 ===
%PY% run.py
pause
