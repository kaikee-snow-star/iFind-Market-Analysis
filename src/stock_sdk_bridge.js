/**
 * stock-sdk MCP 桥接模块 + HTTP 直连降级
 *
 * 双层数据获取策略：
 *   第 1 层 — stock-sdk MCP（通过子进程调用）
 *   第 2 层 — 免费 HTTP API 直连（EastMoney / 腾讯），当 MCP 不可用时自动降级
 *
 * MCP 方式：每次调用启动独立进程 → 发送 JSON-RPC → 解析返回 → 清理退出。
 * 注意：Windows 上 stdio 管道有缓冲问题，使用临时文件重定向方式绕开。
 */

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');

// ── stock-sdk 入口文件路径 ──
const HOME = process.env.USERPROFILE || process.env.HOME || 'C:\\Users\\Administrator';
const STOCK_SDK_ENTRY = path.join(HOME, 'npm', 'node_modules', 'stock-sdk-mcp', 'dist', 'index.js');
const NODE_BIN = process.execPath;

// ── 雪球 Cookie（从环境变量读取） ──
const XUEQIU_COOKIE = (process.env.XUEQIU_COOKIE || '').trim();

// ── MCP 结果缓存（TTL 60s，避免同次运行重复请求） ──
const _mcpCache = new Map();
const MCP_CACHE_TTL = 60000;

function getMcpCacheKey(method, params) {
    return method + ':' + JSON.stringify(params || {});
}

async function callMcpCached(method, params, opts = {}) {
    const key = getMcpCacheKey(method, params);
    const cached = _mcpCache.get(key);
    if (cached && Date.now() - cached.ts < MCP_CACHE_TTL) {
        return cached.result;
    }
    const result = await callMcp(method, params, opts);
    if (result) {
        _mcpCache.set(key, { result, ts: Date.now() });
    }
    return result;
}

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
 *
 * Windows 上 spawn 直接 pipe stdin 到 MCP server 无法正确发送 MCP 协议消息，
 * 改用 PowerShell 管道（异步 spawn，非 execSync）— 既有 execFile 的可靠性，
 * 又有 spawn 的异步非阻塞并发能力。
 */
