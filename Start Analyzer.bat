@echo off
rem F2 Antenna Analyzer - starts the local server and opens the browser UI.
rem Extra options pass through, e.g.:  "Start Analyzer.bat" --sim   or   --port COM30
cd /d "%~dp0"
python app.py %*
if errorlevel 1 pause
