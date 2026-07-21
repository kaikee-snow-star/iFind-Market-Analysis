/**
 * ashare_bridge.js — A 股备用数据源桥接模块
 *
 * 封装 ashare_data.py（腾讯行情 API）的 Node.js 调用接口，
 * 在 iFinD 不可用或数据异常时提供备用行情数据。
 *
 * 用法：
 *   const ab = require('./ashare_bridge.js');
 *   const quotes = await ab.fetchIndexQuotes();
 *   const stock  = await ab.fetchQuote('600519');
 *
 * 设计原则：
 * - 零外部 npm 依赖（仅 child_process）
 * - 每次调用独立子进程，无状态，纯函数
 * - JSON 模式解析，数据与 iFinD 格式解耦
 */

const { execFileSync } = require('child_process');
const path = require('path');

// ── 主要指数代码（腾讯行情格式） ──
const INDEX_CODES = {
    '000001.SH': { qq: 'sh000001', name: '上证指数' },
    '399001.SZ': { qq: 'sz399001', name: '深证成指' },
    '399006.SZ': { qq: 'sz399006', name: '创业板指' },
    '000688.SH': { qq: 'sh000688', name: '科创50'   },
    '000300.SH': { qq: 'sh000300', name: '沪深300'  },
};

const PYTHON = 'python';
const SCRIPT = path.resolve(__dirname, 'ashare_data.py');

/**
 * 调用 ashare_data.py quote --json <code>
 * @param {string} qqCode - 腾讯行情代码（如 sh000001）
 * @returns {Object|null}
 */
function _execQuote(qqCode) {
    try {
        const stdout = execFileSync(PYTHON, [SCRIPT, 'quote', qqCode, '--json'], {
            encoding: 'utf-8',
            timeout: 15000,
            windowsHide: true,
        }).trim();
        return JSON.parse(stdout);
    } catch (e) {
        console.error(`  ⚠️ ashare ${qqCode} 查询失败:`, e.message);
        return null;
    }
}

/**
 * 获取主要 A 股指数行情（备用数据源）
 * @returns {Promise<Object>} { sh, sz, cyb, kcb, hs300 } 各指数行情对象
 */
async function fetchIndexQuotes() {
    const result = {};
    for (const [code, meta] of Object.entries(INDEX_CODES)) {
        const d = _execQuote(meta.qq);
        if (d && !d.error) {
            result[code] = {
                name: meta.name,
                price: parseFloat(d.price) || 0,
                change: parseFloat(d.change_pct) || 0,
                changeAmt: parseFloat(d.change_amt) || 0,
                amount: (parseFloat(d.turnover_amt) || 0) * 10000, // 万→元
                high: parseFloat(d.high) || 0,
                low: parseFloat(d.low) || 0,
                open: parseFloat(d.open) || 0,
                prevClose: parseFloat(d.prev_close) || 0,
                volume: parseFloat(d.volume) || 0,
                pe: d.pe !== '0.00' ? parseFloat(d.pe) : null,
                pb: d.pb !== '0.00' ? parseFloat(d.pb) : null,
                marketCap: (parseFloat(d.market_cap) || 0) * 1e8,  // 亿→元
            };
        }
    }
    return result;
}

/**
 * 获取单只股票/指数行情
 * @param {string} code - 股票代码（如 '600519'）或指数代码（如 'sh000001'）
 * @returns {Promise<Object|null>}
 */
async function fetchQuote(code) {
    return _execQuote(code);
}

/**
 * 对比 iFinD 与 Tencent 数据，输出偏差说明
 * @param {Object} ifindData - iFinD 的 indices.data.tables rows
 * @param {Object} tencentData - fetchIndexQuotes() 返回的结果
 * @returns {string[]} 偏差说明行
 */
function crossValidate(ifindRows, tencentData) {
    const notes = [];
    for (const [code, tq] of Object.entries(tencentData)) {
        const ifindRow = ifindRows.find(r => r[0] === code);
        if (!ifindRow) {
            notes.push(`  ⚡ ${tq.name}: iFinD 无数据，腾讯行情报 ${tq.change >= 0 ? '+' : ''}${tq.change.toFixed(2)}%`);
            continue;
        }
        const ifindChg = parseFloat(ifindRow[4]) || 0;
        const diff = Math.abs(ifindChg - tq.change);
        if (diff > 0.5) {
            notes.push(`  ⚡ ${tq.name}: 数据偏差 ${diff.toFixed(2)}pp（iFinD ${ifindChg.toFixed(2)}% vs 腾讯 ${tq.change.toFixed(2)}%）`);
        }
    }
    return notes;
}

module.exports = { fetchIndexQuotes, fetchQuote, crossValidate, INDEX_CODES };
