@echo off
setlocal

cd /d "%~dp0"

echo =====================================================
echo   [iFinD] Full Market Analysis - Scheduled Run
echo =====================================================
echo   This tool helps with research and opportunity screening.
echo   It does not guarantee trading profit.
echo =====================================================
echo.

echo [1/3] Checking Node.js...
where node >nul 2>nul
if %ERRORLEVEL% neq 0 (
    echo [FAIL] Node.js not found.
    echo Please install Node.js 18+ from https://nodejs.org
    exit /b 1
)
echo [OK] Node.js found

echo [2/3] Checking config...
if not exist "mcp_config.json" (
    echo [FAIL] mcp_config.json not found.
    echo Please create mcp_config.json with your iFinD auth_token.
    exit /b 1
)
echo [OK] Config found

echo [3/3] Running full market analysis...
echo.

echo [MODE] Full Market Analysis (forced)
node src\market_analysis.js

set EXIT_CODE=%ERRORLEVEL%
echo.

if %EXIT_CODE% equ 0 (
    echo =====================================================
    echo [DONE] Task completed successfully
    echo =====================================================
) else (
    echo =====================================================
    echo [FAIL] Task failed. Check network, auth key, and data access.
    echo =====================================================
)

exit /b %EXIT_CODE%
