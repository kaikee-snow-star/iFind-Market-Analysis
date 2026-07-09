@echo off
chcp 65001 >nul
cd /d "%~dp0"

:: Webhook 从 config.json 自动读取，无需在此配置
node market_analysis.js
pause
