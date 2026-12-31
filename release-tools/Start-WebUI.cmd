@echo off
cd /d "%~dp0"
node -e "process.exit(parseInt(process.versions.node,10)>=20?0:1)" >nul 2>nul
if errorlevel 1 (
  echo Node.js 20 or newer is required. Install a supported Node.js release from https://nodejs.org/ then retry.
  pause
  exit /b 1
)
node "%~dp0web\server.mjs"
if errorlevel 1 pause