async function callMcp(method, params, opts = {}) {
    const request = JSON.stringify({
        jsonrpc: '2.0', id: 1, method, params
    });
    const timeout = opts.timeout || 60000;

    // 写入临时文件供 PowerShell 管道使用
    const tmpFile = path.join(os.tmpdir(), `_stock_mcp_${Date.now()}_${Math.random().toString(36).slice(2)}.json`);
    try {
        fs.writeFileSync(tmpFile, request, 'utf-8');
    } catch (e) {
        return null;
    }

    try {
        // 异步 spawn PowerShell（非阻塞！execSync 会阻塞事件循环）
        return await new Promise((resolve, reject) => {
            const psCmd = `Get-Content '${tmpFile}' | & '${NODE_BIN}' '${STOCK_SDK_ENTRY}'`;
            const cp = spawn('powershell', ['-NoProfile', '-Command', psCmd], {
                stdio: ['ignore', 'pipe', 'pipe'],
                windowsHide: true,
            });

            let stdout = '';
            let timer = setTimeout(() => {
                cp.kill();
                timer = null;
                const result = parseMcpResponse(stdout);
                if (result) return resolve(result);
                reject(new Error(`MCP call timeout (${timeout}ms): ${method}`));
            }, timeout);

            const tryResolve = () => {
                const result = parseMcpResponse(stdout);
                if (result) {
                    if (timer) { clearTimeout(timer); timer = null; }
                    cp.kill();
                    resolve(result);
                    return true;
                }
                return false;
            };

            cp.stdout.on('data', (chunk) => {
                stdout += chunk.toString('utf8');
                tryResolve();
            });

            cp.stderr.on('data', () => { /* 静默丢弃 banner */ });

            cp.on('error', (err) => {
                if (timer) { clearTimeout(timer); timer = null; }
                if (!tryResolve()) reject(err);
            });

            cp.on('exit', () => {
                if (timer) { clearTimeout(timer); timer = null; }
                tryResolve();
            });
        });
    } finally {
        try { fs.unlinkSync(tmpFile); } catch (e) { /* ignore */ }
    }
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
//  HTTP 直连降级（当 MCP 不可用时，用免费 API 直接获取数据）
// ════════════════════════════════════════════════════════════════

/**
 * 通用 HTTPS GET 请求
 * @param {string} url - 完整 URL
 * @param {number} timeout - 超时毫秒（默认 15s）
 * @returns {Promise<string>} 响应文本
 */
function httpsGet(url, timeout = 15000) {
    return new Promise((resolve, reject) => {
        const mod = url.startsWith('https') ? require('https') : require('http');
        const req = mod.get(url, { timeout }, (res) => {
            let data = '';
            res.on('data', (chunk) => { data += chunk.toString('utf8'); });
            res.on('end', () => {
                if (res.statusCode >= 200 && res.statusCode < 300) return resolve(data);
                reject(new Error(`HTTP ${res.statusCode} ${url}`));
            });
        });
        req.on('error', (e) => reject(e));
        req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
    });
}

/**
 * 并行 HTTPS GET，带并发限制
 */
function httpsGetAll(urls, concurrency = 5) {
    const results = new Array(urls.length).fill(null);
    let idx = 0;
    const run = async (resolve) => {
        let i;
        while ((i = idx++) < urls.length) {
            try { results[i] = await httpsGet(urls[i]); } catch (e) { results[i] = null; }
        }
        resolve(results);
    };
    return Promise.all(Array.from({ length: Math.min(concurrency, urls.length) }, () => new Promise(run)));
}

// ─── EastMoney API 常量 ───────────────────────────────────────

const EASTMONEY_CLIST = 'https://push2.eastmoney.com/api/qt/clist/get';
const EM_COMMON_FIELDS = 'f12,f14,f2,f3,f4,f6,f8,f9,f10,f15,f16,f17,f18,f20';

/**
 * 调用 EastMoney clist API
 * @param {string} fs - 过滤条件
 * @param {number} pz - 每页条数
 * @returns {Promise<Object|null>} 解析后的 JSON
 */
async function eastmoneyClist(fs, pz = 80) {
    const url = `${EASTMONEY_CLIST}?fs=${encodeURIComponent(fs)}&fields=${EM_COMMON_FIELDS}&pz=${pz}&po=1&fid=f3`;
    const raw = await httpsGet(url);
    if (!raw) return null;
    try { return JSON.parse(raw); } catch (e) { return null; }
}

/**
 * EastMoney 行业板块 → stock-sdk 兼容格式
 */
function emIndustryToSdk(items) {
    return (items || []).map(d => ({
        code: d.f12 || '',
        name: d.f14 || '',
        price: d.f2 || 0,
        changePercent: d.f3 || 0,
        changeAmount: d.f4 || 0,
        totalMarketCap: d.f20 || (d.f2 * d.f6) || 0,
        turnoverRate: d.f8 || 0,
        amplitude: d.f10 || 0,
        high: d.f15 || 0,
        low: d.f16 || 0,
        riseCount: 0,
        fallCount: 0,
    }));
}

/**
 * EastMoney 概念板块 → stock-sdk 兼容格式
 */
function emConceptToSdk(items) {
    return (items || []).map((d, i) => ({
        code: d.f12 || '',
        name: d.f14 || '',
        price: d.f2 || 0,
        changePercent: d.f3 || 0,
        changeAmount: d.f4 || 0,
        totalMarketCap: d.f20 || 0,
        turnoverRate: d.f8 || 0,
        amplitude: d.f10 || 0,
        high: d.f15 || 0,
        low: d.f16 || 0,
        rank: i + 1,
    }));
}

// ─── 腾讯行情 API 常量 ──────────────────────────────────────

const TENCENT_QUOTE = 'https://qt.gtimg.cn/q=';

/**
 * 解析腾讯行情响应（格式：v_CODE="1~name~code~...";）
 * 字段索引说明（常用）：
 *   1=name, 2=code, 3=current, 4=yesterdayClose, 5=open,
 *   6=volume, 7=bid, 8=ask, 9=high, 10=low,
 *   31=high(全), 32=low(全), 37=change%, 38=PE, 44=amplitude
 */
function parseTencentQuote(raw, code) {
    if (!raw) return null;
    const m = raw.match(/"([^"]+)"/);
    if (!m) return null;
    const parts = m[1].split('~');
    if (parts.length < 5) return null;
    const name = parts[1] || code;
    return {
        code: code,
        name: name,
        price: parseFloat(parts[3]) || 0,
        changePercent: parseFloat(parts[37]) || 0,
        open: parseFloat(parts[5]) || 0,
        high: parseFloat(parts[33]) || parseFloat(parts[9]) || 0,
        low: parseFloat(parts[34]) || parseFloat(parts[10]) || 0,
        volume: parseInt(parts[6]) || 0,
        amount: parseInt(parts[45]) || 0,
        amplitude: parseFloat(parts[44]) || 0,
        pe: parseFloat(parts[38]) || 0,
        lastClose: parseFloat(parts[4]) || 0,
    };
}

