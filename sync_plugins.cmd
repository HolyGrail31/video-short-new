@echo off
chcp 65001 >nul
REM P6-0 同步插件 → registry.json / plugins\index.ts / index_v2.html
cd /d "%~dp0"
node tools\sync_plugins.mjs
echo.
pause
