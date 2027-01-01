@echo off
if not exist "%~dp0VelvetPTP.exe" (
  echo Missing elevated launcher. Reinstall the complete machine-wide client package.
  pause
  exit /b 1
)
start "" "%~dp0VelvetPTP.exe"