/**
 * 腾讯市场行情降级
 * @param {string[]} codes - 代码数组（自动补 sh/sz 前缀）
 * @returns {Promise<string>} JSON 字符串，兼容 stock-sdk get_a_share_quotes / get_hk_quotes 输出
 */
async function tencentQuotesFallback(codes, prefixMap = {}) {
    if (!codes || codes.length === 0) return JSON.stringify({});
    const prefixed = codes.map(c => prefixMap[c] || 'sh' + c.toLowerCase());
    const url = TENCENT_QUOTE + prefixed.join(',');
    let raw;
    try { raw = await httpsGet(url); } catch (e) { return JSON.stringify({}); }
    if (!raw) return JSON.stringify({});

    const result = {};
    const lines = raw.split('\n').filter(l => l.trim());
    lines.forEach((line, i) => {
        const q = parseTencentQuote(line, prefixed[i] || codes[i]);
        if (q) result[i] = q;
    });
    return JSON.stringify(result);
}

// ─── 腾讯 K 线 API ──────────────────────────────────────────

const TENCENT_KLINE = 'https://web.ifzq.gtimg.cn/appstock/app/kline/kline';

/**
 * 腾讯免费 K 线降级（A 股）
 * @param {string} code - A股代码（如 sz002594 / sh600519）
 * @returns {Promise<Object|null>}
 */
async function tencentKlineFallback(code, daysBack = 15) {
    const url = `${TENCENT_KLINE}?param=${code},day,,,${Math.max(daysBack, 10)}`;
    let raw;
    try { raw = await httpsGet(url); } catch (e) { return null; }
    if (!raw) return null;
    let parsed;
    try { parsed = JSON.parse(raw); } catch (e) { return null; }
    const dayData = parsed?.data?.[code]?.day || parsed?.data?.[code]?.qfqday || [];
    if (!dayData.length) return null;

    // 降序排列（最新在前）
    const sorted = [...dayData].sort((a, b) => (b[0] || '').toString().localeCompare((a[0] || '').toString()));
    return {
        data: sorted.map(row => ({
            date: String(row[0] || '').slice(0, 10),
            open: parseFloat(row[1]) || 0,
            close: parseFloat(row[2]) || 0,
            high: parseFloat(row[3]) || 0,
            low: parseFloat(row[4]) || 0,
            volume: parseInt(row[5]) || 0,
            amount: parseFloat(row[6]) || 0,
        })),
    };
}

/**
 * 腾讯免费 K 线降级（兼容 stock-sdk get_industry_kline / get_concept_kline 输出格式）
 * 注意：腾讯没有直接的板块 K 线，这只是指数 K 线降级
 */
