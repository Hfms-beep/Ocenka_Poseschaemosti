@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0" || exit /b 1

set "MVP_NODE=%~dp0.runtime\node.exe"
if not exist "%MVP_NODE%" set "MVP_NODE=node.exe"
"%MVP_NODE%" -e "if (+process.versions.node.split('.')[0] < 24) process.exit(1); require('node:sqlite')" >nul 2>nul
if errorlevel 1 (
    echo Нужен Node.js 24 или новее. См. README.md.
    pause
    exit /b 1
)

if not defined PORT set "PORT=3001"
"%MVP_NODE%" src\server.js --lan
set "MVP_EXIT=%ERRORLEVEL%"
if not "%MVP_EXIT%"=="0" pause
exit /b %MVP_EXIT%
