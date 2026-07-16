/**
 * stock-sdk MCP 桥接模块
 *
 * 通过 Node.js 子进程调用 stock-sdk-mcp，封装常用工具函数。
 * 每次调用启动独立进程 → 发送 JSON-RPC → 解析返回 → 清理退出。
 *
 * 注意：Windows 上 stdio 管道有缓冲问题，使用临时文件重定向方式绕开。
 */

const { execFile, execSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');

// ── stock-sdk 入口文件路径 ──
const HOME = process.env.USERPROFILE || process.env.HOME || 'C:\\Users\\Administrator';
const STOCK_SDK_ENTRY = path.join(HOME, 'npm', 'node_modules', 'stock-sdk-mcp', 'dist', 'index.js');
const NODE_BIN = process.execPath;

// ── 缓存：工具列表 ──
let _toolCache = null;

/**
 * 获取 stock-sdk 工具列表（仅调用一次）
 */
async function listTools() {
    if (_toolCache) return _toolCache;
    const result = await callMcp('tools/list', {});
    if (result?.result?.tools) {
        _toolCache = result.result.tools;
    }
    return _toolCache || [];
}

/**
 * 通用 MCP 调用
 * 使用临时文件 + shell 重定向解决 Windows stdin 缓冲问题
 */
async function callMcp(method, params) {
    const request = JSON.stringify({
        jsonrpc: '2.0', id: 1, method, params
    });

    // 写入临时文件
    const tmpFile = path.join(os.tmpdir(), `_stock_mcp_${Date.now()}_${Math.random().toString(36).slice(2)}.json`);
    fs.writeFileSync(tmpFile, request, 'utf-8');

    try {
        // 方式1: 尝试 PowerShell 管道（Windows 上更可靠）
        if (process.platform === 'win32') {
            const psCmd = `Get-Content '${tmpFile}' | & '${NODE_BIN}' '${STOCK_SDK_ENTRY}'`;
            try {
                const out = execSync(
                    `powershell -NoProfile -Command "${psCmd}"`,
                    { encoding: 'utf8', timeout: 30000, maxBuffer: 10 * 1024 * 1024, windowsHide: true }
                );
                const result = parseMcpResponse(out);
                if (result) return result;
            } catch (e) { /* 回退到方式2 */ }
        }

        // 方式2: 直接 execFile 带 input
        const { execFile } = require('child_process');
        const out = await new Promise((resolve, reject) => {
            execFile(NODE_BIN, [STOCK_SDK_ENTRY], {
                encoding: 'utf8',
                timeout: 30000,
                maxBuffer: 10 * 1024 * 1024,
                input: request
            }, (err, stdout, stderr) => {
                if (err && !stdout) return reject(err);
                resolve(stdout || '');
            });
        });

        const result = parseMcpResponse(out);
        if (result) return result;
    } finally {
        try { fs.unlinkSync(tmpFile); } catch (e) { /* ignore */ }
    }

    return null;
}

/**
 * 从 stdout 中提取 JSON-RPC 响应
 */
function parseMcpResponse(stdout) {
    if (!stdout) return null;
    const lines = stdout.trim().split('\n').filter(l => l.trim());
    // 从后往前找，因为可能前面有日志输出
    for (let i = lines.length - 1; i >= 0; i--) {
        try {
            const parsed = JSON.parse(lines[i]);
            if (parsed?.result || parsed?.error) return parsed;
        } catch (e) { continue; }
    }
    return null;
}

/**
 * 提取 text 内容
 */
function extractText(mcpResponse) {
    if (!mcpResponse?.result?.content) return null;
    for (const c of mcpResponse.result.content) {
        if (c.type === 'text') return c.text;
    }
    return null;
}

// ════════════════════════════════════════════════════════════════
// 封装的工具函数
// ════════════════════════════════════════════════════════════════

/**
 * 获取行业板块列表
 */
async function getIndustryList() {
    const r = await callMcp('tools/call', { name: 'get_industry_list', arguments: {} });
    return extractText(r);
}

/**
 * 获取概念板块列表
 */
async function getConceptList() {
    const r = await callMcp('tools/call', { name: 'get_concept_list', arguments: {} });
    return extractText(r);
}

/**
 * 获取行业板块实时行情
 */
async function getIndustrySpot() {
    const r = await callMcp('tools/call', { name: 'get_industry_spot', arguments: {} });
    return extractText(r);
}

/**
 * 获取概念板块实时行情
 */
async function getConceptSpot() {
    const r = await callMcp('tools/call', { name: 'get_concept_spot', arguments: {} });
    return extractText(r);
}

/**
 * 获取行业板块 K 线
 * @param {string} code - 板块代码
 * @param {string} period - K线周期: daily/weekly/monthly
 */
async function getIndustryKline(code, period = 'daily') {
    const r = await callMcp('tools/call', {
        name: 'get_industry_kline',
        arguments: { code, period }
    });
    return extractText(r);
}

/**
 * 获取概念板块 K 线
 * @param {string} code - 板块代码
 * @param {string} period - K线周期
 */
async function getConceptKline(code, period = 'daily') {
    const r = await callMcp('tools/call', {
        name: 'get_concept_kline',
        arguments: { code, period }
    });
    return extractText(r);
}

/**
 * 获取板块成分股
 * @param {string} code - 板块代码
 */
async function getIndustryConstituents(code) {
    const r = await callMcp('tools/call', {
        name: 'get_industry_constituents',
        arguments: { code }
    });
    return extractText(r);
}

/**
 * 获取概念板块成分股
 * @param {string} code - 概念板块代码
 */
async function getConceptConstituents(code) {
    const r = await callMcp('tools/call', {
        name: 'get_concept_constituents',
        arguments: { code }
    });
    return extractText(r);
}

/**
 * 获取板块深度分析
 * @param {string} sector - 板块名称
 */
async function getSectorAnalysis(sector) {
    const r = await callMcp('tools/call', {
        name: 'get_sector_analysis',
        arguments: { sector }
    });
    return extractText(r);
}

/**
 * 全市场 A 股行情
 * @param {string} market - 市场: all/sh/sz/bj/kc/cy
 */
async function getAllAStockQuotes(market = 'all') {
    const r = await callMcp('tools/call', {
        name: 'get_all_a_share_quotes',
        arguments: { market, batchSize: 500 }
    });
    return extractText(r);
}

/**
 * 获取股票 K 线带技术指标
 * @param {string} symbol - 股票代码
 * @param {Object} indicators - 指标配置
 */
async function getKlineWithIndicators(symbol, indicators = { ma: { periods: [5, 10, 20, 60] } }) {
    const r = await callMcp('tools/call', {
        name: 'get_kline_with_indicators',
        arguments: { symbol, indicators }
    });
    return extractText(r);
}

/**
 * 获取大盘概览
 */
async function getMarketOverview() {
    const r = await callMcp('tools/call', {
        name: 'get_market_overview',
        arguments: {}
    });
    return extractText(r);
}

/**
 * 测试连接是否可用
 */
async function ping() {
    try {
        const tools = await listTools();
        return Array.isArray(tools) && tools.length > 0;
    } catch (e) {
        return false;
    }
}

module.exports = {
    ping,
    listTools,
    callMcp,
    // 行业板块
    getIndustryList,
    getIndustrySpot,
    getIndustryKline,
    getIndustryConstituents,
    // 概念板块
    getConceptList,
    getConceptSpot,
    getConceptKline,
    getConceptConstituents,
    // 复合分析
    getSectorAnalysis,
    getMarketOverview,
    getAllAStockQuotes,
    getKlineWithIndicators,
};