async function tencentIndexKlineFallback(indexCode, daysBack = 15) {
    const url = `${TENCENT_KLINE}?param=${indexCode},day,,,${Math.max(daysBack, 10)}`;
    let raw;
    try { raw = await httpsGet(url); } catch (e) { return null; }
    if (!raw) return null;
    let parsed;
    try { parsed = JSON.parse(raw); } catch (e) { return null; }
    const dayData = parsed?.data?.[indexCode]?.day || [];
    if (!dayData.length) return null;

    const sorted = [...dayData].sort((a, b) => (b[0] || '').toString().localeCompare((a[0] || '').toString()));
    return sorted.map(row => ({
        date: String(row[0] || '').slice(0, 10),
        close: parseFloat(row[2]) || 0,
        price: parseFloat(row[2]) || 0,
        volume: parseInt(row[5]) || 0,
        amount: parseFloat(row[6]) || 0,
    }));
}

// ════════════════════════════════════════════════════════════════
// 封装的工具函数（MCP 优先 → HTTP 降级）
// ════════════════════════════════════════════════════════════════

/**
 * 日志辅助：标记数据来源
 * @param {string} label - 函数/数据名称
 * @param {string} source - 数据来源（MCP / 雪球 / 腾讯 / EastMoney）
 */
function logSource(label, source) {
    const icons = { 'MCP': '🔷', '雪球': '🟣', '腾讯': '🟢', 'EastMoney': '🟡' };
    console.error(`  ${icons[source] || '🔶'} [${label}] 来源: ${source}`);
}

/**
 * 获取行业板块列表
 * 降级链：MCP → 雪球 → EastMoney
 */
async function getIndustryList() {
    // 第 1 层：MCP（首要信息源）
    try {
        const r = await callMcpCached('tools/call', { name: 'get_industry_list', arguments: {} });
        const text = extractText(r);
        if (text) { logSource('行业板块列表', 'MCP'); return text; }
    } catch (e) { console.error('  ⚠️ [行业板块列表] MCP 不可用，尝试雪球降级'); }
    // 第 2 层：雪球 API（需 XUEQIU_COOKIE）
    try {
        const xq = await xueqiuIndustryList();
        if (xq) { logSource('行业板块列表', '雪球'); return xq; }
    } catch (e) { /* 继续降级 */ }
    // 第 3 层：EastMoney
    try {
        const em = await eastmoneyClist('m:90+t:2');
        const data = emIndustryToSdk(em?.data?.diff || []);
        if (data.length > 0) { logSource('行业板块列表', 'EastMoney'); return JSON.stringify({ data, total: data.length }); }
    } catch (e) { /* 全部降级失败 */ }
    console.error('  ⚠️ [行业板块列表] 所有数据源均不可用');
    return null;
}

/**
 * 获取概念板块列表
 * 降级链：MCP → 雪球 → EastMoney
 */
async function getConceptList() {
    // 第 1 层：MCP（首要信息源）
    try {
        const r = await callMcpCached('tools/call', { name: 'get_concept_list', arguments: {} });
        const text = extractText(r);
        if (text) { logSource('概念板块列表', 'MCP'); return text; }
    } catch (e) { console.error('  ⚠️ [概念板块列表] MCP 不可用，尝试雪球降级'); }
    // 第 2 层：雪球 API（需 XUEQIU_COOKIE）
    try {
        const xq = await xueqiuConceptList();
        if (xq) { logSource('概念板块列表', '雪球'); return xq; }
    } catch (e) { /* 继续降级 */ }
    // 第 3 层：EastMoney
    try {
        const em = await eastmoneyClist('m:90+t:3');
        const data = emConceptToSdk(em?.data?.diff || []);
        if (data.length > 0) { logSource('概念板块列表', 'EastMoney'); return JSON.stringify({ data, total: data.length }); }
    } catch (e) { /* 全部降级失败 */ }
    console.error('  ⚠️ [概念板块列表] 所有数据源均不可用');
    return null;
}

/**
 * 获取行业板块实时行情
 */
async function getIndustrySpot() {
    const r = await callMcpCached('tools/call', { name: 'get_industry_spot', arguments: {} });
    return extractText(r);
}

/**
 * 获取概念板块实时行情
 */
