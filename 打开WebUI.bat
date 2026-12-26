@echo off
chcp 65001 >nul
cd /d "%~dp0"

set "NODE_EXE=%~dp0runtime\node.exe"
if not exist "%NODE_EXE%" set "NODE_EXE=node"

"%NODE_EXE%" "%~dp0src\launcher.js" --reopen-only
timeout /t 3 >nul
