@echo off
chcp 65001 >nul
title [iFinD] 大盘综合分析

echo =====================================================
echo   [iFinD] 大盘综合分析工具
echo =====================================================
echo.

:: 切换到脚本所在目录
cd /d "%~dp0"

:: 检查 Node.js 是否安装
where node >nul 2>nul
if %ERRORLEVEL% neq 0 (
    echo [错误] 未检测到 Node.js 环境！
    echo.
    echo 请先安装 Node.js (https://nodejs.org)
    echo.
    pause
    exit /b 1
)

:: 检查 mcp_config.json 是否存在
if not exist "mcp_config.json" (
    echo [警告] 未找到 mcp_config.json 密钥文件
    echo.
    echo 请先在项目目录下创建 mcp_config.json，内容：
    echo {"auth_token": "你的密钥"}
    echo.
    echo 密钥获取：https://www.51ifind.com -^> 个人中心 -^> 密钥
    echo.
    pause
    exit /b 1
)

:: 检查 src/market_analysis.js 是否存在
if not exist "src\market_analysis.js" (
    echo [错误] 未找到 src\market_analysis.js
    pause
    exit /b 1
)

echo [启动] 正在获取数据，请稍候...
echo.
echo [提示] 首次执行可能需要 5-15 秒
echo.

:: 飞书机器人 Webhook（已迁移至 config.json，无需在此配置）
:: 如需临时覆盖，可取消注释下一行：
:: set FEISHU_WEBHOOK_URL=https://open.feishu.cn/open-apis/bot/v2/hook/你的Webhook

:: 运行大盘分析
node src/market_analysis.js

:: 检查执行结果
if %ERRORLEVEL% equ 0 (
    echo.
    echo =====================================================
    echo [完成] 报告生成完毕！按任意键关闭窗口...
    echo =====================================================
) else (
    echo.
    echo [错误] 执行出错，请检查网络连接和密钥配置。
    echo.
    echo 常见问题：
    echo 1. 网络连接是否正常
    echo 2. mcp_config.json 密钥是否有效
    echo 3. 是否触发了 API 请求频率限制
)

echo.
pause >nul
