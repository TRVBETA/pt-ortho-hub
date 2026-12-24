@echo off
title PT Ortho Study Hub
cd /d "%~dp0"
python "%~dp0hub\server.py"
if errorlevel 1 (
  echo.
  echo Could not launch Python. Make sure Python 3 is installed and on PATH.
  pause
)
