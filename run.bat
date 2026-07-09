@echo off

echo =====================================================
echo   [iFinD] Market Analysis Tool
echo =====================================================
echo.

cd /d "%~dp0"

echo [1/3] Checking Node.js...
where node >nul 2>nul
if %ERRORLEVEL% neq 0 (
    echo [FAIL] Node.js not found!
    echo Please install Node.js from https://nodejs.org
    pause
    exit /b 1
)
echo [OK] Node.js found

echo [2/3] Checking config...
if not exist "mcp_config.json" (
    echo [FAIL] mcp_config.json not found!
    pause
    exit /b 1
)
echo [OK] Config found

echo [3/3] Running analysis...
echo.

node src/market_analysis.js

if %ERRORLEVEL% equ 0 (
    echo.
    echo =====================================================
    echo [DONE] Report generated!
    echo =====================================================
) else (
    echo.
    echo [FAIL] Analysis failed. Check network and auth key.
)

echo.
pause