async function getConceptSpot() {
    const r = await callMcpCached('tools/call', { name: 'get_concept_spot', arguments: {} });
    return extractText(r);
}

/**
 * 获取行业板块 K 线
 * 降级：MCP → 腾讯（指数 K 线）
 * @param {string} code - 板块代码（BKxxxx）
 * @param {string} period - K线周期
 * @param {string} startDate - 起始日期 YYYYMMDD
 */
async function getIndustryKline(code, period = 'daily', startDate) {
    // 第 1 层：MCP（首要信息源）
    try {
        const args = { symbol: code, period };
        if (startDate) args.startDate = startDate;
        const r = await callMcpCached('tools/call', {
            name: 'get_industry_kline',
            arguments: args
        });
        const text = extractText(r);
        if (text) { logSource('行业K线 ' + code, 'MCP'); return text; }
    } catch (e) { console.error(`  ⚠️ [行业K线 ${code}] MCP 不可用`); }
    // 第 2 层：雪球 K 线
    try {
        const xqSymbol = code.toUpperCase();
        const kline = await xueqiuKline(xqSymbol);
        if (kline?.data?.length > 0) { logSource('行业K线 ' + code, '雪球'); return JSON.stringify({ data: kline.data }); }
    } catch (e) { /* 降级 */ }
    // 第 3 层：腾讯指数 K 线（板块用对应指数代替）
    try {
        const indexCode = code.toLowerCase().startsWith('bk')
            ? `sh000${code.slice(2)}`.toLowerCase()
            : `sh${code}`.toLowerCase();
        const kline = await tencentIndexKlineFallback(indexCode);
        if (kline && kline.length > 0) {
            logSource('行业K线 ' + code, '腾讯');
            return JSON.stringify({ data: kline });
        }
    } catch (e) { /* ignore */ }
    return null;
}

/**
 * 获取概念板块 K 线
 * 降级：MCP → 腾讯（指数 K 线）
 * @param {string} code - 概念板块代码
 * @param {string} period - K线周期
 * @param {string} startDate - 起始日期 YYYYMMDD
 */
async function getConceptKline(code, period = 'daily', startDate) {
    // 第 1 层：MCP（首要信息源）
    try {
        const args = { symbol: code, period };
        if (startDate) args.startDate = startDate;
        const r = await callMcpCached('tools/call', {
            name: 'get_concept_kline',
            arguments: args
        });
        const text = extractText(r);
        if (text) { logSource('概念K线 ' + code, 'MCP'); return text; }
    } catch (e) { console.error(`  ⚠️ [概念K线 ${code}] MCP 不可用`); }
    // 第 2 层：雪球 K 线
    try {
        const xqSymbol = code.toUpperCase();
        const kline = await xueqiuKline(xqSymbol);
        if (kline?.data?.length > 0) { logSource('概念K线 ' + code, '雪球'); return JSON.stringify({ data: kline.data }); }
    } catch (e) { /* 降级 */ }
    // 第 3 层：腾讯指数 K 线
    try {
        const indexCode = code.toLowerCase().startsWith('bk')
            ? `sh000${code.slice(2)}`.toLowerCase()
            : `sh${code}`.toLowerCase();
        const kline = await tencentIndexKlineFallback(indexCode);
        if (kline && kline.length > 0) {
            logSource('概念K线 ' + code, '腾讯');
            return JSON.stringify({ data: kline });
        }
    } catch (e) { /* ignore */ }
    return null;
}

/**
 * 获取板块成分股
 * @param {string} code - 板块代码
 */
async function getIndustryConstituents(code) {
    const r = await callMcpCached('tools/call', {
        name: 'get_industry_constituents',
        arguments: { symbol: code }
    });
    return extractText(r);
}

/**
 * 获取概念板块成分股
 * @param {string} code - 概念板块代码
 */
async function getConceptConstituents(code) {
    const r = await callMcpCached('tools/call', {
        name: 'get_concept_constituents',
        arguments: { symbol: code }
    });
    return extractText(r);
}

/**
 * 获取板块深度分析
 * @param {string} sector - 板块名称
 */
