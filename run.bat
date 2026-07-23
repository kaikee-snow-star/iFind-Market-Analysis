@echo off
setlocal

cd /d "%~dp0"

echo =====================================================
echo   [iFinD] Market Analysis Tool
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
    pause
    exit /b 1
)

echo [OK] Node.js found

echo [2/3] Checking config...
if not exist "mcp_config.json" (
    echo [FAIL] mcp_config.json not found.
    echo Please create mcp_config.json with your iFinD auth_token.
    pause
    exit /b 1
)
echo [OK] Config found

echo [3/3] Running analysis...
echo.

REM Morning session uses the lightweight 9:45 check; other times run the full report.
set HOUR=%TIME:~0,2%
if "%HOUR:~0,1%"==" " set HOUR=0%HOUR:~1,1%
set /a HOUR_NUM=1%HOUR%-100
set MODE=full
if %HOUR_NUM% GEQ 9 if %HOUR_NUM% LSS 12 set MODE=morning

if "%MODE%"=="morning" (
    echo [MODE] 9:45 Morning Check
    node src\market_analysis.js --945
) else (
    echo [MODE] Full Market Analysis
    node src\market_analysis.js
)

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

echo.
pause
exit /b %EXIT_CODE%
