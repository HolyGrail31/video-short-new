@echo off
chcp 65001 >nul
REM P6-0 插件一键质检（可拖入期号目录：check_plugins.cmd --episode work\1122_集装箱）
cd /d "%~dp0"
node tools\check_plugins.mjs %*
echo.
pause