async function getSectorAnalysis(sector, type = 'industry') {
    const r = await callMcpCached('tools/call', {
        name: 'get_sector_analysis',
        arguments: { symbol: sector, type }
    });
    return extractText(r);
}

/**
 * 全市场 A 股行情
 * @param {string} market - 市场: all/sh/sz/bj/kc/cy
 */
async function getAllAStockQuotes(market = 'all') {
    try {
        const r = await callMcpCached('tools/call', {
            name: 'get_all_a_share_quotes',
            arguments: { market, batchSize: 500 }
        });
        const text = extractText(r);
        if (text) return text;
    } catch (e) { /* ignore */ }
    return null;
}

/**
 * 获取股票 K 线带技术指标
 * @param {string} symbol - 股票代码
 * @param {Object} indicators - 指标配置
 */
async function getKlineWithIndicators(symbol, indicators = { ma: { periods: [5, 10, 20, 60] } }) {
    const r = await callMcpCached('tools/call', {
        name: 'get_kline_with_indicators',
        arguments: { symbol, indicators }
    });
    return extractText(r);
}

/**
 * 获取板块资金流向历史（含 close/changePercent 数据）
 * @param {string} symbol - 板块代码，格式 "90.BKxxxx"
 */
async function getSectorFundFlowHistory(symbol) {
    try {
        const r = await callMcpCached('tools/call', {
            name: 'get_sector_fund_flow_history',
            arguments: { symbol }
        });
        const text = extractText(r);
        if (text) return text;
    } catch (e) { /* ignore */ }
    return null;
}

/**
 * 获取大盘资金流向（主力/超大单/大单/中单/小单净流入 + 上证深证收盘）
 * @returns {Promise<string|null>} JSON 文本 {total, data:[{date, mainNetInflow, ...}]}，data 升序（最新在末尾）
 */
async function getMarketFundFlow() {
    try {
        const r = await callMcpCached('tools/call', {
            name: 'get_market_fund_flow',
            arguments: {}
        });
        const text = extractText(r);
        if (text) { logSource('大盘资金流向', 'MCP'); return text; }
    } catch (e) { console.error('  ⚠️ [大盘资金流向] MCP 不可用'); }
    return null;
}

/**
 * 获取大盘概览
 */
async function getMarketOverview() {
    try {
        const r = await callMcpCached('tools/call', {
            name: 'get_market_overview',
            arguments: {}
        });
        const text = extractText(r);
        if (text) { logSource('大盘概览', 'MCP'); return text; }
    } catch (e) { console.error('  ⚠️ [大盘概览] MCP 不可用'); }
    return null;
}

/**
 * 获取港股实时行情
 * 降级：MCP → 腾讯行情
 * @param {string[]} codes - 港股代码数组，如 ["00700", "HSTECH"]
 */
async function getHKQuotes(codes) {
    // 第 1 层：MCP（首要信息源）
    try {
        const r = await callMcpCached('tools/call', {
            name: 'get_hk_quotes',
            arguments: { codes }
        });
        const text = extractText(r);
        if (text) { logSource('港股行情', 'MCP'); return text; }
    } catch (e) { console.error('  ⚠️ [港股行情] MCP 不可用'); }
    // 第 2 层：雪球批量行情
    try {
        const xq = await xueqiuBatchQuote(codes.map(c => c.toUpperCase()));
        if (xq) { logSource('港股行情', '雪球'); return xq; }
    } catch (e) { /* 降级 */ }
    // 第 3 层：腾讯行情
    try {
        const tenc = await tencentQuotesFallback(codes, {});
        if (tenc) { logSource('港股行情', '腾讯'); return tenc; }
    } catch (e) { /* 全部降级失败 */ }
    console.error('  ⚠️ [港股行情] 所有数据源均不可用');
    return null;
}

/**
 * 获取 A 股/指数实时行情
 * 降级：MCP → 腾讯行情
 * @param {string[]} codes - A 股代码数组，如 ["sh000922", "sz399001"]
 */
