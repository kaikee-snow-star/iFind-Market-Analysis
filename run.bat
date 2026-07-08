@echo off
chcp 65001 >nul
cd /d "%~dp0"
node market_analysis.js
pause
