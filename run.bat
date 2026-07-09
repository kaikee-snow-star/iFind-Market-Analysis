@echo off
chcp 65001 >nul

echo =====================================================
echo   [iFinD] 大盘综合分析工具
echo =====================================================
echo.

:: 切换到脚本所在目录
cd /d "%~dp0"

echo [1/3] 检查 Node.js...
where node >nul 2>nul
if %ERRORLEVEL% neq 0 (
    echo [错误] 未检测到 Node.js 环境！
    echo 请先安装 Node.js (https://nodejs.org)
    pause
    exit /b 1
)
echo [OK] Node.js 已安装

echo [2/3] 检查密钥...
if not exist "mcp_config.json" (
    echo [警告] 未找到 mcp_config.json
    pause
    exit /b 1
)
echo [OK] 密钥文件存在

echo [3/3] 运行分析脚本...
echo.

node src/market_analysis.js

if %ERRORLEVEL% equ 0 (
    echo.
    echo =====================================================
    echo [完成] 报告已生成！
    echo =====================================================
) else (
    echo.
    echo [错误] 执行失败，请检查网络和密钥配置
)

echo.
pause