async function getAShareQuotes(codes) {
    // 第 1 层：MCP（首要信息源）
    try {
        const r = await callMcpCached('tools/call', {
            name: 'get_a_share_quotes',
            arguments: { codes }
        });
        const text = extractText(r);
        if (text) { logSource('A股行情', 'MCP'); return text; }
    } catch (e) { console.error('  ⚠️ [A股行情] MCP 不可用'); }
    // 第 2 层：雪球批量行情
    try {
        const xq = await xueqiuBatchQuote(codes.map(c => c.toUpperCase()));
        if (xq) { logSource('A股行情', '雪球'); return xq; }
    } catch (e) { /* 降级 */ }
    // 第 3 层：腾讯行情
    try {
        const tenc = await tencentQuotesFallback(codes);
        if (tenc) { logSource('A股行情', '腾讯'); return tenc; }
    } catch (e) { /* 全部降级失败 */ }
    console.error('  ⚠️ [A股行情] 所有数据源均不可用');
    return null;
}

/**
 * 条件选股
 * @param {Object} args - 筛选参数
 */
async function scanMarket(args) {
    const r = await callMcpCached('tools/call', {
        name: 'scan_market',
        arguments: args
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

// ════════════════════════════════════════════════════════════════
//  雪球 HTTP API 直连降级（需 XUEQIU_COOKIE 环境变量）
// ════════════════════════════════════════════════════════════════

const XUEQIU_BASE = 'https://stock.xueqiu.com/v5/stock';

/**
 * 通用雪球 API 调用
 * @param {string} path - API 路径，如 '/screener/industry/list.json'
 * @param {Object} params - URL 查询参数
 * @param {number} timeout - 超时毫秒
 * @returns {Promise<Object|null>} 解析后的 JSON data
 */
async function xueqiuApi(path, params = {}, timeout = 15000) {
    if (!XUEQIU_COOKIE) return null;
    const qs = Object.entries(params)
        .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
        .join('&');
    const url = `${XUEQIU_BASE}${path}${qs ? '?' + qs : ''}`;
    try {
        const raw = await httpsGet(url, timeout);
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        if (parsed?.error_code) return null;  // 雪球 API 返回 error_code 表示失败
        return parsed?.data ?? null;
    } catch (e) {
        return null;
    }
}

/**
 * 雪球 → stock-sdk 行业列表格式映射
 * 雪球响应: { data: [{ id, industryName, code, ... }] }
 * stock-sdk 格式: { data: [{ code, name, price, changePercent, totalMarketCap, ... }] }
 */
async function xueqiuIndustryList() {
    const data = await xueqiuApi('/screener/industry/list.json');
    if (!data || !Array.isArray(data)) return null;
    const mapped = data.map(d => ({
        code: d.industryCode || d.code || '',
        name: d.industryName || d.name || '',
        price: d.current || d.price || 0,
        changePercent: d.percent || d.changePercent || 0,
        changeAmount: d.chg || 0,
        totalMarketCap: d.market_capital || d.totalMarketCap || 0,
        turnoverRate: d.turnover_rate || 0,
        amplitude: d.amplitude || 0,
        high: d.high || 0,
        low: d.low || 0,
        riseCount: 0,
        fallCount: 0,
    }));
    return JSON.stringify({ data: mapped, total: mapped.length });
}

/**
 * 雪球 → stock-sdk 概念板块列表格式映射
 * 雪球响应: { data: [{ id, conceptName, code, ... }] }
 */
async function xueqiuConceptList() {
    const data = await xueqiuApi('/screener/concept/list.json');
    if (!data || !Array.isArray(data)) return null;
    const mapped = data.map((d, i) => ({
        code: d.conceptCode || d.code || '',
        name: d.conceptName || d.name || '',
        price: d.current || d.price || 0,
        changePercent: d.percent || d.changePercent || 0,
        changeAmount: d.chg || 0,
        totalMarketCap: d.market_capital || d.totalMarketCap || 0,
        turnoverRate: d.turnover_rate || 0,
        amplitude: d.amplitude || 0,
        high: d.high || 0,
        low: d.low || 0,
        rank: i + 1,
    }));
    return JSON.stringify({ data: mapped, total: mapped.length });
}

/**
 * 雪球批量行情查询
 * 雪球: /batch/quote.json?symbol=SH000001,SZ399001
 * 返回格式兼容 stock-sdk get_a_share_quotes / get_hk_quotes
 * @param {string[]} symbols - 雪球格式代码，如 ["SH000001", "SZ399001"]
 * @returns {Promise<string|null>} JSON 字符串
 */
async function xueqiuBatchQuote(symbols) {
    if (!symbols || symbols.length === 0) return null;
    const data = await xueqiuApi('/batch/quote.json', {
        symbol: symbols.join(','),
        percent: '1m'
    });
    if (!data?.items) return null;
    const result = {};
    data.items.forEach((item, i) => {
        if (!item) return;
        result[i] = {
            code: item.symbol || symbols[i] || '',
            name: item.name || '',
            price: item.current || 0,
            changePercent: item.percent || 0,
            changeAmount: item.chg || item.change || 0,
            open: item.open || 0,
            high: item.high || 0,
            low: item.low || 0,
            volume: item.volume || 0,
            amount: item.amount || 0,
            amplitude: item.amplitude || 0,
            pe: item.pe || 0,
            lastClose: item.last_close || 0,
            turnoverRate: item.turnover_rate || 0,
        };
    });
    return JSON.stringify(result);
}

/**
 * 雪球 K 线查询
 * 雪球: /chart/kline.json?symbol=SH000001&period=day&type=before&count=-15
 * @param {string} symbol - 雪球格式代码，如 "SH000001"
 * @param {number} daysBack - 回溯天数
 * @returns {Promise<Object|null>} { data: [{ date, close, price, volume, amount }] }
 */
async function xueqiuKline(symbol, daysBack = 20) {
    const data = await xueqiuApi('/chart/kline.json', {
        symbol,
        period: 'day',
        type: 'before',
        count: -Math.max(daysBack, 10),
    }, 20000);
    if (!data?.item) return null;
    // 雪球 K 线列格式: [timestamp, open, close, high, low, volume, amount, ...]
    const mapped = data.item.map(row => {
        const ts = parseInt(row[0]) || 0;
        const d = new Date(ts);
        const dateStr = `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
        return {
            date: dateStr,
            close: parseFloat(row[2]) || 0,
            price: parseFloat(row[2]) || 0,
            volume: parseInt(row[5]) || 0,
            amount: parseFloat(row[6]) || 0,
        };
    });
    return { data: mapped };
}

/**
 * 获取行业板块 PE/估值数据
 *
 * 使用 EastMoney 行业板块 API 获取各行业的动态市盈率和总市值。
 * 用于板块估值分析。
 *
 * @returns {Promise<Object|null>} {
 *   [sectorName]: { name, code, peTTM, totalMarketCap }
 * }
 */
async function getSectorPE() {
    const url = `${EASTMONEY_CLIST}?fs=m:90+t:2&fields=f12,f14,f9,f20&pz=80&po=1&fid=f3`;
    let raw;
    try { raw = await httpsGet(url); } catch (e) { return null; }
    if (!raw) return null;
    let parsed;
    try { parsed = JSON.parse(raw); } catch (e) { return null; }
    const items = parsed?.data?.diff || [];
    if (!items.length) return null;
    const result = {};
    for (const item of items) {
        if (item.f14) {
            result[item.f14] = {
                name: item.f14,
                code: item.f12 || '',
                peTTM: item.f9 ?? null,
                totalMarketCap: item.f20 || 0,
            };
        }
    }
    return Object.keys(result).length > 0 ? result : null;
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
    // 大盘资金流向
    getMarketFundFlow,
    // 板块资金流向历史
    getSectorFundFlowHistory,
    // 条件选股
    scanMarket,
    // 行情查询
    getHKQuotes,
    getAShareQuotes,
    // 腾讯 HTTP K线降级
    tencentKlineFallback,
    // 估值数据
    getSectorPE,
};
