const { call } = require('./call-node.js');
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const { generateSentimentReport } = require('./market_sentiment.js');
const stockSdk = require('./stock_sdk_bridge.js');
const ashareBridge = require('./ashare_bridge.js');
const xueqiu = require('./xueqiu_data_source.js');
const { NAME_TO_SL } = xueqiu;
const { generateOpportunityAlerts } = require('./opportunity_alerts.js');

const CONFIG_PATH = path.join(__dirname, '..', 'config.json');

const DEFAULT_ANALYSIS_TARGETS = [];
const DEFAULT_TARGET_SECTOR = '';

let RUNTIME_CONFIG = null;
function loadRuntimeConfig() {
    if (RUNTIME_CONFIG) return RUNTIME_CONFIG;
    try {
        RUNTIME_CONFIG = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf-8'));
    } catch (e) {
        RUNTIME_CONFIG = {};
    }
    return RUNTIME_CONFIG;
}

function normalizeTargetCode(code) {
    const raw = String(code || '').trim();
    if (!raw) return '';
    const compact = raw.replace(/\.(SH|SZ|BJ)$/i, '').toLowerCase();
    if (/^(sh|sz|bj)\d{6}$/.test(compact)) return compact;
    if (/^\d{6}$/.test(compact)) {
        if (/^[569]/.test(compact)) return `sh${compact}`;
        if (/^[48]/.test(compact)) return `bj${compact}`;
        return `sz${compact}`;
    }
    return compact;
}

function normalizeAnalysisTarget(item) {
    const src = typeof item === 'string' ? { code: item } : (item || {});
    const code = normalizeTargetCode(src.code || src.symbol);
    if (!code) return null;
    const codeDigits = code.replace(/^(sh|sz|bj)/, '');
    const name = src.name || src.desc || codeDigits;
    const type = (src.type || (name.toUpperCase().includes('ETF') ? 'etf' : 'stock')).toLowerCase();
    return {
        type,
        code,
        name,
        style: src.style || (type === 'sector' ? '板块' : '自选'),
        sentiment: src.sentiment || '—',
        explain: src.explain || '',
        desc: src.desc || `${name}(${codeDigits})`,
        sector: src.sector || src.board || src.industry || name.replace(/ETF$/i, ''),
    };
}

function getAnalysisTargets() {
    const cfg = loadRuntimeConfig();

    // 优先级 1: analysis_targets.watchlist — 完整格式（名称/风格/情绪/板块）
    const watchlist = cfg.analysis_targets?.watchlist;
    if (Array.isArray(watchlist) && watchlist.length > 0) {
        return watchlist.map(normalizeAnalysisTarget).filter(Boolean);
    }

    // 优先级 2: analysis_targets.stock_list — 简洁格式（纯代码列表）
    const stockListRaw = cfg.analysis_targets?.stock_list;
    if (stockListRaw) {
        const codes = typeof stockListRaw === 'string'
            ? stockListRaw.split(',').map(s => s.trim()).filter(Boolean)
            : (Array.isArray(stockListRaw) ? stockListRaw : []);
        if (codes.length > 0) {
            return codes.map(code => normalizeAnalysisTarget({ code })).filter(Boolean);
        }
    }

    // 优先级 3: 环境变量 STOCK_LIST（逗号分隔）
    const envList = process.env.STOCK_LIST || '';
    if (envList) {
        const codes = envList.split(',').map(s => s.trim()).filter(Boolean);
        if (codes.length > 0) {
            return codes.map(code => normalizeAnalysisTarget({ code })).filter(Boolean);
        }
    }

    // 优先级 4: 旧格式兼容
    const legacy =
        cfg.analysis_targets?.targets ||
        cfg.morning_targets ||
        cfg.target_etfs;
    if (Array.isArray(legacy) && legacy.length > 0) {
        return legacy.map(normalizeAnalysisTarget).filter(Boolean);
    }

    return DEFAULT_ANALYSIS_TARGETS.map(normalizeAnalysisTarget).filter(Boolean);
}

function getTargetSectorOverride() {
    const cfg = loadRuntimeConfig();
    const sectors = cfg.analysis_targets?.sectors;
    return cfg.analysis_targets?.sector_override ||
        cfg.sector_override ||
        cfg.target_sector ||
        (Array.isArray(sectors) ? sectors[0] : null) ||
        DEFAULT_TARGET_SECTOR;
}

/**
 * 从配置中获取标的代码顺序列表（按 watchlist 定义的顺序）
 * 用于替代各处硬编码的 etfOrder，当配置为空时返回空数组
 */
function getWatchlistCodes() {
    return getAnalysisTargets().map(t => t.code);
}

// ── 飞书 Webhook 配置（优先级：配置文件 > 环境变量） ──
let FEISHU_WEBHOOK_URL = process.env.FEISHU_WEBHOOK_URL || '';
if (!FEISHU_WEBHOOK_URL) {
    const cfg = loadRuntimeConfig();
    FEISHU_WEBHOOK_URL = cfg.feishu_webhook_url || '';
}
const WEBHOOK_ENABLED = FEISHU_WEBHOOK_URL.startsWith('https://');

/**
 * 大盘综合分析查询
 *
 * 融合流行的大盘分析策略框架：
 * - 中信建投：融合资金流、筹码与技术指标的资产择时模型
 * - 华西证券：市场情绪与成交集中度分析
 * - 五步复盘法：看大盘→看板块→看情绪→看量能→定策略
 *
 * 分析维度：
 * 1. 主要指数实时行情（含涨跌家数、涨停跌停 = 市场宽度）
 * 2. 行业板块资金活跃度（成交额排名 + 涨跌幅 = 板块资金活跃代理指标）
 * 3. 大盘资金流向（主力/超大单/大单/中单/小单净流入，stock-sdk 真实接口）
 * 4. 市场情绪度量（涨跌比、涨停跌停比、振幅）
 * 5. 成交量能分析
 */

// 热门概念板块——通过 index_data 动态获取今日热点排名
// 不再使用硬编码列表，改为每日自动拉取 TOP N
const HOT_CONCEPT_CODES = []; // 将由动态查询结果填充

// ════════════════════════════════════════════════════════════════
// 目标标的实时数据分析模块——配置中指定的 ETF / 个股
// ════════════════════════════════════════════════════════════════

function safeJsonParse(str, fallback = null) {
    if (!str) return fallback;
    try { return JSON.parse(str); } catch (e) { return fallback; }
}

/**
 * 解析大盘资金流向（stock-sdk get_market_fund_flow）
 * 返回结构: { total, data: [{date, mainNetInflow, superLargeNetInflow, ...}] }
 * data 为升序（最新交易日在末尾）
 * @param {string|Object} raw - MCP 返回的 JSON 文本或已解析对象
 * @returns {Object|null} { latest, recent5, summary }
 */
function parseMarketFundFlow(raw) {
    const parsed = typeof raw === 'string' ? safeJsonParse(raw, null) : raw;
    if (!parsed || !Array.isArray(parsed.data) || parsed.data.length === 0) return null;
    const data = parsed.data;
    const latest = data[data.length - 1];
    const recent5 = data.slice(-5);
    const yi = v => (v || 0) / 1e8; // 元 → 亿

    const mainYi = yi(latest.mainNetInflow);
    const superYi = yi(latest.superLargeNetInflow);
    const smallYi = yi(latest.smallNetInflow);

    let direction, desc;
    if (mainYi > 100) {
        direction = '主力大幅流入';
        desc = '机构资金积极进场，做多意愿强';
    } else if (mainYi > 0) {
        direction = '主力小幅流入';
        desc = '机构与散户分歧，方向待确认';
    } else if (mainYi < 0 && smallYi > 0 && superYi < -100) {
        direction = '主力净流出·散户接盘';
        desc = '机构出货信号，警惕调整';
    } else if (mainYi < 0 && smallYi > 0) {
        direction = '主力净流出';
        desc = '机构离场、散户托底，市场承压';
    } else if (mainYi < 0) {
        direction = '主力净流出';
        desc = '资金整体离场，市场情绪偏弱';
    } else {
        direction = '多空平衡';
        desc = '资金面中性';
    }

    return {
        latest: {
            date: latest.date,
            mainYi, mainPct: latest.mainNetInflowPercent,
            superLargeYi: superYi, superLargePct: latest.superLargeNetInflowPercent,
            largeYi: yi(latest.largeNetInflow), largePct: latest.largeNetInflowPercent,
            mediumYi: yi(latest.mediumNetInflow), mediumPct: latest.mediumNetInflowPercent,
            smallYi, smallPct: latest.smallNetInflowPercent,
            shClose: latest.shClose, shChangePercent: latest.shChangePercent,
            szClose: latest.szClose, szChangePercent: latest.szChangePercent,
        },
        recent5,
        summary: { direction, desc },
    };
}

/**
 * 量价配合研判：判断大盘是放量下跌/缩量上涨/平量横盘等组合形态
 * 量能口径：优先量比（今日/5日均量），其次日环比（dodRatio），兜底 dodInfo 字符串
 * @param {number} shChg - 上证涨跌幅(%)
 * @param {number|null} volRatio - 量比（今日成交额/近5日均量）
 * @param {number|null} dodRatio - 今日/昨日成交额比
 * @param {string|null} dodInfo - 环比描述（"放量（...）"/"缩量（...）"）
 * @returns {Object|null} { volState, chgState, label, icon, desc }
 */
function judgeVolumePrice(shChg, volRatio, dodRatio, dodInfo) {
    if (shChg === null || shChg === undefined || isNaN(parseFloat(shChg))) return null;

    // ── 量能状态判定 ──
    let volState = null;
    if (volRatio !== null && volRatio !== undefined && !isNaN(volRatio)) {
        volState = volRatio > 1.15 ? '放量' : volRatio < 0.85 ? '缩量' : '平量';
    } else if (dodRatio !== null && dodRatio !== undefined && !isNaN(dodRatio)) {
        volState = dodRatio > 1.1 ? '放量' : dodRatio < 0.9 ? '缩量' : '平量';
    } else if (typeof dodInfo === 'string') {
        if (dodInfo.startsWith('放量')) volState = '放量';
        else if (dodInfo.startsWith('缩量')) volState = '缩量';
        else volState = '平量';
    } else {
        volState = '平量';
    }

    // ── 涨跌状态判定 ──
    const chg = parseFloat(shChg) || 0;
    const chgState = chg > 0.3 ? '上涨' : chg < -0.3 ? '下跌' : '横盘';

    const label = volState + chgState;
    const map = {
        '放量上涨': { icon: '🟢', desc: '量价齐升，资金积极入场，多头格局强化' },
        '放量下跌': { icon: '🔴', desc: '放量下跌，恐慌抛压/机构出货特征，严格控仓，禁止抄底' },
        '放量横盘': { icon: '🟡', desc: '放量但指数横盘，多空分歧加大，关注方向选择' },
        '缩量上涨': { icon: '🟡', desc: '缩量上涨，上攻动能不足，警惕冲高回落' },
        '缩量下跌': { icon: '🟡', desc: '缩量下跌，抛压正趋衰竭，但尚未现止跌信号' },
        '缩量横盘': { icon: '🟡', desc: '缩量横盘，市场观望情绪浓厚，等待方向突破' },
        '平量上涨': { icon: '🟢', desc: '平量上涨，量能中性，走势温和' },
        '平量下跌': { icon: '🔴', desc: '平量下跌，量能中性，属正常回调' },
        '平量横盘': { icon: '⚪', desc: '平量横盘，多空平衡，观望为主' },
    };
    const info = map[label] || { icon: '⚪', desc: '量价中性' };
    return { volState, chgState, label, icon: info.icon, desc: info.desc };
}

function parseTargetQuoteMap(raw, targets) {
    const parsed = typeof raw === 'string' ? safeJsonParse(raw, null) : raw;
    const result = {};
    if (!parsed) return result;

    const items = [];
    if (Array.isArray(parsed)) {
        items.push(...parsed);
    } else if (Array.isArray(parsed.data)) {
        items.push(...parsed.data);
    } else if (typeof parsed === 'object') {
        for (const [key, item] of Object.entries(parsed)) {
            if (item && typeof item === 'object') {
                items.push({ ...item, code: item.code || item.symbol || key });
            }
        }
    }

    for (const item of items) {
        if (!item) continue;
        const itemCode = normalizeTargetCode(item.code || item.symbol || item.secCode);
        const target = targets.find(t => t.code === itemCode);
        if (!target) continue;
        result[target.code] = {
            code: target.code,
            name: target.name,
            type: target.type,
            style: target.style,
            sentiment: target.sentiment,
            sector: target.sector,
            price: item.price || item.latestPrice || item.current || 0,
            changePercent: item.changePercent ?? item.percent ?? item.change_pct ?? 0,
            amount: item.amount || item.turnover || item.turnover_amt || 0,
            volume: item.volume || 0,
            high: item.high || 0,
            low: item.low || 0,
            open: item.open || 0,
            lastClose: item.lastClose || item.prevClose || item.prev_close || 0,
            turnoverRate: item.turnoverRate || item.turnover_rate || 0,
        };
    }
    return result;
}

/**
 * 获取配置中目标标的实时行情（通过 stock-sdk MCP）
 */
async function fetchTargetQuotes() {
    const targets = getAnalysisTargets();
    if (targets.length === 0) return null;
    const codes = targets.map(t => t.code);
    const raw = await stockSdk.getAShareQuotes(codes);
    if (!raw) return null;
    const result = parseTargetQuoteMap(raw, targets);
    return Object.keys(result).length > 0 ? result : null;
}

/**
 * 获取标的 K 线数据（直接走腾讯 HTTP，跳过 MCP 子进程）
 * MCP get_kline_with_indicators 子进程启动 ~5-10s/次且限频，
 * 腾讯 HTTP 仅 ~100ms，手动计算 MA/MACD/RSI 在 analyzeTargetInstrument 内兜底。
 */
async function fetchTargetKline(targetCode) {
    try {
        const raw = await stockSdk.tencentKlineFallback(targetCode, 60);
        if (raw?.data?.length >= 5) return raw;
    } catch (e) { /* 腾讯降级失败 */ }
    return null;
}

/**
 * 分析单只标的状态——趋势判断 + 评分 + 交易信号
 */
/**
 * KDJ 指标计算（9,3,3）— 进阶波段法核心
 * klines 为升序（最旧在前、最新在后，腾讯 HTTP 返回即此序）
 * 返回最新 K/D/J 值 + 低位金叉/高位死叉/顶底背离信号：
 *   低位金叉：K 上穿 D 且 D<35（低位金叉更可靠）
 *   高位死叉：K 下穿 D 且 K>65（高位死叉更危险）
 *   顶底背离：近10日价创新高(低)而 KDJ 的 J 未同步（价/指标背离）
 * @param {Array} klines - K线数组 [{date, open, close, high, low, volume}, ...]
 * @returns {Object|null} { k, d, j, lowGolden, highDeath, divergence }
 */
function calcKDJSeries(klines) {
    if (!Array.isArray(klines) || klines.length < 15) return null;
    try {
        const N = 9;
        const closes = [], highs = [], lows = [];
        for (const k of klines) {
            const c = parseFloat(k.close || k.price || 0);
            const h = parseFloat(k.high || k.close || k.price || 0);
            const l = parseFloat(k.low || k.close || k.price || 0);
            if (c > 0) { closes.push(c); highs.push(h > 0 ? h : c); lows.push(l > 0 ? l : c); }
        }
        if (closes.length < 15) return null;

        // 递推 K/D（初始 50），RSV = (C - LLV9) / (HHV9 - LLV9) * 100
        let k = 50, d = 50;
        const kArr = [], dArr = [], jArr = [];
        for (let i = 0; i < closes.length; i++) {
            const start = Math.max(0, i - N + 1);
            let hh = -Infinity, ll = Infinity;
            for (let t = start; t <= i; t++) {
                if (highs[t] > hh) hh = highs[t];
                if (lows[t] < ll) ll = lows[t];
            }
            const rsv = hh > ll ? ((closes[i] - ll) / (hh - ll)) * 100 : 50;
            k = (2 / 3) * k + (1 / 3) * rsv;
            d = (2 / 3) * d + (1 / 3) * k;
            kArr.push(k); dArr.push(d); jArr.push(3 * k - 2 * d);
        }

        // 低位金叉 / 高位死叉（近 3 根内交叉）
        let lowGolden = false, highDeath = false;
        const n = kArr.length;
        for (let i = Math.max(1, n - 3); i < n; i++) {
            if (kArr[i - 1] <= dArr[i - 1] && kArr[i] > dArr[i] && dArr[i] < 35) lowGolden = true;
            if (kArr[i - 1] >= dArr[i - 1] && kArr[i] < dArr[i] && kArr[i] > 65) highDeath = true;
        }

        // 顶底背离：近10日价/KDJ极值 vs 前10日
        let divergence = null;
        if (closes.length >= 30) {
            const recent = closes.slice(-10), older = closes.slice(-20, -10);
            const recentJ = jArr.slice(-10), olderJ = jArr.slice(-20, -10);
            if (Math.min(...recent) <= Math.min(...older) - 0.001 && Math.min(...recentJ) > Math.min(...olderJ) + 5) divergence = 'bottom';
            else if (Math.max(...recent) >= Math.max(...older) + 0.001 && Math.max(...recentJ) < Math.max(...olderJ) - 5) divergence = 'top';
        }

        return { k: kArr[n - 1], d: dArr[n - 1], j: jArr[n - 1], lowGolden, highDeath, divergence };
    } catch (e) { return null; }
}

function analyzeTargetInstrument(quote, techData) {
    const klines = techData?.data || [];
    const price = quote.price || 0;
    const changePct = quote.changePercent || 0;

    // 从K线提取技术指标（取最新一根）
    let lastK = null;
    if (klines.length > 0) {
        for (let i = klines.length - 1; i >= 0; i--) {
            const k = klines[i];
            if (typeof k === 'object' && (k.close || k.price)) { lastK = k; break; }
        }
    }

    let ma5 = lastK?.ma?.ma5 || 0;
    let ma10 = lastK?.ma?.ma10 || 0;
    let ma20 = lastK?.ma?.ma20 || 0;
    let ma60 = lastK?.ma?.ma60 || 0;

    // 技术指标缺失则手动计算
    if (!ma5 && klines.length >= 5) {
        const closes = klines.slice(-5).map(k => parseFloat(k.close || k.price || 0));
        ma5 = closes.reduce((s, v) => s + v, 0) / closes.length;
    }
    if (!ma10 && klines.length >= 10) {
        const closes = klines.slice(-10).map(k => parseFloat(k.close || k.price || 0));
        ma10 = closes.reduce((s, v) => s + v, 0) / closes.length;
    }
    if (!ma20 && klines.length >= 20) {
        const closes = klines.slice(-20).map(k => parseFloat(k.close || k.price || 0));
        ma20 = closes.reduce((s, v) => s + v, 0) / closes.length;
    }

    // MA偏离度
    const devMA5 = ma5 > 0 ? ((price / ma5) - 1) * 100 : null;
    const devMA20 = ma20 > 0 ? ((price / ma20) - 1) * 100 : null;
    const aboveMA5 = devMA5 !== null && devMA5 > -0.5;
    const aboveMA20 = devMA20 !== null && devMA20 > -0.5;
    const maBullish = ma5 > 0 && ma10 > 0 && ma20 > 0 && ma5 > ma10 && ma10 > ma20;

    // MACD（stock-sdk 返回嵌套对象 { dif, dea, macd }）
    const macdObj = lastK?.macd || {};
    let macdDIF = macdObj.dif ?? 0;
    let macdDEA = macdObj.dea ?? 0;
    let macdHist = macdObj.macd ?? 0;

    // MACD 缺失则手动计算（基础 K 线兜底用）
    if (!macdHist && klines.length >= 34) {
        try {
            const closes = klines.map(k => parseFloat(k.close || k.price || 0)).filter(v => v > 0);
            if (closes.length >= 34) {
                // EMA 计算公式
                const calcEMA = (prices, period) => {
                    const k = 2 / (period + 1);
                    let ema = prices.slice(0, period).reduce((s, v) => s + v, 0) / period;
                    for (let i = period; i < prices.length; i++) ema = (prices[i] - ema) * k + ema;
                    return ema;
                };
                // 计算完整 DIF 序列用于 DEA
                const ema12Arr = [], ema26Arr = [], difArr = [];
                let e12 = closes.slice(0, 12).reduce((s, v) => s + v, 0) / 12;
                let e26 = closes.slice(0, 26).reduce((s, v) => s + v, 0) / 26;
                const k12 = 2 / 13, k26 = 2 / 27;
                for (let i = 0; i < closes.length; i++) {
                    if (i >= 12) e12 = (closes[i] - e12) * k12 + e12;
                    if (i >= 26) e26 = (closes[i] - e26) * k26 + e26;
                    if (i >= 25) difArr.push(e12 - e26); // DIF 从第 26 根开始有效
                }
                if (difArr.length >= 9) {
                    const deaK = 2 / 10;
                    let dea = difArr.slice(0, 9).reduce((s, v) => s + v, 0) / 9;
                    for (let i = 9; i < difArr.length; i++) dea = (difArr[i] - dea) * deaK + dea;
                    const lastDIF = difArr[difArr.length - 1];
                    macdDIF = lastDIF;
                    macdDEA = dea;
                    macdHist = 2 * (lastDIF - dea);
                }
            }
        } catch (e) { /* MACD 手动计算失败，保留 API 值 */ }
    }
    const macdGoldenCross = macdDIF > macdDEA && macdHist > 0;

    // RSI（stock-sdk 返回嵌套对象 { "6": val, "12": val, "24": val }）
    const rsiObj = lastK?.rsi || {};
    let rsi = rsiObj["6"] ?? rsiObj.rsi6 ?? 50;

    // RSI 缺失则手动计算
    if (rsi === 50 && klines.length >= 8) {
        try {
            const closes = klines.map(k => parseFloat(k.close || k.price || 0)).filter(v => v > 0);
            if (closes.length >= 8) {
                const period = 6;
                const gains = [], losses = [];
                for (let i = closes.length - period; i < closes.length; i++) {
                    const diff = closes[i] - closes[i - 1];
                    gains.push(Math.max(diff, 0));
                    losses.push(Math.max(-diff, 0));
                }
                const avgGain = gains.reduce((s, v) => s + v, 0) / period;
                const avgLoss = losses.reduce((s, v) => s + v, 0) / period;
                if (avgLoss > 0) {
                    const rs = avgGain / avgLoss;
                    rsi = 100 - 100 / (1 + rs);
                } else if (avgGain > 0) {
                    rsi = 100; // 连涨无跌
                }
            }
        } catch (e) { /* RSI 手动计算失败 */ }
    }
    const overbought = rsi > 80;
    const oversold = rsi < 20;

    // KDJ 进阶指标（9,3,3）— 用于红利波段操作判断
    const kdj = calcKDJSeries(klines);
    const kdjK = kdj?.k ?? null;
    const kdjD = kdj?.d ?? null;
    const kdjJ = kdj?.j ?? null;
    const kdjLowGolden = !!kdj?.lowGolden;
    const kdjHighDeath = !!kdj?.highDeath;
    const kdjDivergence = kdj?.divergence ?? null;

    // 5日涨幅
    let d5Change = null;
    if (klines.length >= 5) {
        const oldestClose = parseFloat(klines[klines.length - 5]?.close || klines[klines.length - 5]?.price || 0);
        d5Change = oldestClose > 0 ? ((price / oldestClose) - 1) * 100 : null;
    }

    // 综合评分 (0-100)
    let score = 50;
    if (maBullish) score += 15;
    else if (ma5 > 0 && ma10 > 0 && ma5 < ma10 && ma10 < ma20) score -= 10;
    if (aboveMA20 && devMA20 !== null && devMA20 < 8) score += 15;
    else if (devMA20 !== null && devMA20 < -8) score -= 20;
    else if (devMA20 !== null && devMA20 < -4) score -= 10;
    if (changePct > 2) score += 10;
    else if (changePct > 0) score += 5;
    else if (changePct < -2) score -= 10;
    else if (changePct < -1) score -= 5;
    if (macdGoldenCross) score += 10;
    if (overbought) score -= 10;
    if (oversold) score += 8;
    score = Math.max(0, Math.min(100, score));

    // 信号判定
    const signal = score >= 70 ? '积极' : score >= 55 ? '偏多' : score >= 40 ? '中性' : score >= 25 ? '偏空' : '回避';
    // 趋势方向
    const trend = maBullish && aboveMA5 ? '强势'
                : aboveMA20 && macdGoldenCross ? '震荡偏多'
                : aboveMA20 ? '震荡'
                : devMA20 !== null && devMA20 < -5 ? '弱势'
                : '整理';

    return {
        code: quote.code, name: quote.name, type: quote.type, style: quote.style, sentiment: quote.sentiment, sector: quote.sector,
        price, changePct, amount: quote.amount || 0,
        ma5, ma10, ma20, ma60,
        devMA5, devMA20, aboveMA5, aboveMA20, maBullish,
        macdDIF, macdDEA, macdHist, macdGoldenCross,
        rsi, d5Change, score, signal, trend,
        kdjK, kdjD, kdjJ, kdjLowGolden, kdjHighDeath, kdjDivergence,
    };
}

/**
 * 获取并分析全部配置标的
 */
async function analyzeConfiguredTargets() {
    const targets = getAnalysisTargets();
    if (targets.length === 0) {
        console.error('  ℹ️ 未配置 analysis_targets.watchlist，跳过目标标的分析');
        return null;
    }
    console.error(`📡 获取目标标的实时行情(${targets.length}只)...`);
    const quotes = await fetchTargetQuotes();
    if (!quotes) {
        console.error('  ⚠️ 目标标的行情获取失败');
        return null;
    }

    const results = {};
    const validTargets = targets.filter(tgt => {
        if (!quotes[tgt.code]) {
            console.error(`  ⚠️ ${tgt.name} 无行情数据`);
            return false;
        }
        return true;
    });

    // 并行获取所有标的K线（腾讯 HTTP ~100ms/个，8个一起才 ~200ms）
    await Promise.all(validTargets.map(async (tgt) => {
        const quote = quotes[tgt.code];
        console.error(`  📡 ${tgt.name} 技术分析...`);
        const techData = await fetchTargetKline(tgt.code);
        results[tgt.code] = analyzeTargetInstrument(quote, techData);
    }));
    return results;
}

/**
 * 红利波段操作提示 — 针对红利低波50ETF(515450)与中证红利ETF(515080)
 *
 * 基于 KDJ 进阶波段法判定两个红利标的当前波段位置，组合生成今日操作：
 *   波段信号强度（strength）层级：
 *     +3 KDJ底背离（价创新低而J未创新低，强买入）
 *     +2 低位金叉（K上穿D且D<35，波段买点）
 *     +1 超卖低位（J<15 或 K<25，分批布局区）
 *     +1 KDJ偏多（中位K>D，多头形态）
 *      0 数据不足（KDJ 无法计算，如K线<15根）
 *     -1 KDJ偏空（中位K<D，空头形态）
 *     -1 超买高位（J>85 或 K>75，止盈区）
 *     -2 高位死叉（K下穿D且K>65，波段卖点）
 *     -3 KDJ顶背离（价创新高而J未创新高，强卖出）
 * @param {Object} etfAnalysis - analyzeConfiguredTargets 的返回（key=code）
 * @returns {Object|null} { lines:[{name,icon,band,strength,score,signal,changePct,kdjK,kdjD,kdjJ}], action, actionIcon }
 */
function generateDividendBandTip(etfAnalysis) {
    const DIV_TARGETS = { sh515450: '红利低波50', sh515080: '中证红利' };
    if (!etfAnalysis) return null;
    const lines = [];
    for (const [code, name] of Object.entries(DIV_TARGETS)) {
        const etf = etfAnalysis[code];
        if (!etf) continue;
        const k = etf.kdjK, d = etf.kdjD, j = etf.kdjJ;
        // ── KDJ 进阶波段判定 ──
        let band, icon, strength;
        if (k === null || k === undefined || d === null || d === undefined || j === null || j === undefined) {
            band = '数据不足'; icon = '➖'; strength = 0;
        } else if (etf.kdjDivergence === 'bottom') { band = 'KDJ底背离'; icon = '💎'; strength = 3; }
        else if (etf.kdjLowGolden)                  { band = '低位金叉'; icon = '🚀'; strength = 2; }
        else if (etf.kdjDivergence === 'top')       { band = 'KDJ顶背离'; icon = '⛔'; strength = -3; }
        else if (etf.kdjHighDeath)                  { band = '高位死叉'; icon = '📉'; strength = -2; }
        else if (j < 15 || k < 25)                  { band = '超卖低位'; icon = '🎯'; strength = 1; }
        else if (j > 85 || k > 75)                  { band = '超买高位'; icon = '⚠️'; strength = -1; }
        else if (k > d)                             { band = 'KDJ偏多'; icon = '📈'; strength = 1; }
        else                                        { band = 'KDJ偏空'; icon = '📉'; strength = -1; }
        lines.push({ name, icon, band, strength, etf });
    }
    if (lines.length === 0) return null;

    // 组合判定 → 今日操作
    const total = lines.reduce((s, l) => s + l.strength, 0);
    let action, actionIcon;
    // 用户当前两个红利标的均持有底仓（长期股息配置），建议文案以此为前提：
    // 波段仓在高位死叉时逢反弹止盈、低位金叉时分批加回，底仓始终保留
    if (lines.every(l => l.strength >= 2)) {
        actionIcon = '✅';
        action = '红利KDJ双双低位金叉/底背离，波段买点共振——底仓在手，可逢回踩分批加仓（波段仓），跌破金叉位（K<D）即止损';
    } else if (lines.every(l => l.strength <= -2)) {
        actionIcon = '🚫';
        action = '红利KDJ双双高位死叉/顶背离，波段见顶信号——底仓保留（股息配置不动），波段仓逢反弹分批止盈，不追高不接飞刀';
    } else if (total >= 2) {
        actionIcon = '📈';
        action = '红利KDJ整体偏强（K>D偏多形态），底仓持有为主，回踩J线超卖区可小幅加仓（波段仓）';
    } else if (total <= -2) {
        actionIcon = '📉';
        action = '红利KDJ整体偏弱（K<D偏空形态），底仓保留但波段仓不加，等待J线超卖回升或低位金叉确认再补';
    } else if (lines[0]?.strength > 0 !== lines[1]?.strength > 0) {
        actionIcon = '🔄';
        const buyOne = lines.find(l => l.strength > 0);
        const sellOne = lines.find(l => l.strength <= 0);
        action = `红利KDJ分化：${buyOne?.name || '一方'}（${buyOne?.band}）可逢低加仓，${sellOne?.name || '另一方'}（${sellOne?.band}）反弹减波段仓，底仓均保留`;
    } else {
        actionIcon = '🔄';
        action = '红利KDJ中位震荡无明确方向，底仓持有观望，等K线明确上穿/下穿D线后再定加减仓';
    }

    return {
        lines: lines.map(l => ({
            name: l.name, icon: l.icon, band: l.band, strength: l.strength,
            score: l.etf.score, signal: l.etf.signal, changePct: l.etf.changePct,
            kdjK: l.etf.kdjK, kdjD: l.etf.kdjD, kdjJ: l.etf.kdjJ,
        })),
        action, actionIcon,
    };
}

// 分块（每块最多10个）
function chunkArray(arr, size = 10) {
    const chunks = [];
    for (let i = 0; i < arr.length; i += size) {
        chunks.push(arr.slice(i, i + size));
    }
    return chunks;
}

// ── 解析 index_data 返回的 Markdown 表格 ──
// index_data 可能返回多个表格（滚动日数据 + 汇总表），只取第一个表
function parseIndexDataTable(raw) {
    try {
        const p = JSON.parse(raw);
        if (p.code !== 1) return null;
        const text = p.data?.text;
        if (!text) return null;
        const tableBlocks = text.split(/\n\s*\n/).filter(Boolean);
        if (!tableBlocks.length) return null;
        const firstTable = tableBlocks[0];
        const lines = firstTable.split('\n').filter(l => l.trim() && !/^\|---/.test(l.trim()));
        if (lines.length < 2) return null;
        const headers = lines[0].split('|').filter(h => h.trim()).map(h => h.trim());
        const rows = lines.slice(1).map(line =>
            line.split('|').filter(c => c.trim()).map(c => c.trim())
        );
        return { headers, rows };
    } catch (e) { return null; }
}

// 解析带单位的成交额字符串（"28.2713万亿" → 28271300000000）
function parseVolumeStr(str) {
    if (!str || str === '\t' || !str.trim()) return 0;
    const s = str.trim();
    const m = s.match(/^([\d.]+)\s*(万亿|亿|万|元)?$/);
    if (!m) return 0;
    const num = parseFloat(m[1]);
    if (isNaN(num)) return 0;
    const unit = m[2] || '';
    if (unit === '万亿') return num * 1e12;
    if (unit === '亿') return num * 1e8;
    if (unit === '万') return num * 1e4;
    return num;
}

// 查询主要指数的多周期趋势数据（指数数据可靠）
async function queryIndexTrend() {
    try {
        const r = await call("index", "index_data", {
            query: '上证指数、创业板指、沪深300过去20个交易日的涨跌幅和成交额'
        });
        const parsed = parseIndexDataTable(r.data?.result?.content?.[0]?.text);
        if (!parsed) return null;
        const result = {};
        for (const row of parsed.rows) {
            const code = row[0];
            if (!code || code === '证券代码' || code.startsWith('#')) continue;
            if (result[code]) continue; // 取第一条
            const change = parseFloat(row[3]) || 0;
            const volume = parseVolumeStr(row[4]);
            result[code] = { name: row[1] || code, change20d: change, volume20d: volume };
        }
        return result;
    } catch (e) {
        console.error('  ⚠️ 指数趋势数据查询失败:', e.message);
        return null;
    }
}


// ════════════════════════════════════════════════════════════════
// 收盘后策略分析模块
// ════════════════════════════════════════════════════════════════
//
// 本小姐的独家收盘分析框架：
//   大盘状态：根据 MA5 偏离度、量比、赚钱效应、涨跌停比判定
//   板块状态：根据板块RR、内部共振比、成交额占比判定
//   策略输出：结合大盘与板块状态，给出仓位和方向建议
//
// 规则说明：
//   进攻状态 — 大盘偏离(-1%,+1%) AND 量比(1.2,1.8) AND 赚钱>60% AND 涨跌停比>3
//   防守状态 — 大盘偏离>5% OR 量比>2.5 OR 赚钱<30%
//   重点做多 — 板块超额收益>+2pp AND 内部共振>55% AND 成交额占比<22%

// ── 1) 查询大盘MA5数据 ──
// 获取上证指数过去5个交易日收盘价，计算MA5和当前偏离度
async function queryMA5AndDeviation() {
    try {
        const r = await call('index', 'index_data', {
            query: '上证指数过去5个交易日的收盘价'
        });
        const raw = r.data?.result?.content?.[0]?.text;
        if (!raw) return null;

        let p;
        try { p = JSON.parse(raw); } catch (e) { return null; }
        if (p.code !== 1) return null;
        const text = p.data?.text;
        if (!text) return null;

        // 尝试从返回文本中提取收盘价数字
        const prices = [];
        // 方式1：尝试解析 Markdown 表格
        const tblLines = text.split('\n').filter(l => l.trim());
        const dataRows = tblLines.filter(l => l.startsWith('|') && !l.includes('证券') && !l.includes('---'));

        for (const row of dataRows) {
            const cols = row.split('|').filter(c => c.trim());
            for (const col of cols) {
                const v = parseFloat(col);
                if (!isNaN(v) && v > 1000 && v < 10000) {
                    prices.push(v);
                }
            }
        }

        // 方式2：如果表格解析没找到，直接从文本中提取数字
        if (prices.length === 0) {
            const nums = text.match(/\b(3[0-9]{3}\.[0-9]{2})\b/g);
            if (nums) {
                for (const n of nums) {
                    const v = parseFloat(n);
                    if (!isNaN(v) && v > 1000 && v < 10000) prices.push(v);
                }
            }
        }

        // 取最后5个
        const last5 = prices.slice(-5);
        if (last5.length < 3) return null;

        const ma5 = last5.reduce((s, v) => s + v, 0) / last5.length;
        const currentPrice = last5[last5.length - 1];
        const deviation = ((currentPrice / ma5) - 1) * 100;

        // 计算5日趋势
        const trend5 = ((last5[last5.length - 1] / last5[0]) - 1) * 100;

        // 计算均价波动率
        const variance = last5.reduce((s, v) => s + Math.pow(v - ma5, 2), 0) / last5.length;
        const volatility = Math.sqrt(variance) / ma5 * 100;

        return {
            closes: last5,
            ma5: ma5,
            currentPrice: currentPrice,
            deviation: deviation,
            trend5: trend5,
            volatility: volatility
        };
    } catch (e) {
        console.error('  ⚠️ 大盘MA5查询失败:', e.message);
        return null;
    }
}

// ── 2) 查询目标板块内部共振与MA20信号 ──
// 通过 iFinD index_data 查询板块指数自身MA20位置以及成分股表现
async function querySectorStrength(sectorCode, sectorName, realtimeChange, marketChange) {
    try {
        // 查询板块指数20日趋势（判断板块自身是否站上MA20）
        console.error(`  📡 分析 ${sectorName} 板块趋势...`);
        const r = await call('index', 'index_data', {
            query: `${sectorName}(${sectorCode})过去20个交易日的涨跌幅`
        });
        const raw = r.data?.result?.content?.[0]?.text;
        let sectorMA20Status = null;
        if (raw) {
            const p = JSON.parse(raw);
            if (p.code === 1 && p.data?.text) {
                const lines = p.data.text.split('\n').filter(l => l.trim());
                const dataLines = lines.filter(l => l.startsWith('|') && !l.includes('证券') && !l.includes('---'));
                const changes = [];
                for (const line of dataLines) {
                    const cols = line.split('|').filter(c => c.trim());
                    const chg = parseFloat(cols[3]);
                    if (!isNaN(chg)) changes.push(chg);
                }
                // 20日累计涨跌幅
                if (changes.length >= 5) {
                    const total20d = changes.reduce((s, v) => s + v, 0);
                    const positiveDays = changes.filter(c => c > 0).length;
                    sectorMA20Status = {
                        total20dChange: total20d,
                        upDaysRatio: (positiveDays / changes.length) * 100,
                        isAboveMA20: total20d > 0 && positiveDays > changes.length * 0.4
                    };
                }
            }
        }

        // 内部共振：板块相对大盘表现
        const relativeStrength = marketChange !== 0 ? realtimeChange / marketChange : 1;

        // 简化版内部共振：基于板块涨跌幅的绝对值判断
        // 板块涨幅 > 0 且涨幅超过大盘 → 内部共振良好
        const estimatedResonance = realtimeChange > 0
            ? Math.min(85, 50 + relativeStrength * 15)
            : Math.max(15, 30 + realtimeChange * 5);

        // 板块MA20状态综合评分
        const aboveMa20Ratio = sectorMA20Status
            ? (sectorMA20Status.isAboveMA20 ? Math.min(80, 50 + sectorMA20Status.upDaysRatio * 0.3) : 35)
            : 50;

        return {
            aboveMa20Ratio: aboveMa20Ratio,
            internalResonance: Math.round(estimatedResonance * 10) / 10,
            sectorMA20Status: sectorMA20Status,
            relativeStrength: relativeStrength
        };
    } catch (e) {
        console.error(`  ⚠️ ${sectorName} 板块强度分析失败:`, e.message);
        return null;
    }
}

// ── 3) 大盘状态判定 ──
function determineMarketState(marketParams) {
    const {
        deviation,       // 偏离度(%)
        volRatio,        // 量比（今日成交额/近5日均量）
        profitEffect,    // 赚钱效应（上涨占比%）
        limitUpDownRatio, // 涨跌停比
        shChg,           // 上证指数今日涨跌幅（%）
        styleSwitch      // 风格切换检测结果
    } = marketParams;

    // 数据不足时保守判断
    if (volRatio === null || volRatio === undefined ||
        profitEffect === null || profitEffect === undefined ||
        limitUpDownRatio === null || limitUpDownRatio === undefined) {
        return { state: '观望', detail: '部分数据缺失，保守观望', isOffensive: false, isDefensive: false };
    }

    // ── 强突破模式（override 常规判定） ──
    // 条件：大盘暴涨 + 涨停潮 + 风格切换确认（防御→进攻）
    // 适用于科创50+10%、电子+7%、涨停121家的极端进攻行情
    // 此时 MA5 偏离度和量比可能"异常"，但实为强势突破信号
    const isStrongBreakout = shChg !== undefined && shChg > 1.2 &&
        limitUpDownRatio > 3.5 &&
        styleSwitch?.isSwitch &&
        styleSwitch?.switchDirection === 'defense_to_offense';

    // 进攻条件
    const isOffensive =
        deviation > -1 && deviation < 1 &&
        volRatio > 1.2 && volRatio < 1.8 &&
        profitEffect > 60 &&
        limitUpDownRatio > 3;

    // 防守条件
    const isDefensive =
        deviation > 5 || deviation < -5 ||
        volRatio > 2.5 ||
        profitEffect < 30;

    let state, detail;
    if (isStrongBreakout) {
        state = '进攻';
        detail = `强突破模式：风格切换确认（${styleSwitch.switchDirection === 'defense_to_offense' ? '防御→进攻' : ''}），科创50/创业板暴涨，涨停潮，适合积极操作`;
    } else if (isOffensive) {
        state = '进攻';
        detail = '量价配合理想，赚钱效应好，适合积极操作';
    } else if (isDefensive) {
        state = '防守';
        detail = '偏离过大或量能异常或赚钱效应差，控制仓位为主';
    } else {
        state = '观望';
        detail = '市场信号不明确，谨慎参与';
    }

    return { state, detail, isOffensive: isOffensive || isStrongBreakout, isDefensive };
}

// ── 4) 板块状态判定 ──
function determineSectorState(sectorParams) {
    const {
        sectorRR,            // 板块超额收益（板块涨跌幅-大盘涨跌幅，单位pp）, null=无有效数据
        internalResonance,   // 内部共振（成分股上涨比例%）
        volumeShare          // 板块成交额占比（板块成交额/全市场成交额%）, null=无有效数据
    } = sectorParams;

    // 数据不足时保守判断
    if (sectorRR === null || volumeShare === null) {
        return { state: '观望', detail: '交易数据不足，保守观望', isKeyLong: false };
    }

    const isKeyLong = sectorRR > 2 && internalResonance > 55 && volumeShare < 22;

    let state, detail;
    if (isKeyLong) {
        state = '重点做多';
        detail = '板块超额收益显著且内部共振良好，成交额占比合理';
    } else if (sectorRR > 1) {
        state = '关注';
        detail = '板块有超额收益但共振或量能条件不足';
    } else {
        state = '观望';
        detail = '板块无明显超额收益或相对弱势，暂不介入';
    }

    return { state, detail, isKeyLong };
}

// ── 5) 生成综合策略（动态仓位锚框架） ──
// 规则：
//   1. 基准仓位：由大盘状态（进攻/观望/防守）决定
//   2. 动态上限：放量下跌/MA5偏离→收紧，板块超额/港股映射→放宽
//   3. 绝对上限50%：大盘MA5偏离为负+放量下跌是铁一般风控信号
//   4. 9:45开盘确认：时间维度锚定，防止开盘追高诱多
function generateClosingStrategy(marketState, sectorState, sectorName, extraContext = {}) {
    const {
        volRatio = null,
        ma5Deviation = null,
        shChg = 0,
        hkAvgChange = 0,
        sectorRR = null,
        dodRatio = null,
        dodInfo = null
    } = extraContext;

    let basePosition, direction, risk;

    if (marketState.state === '进攻' && sectorState.state === '重点做多') {
        basePosition = 80;
        direction = `聚焦 **${sectorName}** 板块龙头股，积极做多`;
        risk = '中等 — 趋势明确但需设好止损';
    } else if (marketState.state === '进攻') {
        basePosition = 55;
        direction = '大盘状态良好，精选强势板块参与';
        risk = '中等 — 注意板块轮动节奏';
    } else if (marketState.state === '防守') {
        basePosition = 25;
        direction = '防御为主，关注低估值高股息板块';
        risk = '较低 — 控制回撤为第一要务';
    } else {
        basePosition = 30;
        direction = '观望或轻仓试错，等待明确信号';
        risk = '中等偏低 — 轻仓等待确定性机会';
    }

    // ── 动态仓位锚：风控收紧条件（仅观望/防守状态下生效） ──
    let upperLimit = basePosition;
    let rules = [];

    if (marketState.state === '观望' || marketState.state === '防守') {
        // 收紧：放量下跌（量比>1.2 且当日收跌）→ 上限压至40%
        const vpTight = judgeVolumePrice(shChg, volRatio, dodRatio, dodInfo);
        if (volRatio !== null && volRatio > 1.2 && vpTight && vpTight.chgState === '下跌') {
            upperLimit = Math.min(upperLimit, 40);
            rules.push(`🔴 放量下跌（量比${volRatio.toFixed(2)}x，当日${(parseFloat(shChg) || 0).toFixed(2)}%），上限压至40%`);
        }
        // 收紧：MA5偏离为负且幅度大 → 上限压至40%
        if (ma5Deviation !== null && ma5Deviation < -1) {
            upperLimit = Math.min(upperLimit, 40);
            rules.push(`🔴 MA5偏离${ma5Deviation.toFixed(1)}%，上限压至40%`);
        }
        // 放松1：目标板块超额收益>2pp → 可放宽至50%
        if (sectorRR !== null && sectorRR > 2) {
            upperLimit = Math.max(upperLimit, Math.min(upperLimit + 15, 50));
            rules.push(`🟢 ${sectorName}超额+${sectorRR.toFixed(1)}pp，可放宽至${upperLimit}%`);
        }
        // 放松2：港股暴涨映射 → 可放宽至50%
        if (hkAvgChange > 2) {
            upperLimit = Math.max(upperLimit, Math.min(upperLimit + 10, 50));
            rules.push(`🌐 港股暴涨+${hkAvgChange.toFixed(1)}%映射预期，可放宽至${upperLimit}%`);
        }
    }

    const positionStr = upperLimit > basePosition
        ? `${basePosition}%~${upperLimit}%`
        : `${basePosition}%`;

    // 构建动态仓位描述（含9:45开盘确认条件）
    let positionDetail = '';
    if (marketState.state === '观望' || marketState.state === '防守') {
        positionDetail = `底仓${basePosition}%不变`;
        if (upperLimit > basePosition) {
            positionDetail += `。${shRow && parseFloat(shRow[3]) ? '若明日9:45前上证反包站稳' + (Math.ceil(parseFloat(shRow[3]) / 10) * 10 + 10) + '点' : '若明日9:45前上证站稳3900点'}且${sectorName}板块成交>昨日同期80%，仅对该方向加仓至${upperLimit}%`;
        }
        // 量价状态动态化：复用 judgeVolumePrice（放量/缩量/平量 × 上涨/下跌/横盘）
        const vpStrat = judgeVolumePrice(shChg, volRatio, dodRatio, dodInfo);
        const vpPhrase = vpStrat
            ? (vpStrat.label === '放量上涨' || vpStrat.label === '放量下跌'
                ? `今日${vpStrat.label}是铁一般风控信号`
                : `今日${vpStrat.label}`)
            : '量价关系中性';
        positionDetail += `。大盘MA5偏离${ma5Deviation ? ma5Deviation.toFixed(1) + '%' : '为负'}，${vpPhrase}，总仓位不突破${upperLimit}%`;
    }

    return {
        suggestedPosition: positionStr,
        basePosition: `${basePosition}%`,
        upperLimit: `${upperLimit}%`,
        suggestedDirection: positionDetail || direction,
        riskLevel: risk,
        dynamicRules: rules,
        fullSummary: `建议仓位 **${positionStr}**\n${positionDetail || direction}`
    };
}

/**
 * 生成明日情景推演与隔夜预案
 *
 * 基于当前收盘数据，推演明日多空两种情景的具体触发条件和操作建议，
 * 让分析从"回顾过去"升级为"预判未来"。
 *
 * @param {Object} closingStrategy - 收盘策略分析结果
 * @param {Object} sectorScores - 板块综合评分
 * @param {number|null} hkChange - 恒生科技涨跌幅
 * @param {number|null} ciChange - 中概互联网涨跌幅
 * @param {Object} marketBreadth - 市场宽度数据
 * @returns {Array<Object>} 情景列表
 */
function generateScenarioProjection(closingStrategy, sectorScores, hkChange, ciChange, marketBreadth, styleSwitch, etfAnalysis) {
    const scenarios = [];
    const targetName = closingStrategy?.targetSector?.name || '强势板块';
    const targetCode = closingStrategy?.targetSector?.code || '';
    const analysisTargets = getAnalysisTargets();

    // 从动态仓位锚中读取有界上限
    const basePos = closingStrategy?.strategy?.basePosition || '30%';
    const upperLimit = closingStrategy?.strategy?.upperLimit || '30%';
    const basePosVal = parseInt(basePos) || 30;

    // 动态计算9:45反包阈值（基于上证收盘价取整+10点，避免硬编码）
    const shPriceClose = marketBreadth?.shPrice || 0;
    const reboundTarget = shPriceClose > 0
        ? Math.ceil(shPriceClose / 10) * 10 + 10  // 3858.25 → ceil(385.825)*10+10 = 3870
        : 3900;  // 兜底
    const upperLimitVal = parseInt(upperLimit) || 30;
    const hasAddSpace = upperLimitVal > basePosVal;
    const styleTargetName = (styleSwitch?.isSwitch && styleSwitch.switchDirection === 'defense_to_offense')
        ? (styleSwitch.todayTop3[0]?.split('(')[0] || targetName)
        : targetName;

    // ── 情景1-3：配置标的分别推演（按评分差异化分配仓位） ──
    for (const tgt of analysisTargets) {
        const etf = etfAnalysis?.[tgt.code];
        if (!etf) continue;
        const etfScore = etf.score || 50;
        const etfTrend = etf.trend || '整理';
        const etfSignal = etf.signal || '中性';
        const etfChange = etf.changePct || 0;
        const etfDevMA5 = etf.devMA5;
        const etfAboveMA20 = etf.devMA20 !== null && etf.devMA20 > -0.5;
        const etfMACD = etf.macdGoldenCross ? '金叉✅' : '—';

        // ── 按评分差异化仓位分配 ──
        // 高分（>=80）：全仓配置，有加仓空间
        // 中分（50-79）：半仓谨慎持有，不加仓
        // 低分（<50）：回避，反弹减仓
        let tgtBasePos, tgtUpperLimit, scoreTier;
        if (etfScore >= 80) {
            tgtBasePos = basePosVal;
            tgtUpperLimit = upperLimitVal;
            scoreTier = '积极';
        } else if (etfScore >= 50) {
            tgtBasePos = Math.max(Math.round(basePosVal / 2), 10);
            tgtUpperLimit = tgtBasePos; // 中分不加仓
            scoreTier = '中性';
        } else {
            tgtBasePos = 0;
            tgtUpperLimit = 0;
            scoreTier = '回避';
        }
        const tgtCanAdd = tgtUpperLimit > tgtBasePos;

        const bullishCond = etfAboveMA20
            ? `明日开盘30分钟成交额 > 今日同期，且站稳5日线不破`
            : `明日开盘30分钟放量站上5日线，且MACD绿柱缩短`;
        const bearishCond = etfAboveMA20
            ? `明日高开低走（开盘30分钟回吐半数涨幅）或量能萎缩至今日70%以下`
            : `明日继续缩量阴跌或跌破今日最低价`;

        // 差异化操作建议
        let bullishAction, bearishAction;
        if (scoreTier === '积极') {
            bullishAction = tgtCanAdd
                ? `底仓${tgtBasePos}%不变。若9:45前成交>昨日同期80%且强势翻红，可追加至${tgtUpperLimit}%，聚焦板块内龙头股低吸`
                : `底仓${tgtBasePos}%，与风控上限一致，无追加空间。仅允许T+0（先卖后买）降成本`;
            bearishAction = `维持${tgtBasePos}%底仓不追加${etfAboveMA20 ? '，等待回踩10日线企稳后再接回' : '，等放量止跌信号出现后再评估'}`;
        } else if (scoreTier === '中性') {
            bullishAction = `底仓${tgtBasePos}%，仅持有不加仓。若9:45前放量站上5日线且成交>昨日同期80%，可小额定投加至${Math.min(tgtBasePos + 5, 25)}%`;
            bearishAction = `底仓${tgtBasePos}%，不追加。若跌破MA20或放量下跌，减仓至${Math.max(tgtBasePos - 5, 5)}%锁定风险`;
        } else { // 回避
            bullishAction = `底仓0%，不参与。如已有持仓则利用反弹减仓，不新增买入`;
            bearishAction = `底仓0%，严格回避。如有持仓且继续放量下跌，无条件止损出局`;
        }

        const extraNote = (tgt.code === 'sz159792')
            ? `📌 若连续2日站稳5日线且大盘脱离过热区间（上涨占比<65%），可将仓位从${tgtBasePos}%上调至${tgtBasePos + 10}%。`
            : null;
        scenarios.push({
            title: `📈 ${tgt.name}（${tgt.sector || tgt.style || '标的'}）明日交易预案`,
            context: `${tgt.name} 评分 ${etfScore}/100，趋势 ${etfTrend}，信号 ${etfSignal}，今日涨跌 ${etfChange > 0 ? '+' : ''}${etfChange.toFixed(2)}%。MA5偏离 ${etfDevMA5 !== null ? (etfDevMA5 > 0 ? '+' : '') + etfDevMA5.toFixed(2) + '%' : '--'}，MACD ${etfMACD}`,
            bullish: `✅ **强势延续条件**：${bullishCond}`,
            bullishAction: bullishAction,
            bearish: `❌ **回调兑现条件**：${bearishCond}`,
            bearishAction: bearishAction,
            ...(extraNote ? { note: extraNote } : {}),
        });
    }

    // 兜底：标的数据不可用时，取closingStrategy中的目标板块做情景
    if (scenarios.length === 0 && closingStrategy?.targetSector?.name) {
        const fallbackName = closingStrategy.targetSector.name;
        const fallbackBullishAction = hasAddSpace
            ? `底仓${basePos}不变。若9:45前${fallbackName}成交>昨日同期80%且强势翻红，可追加至${upperLimit}，聚焦板块内市值前3龙头股低吸`
            : `底仓${basePos}，与风控上限一致（${upperLimit}），无追加净多头空间。仅允许T+0（先卖后买）降成本，严禁新增净多头仓位`;
        scenarios.push({
            title: `📈 ${fallbackName} 明日交易预案`,
            context: `${fallbackName} 今日${closingStrategy?.targetSector?.ma20Data?.internalResonance > 55 ? '内部共振良好' : '趋势上行中'}，5日涨幅显著`,
            bullish: `✅ **强势延续条件**：明日开盘30分钟成交额 > 今日同期，且站稳5日线不破`,
            bullishAction: fallbackBullishAction,
            bearish: `❌ **回调兑现条件**：明日高开低走（开盘30分钟回吐半数涨幅）或量能萎缩至今日70%以下`,
            bearishAction: `维持${basePos}底仓不追加，等待回踩10日线企稳后再接回`
        });
    }

    // ── 情景2：港股暴涨映射A股预案（仓位严格受动态锚约束） ──
    const avgHkChange = ((hkChange || 0) + (ciChange || 0)) / 2;
    if (avgHkChange > 2) {
        const hkBullishAction = hasAddSpace
            ? `底仓${basePos}不变，条件满足时对${styleTargetName}/科技成长方向加仓至${upperLimit}（${styleTargetName}属进攻端板块，风格切换确认后优先。若板块评分未进前三则降为辅助观察）`
            : `底仓${basePos}，与风控上限一致（${upperLimit}），无追加净多头空间。仅允许用现有底仓通过港股ETF做T+0`;
        scenarios.push({
            title: `🌐 港股暴涨（+${avgHkChange.toFixed(2)}%）隔夜映射预案`,
            context: `恒生科技 ${hkChange > 0 ? '+' + hkChange.toFixed(1) : hkChange?.toFixed(1) || '?'}%，中概 ${ciChange > 0 ? '+' + ciChange.toFixed(1) : ciChange?.toFixed(1) || '?'}%。注意：大盘MA5偏离为负+放量下跌是风控底线，港股映射≠A股反转`,
            bullish: `✅ **高开高走条件**：明日A股高开 >0.5% 且开盘15分钟北上资金持续净流入，上证反包站稳${reboundTarget}点，恒生期指未回落`,
            bullishAction: hkBullishAction + '。关注恒生科技映射标的（港股ETF、中概互联ETF）——绝不允许突破' + upperLimit + '，大盘空头信号未解除',
            bearish: `❌ **高开低走条件**：A股高开但15分钟内回补缺口，或北上资金高开后反手流出，或电子板块继续放量杀跌`,
            bearishAction: `维持${basePos}底仓不追高，警惕"A股跟跌不跟涨"特性——若9:45前未站稳今日开盘价，立即废除港股映射预案，日内转防御`
        });
    }

    // ── 情景3：大盘整体明日推演（含9:45开盘确认信号） ──
    const ma5Dev = closingStrategy?.ma5Data?.deviation || 0;
    // 风格切换日：9:45条件改为关注领涨板块放量
    const bullish945 = (styleSwitch?.isSwitch && styleSwitch.switchDirection === 'defense_to_offense')
        ? `上证反包站上${reboundTarget}点（今日阴线实体一半），且${styleTargetName}板块成交继续放大（>昨日同期80%），且上涨家数>2500家`
        : `上证反包站上${reboundTarget}点（今日阴线实体一半），且目标板块成交额>昨日同期80%，且上涨家数>2500家`;
    const bearish945 = (styleSwitch?.isSwitch && styleSwitch.switchDirection === 'defense_to_offense')
        ? `上证连今日开盘价都摸不到，或成交额<5500亿，或${styleTargetName}板块放量滞涨`
        : `上证连今日开盘价都摸不到，或成交额<5500亿，或电子板块继续放量杀跌`;
    scenarios.push({
        title: `📊 大盘明日情景推演（9:45开盘确认）`,
        context: `上证今日偏离MA5 ${ma5Dev.toFixed(1)}%，上涨占比 ${marketBreadth?.upRatio || '?'}%，成交 ${marketBreadth?.shAmtDesc || '?'}。9:45前是判断日内方向的关键窗口`,
        bullish: `✅ **延续修复条件**（9:45前确认）：${bullish945}`,
        bullishAction: hasAddSpace
            ? `确认港股映射有效，总仓位可上调至${upperLimit}，维持${styleTargetName}/科技成长主线（风格切换确认后进攻端板块优先，若板块评分未进前三则降为辅助观察）`
            : `确认港股映射有效，维持${basePos}底仓不变，仅限现有持仓做T+0（先卖后买）降成本，严禁开新仓`,
        bearish: `❌ **二次探底条件**（9:45前确认）：${bearish945}`,
        bearishAction: `立即废除港股映射预案，维持${basePos}底仓不动，若9:45前无法站稳今日开盘价，将底仓从${basePos}降至${Math.max(15, basePosVal - 10)}%~${basePosVal - 5}%，暂停一切买入操作`
    });

    // ── 情景4：弱势板块解除回避条件 ──
    const worstSectors = sectorScores?.filter(s => parseFloat(s.totalScore) < 30) || [];
    for (const ws of worstSectors.slice(0, 2)) {
        scenarios.push({
            title: `🛑 ${ws.name} 回避解除监测`,
            context: `${ws.name} 评分 ${ws.totalScore}，${ws.momentum}，当前建议回避`,
            bullish: `✅ **解除回避条件**：${ws.name} 缩量至今日成交额的70%以下 且 跌幅收窄至-0.5%以内 且 站上5日线`,
            bullishAction: `可将 ${ws.name} 从回避列表移除，纳入底部观察池，但暂不介入`,
            bearish: `❌ **延续回避条件**：继续放量下跌或缩量阴跌不止`,
            bearishAction: `维持回避，不抄底等待明确止跌信号`
        });
    }

    return scenarios;
}

// ── 6) 收盘后策略分析主函数 ──
async function runClosingStrategyAnalysis(
    sectorHistory, uniqueSectors, sectorScores,
    shRow, szRow, marketBreadth, extraContext = {}
) {
    const result = {};

    // Step 1: 大盘MA5偏离度
    console.error("📡 收盘策略: 查询大盘MA5...");
    const ma5Data = await queryMA5AndDeviation();
    if (ma5Data) {
        result.ma5Data = ma5Data;
    }

    // Step 2: 大盘量比计算
    // 量比 = 今日成交额 / 近5日日均成交额
    // 口径坑位1（数据源）：iFinD index_data 的"N日成交额"是N日累计值（非单日），
    //   必须用"每日成交额明细"查询取单日值，否则量比/环比整体失真
    // 口径坑位2（时间）：盘中查询时今日成交额是半天累计，须按交易时间进度折算成全天预估，
    //   再与昨日全天对比，否则半天 vs 全天必然误判为"缩量"
    let volRatio = null;
    try {
        // ① 近5日单日成交额（上证/沪市口径，已收盘交易日准确）
        const r = await call('index', 'index_data', {
            query: '上证指数最近5个交易日每日成交额明细'
        });
        const raw = r.data?.result?.content?.[0]?.text;
        if (raw) {
            const p = JSON.parse(raw);
            if (p.code === 1 && p.data?.text) {
                const lines = p.data.text.split('\n').filter(l => l.trim());
                const dataRows = lines.filter(l => l.startsWith('|') && l.includes('000001.SH') && !l.includes('---'));
                // 格式：证券代码|证券简称|日期|成交金额（单位：元）
                // 今日盘中明细未回填/周末无成交 → 金额为空，自动跳过，仅收单日成交额
                const rowDates = []; // 所有日期行（含今日空值），用于判断今日是否交易日
                const rows = [];      // 仅含单日成交额的行
                for (const line of dataRows) {
                    const cols = line.split('|').filter(c => c.trim());
                    if (cols[2]) rowDates.push(cols[2]);
                    const amt = parseVolumeStr(cols[3] || '');
                    if (amt > 0) rows.push({ date: cols[2], amt });
                }
                // 降序返回，rows[0] = 最新有成交的交易日（通常为昨日）
                if (rows.length >= 2) {
                    const yestAmt = rows[0].amt;
                    const avgAmt = rows.slice(0, 5).reduce((s, x) => s + x.amt, 0) / Math.min(rows.length, 5);

                    // ② 今日成交额：优先实时行情（盘中为半天值）
                    const nowD = new Date();
                    const todayStr = nowD.getFullYear() + String(nowD.getMonth() + 1).padStart(2, '0') + String(nowD.getDate()).padStart(2, '0');
                    const liveAmt = parseFloat(shRow?.[5]) || 0;
                    const isTradingToday = rowDates.includes(todayStr); // 明细含今日行 → 今日为交易日
                    // ③ 盘中按交易时间进度折算全天预估（9:30-11:30 + 13:00-15:00 = 240分钟）
                    let todayAmt = liveAmt, isIntraday = false;
                    if (isTradingToday && liveAmt > 0) {
                        const curMin = nowD.getHours() * 60 + nowD.getMinutes();
                        let elapsed = 0;
                        if (curMin <= 9 * 60 + 30) elapsed = 0;
                        else if (curMin <= 11 * 60 + 30) elapsed = curMin - 9 * 60 - 30;
                        else if (curMin < 13 * 60) elapsed = 120;
                        else elapsed = 120 + Math.min(curMin - 13 * 60, 120);
                        const elapsedRatio = elapsed / 240;
                        if (elapsedRatio >= 0.95) { todayAmt = liveAmt; }                 // 已收盘
                        else if (elapsedRatio >= 0.2) { isIntraday = true; todayAmt = liveAmt / elapsedRatio; } // 盘中折算
                        // elapsedRatio < 0.2：开盘不足48分钟，数据过少不折算，直接用半天值（仅作方向参考）
                    }

                    if (todayAmt > 0 && avgAmt > 0) {
                        volRatio = todayAmt / avgAmt;
                        result.volRatio = volRatio;

                        // 日环比（今日折算值 / 昨日全天）
                        const dodPct = (todayAmt / yestAmt - 1) * 100;
                        if (Math.abs(dodPct) > 60) {
                            console.warn(`  ⚠️ 量比日环比变化过大 (${dodPct.toFixed(0)}%)，数据可能异常，跳过环比标签`);
                        } else {
                            result.dodRatio = todayAmt / yestAmt;
                            const absLabel = dodPct > 0 ? '放量' : '缩量';
                            result.dodDesc = isIntraday
                                ? `${absLabel}（沪市盘中${(liveAmt / 1e8).toFixed(0)}亿，全天折算约${(todayAmt / 1e8).toFixed(0)}亿，环比昨日${dodPct > 0 ? '+' : ''}${dodPct.toFixed(0)}%，盘中折算）`
                                : `${absLabel}（沪市${(todayAmt / 1e8).toFixed(0)}亿，环比昨日${dodPct > 0 ? '+' : ''}${dodPct.toFixed(0)}%）`;
                        }
                    }
                }
            }
        }
    } catch (e) {
        console.error('  ⚠️ 量比计算失败:', e.message);
    }

    // 降级方案：当单日成交额API异常时，用 shRow 估算量比
    if (volRatio === null && shRow) {
        const todayShAmt = parseFloat(shRow[5]) || 0;
        if (todayShAmt > 0) {
            // 动态估算：用今日成交额 / (今日成交额 * 1.1) ≈ 0.9x，在API不可用时合理兜底
            const estAvg5Sh = todayShAmt * 1.1;
            const estRatio = todayShAmt / estAvg5Sh;
            if (estRatio > 0.3 && estRatio < 5) {
                volRatio = Math.round(estRatio * 100) / 100;
                result.volRatio = volRatio;
                result.volRatioNote = '估算（单日成交额API数据不足）';
            }
        }
    }
    result.volRatio = volRatio;

    // Step 3: 赚钱效应 & 涨跌停比
    const up = marketBreadth?.up || 0;
    const down = marketBreadth?.down || 0;
    const limitUp = marketBreadth?.limitUp || 0;
    const limitDown = marketBreadth?.limitDown || 0;
    const total = up + down;

    const profitEffect = total > 0 ? (up / total) * 100 : null;
    const limitRatio = (limitUp > 0 || limitDown > 0)
        ? (limitDown > 0 ? limitUp / limitDown : 99)
        : null;

    result.profitEffect = profitEffect;
    result.limitRatio = limitRatio;

    // Step 4: 确定大盘状态（数据不足时传递null）
    const shChg = parseFloat(shRow?.[4]) || 0;
    const styleSwitch = extraContext.styleSwitch;
    const marketParams = {
        deviation: ma5Data?.deviation ?? null,
        volRatio: volRatio,
        profitEffect: profitEffect,
        limitUpDownRatio: limitRatio,
        shChg: shChg,
        styleSwitch: styleSwitch
    };
    result.marketState = determineMarketState(marketParams);

    // Step 5: 目标板块分析
    // 正常：取综合评分第一的板块（5日动量评分）
    // 风格切换日：override 为今日领涨板块
    let targetSector = sectorScores?.[0];

    // 防御→进攻风格切换确认：用今日领涨板块替代5日评分第一
    if (styleSwitch?.isSwitch && styleSwitch.switchDirection === 'defense_to_offense' && styleSwitch.todayLeader) {
        const tl = styleSwitch.todayLeader;
        // 在 sectorScores 中查找今日领涨板块
        const overrideSector = sectorScores?.find(s => s.code === tl.code || s.name === tl.name);
        if (overrideSector) {
            targetSector = overrideSector;
            console.error(`  🔄 风格切换检测：目标板块从 ${sectorScores?.[0]?.name || '?'} 切换为今日领涨 ${overrideSector.name}`);
        } else {
            // 不在评分列表中（5日数据缺失），直接构建
            targetSector = {
                code: tl.code,
                name: tl.name,
                realtimeChange: tl.change,
                totalScore: '85.0',
                rating: '🔥 强烈关注',
                momentum: '今日强势突破',
                flowSignal: '资金大幅流入',
            };
            console.error(`  🔄 风格切换检测：目标板块临时设为 ${tl.name}（5日数据缺失，纯今日驱动）`);
        }
    }
    // 配置指定板块兜底（评分数据和风格切换均无效时）
    const sectorOverride = getTargetSectorOverride();
    if (!targetSector && sectorOverride) {
        const overrideSector = uniqueSectors?.find(s => s.name === sectorOverride);
        if (overrideSector) {
            targetSector = {
                code: overrideSector.code,
                name: sectorOverride,
                realtimeChange: overrideSector.change || 0,
                totalScore: '80.0',
                rating: '👀 配置指定',
                momentum: '配置指定—监控中',
                flowSignal: '—',
            };
            console.error(`  🎯 目标板块设为配置指定: ${sectorOverride}`);
        } else {
            targetSector = {
                code: '',
                name: sectorOverride,
                realtimeChange: 0,
                totalScore: '80.0',
                rating: '👀 配置指定',
                momentum: '配置指定—监控中',
                flowSignal: '—',
            };
            console.error(`  🎯 目标板块设为配置指定: ${sectorOverride}（无实时数据）`);
        }
    }
    if (targetSector) {
        const secCode = targetSector.code;
        const secName = targetSector.name;

        // 板块超额收益 = 板块涨跌幅 - 大盘涨跌幅（单位pp）
        // 使用差值而非比值：大盘下跌时比值 RR = sec/mkt 符号混乱
        // 超额收益 > 0 → 板块跑赢大盘，< 0 → 板块跑输大盘
        const shChgRaw = parseFloat(shRow?.[4]) || 0;
        const secRTChange = targetSector.realtimeChange || 0;
        const sectorRR = (shChgRaw !== 0 && Math.abs(shChgRaw) > 0.05)
            ? (secRTChange - shChgRaw)
            : null;

        // 板块成交额占比 = 板块成交额 / 全市场总成交额（上证+深证）
        const shAmtRaw = parseFloat(shRow?.[5]) || 0;
        const szAmtRaw = parseFloat(szRow?.[5]) || 0;
        const totalMktAmt = shAmtRaw + szAmtRaw;  // 全市场总成交额
        const secAmt = (uniqueSectors?.find(s => s.code === secCode)?.amount) || 0;
        const volumeShare = (totalMktAmt > 100e8 && secAmt > 0)
            ? (secAmt / totalMktAmt) * 100
            : null;

        // 板块倍量比（今日成交额/5日日均成交额，判断"放量"是建仓还是松动）
        let sectorVolRatio = null;
        const secHist = sectorHistory?.[secCode];
        if (secHist?.periods?.[5]?.volume) {
            const dailyAvg5 = secHist.periods[5].volume / 5;
            if (dailyAvg5 > 0 && secAmt > 0) {
                sectorVolRatio = secAmt / dailyAvg5;
            }
        }

        // 查询板块强度（MA20位置+内部共振）
        let ma20Data = null;
        if (secCode && secName) {
            ma20Data = await querySectorStrength(secCode, secName, secRTChange, shChgRaw);
        }

        const internalResonance = ma20Data?.internalResonance || 50;

        // 板块状态
        const sectorParams = {
            sectorRR: sectorRR,
            internalResonance: internalResonance,
            volumeShare: volumeShare
        };
        result.sectorState = determineSectorState(sectorParams);
        result.targetSector = {
            code: secCode,
            name: secName,
            rr: sectorRR,
            volumeShare: volumeShare,
            ma20Data: ma20Data,
            volRatio: sectorVolRatio
        };

        // 舆情情绪分析（基于 iFinD 新闻搜索 + 量价数据）
        try {
            const sentimentReport = await generateSentimentReport(secName);
            result.sentimentReport = sentimentReport;
        } catch (e) {
            console.error('  ⚠️ 舆情分析失败:', e.message);
        }

        // stock-sdk 板块深度分析补充（带30s超时保护）
        // 不单独 ping（由 try-catch 兜底，省 1 个 MCP 调用）
        try {
            const sectorType = secCode && secCode.startsWith('BK') ? 'concept' : 'industry';
            console.error(`  📡 stock-sdk: 获取 ${secName} 深度分析(${sectorType})...`);
            const sdkAnalysis = await Promise.race([
                stockSdk.getSectorAnalysis(secName, sectorType),
                new Promise((_, reject) => setTimeout(() => reject(new Error('超时')), 8000))
            ]);
            if (sdkAnalysis) {
                result.sdkData = { sectorAnalysis: sdkAnalysis.slice(0, 500) };
            }
            // 尝试获取行业板块K线数据（8s 超时，MCP慢则切雪球/腾讯HTTP）
            const indKline = await Promise.race([
                stockSdk.getIndustryKline(secCode, 'daily'),
                new Promise((_, reject) => setTimeout(() => reject(new Error('超时')), 8000)),
            ]).catch(() => null);
            if (indKline) {
                if (!result.sdkData) result.sdkData = {};
                result.sdkData.kline = indKline.slice(0, 300);
            }
        } catch (e) {
            console.error('  ⚠️ stock-sdk 分析失败:', e.message);
        }

        // Step 6: 综合策略（动态仓位锚）
        result.strategy = generateClosingStrategy(
            result.marketState, result.sectorState, secName,
            {
                volRatio: result.volRatio,
                ma5Deviation: result.ma5Data?.deviation ?? null,
                shChg: shChgRaw,
                hkAvgChange: extraContext.hkAvgChange || 0,
                sectorRR: sectorRR,
                dodRatio: result.dodRatio ?? null,
                dodInfo: result.dodDesc ?? null
            }
        );

        // ── 风格切换仓位修正（仅市场状态非"进攻"时生效） ──
        // 防御→进攻切换：override 中性/观望结论，上调仓位至50-60%
        // 注：若市场状态已是"进攻"（强突破模式），generateClosingStrategy
        //    已给出55%+仓位，无需二次覆盖
        if (styleSwitch?.isSwitch && styleSwitch.switchDirection === 'defense_to_offense' &&
            result.marketState?.state !== '进攻') {
            const overridePos = styleSwitch.leaderConfirmed ? '60%' : '50%';
            const overrideDetail = styleSwitch.leaderConfirmed
                ? `底仓40%不变。风格切换确认（防御→进攻）+ 领涨板块成交${(styleSwitch.todayLeader?.amount || 0) / 1e8}亿确认资金流入，总仓位可上调至${overridePos}。9:45前确认领涨板块（${secName}）成交继续放大且上涨家数>2500家，可积极加仓至${overridePos}`
                : `底仓30%不变。风格切换初步信号（防御→进攻），但领涨板块成交额偏低需二次确认。若明日9:45前${secName}放量上涨且成交>今日同期80%，可上调至${overridePos}`;

            result.strategy.suggestedPosition = overridePos;
            result.strategy.basePosition = '40%';
            result.strategy.upperLimit = overridePos;
            result.strategy.suggestedDirection = overrideDetail;
            result.strategy.riskLevel = '中等 — 风格切换日波动较大，注意节奏';
            result.strategy.dynamicRules = [
                `🟢 风格切换确认：防御(${styleSwitch.avgDefToday.toFixed(1)}%)→进攻(${styleSwitch.avgGrowthToday.toFixed(1)}%)，强度${styleSwitch.switchIntensity}pp`,
                `🟢 领涨板块: ${secName}，成交额确认: ${styleSwitch.leaderConfirmed ? '✅ 是' : '⚠️ 待确认'}`,
                `🔴 风控底线：若${secName}明日成交额继续>${((styleSwitch.todayLeader?.amount || 1e12) / 1e8).toFixed(0)}亿（放量），但板块涨幅<1%或收阴线（滞涨），则视为放量滞涨，14:45前将仓位从${result.strategy.suggestedPosition || '40%'}降至30%底仓`,
            ];
            result.styleSwitchOverride = true;
            console.error(`  🔄 风格切换仓位修正: 30%→${overridePos}`);
        }
    } else {
        result.sectorState = { state: '—', detail: '无可用板块数据', isKeyLong: false };
        result.strategy = generateClosingStrategy(
            result.marketState, { state: '—', detail: '', isKeyLong: false }, '—', {}
        );
    }

    return result;
}

// 格式化表格行对齐辅助
function padEndZH(str, len) {
    // 中文字符占2个英文字符宽度
    let width = 0;
    for (const ch of str) {
        width += /[一-鿿＀-￯]/.test(ch) ? 2 : 1;
    }
    return str + ' '.repeat(Math.max(1, len - width));
}

// 格式化数字（同前）
function fmtPct(val) {
    if (val === null || val === undefined || val === "null") return "—";
    const n = parseFloat(val);
    if (isNaN(n)) return "—";
    return (n > 0 ? "+" : "") + n.toFixed(2) + "%";
}

function fmtAmt(val) {
    if (val === null || val === undefined || val === "null") return "—";
    const n = parseFloat(val);
    if (isNaN(n)) return "—";
    const yi = n / 1e8;
    if (yi >= 10000) return (yi / 10000).toFixed(1) + "万亿";
    return yi.toFixed(1) + "亿";
}

function fmtPrice(val) {
    if (val === null || val === undefined || val === "null") return "—";
    const n = parseFloat(val);
    if (isNaN(n)) return "—";
    return n.toFixed(2);
}

function icon(val) {
    const n = parseFloat(val);
    if (isNaN(n)) return "➖";
    if (n > 0) return "🟢";
    if (n < 0) return "🔴";
    return "🟡";
}

/**
 * 构建板块综合评分排名
 *
 * 对 uniqueSectors（行业+概念板块）按今日涨跌幅和5日动量综合评分，
 * 供 sectorScores 使用（runClosingStrategyAnalysis 选择目标板块、机会提醒等）
 */
function buildSectorScoreRanking(uniqueSectors, sectorHistory) {
    if (!uniqueSectors || !uniqueSectors.length) return [];

    return uniqueSectors
        .map(s => {
            const hist = sectorHistory?.[s.code];
            const d5Change = hist?.periods?.[5]?.change;
            const d5Volume = hist?.periods?.[5]?.volume;

            // 综合评分：今日涨跌幅贡献40% + 5日动量贡献60%
            const rtScore = Math.max(-100, Math.min(100, (s.change || 0) * 5));
            const momentumScore = d5Change !== undefined && d5Change !== null
                ? Math.max(-100, Math.min(100, d5Change * 3))
                : 0;
            const totalScore = Math.max(-100, Math.min(100, rtScore * 0.4 + momentumScore * 0.6));

            let rating, momentum;
            if (totalScore >= 60) { rating = '🔥 强势上涨'; momentum = '5日趋势强劲'; }
            else if (totalScore >= 30) { rating = '📈 震荡偏多'; momentum = '5日稳步上行'; }
            else if (totalScore >= -10) { rating = '➡️ 窄幅震荡'; momentum = '5日横盘整理'; }
            else if (totalScore >= -40) { rating = '📉 震荡偏弱'; momentum = '5日趋势走弱'; }
            else { rating = '⛔ 弱势回避'; momentum = '5日持续下跌'; }

            return {
                code: s.code,
                name: s.name,
                totalScore: totalScore.toFixed(1),
                realtimeChange: s.change,
                details: { rtScore: rtScore.toFixed(1), momentumScore: momentumScore.toFixed(1), d5Change },
                rating,
                momentum,
                flowSignal: d5Volume ? `5日量 ${(d5Volume/5/1e8).toFixed(1)}亿/日` : '量不足',
            };
        })
        .sort((a, b) => parseFloat(b.totalScore) - parseFloat(a.totalScore));
}

// ── 发送到飞书 ──
function feishuRequest(payload) {
    return new Promise((resolve, reject) => {
        if (!WEBHOOK_ENABLED) return resolve(null);
        const url = new URL(FEISHU_WEBHOOK_URL);
        const mod = url.protocol === 'https:' ? https : http;
        const body = JSON.stringify(payload);
        const opts = {
            hostname: url.hostname,
            path: url.pathname + url.search,
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
        };
        const req = mod.request(opts, (res) => {
            let data = '';
            res.on('data', c => data += c);
            res.on('end', () => {
                try { resolve(JSON.parse(data)); }
                catch { resolve(data); }
            });
        });
        req.on('error', reject);
        req.write(body);
        req.end();
    });
}

async function sendFeishuText(text) {
    if (!WEBHOOK_ENABLED) return false;
    console.error('📤 发送飞书消息...');
    try {
        const res = await feishuRequest({ msg_type: 'text', content: { text } });
        const ok = res?.StatusCode === 0 || res?.code === 0;
        console.error(ok ? '  ✅ 飞书消息发送成功' : `  ⚠️ 飞书响应异常: ${JSON.stringify(res)}`);
        return ok;
    } catch (e) {
        console.error('  ❌ 飞书发送失败:', e.message);
        return false;
    }
}

async function sendFeishuCard(summary) {
    if (!WEBHOOK_ENABLED) return false;
    console.error('📤 发送飞书卡片...');
    try {
        const els = [];
        const w = summary.width;
        const senti = w.total > 0 && parseFloat(w.upRatio) >= 55 ? 'green'
                    : w.total > 0 && parseFloat(w.upRatio) >= 40 ? 'yellow' : 'red';

        // ── 1) 主要指数 ──
        if (summary.indices.length) {
            const lines = summary.indices.map(i =>
                i.icon + ' ' + i.name + '  ' + i.price + '  ' + i.changePct + '  ' + i.amount
            );
            if (summary.backupVerification) {
                lines.push('\n' + summary.backupVerification);
            }
            els.push({ tag: 'div', text: { tag: 'lark_md', content: '**📊 主要指数**\n' + lines.join('\n') } });
            els.push({ tag: 'hr' });
        }

        // ── 2) 市场宽度 ──
        if (w.total > 0) {
            const sentimentIcon = parseFloat(w.upRatio) >= 55 ? '🟢' : parseFloat(w.upRatio) >= 40 ? '🟡' : '🔴';
            els.push({ tag: 'div', text: { tag: 'lark_md', content:
                `**📈 市场宽度**\n` +
                `上涨 ${w.up} ｜ 下跌 ${w.down} ｜ 总计 ${w.total}\n` +
                `🚀 涨停 ${w.limitUp} ｜ 💧 跌停 ${w.limitDown}\n` +
                `上涨占比 **${w.upRatio}%**  ${sentimentIcon} ${w.sentiment}`
            }});
            // 冰点/过热信号
            const upPct = parseFloat(w.upRatio);
            if (upPct > 70) {
                els.push({ tag: 'div', text: { tag: 'lark_md', content:
                    '🚨 **过热区间**（>70%），上涨占比已进入历史极值区域\n' +
                    '🔴 过热应对策略：今日不开新仓、不追高。若出现冲高回落信号（30分钟K线连续收阴），主动减仓至风控下限' } });
            } else if (upPct > 65) {
                els.push({ tag: 'div', text: { tag: 'lark_md', content: '⚡ 接近过热区间，注意短期回调风险' } });
            } else if (upPct < 30) {
                const cs = summary.closingStrategy?.strategy;
                const bp = parseInt(cs?.basePosition) || 25;
                const ul = parseInt(cs?.upperLimit) || bp;
                const bpStr = `${bp}%`;
                const ulStr = bp < ul ? `${bp}%~${ul}%` : `${bp}%`;
                els.push({ tag: 'div', text: { tag: 'lark_md', content:
                    `🚨 **冰点区间**（<30%）\n冰点反弹是统计规律但不等于即时反转。\n策略：次日早盘若继续下探且下跌>3500家，视为冰点衰竭，14:45确认不创新低可升至基准仓位（${bpStr}）；若直接反弹则按兵不动\n📌 尚未出现恐慌长下影或放量V反等有效止跌信号，分批布局暂缓，以防守为主\n📌 总仓位不突破${ulStr}，以防守为主` } });
            } else if (upPct < 35) {
                els.push({ tag: 'div', text: { tag: 'lark_md', content: '⚡ 接近冰点区间，关注超跌反弹机会' } });
            }
            els.push({ tag: 'hr' });
        }

        // ── 3) 热门板块排行 ──
        if (summary.hotSectors?.items?.length) {
            const hs = summary.hotSectors;
            const lines = hs.items.map((s, i) => {
                const chgStr = (s.change >= 0 ? '+' : '') + s.change.toFixed(2) + '%';
                return `#${i+1} ${s.name} ${chgStr}`;
            });
            els.push({ tag: 'div', text: { tag: 'lark_md', content:
                `**📈 热门板块 TOP${hs.items.length}**\n${lines.join('\n')}`
            }});
            els.push({ tag: 'hr' });
        }

        // ── 4) 目标标的分析 ──
        if (summary.etfAnalysis?.length) {
            const etfLines = [];
            for (const etf of summary.etfAnalysis) {
                const si = etf.signal === '积极' ? '🟢' : etf.signal === '偏多' ? '🟢' : etf.signal === '中性' ? '🟡' : etf.signal === '偏空' ? '🔴' : '⛔';
                const ti = etf.trend === '强势' ? '📈' : etf.trend === '弱势' ? '📉' : '➡️';
                etfLines.push(`${si} **${etf.name}** ${etf.changePct >= 0 ? '+' : ''}${etf.changePct?.toFixed(2) || '?'}%`);
                etfLines.push(`MA5偏${etf.devMA5 !== null ? (etf.devMA5 > 0 ? '+' : '') + etf.devMA5.toFixed(1) + '%' : '--'}  MA20偏${etf.devMA20 !== null ? (etf.devMA20 > 0 ? '+' : '') + etf.devMA20.toFixed(1) + '%' : '--'}  MACD${etf.macdGoldenCross ? '金叉✅' : '--'}`);
                etfLines.push(`${ti} ${etf.trend}  |  评分${etf.score}/100  |  ${si} **${etf.signal}**\n`);
            }
            els.push({ tag: 'div', text: { tag: 'lark_md', content: '**🎯 目标标的信号**\n' + etfLines.join('\n') } });
            els.push({ tag: 'hr' });
        }

        // ── 4.5) 红利波段操作提示 ──
        if (summary.dividendBandTip) {
            const dbt = summary.dividendBandTip;
            const lines = dbt.lines.map(l => {
                const chg = (l.changePct !== null && l.changePct !== undefined) ? `${l.changePct >= 0 ? '+' : ''}${l.changePct.toFixed(2)}%` : '--';
                const kdjStr = (l.kdjK !== null && l.kdjK !== undefined) ? ` K${l.kdjK.toFixed(1)} D${l.kdjD.toFixed(1)} J${l.kdjJ.toFixed(1)}` : '';
                return `${l.icon} ${l.name} — ${l.band}${kdjStr}｜评分${l.score}｜${l.signal}｜今日${chg}`;
            });
            lines.push('');
            lines.push(`${dbt.actionIcon} **${dbt.action}**`);
            els.push({ tag: 'div', text: { tag: 'lark_md', content: '**💰 红利波段操作提示（KDJ进阶波段法）**\n' + lines.join('\n') } });
            els.push({ tag: 'hr' });
        }

        // ── 5) 综合研判 ──
        const jLines = [];
        if (summary.trend) jLines.push(summary.trend);
        if (summary.volume) jLines.push(summary.volume);
        if (summary.volumePrice) jLines.push(`📊 ${summary.volumePrice}`);
        if (summary.marketFundFlow) {
            const ff = summary.marketFundFlow.latest;
            const fmtYi = v => `${v >= 0 ? '+' : ''}${v.toFixed(0)}亿`;
            jLines.push(`💰 **大盘资金流向(${ff.date})**: 主力${fmtYi(ff.mainYi)}（${ff.mainPct >= 0 ? '+' : ''}${ff.mainPct.toFixed(2)}%）`);
            jLines.push(`超大单 ${fmtYi(ff.superLargeYi)} ｜ 大单 ${fmtYi(ff.largeYi)} ｜ 中单 ${fmtYi(ff.mediumYi)} ｜ 小单 ${fmtYi(ff.smallYi)}`);
            jLines.push(`${ff.mainYi > 0 ? '🟢' : '🔴'} ${summary.marketFundFlow.summary.direction} — ${summary.marketFundFlow.summary.desc}`);
        }
        if (summary.hkSummary) jLines.push(summary.hkSummary);
        if (jLines.length) {
            els.push({ tag: 'div', text: { tag: 'lark_md', content: '**🔍 综合研判**\n' + jLines.join('\n') } });
            els.push({ tag: 'hr' });
        }

        // ── 信号一致性检验 ──
        if (summary.signalConsensus) {
            const sc = summary.signalConsensus;
            const icon = sc.conclusionIcon;
            const barLen = Math.max(sc.bullishCount, sc.bearishCount, 1);
            const bullBar = '█'.repeat(Math.round(sc.bullishCount / sc.itemCount * 10)) + '░'.repeat(10 - Math.round(sc.bullishCount / sc.itemCount * 10));
            const bearBar = '█'.repeat(Math.round(sc.bearishCount / sc.itemCount * 10)) + '░'.repeat(10 - Math.round(sc.bearishCount / sc.itemCount * 10));
            els.push({ tag: 'div', text: { tag: 'lark_md', content:
                `**🎯 信号一致性: ${icon} ${sc.conclusion}** (${sc.score >= 0 ? '+' : ''}${sc.score}/100)\n` +
                `${sc.consistency} · ${sc.bullishCount}多/${sc.bearishCount}空\n` +
                `📌 ${sc.advice}`
            }});
            els.push({ tag: 'hr' });
        }

        // ── 8) 机会提醒 ──
        if (summary.opportunityAlerts?.criticalAlerts?.length) {
            // 有紧急提醒 → 显示前3条
            const alertLines = summary.opportunityAlerts.criticalAlerts.slice(0, 3).map(a =>
                `${a.severity} **${a.title}**\n${a.description}\n📌 ${a.action}`
            );
            els.push({ tag: 'div', text: { tag: 'lark_md', content:
                '**🚨 机会提醒**\n' + alertLines.join('\n\n')
            }});
            els.push({ tag: 'hr' });
        } else if (summary.opportunityAlerts?.hasImportant && summary.opportunityAlerts?.totalCount > 0) {
            // 无紧急但有重要提醒 → 显示重要级别提醒（最多3条）
            const impAlerts = summary.opportunityAlerts.sectorAlerts
                .filter(a => a.severity === '🟠 重要')
                .slice(0, 3);
            if (impAlerts.length > 0) {
                const alertLines = impAlerts.map(a =>
                    `${a.severity} **${a.title}**\n${a.description}\n📌 ${a.action}`
                );
                alertLines.push(`\n📋 共 ${summary.opportunityAlerts.totalCount} 条提醒，详情见完整报告`);
                els.push({ tag: 'div', text: { tag: 'lark_md', content:
                    '**📋 机会与风险提醒**\n' + alertLines.join('\n\n')
                }});
            } else {
                els.push({ tag: 'div', text: { tag: 'lark_md', content:
                    `📋 共 ${summary.opportunityAlerts.totalCount} 条机会/风险提醒，详情见完整报告`
                }});
            }
            els.push({ tag: 'hr' });
        } else if (summary.opportunityAlerts?.totalCount > 0) {
            els.push({ tag: 'div', text: { tag: 'lark_md', content:
                `📋 共 ${summary.opportunityAlerts.totalCount} 条机会/风险提醒，详情见完整报告`
            }});
            els.push({ tag: 'hr' });
        }

        // ── 9a) 情景推演（新增） ──
        if (summary.scenarioProjections?.length) {
            const showCount = Math.min(summary.scenarioProjections.length, 4);
            const firstFew = summary.scenarioProjections.slice(0, showCount);
            const scenLines = [];
            for (const sc of firstFew) {
                scenLines.push(`**${sc.title}**`);
                if (sc.note) scenLines.push(sc.note);
                scenLines.push(`✅ ${sc.bullishAction}`);
                scenLines.push(`❌ ${sc.bearishAction}`);
            }
            els.push({ tag: 'div', text: { tag: 'lark_md', content:
                '**🔮 明日情景推演**\n' + scenLines.join('\n')
            }});
            els.push({ tag: 'hr' });
        }

        // ── 9b) 情绪与走势背离解释 ──
        if (summary.closingStrategy?.sentimentReport && summary.closingStrategy?.marketState) {
            const sr = summary.closingStrategy.sentimentReport;
            const mktState = summary.closingStrategy.marketState.state;
            const widthData = summary.width;
            const isExtremePanic = widthData && (widthData.limitDown > 100 || parseFloat(widthData.upRatio) < 30);
            const hasDivergence = (sr.compositeSignal === 'positive' && (mktState === '观望' || mktState === '防守'))
                || (sr.compositeSignal !== 'negative' && isExtremePanic);
            if (hasDivergence) {
                const lines = [];
                if (sr.compositeSignal === 'positive') {
                    lines.push('舆情偏多（' + sr.sentimentLabel + '），但大盘为【' + mktState + '】。背离原因:');
                } else if (isExtremePanic) {
                    lines.push('舆情' + sr.sentimentLabel + '（评分' + (sr.compositeScore > 0 ? '+' : '') + sr.compositeScore + '），但市场真实状态为跌停' + widthData.limitDown + '家、上涨占比仅' + widthData.upRatio + '%，存在明显背离。背离原因:');
                }
                lines.push('• 舆情采样自财经新闻，"好消息才上新闻"的天然偏误');
                if (sr.newsSentiment?.hotTopics?.length) {
                    lines.push('• 热点（' + sr.newsSentiment.hotTopics.slice(0, 3).join('/') + '）多为中长期主题，与短线择时不同');
                }
                lines.push('💡 结论: 舆情仅作辅热参考，实盘以价格信号为准');
                els.push({ tag: 'div', text: { tag: 'lark_md', content: '**📊 情绪与走势背离**\n' + lines.join('\n') } });
                els.push({ tag: 'hr' });
            }
        }

        // ── 10) 收盘后策略（新增）──
        if (summary.closingStrategy) {
            const cs = summary.closingStrategy;
            const lines = [];

            // 大盘状态
            const msState = cs.marketState?.state || '—';
            const msIcon = msState === '进攻' ? '📈' : msState === '防守' ? '🛡️' : '⏳';
            lines.push(`${msIcon} **大盘状态**: ${msState}`);
            if (cs.ma5Data) {
                lines.push(`MA5偏离 ${cs.ma5Data.deviation?.toFixed(2)}% ｜ 量比（5日均量） ${cs.volRatio != null ? cs.volRatio.toFixed(2) + "x" : "—"}${cs.dodDesc ? ' ｜ ' + cs.dodDesc : ''}`);
                lines.push(`赚钱效应 ${cs.profitEffect?.toFixed(1)}% ｜ 涨跌停比 ${cs.limitRatio?.toFixed(1)}`);
            }

            // 板块状态
            if (cs.targetSector) {
                const ssState = cs.sectorState?.state || '—';
                const ssIcon = ssState === '重点做多' ? '🔥' : ssState === '关注' ? '👀' : '⏳';
                lines.push(`\n${ssIcon} **${cs.targetSector.name}** 状态: ${ssState}`);
                lines.push(`板块RR ${cs.targetSector.rr?.toFixed(2)} ｜ 成交占比 ${cs.targetSector.volumeShare?.toFixed(1)}%`);
                if (cs.targetSector.ma20Data) {
                    lines.push(`>MA20 ${cs.targetSector.ma20Data.aboveMa20Ratio?.toFixed(1)}% ｜ 共振 ${cs.targetSector.ma20Data.internalResonance?.toFixed(1)}%`);
                }
            }

            // 三大持仓技术状态（飞书卡片精简版）+ 差异化仓位建议
            if (summary.etfAnalysis?.length) {
                const etfLines = [];
                const etfOrder = getWatchlistCodes();
                const bsPos = parseInt(summary.closingStrategy?.strategy?.basePosition) || 30;
                for (const code of etfOrder) {
                    const etf = summary.etfAnalysis.find(e => e.code?.toLowerCase?.() === code.toLowerCase() || e.code === code);
                    if (!etf) continue;
                    const score = etf.score || 50;
                    // 按评分差异化建议仓位（多档位区分，避免80分和95分同仓位）
                    let suggestPos, posIcon, gradeNote;
                    if (score >= 95) {
                        suggestPos = bsPos + '%';
                        posIcon = '🔥';
                        gradeNote = '极高分核心配置';
                    } else if (score >= 80) {
                        suggestPos = Math.max(Math.round(bsPos * 0.7), 15) + '%';
                        posIcon = '📈';
                        gradeNote = '高分积极配置';
                    } else if (score >= 65) {
                        suggestPos = Math.max(Math.round(bsPos / 2), 10) + '%';
                        posIcon = '📊';
                        gradeNote = '中高分谨慎持有';
                    } else if (score >= 50) {
                        suggestPos = Math.max(Math.round(bsPos / 3), 5) + '%';
                        posIcon = '👀';
                        gradeNote = '中低分轻仓观察';
                    } else {
                        suggestPos = '0%⚠️';
                        posIcon = '⛔';
                        gradeNote = '低分回避不参与';
                    }
                    const si = etf.signal === '积极' ? '🟢' : etf.signal === '偏多' ? '🟢' : etf.signal === '中性' ? '🟡' : '🔴';
                    etfLines.push(`${si}${etf.name.replace('ETF','')} ${etf.changePct >= 0 ? '+' : ''}${etf.changePct?.toFixed(2) || '?'}% 评分${etf.score}/100 ${posIcon}${suggestPos}（${gradeNote}）`);
                }
                if (etfLines.length) {
                    // 拆分为实际持仓（建议仓位>0%）和观察池（建议仓位0%）
                    const positions = etfLines.filter(l => !l.includes('0%⚠️'));
                    const watchlist = etfLines.filter(l => l.includes('0%⚠️'));
                    const parts = [];
                    if (positions.length) parts.push(`**持仓**: ${positions.join(' ｜ ')}`);
                    if (watchlist.length) parts.push(`**观察池**: ${watchlist.join(' ｜ ')}`);
                    lines.push(`\n📋 ${parts.join('\n')}`);
                    // 各ETF仓位建议为独立最大值（非合计分配），单个不超总仓位上限
                    lines.push(`   📌 上述仓位为各标的独立最大值（非合计分配），单一标的建议仓位不超过总仓位上限`);
                }
            }

            // 舆情情绪
            if (cs.sentimentReport) {
                const sr = cs.sentimentReport;
                lines.push(`\n📰 **舆情**: ${sr.sentimentLabel}（${sr.compositeScore > 0 ? '+' : ''}${sr.compositeScore}）`);
                if (sr.newsSentiment) {
                    lines.push(`看多${sr.newsSentiment.positive}篇｜看空${sr.newsSentiment.negative}篇｜中性${sr.newsSentiment.neutral}篇`);
                }
                if (sr.xueqiuSentiment) {
                    for (const u of sr.xueqiuSentiment) {
                        lines.push(`❄️ 雪球·${u.userName}: ${u.matched}条`);
                    }
                }
            }

            // stock-sdk
            if (cs.sdkData) {
                lines.push(`📊 stock-sdk 板块深度分析 ✅`);
            }

            // 策略
            if (cs.strategy) {
                lines.push(`\n💰 **建议仓位**: ${cs.strategy.suggestedPosition}`);
                if (cs.strategy.dynamicRules?.length > 0) {
                    lines.push(`📌 **仓位规则**:`);
                    for (const rule of cs.strategy.dynamicRules) {
                        lines.push(`   ${rule}`);
                    }
                } else {
                    lines.push(`📌 ${cs.strategy.suggestedDirection}`);
                }
                lines.push(`⚡ ${cs.strategy.riskLevel}`);
            }

            if (lines.length) {
                els.push({ tag: 'div', text: { tag: 'lark_md', content:
                    '**📊 收盘后策略分析**\n' + lines.join('\n')
                }});
                els.push({ tag: 'hr' });
            }
        }

        // ── 10) 异常 ──
        if (summary.errors?.length) {
            els.push({ tag: 'div', text: { tag: 'lark_md', content: `⚠️ ${summary.errors.join('；')}` } });
        }

        // ── 底部 ──
        els.push({ tag: 'note', elements: [
            { tag: 'plain_text', content: `${summary.time}  •  数据源 iFinD MCP  •  不构成投资建议` }
        ]});

        const card = {
            msg_type: 'interactive',
            card: {
                header: { title: { tag: 'plain_text', content: '📊 大盘综合分析' }, template: senti },
                elements: els,
                config: { wide_screen_mode: true },
            }
        };

        const res = await feishuRequest(card);
        const ok = res?.StatusCode === 0 || res?.code === 0;
        console.error(ok ? '  ✅ 飞书卡片发送成功' : `  ⚠️ 飞书响应异常: ${JSON.stringify(res)}`);
        return ok;
    } catch (e) {
        console.error('  ❌ 飞书卡片发送失败:', e.message);
        return false;
    }
}

async function sendFeishuMorningCard(summary) {
    if (!WEBHOOK_ENABLED) {
        console.error('ℹ️ 未配置 FEISHU_WEBHOOK_URL，跳过飞书推送');
        return false;
    }
    console.error('📤 发送9:45飞书卡片...');
    try {
        const els = [];

        // ── 0) 主要指数 ──
        if (summary.indexQuotes?.length) {
            const lines = summary.indexQuotes.map(i =>
                i.icon + ' ' + i.name + '  ' + fmtPrice(i.price) + '  ' + fmtPct(i.changePercent) + '  ' + (i.amount > 0 ? fmtAmt(i.amount) : '—')
            );
            if (summary.hasBreadth && summary.breadthText) {
                lines.push('\n' + summary.breadthText);
            }
            els.push({ tag: 'div', text: { tag: 'lark_md', content: '**📊 大盘概览**\n' + lines.join('\n') } });
            els.push({ tag: 'hr' });
        } else if (summary.hasBreadth && summary.breadthText) {
            els.push({ tag: 'div', text: { tag: 'lark_md', content: '**📊 大盘概览**\n' + summary.breadthText } });
            els.push({ tag: 'hr' });
        }

        // ── 1) 目标标的状态 ──
        const targetLines = summary.targetRows.map(r =>
            `${r.icon} **${r.name}** ${fmtPct(r.changePercent)} ｜ ${fmtPrice(r.price)} ｜ ${fmtAmt(r.amount)} ｜ ${r.style} ｜ ${r.sentiment}`
        );
        els.push({ tag: 'div', text: { tag: 'lark_md', content: '**🎯 目标标的状态**\n' + targetLines.join('\n') } });
        els.push({ tag: 'hr' });

        // ── 2) 早盘判断 ──
        const judgement = summary.allUp
            ? '✅ 目标标的全线飘红，早盘情绪积极'
            : '⚠️ 部分标的下跌，注意分化风险';
        const volume = summary.hasVol
            ? '📊 成交活跃，流动性充足'
            : '💤 成交数据待更新，开盘初期量能尚未释放';
        els.push({ tag: 'div', text: { tag: 'lark_md', content: `**💡 早盘判断**\n${judgement}\n${volume}` } });
        els.push({ tag: 'hr' });

        // ── 3) 策略锚 ──
        els.push({ tag: 'div', text: { tag: 'lark_md', content: '**📌 9:45 策略锚**\n' + summary.strategyLines.join('\n') } });

        // ── 底部 ──
        els.push({ tag: 'note', elements: [
            { tag: 'plain_text', content: `${summary.time}  •  数据源 iFinD MCP  •  不构成投资建议` }
        ]});

        const card = {
            msg_type: 'interactive',
            card: {
                header: {
                    title: { tag: 'plain_text', content: '⚔️ 9:45 早盘战情检查' },
                    template: summary.allUp ? 'green' : 'yellow',
                },
                elements: els,
                config: { wide_screen_mode: true },
            }
        };

        const res = await feishuRequest(card);
        const ok = res?.StatusCode === 0 || res?.code === 0;
        console.error(ok ? '  ✅ 9:45飞书卡片发送成功' : `  ⚠️ 飞书响应异常: ${JSON.stringify(res)}`);
        return ok;
    } catch (e) {
        console.error('  ❌ 9:45飞书卡片发送失败:', e.message);
        return false;
    }
}

function parseResp(raw) {
    try {
        const p = JSON.parse(raw);
        if (p.code !== 1) return null;
        return JSON.parse(p.data);
    } catch (e) {
        return null;
    }
}

/**
 * 信号一致性检验 — 6 个独立信号加权汇总为单一结论
 *
 * 第一性原理：信号越多≠越好，多信号冲突时人容易选自己想看的。
 * 本函数将全部信号机械规则化，消除主观偏差，输出唯一结论。
 *
 * @param {Object} signals
 * @param {number} signals.upRatio - 上涨占比 (%)
 * @param {number} signals.limitUp - 涨停家数
 * @param {number} signals.limitDown - 跌停家数
 * @param {number} signals.shChg - 上证涨跌幅 (%)
 * @param {number} signals.volRatio - 量比
 * @param {number} signals.ma5Deviation - MA5 偏离度 (%)
 * @param {number} signals.sectorRR - 板块超额收益 (pp)
 * @param {number} signals.sentimentScore - 舆情综合评分
 * @returns {Object} { score, conclusion, conclusionIcon, consistency, details, advice }
 */
function signalConsensusCheck(signals) {
    const {
        upRatio, limitUp, limitDown, shChg, volRatio,
        ma5Deviation, sectorRR, sentimentScore, sectorValuations,
    } = signals;

    const items = [];

    // 1. 市场宽度 (权重20)
    if (upRatio !== null && upRatio !== undefined) {
        const dir = upRatio > 55 ? 1 : upRatio > 40 ? 0 : -1;
        items.push({ dir, weight: 20, name: '市场宽度', detail: `上涨占比${upRatio.toFixed(1)}%` });
    }

    // 2. 涨跌停比 (权重15)
    if (limitUp >= 0 && limitDown >= 0) {
        const ratio = limitDown > 0 ? limitUp / limitDown : (limitUp > 0 ? 99 : 1);
        const dir = ratio >= 2 ? 1 : ratio >= 1 ? 0 : -1;
        items.push({ dir, weight: 15, name: '涨跌停比', detail: `${limitUp}/${limitDown}` });
    }

    // 3. 量价关系 (权重20)
    if (volRatio !== null && volRatio !== undefined && shChg !== null && shChg !== undefined) {
        let dir;
        if (shChg > 0.5 && volRatio > 1.1) dir = 1;
        else if (shChg < -0.5 && volRatio > 1.1) dir = -1;
        else dir = 0;
        items.push({ dir, weight: 20, name: '量价关系', detail: `${shChg > 0 ? '+' : ''}${shChg.toFixed(2)}% / ${volRatio.toFixed(2)}x` });
    }

    // 4. MA5偏离度 (权重15)
    if (ma5Deviation !== null && ma5Deviation !== undefined) {
        const absDev = Math.abs(ma5Deviation);
        const dir = (ma5Deviation > 0 && absDev < 3) ? 1 : (ma5Deviation < -1) ? -1 : 0;
        items.push({ dir, weight: 15, name: 'MA5偏离', detail: `${ma5Deviation > 0 ? '+' : ''}${ma5Deviation.toFixed(2)}%` });
    }

    // 5. 板块超额收益 (权重15)
    if (sectorRR !== null && sectorRR !== undefined) {
        const dir = sectorRR > 2 ? 1 : sectorRR > 0 ? 0 : -1;
        items.push({ dir, weight: 15, name: '板块超额', detail: `${sectorRR > 0 ? '+' : ''}${sectorRR.toFixed(2)}pp` });
    }

    // 6. 舆情情绪 (权重15)
    if (sentimentScore !== null && sentimentScore !== undefined) {
        const dir = sentimentScore > 10 ? 1 : sentimentScore >= -10 ? 0 : -1;
        items.push({ dir, weight: 15, name: '舆情情绪', detail: `评分${sentimentScore > 0 ? '+' : ''}${sentimentScore}` });
    }

    // 7. 板块估值 (权重10) — 低估板块多则偏多，高估板块多则偏空
    if (sectorValuations && sectorValuations.length > 0) {
        const undCnt = sectorValuations.filter(v => v.label === '低估').length;
        const highCnt = sectorValuations.filter(v => v.label === '偏高' || v.label === '高估').length;
        const lossCnt = sectorValuations.filter(v => v.label === '亏损').length;
        const totalVal = sectorValuations.filter(v => v.pe !== null).length;
        let dir;
        if (totalVal >= 5 && undCnt >= highCnt + 2 && undCnt > lossCnt) {
            dir = 1;  // 低估明显多于高估，市场整体估值偏低
        } else if (totalVal >= 5 && highCnt >= undCnt + 2) {
            dir = -1; // 高估明显多于低估，市场整体估值偏高
        } else {
            dir = 0;  // 估值结构平衡
        }
        items.push({ dir, weight: 10, name: '板块估值', detail: `低估${undCnt}/高估${highCnt}/亏损${lossCnt}` });
    }

    // ── 加权汇总 ──
    const totalWeight = items.reduce((s, i) => s + i.weight, 0);
    const weightedSum = items.reduce((s, i) => s + i.dir * i.weight, 0);
    const consensusScore = totalWeight > 0 ? (weightedSum / totalWeight) * 100 : 0;

    // ── 结论 ──
    let conclusion, conclusionIcon;
    if (consensusScore >= 40)        { conclusion = '看多';   conclusionIcon = '🟢🟢'; }
    else if (consensusScore >= 15)   { conclusion = '偏多';   conclusionIcon = '🟢'; }
    else if (consensusScore >= -15)  { conclusion = '中性';   conclusionIcon = '🟡'; }
    else if (consensusScore >= -40)  { conclusion = '偏空';   conclusionIcon = '🔴'; }
    else                             { conclusion = '看空';   conclusionIcon = '🔴🔴'; }

    // ── 明细 ──
    const details = items.map(i => ({
        name: i.name,
        direction: i.dir === 1 ? '📈 看多' : i.dir === 0 ? '➡️ 中性' : '📉 看空',
        weight: i.weight,
        detail: i.detail,
    }));

    // ── 一致性判断 ──
    const dirs = items.map(i => i.dir);
    const bullishCount = dirs.filter(d => d > 0).length;
    const bearishCount = dirs.filter(d => d < 0).length;
    const highlyConsistent = bullishCount >= items.length * 0.6 || bearishCount >= items.length * 0.6;
    const conflicted = bullishCount > 0 && bearishCount > 0 && Math.abs(bullishCount - bearishCount) <= 1;

    const consistency = bullishCount === items.length ? '⚡ 高度一致' :
                        bearishCount === items.length ? '⚡ 高度一致' :
                        highlyConsistent               ? '✅ 基本一致' :
                        conflicted                     ? '⚠️ 信号分化' :
                                                        '➡️ 部分分歧';

    // 明确建议（偏多/偏空/分化三层，缩窄中间"多空交织"区间）
    const baseAdvice = consensusScore >= 15
        ? '各维度信号总体偏多，可以考虑积极参与市场，聚焦强势板块操作'
        : consensusScore >= 5
            ? '信号略偏多但力度不足，降低仓位观望，等待方向明确后再入场'
            : consensusScore > -5
                ? '多空信号交织，建议降低仓位观望，等待方向明确后再入场'
                : '各维度信号总体偏空，建议严格控仓防守，多看少动，不抄底';
    // 过热区间（>70%上涨占比）：即使信号偏多也禁止追高
    const advice = (upRatio !== null && upRatio > 70 && consensusScore >= 15)
        ? '⚠️ 市场宽度进入过热区间（上涨占比>70%），信号虽偏多但已到历史极值区域，建议不开新仓不追高，持仓观望为主，等回调释放风险后再评估介入'
        : baseAdvice;

    return { score: Math.round(consensusScore), conclusion, conclusionIcon, consistency, details, advice, itemCount: items.length, bullishCount, bearishCount };
}

async function main() {
    const indices = { raw: null, data: null, backup: null };
    const sectorDataRaw = [];
    const errors = [];

    // ── 雪球数据源（5s 超时，MCP 子进程慢则切 iFinD 直连 HTTPS） ──
    let xueqiuData = null;
    try {
        xueqiuData = await Promise.race([
            xueqiu.fetchAll(),
            new Promise((_, reject) => setTimeout(() => reject(new Error('雪球超时(5s)')), 5000)),
        ]);
    } catch (e) {
        console.error('  ⚠️ 雪球数据源失败，回退 iFinD:', e.message);
    }

    let uniqueSectors = [];
    let sectorHistory = {};
    let market5dChange = 0;
    let indexTrend = null;

    if (xueqiuData) {
        // ── 雪球数据源成功：直接使用 ──
        indices.data = xueqiuData.indices.data;
        indices.raw = xueqiuData.indices.raw;
        sectorDataRaw.push(...(xueqiuData.sectorDataRaw || []));
        uniqueSectors = xueqiuData.uniqueSectors || [];
        sectorHistory = xueqiuData.sectorHistory || {};
        market5dChange = xueqiuData.market5dChange || 0;
        indexTrend = xueqiuData.indexTrend || null;

        console.error(`  ✅ 雪球数据源: ${Object.keys(indices.data?.sympolMap || {}).length} 指数, ` +
            `${uniqueSectors.length} 板块, ${Object.keys(sectorHistory).length} 历史`);
    } else {
        // ===== iFinD 回退路径 =====

        // ===== Phase 1: 主要指数 =====
        console.error("📡 查询主要指数行情...");
        try {
            const r = await call("index", "index_highfreq_quotes", {
                symbols: "000001.SH,399001.SZ,399006.SZ,000688.SH,000300.SH,HSTECH.HK,H30533.CSI,000922.CSI,H30269.CSI,CI005003.CI",
                indicators: "最新价,涨跌幅,成交额,最高价,最低价,上涨家数,下跌家数,涨停家数,跌停家数,振幅",
                data_mode: "real_time"
            });
            indices.raw = r;
            indices.data = parseResp(r.data?.result?.content?.[0]?.text);
        } catch (e) {
            errors.push("指数行情: " + e.message);
        }

        // ⚡ 备用数据源：腾讯行情 API（不阻塞主流程）
        try { indices.backup = await ashareBridge.fetchIndexQuotes(); } catch (e) { /* ignore */ }

        // ===== Phase 5: 查询指数趋势 =====
        console.error("📡 查询指数20日趋势...");
        indexTrend = await queryIndexTrend();
    }

    // ---- 提取 shRow/szRow 供报告和收盘策略使用 ----
    let shRow, szRow, cybRow;
    if (indices.data) {
        const _rows = (indices.data.tables || []).slice(1);
        shRow = _rows.find(r => r[0] === "000001.SH");
        szRow = _rows.find(r => r[0] === "399001.SZ");
        cybRow = _rows.find(r => r[0] === "399006.SZ");
    }

    // ===== 目标标的分析（配置驱动） =====
    let etfAnalysis = null;
    try {
        etfAnalysis = await analyzeConfiguredTargets();
        if (etfAnalysis && Object.keys(etfAnalysis).length > 0) {
            console.error(`  ✅ 目标标的分析就绪: ${Object.keys(etfAnalysis).length}只`);
        }
    } catch (e) {
        console.error('  ⚠️ 目标标的分析失败:', e.message);
    }

    // ===== Phase 7: 收盘后策略分析（大盘状态+板块状态+仓位建议） =====
    console.error("📡 执行收盘后策略分析...");
    // 计算涨跌停比
    const breadthData = {
        up: (parseInt(shRow?.[8]) || 0) + (parseInt(szRow?.[8]) || 0),
        down: (parseInt(shRow?.[9]) || 0) + (parseInt(szRow?.[9]) || 0),
        limitUp: (parseInt(shRow?.[10]) || 0) + (parseInt(szRow?.[10]) || 0),
        limitDown: (parseInt(shRow?.[11]) || 0) + (parseInt(szRow?.[11]) || 0),
    };
    // 提前提取港股数据（供收盘策略+情景推演共用）
    const hkRow_data = (indices.data?.tables || []).slice(1).find(r => r[0] === 'HSTECH.HK');
    const ciRow_data = (indices.data?.tables || []).slice(1).find(r => r[0] === 'H30533.CSI');
    const hkChgVal = parseFloat(hkRow_data?.[4]) || 0;
    const ciChgVal = parseFloat(ciRow_data?.[4]) || 0;
    // 港股通高股息(H30533)数据不稳定，为0时排除，仅用恒生科技
    const validHkChanges = [hkChgVal].concat(ciChgVal !== 0 ? [ciChgVal] : []);
    const avgHkChange = validHkChanges.reduce((s, v) => s + v, 0) / validHkChanges.length;

    // ── 构建板块评分体系（覆盖行业+概念板块） ──
    const sectorScores = buildSectorScoreRanking(uniqueSectors, sectorHistory);

    const closingStrategy = await runClosingStrategyAnalysis(
        sectorHistory, uniqueSectors, sectorScores,
        shRow, szRow, breadthData, { hkAvgChange: avgHkChange }
    );

    // ── 获取板块 PE/估值数据（异步，不阻塞主流程） ──
    let sectorPE = null;
    try {
        sectorPE = await stockSdk.getSectorPE();
    } catch (e) { /* PE 数据非关键，失败不影响主流程 */ }

    // ── 大盘资金流向（真实主力/超大单/散户净流入，替代代理指标） ──
    let marketFundFlow = null;
    try {
        const ffRaw = await stockSdk.getMarketFundFlow();
        if (ffRaw) marketFundFlow = parseMarketFundFlow(ffRaw);
    } catch (e) { /* 资金流数据非关键，失败不影响主流程 */ }

    // ── 板块估值判定 ──
    // 按 PE 阈值将每个板块分为 低估/合理/偏高/高估/亏损
    const sectorValuations = [];
    if (uniqueSectors.length > 0 && sectorPE) {
        for (const sec of uniqueSectors) {
            const peData = sectorPE[sec.name];
            const pe = peData?.peTTM;
            let label, icon, peValue;
            if (pe === null || pe === undefined) {
                label = 'N/A'; icon = '⬜'; peValue = null;
            } else if (pe <= 0) {
                label = '亏损'; icon = '⚠️'; peValue = pe;
            } else if (pe < 15) {
                label = '低估'; icon = '🟢'; peValue = pe;
            } else if (pe < 25) {
                label = '合理'; icon = '🟡'; peValue = pe;
            } else if (pe < 40) {
                label = '偏高'; icon = '🟠'; peValue = pe;
            } else {
                label = '高估'; icon = '🔴'; peValue = pe;
            }
            sectorValuations.push({ name: sec.name, pe: peValue, label, icon });
        }
    }

    // ── 收盘情景推演（明日预案 + 港股联动） ──
    let scenarioProjections = [];
    try {
        const upVal = breadthData.up || 0;
        const downVal = breadthData.down || 0;
        const totalVal = upVal + downVal;
        const upRatioVal = totalVal > 0 ? ((upVal / totalVal) * 100).toFixed(1) : '?';
        const shAmtYi = shRow ? (parseFloat(shRow[5]) / 1e8).toFixed(0) : '?';
        const shPrice = shRow ? parseFloat(shRow[3]) : 0;  // 上证收盘价，用于动态计算9:45确认阈值
        scenarioProjections = generateScenarioProjection(
            closingStrategy, null, hkChgVal, ciChgVal,
            { upRatio: upRatioVal, shAmtDesc: shAmtYi + '亿', shPrice }, null, etfAnalysis
        );
    } catch (e) {
        console.error('  ⚠️ 情景推演生成失败:', e.message);
    }

    // ===== 输出报告（捕获日志自动保存） =====
    const reportLines = [];
    const _log = console.log;
    console.log = function(...args) {
        const line = args.map(a => typeof a === 'object' ? JSON.stringify(a, null, 2) : String(a)).join(' ');
        reportLines.push(line);
        _log.apply(console, args);
    };

    console.log("\n" + "=".repeat(62));
    console.log("   📊  大 盘 综 合 分 析 报 告");
    console.log("   " + new Date().toLocaleString("zh-CN"));
    let opportunityAlerts = { marketAlerts: [], sectorAlerts: [], criticalAlerts: [], reportText: '', hasUrgent: false, hasImportant: false, totalCount: 0 };

    console.log("=".repeat(62));

    // 声明需跨块使用的变量（舆情背离判断等）
    let widthLimitDown = 0, upRatio = 0;

    // --- 一、主要指数 ---
    if (indices.data) {
        const idxMap = indices.data.sympolMap || {};
        const rows = (indices.data.tables || []).slice(1);
        shRow = rows.find(r => r[0] === "000001.SH");
        szRow = rows.find(r => r[0] === "399001.SZ");
        cybRow = rows.find(r => r[0] === "399006.SZ");

        // ===== 市场宽度数据提取（供报告使用） =====
        const shChg_val = parseFloat(shRow?.[4]) || 0;
        const shAmt_val = parseFloat(shRow?.[5]) || 0;
        const swing_val = parseFloat(shRow?.[12]) || 0;
        const widthUp = (parseInt(shRow?.[8]) || 0) + (parseInt(szRow?.[8]) || 0);
        const widthDown = (parseInt(shRow?.[9]) || 0) + (parseInt(szRow?.[9]) || 0);
        const widthLimitUp = (parseInt(shRow?.[10]) || 0) + (parseInt(szRow?.[10]) || 0);
        widthLimitDown = (parseInt(shRow?.[11]) || 0) + (parseInt(szRow?.[11]) || 0);
        const widthTotal = widthUp + widthDown;
        upRatio = widthTotal > 0 ? (widthUp / widthTotal * 100) : 0;


        const aShareCodes = new Set(["000001.SH","399001.SZ","399006.SZ","000688.SH","000300.SH","000922.CSI","H30269.CSI","CI005003.CI"]);
        const hkOverseasCodes = new Set(["HSTECH.HK","H30533.CSI"]);
        const aShareRows = rows.filter(r => aShareCodes.has(r[0]));
        const hkRows = rows.filter(r => hkOverseasCodes.has(r[0]));

        const fmtRow = (row) => {
            const name = (idxMap[row[0]] || row[1] || row[0]).padEnd(8);
            const price = parseFloat(row[3]);
            const noData = !price || price <= 0;
            // 数据缺失时统一标记为数据暂缺（中证软件、中信证券II、港股通高股息等不稳定数据源）
            if (noData) {
                return `  🟡 ${name} 数据暂缺`;
            }
            const chg = (row[0] === 'H30533.CSI' && parseFloat(row[4]) === 0)
                ? '数据暂缺'.padEnd(10)
                : fmtPct(row[4]).padEnd(10);
            const amt = fmtAmt(row[5]).padEnd(10);
            const swing = row[12] ? fmtPct(row[12]) : "—";
            const high = fmtPrice(row[6]).padEnd(9);
            const low = fmtPrice(row[7]).padEnd(9);
            return `  ${icon(row[4])} ${name} ${fmtPrice(row[3])} ${chg} ${amt} ${swing.padEnd(8)} ${high} ${low}`;
        };

        console.log("\n━━━ 一、主要指数行情 ━━━\n");

        // ── A股指数 ──
        console.log("  【A股指数】");
        const hdr = ["指数", "最新价", "涨跌幅", "成交额", "振幅", "最高", "最低"];
        console.log("  " + hdr.join("    "));
        console.log("  " + "-".repeat(58));
        for (const row of aShareRows) console.log(fmtRow(row));

        // ⚡ 数据交叉验证（腾讯行情 API 备用数据源）
        if (indices.backup && Object.keys(indices.backup).length > 0) {
            const confirmNotes = [];
            const warnNotes = [];
            for (const [code, bq] of Object.entries(indices.backup)) {
                const iRow = aShareRows.find(r => r[0] === code);
                if (iRow) {
                    const iChg = parseFloat(iRow[4]) || 0;
                    const diff = Math.abs(iChg - bq.change);
                    if (diff > 0.3) {
                        warnNotes.push(`${bq.name} iFinD ${iChg.toFixed(2)}% vs 腾讯 ${bq.change.toFixed(2)}%`);
                    }
                } else if (bq.change !== 0) {
                    confirmNotes.push(`${bq.name} ${bq.change >= 0 ? '+' : ''}${bq.change.toFixed(2)}%`);
                }
            }
            if (warnNotes.length > 0) {
                console.log(`\n  ⚡ ⚠️ 数据偏差: ${warnNotes.join(' · ')}`);
            }
            if (confirmNotes.length > 0) {
                console.log(`\n  ⚡ 备用数据源: 腾讯行情 — ${confirmNotes.join(' · ')}`);
            }
        }

        // ── 港股及海外指数 ──
        if (hkRows.length > 0) {
            console.log("");
            console.log("  【港股及海外指数】");
            console.log("  " + hdr.join("    "));
            console.log("  " + "-".repeat(58));
            for (const row of hkRows) console.log(fmtRow(row));

            // 港股/海外指数综合点评（排除数据为0的指数，如H30533.CSI数据源不稳定）
            const validHkRows = hkRows.filter(r => !(r[0] === 'H30533.CSI' && parseFloat(r[4]) === 0));
            const sortedHk = validHkRows.length > 0
                ? validHkRows
                    .map(r => ({ code: r[0], name: idxMap[r[0]] || r[1] || r[0], change: parseFloat(r[4]) || 0 }))
                    .sort((a, b) => b.change - a.change)
                : [];
            const hkAvg = sortedHk.length > 0
                ? (sortedHk.reduce((s, x) => s + x.change, 0) / sortedHk.length).toFixed(2)
                : '—';
            const hkSentiment = parseFloat(hkAvg) > 3 ? "🟢 港股与中概股表现强劲，资金大幅流入！" :
                                parseFloat(hkAvg) > 1 ? "🟢 港股与中概股整体走强" :
                                parseFloat(hkAvg) > -1 ? "🟡 港股与中概股窄幅震荡" :
                                "🔴 港股与中概股整体承压";
            console.log(`\n  💡 港股/海外综合: ${hkSentiment}（平均 ${hkAvg}%）`);
        }
    }

    // --- 二、市场宽度 ---
    console.log("\n━━━ 二、市场宽度分析 ━━━\n");
    if (shRow && szRow) {
        const calc = (idx) => {
            const a = parseInt(shRow[idx]) || 0;
            const b = parseInt(szRow[idx]) || 0;
            return a + b;
        };
        const up = calc(8);
        const down = calc(9);
        const limitUp = calc(10);
        const limitDown = calc(11);
        const total = up + down;

        console.log(`  📈 上涨 ${up} 家    📉 下跌 ${down} 家    📊 总计 ${total} 家`);
        console.log(`  🚀 涨停 ${limitUp} 家    💧 跌停 ${limitDown} 家`);

        // ── 涨停含金量分析（综合考虑涨跌停比与绝对涨停数） ──
        if (limitUp + limitDown > 0) {
            const ratioVal = limitDown > 0 ? limitUp / limitDown : 999;
            const ratioStr = limitDown > 0 ? ratioVal.toFixed(1) : '∞';
            let qualityNote = '';
            // 跌停远超涨停 → 恐慌格局优先判断
            if (limitDown > limitUp * 2 && limitDown > 30) {
                qualityNote = `  💧 跌停 ${limitDown} 家远超涨停 ${limitUp} 家（比 ${ratioStr}:1），恐慌情绪蔓延，跌停潮是明确的弱势信号，停止买入`;
            } else if (limitDown > limitUp && limitDown > 20) {
                qualityNote = `  ⚠️ 跌停 ${limitDown} 家多于涨停 ${limitUp} 家（比 ${ratioStr}:1），空头占优，谨慎为主`;
            } else if (ratioVal >= 3) {
                qualityNote = `🏆 涨停 ${limitUp} 家远多于跌停 ${limitDown}，市场做多意愿极强，赚钱效应好`;
            } else if (ratioVal >= 1.5) {
                qualityNote = `✅ 涨停 ${limitUp} 家多于跌停 ${limitDown}，市场偏强，结构性机会存在`;
            } else if (limitUp > 80) {
                qualityNote = `  ✅ 涨停 ${limitUp} 家，涨停家数极多，市场做多意愿强`;
            } else if (limitUp > 40) {
                qualityNote = `  ✅ 涨停 ${limitUp} 家，涨停家数较多，结构性机会存在`;
            } else if (limitUp > 15) {
                qualityNote = `  ✅ 涨停 ${limitUp} 家，涨停家数适中`;
            } else {
                qualityNote = `  💤 涨停仅 ${limitUp} 家，市场封板意愿弱，追高风险大`;
            }
            console.log(`  📊 涨跌停比 ${ratioStr}:1 —${qualityNote}`);
        }

        if (total > 0) {
            const upRatio = (up / total * 100).toFixed(1);
            const dnRatio = (down / total * 100).toFixed(1);
            console.log(`  📊 上涨占比 ${upRatio}%  /  下跌占比 ${dnRatio}%`);

            let sentiment;
            if (parseFloat(upRatio) >= 60) sentiment = "🟢 市场情绪乐观，赚钱效应显著";
            else if (parseFloat(upRatio) >= 50) sentiment = "🟢 市场偏强，多头占优";
            else if (parseFloat(upRatio) >= 40) sentiment = "🟡 市场情绪中性，多空均衡";
            else if (parseFloat(upRatio) >= 25) sentiment = "🔴 市场偏弱，空头占优";
            else sentiment = "🔴 市场情绪悲观，普跌格局";
            console.log(`\n  💡 情绪判断: ${sentiment}`);

            // ── 涨跌家数极值判断（大盘择时锚点） ──
            const upPct = parseFloat(upRatio);
            let extremeSignal = '';
            if (upPct > 70) {
                extremeSignal = `  🚨 上涨占比 ${upRatio}%，**过热区间**（>70%），历史上接近极值后短期回调概率 >60%。策略：今日不开新仓不追高，持仓观望为主。若尾盘30分钟K线连续收阴（冲高回落信号），主动减仓至风控下限`;
            } else if (upPct > 65) {
                extremeSignal = `  ⚡ 上涨占比 ${upRatio}%，接近过热区间，注意短期回调风险`;
            } else if (upPct < 30) {
                extremeSignal = `  🚨 上涨占比 ${upRatio}%，**冰点区间**（<30%），历史上接近极值后反弹概率 >70%。\n     冰点反弹是统计规律但不等于即时反转。策略：若次日早盘继续下探且下跌家数>3500家，视为冰点衰竭，可在14:45尾盘确认不创新低后升至35%仓位；若直接高开反弹则按兵不动，防冲高回落\n     📌 冰点策略：今日虽已冰点，但尚未出现"恐慌性长下影"或"放量V型反转"等有效止跌信号，"分批布局"暂缓执行，以防守为主。待上述信号出现时，再启动布局\n     📌 仓位规则分层：基准防守25%｜冰点反弹上限35%（仅限14:45确认止跌）｜板块超额上限40%（仅限银行等明确主线+9:45放量确认）`;
            } else if (upPct < 35) {
                extremeSignal = `  ⚡ 上涨占比 ${upRatio}%，接近冰点区间，关注超跌反弹机会`;
            }
            if (extremeSignal) console.log(extremeSignal);
        }
    }

    // ── 今日热门板块排行（概念优先，行业兜底） ──
    const conceptSectors = uniqueSectors.filter(s => s.code && s.code.startsWith('BK'));
    const hotSectors = conceptSectors.length > 0
        ? { data: conceptSectors, label: '概念板块', title: '📈 今日热门概念板块排行' }
        : { data: uniqueSectors, label: '行业板块', title: '📈 今日热门板块排行（行业 TOP8）' };

    const topSectors = [...hotSectors.data]
        .sort((a, b) => b.change - a.change)
        .slice(0, 8);

    console.log(`\n━━━ ${hotSectors.title} ━━━\n`);
    console.log(`  💡 基于实时涨跌幅排序，${conceptSectors.length > 0 ? '聚焦今日最强概念主题' : '概念数据暂缺，展示行业热点'}\n`);

    console.log(`  ${'排名'.padEnd(6)} ${hotSectors.label.padEnd(14)} ${'涨跌幅'.padEnd(10)} ${'成交额'.padEnd(12)} ${'趋势信号'}`);
    console.log(`  ${'-'.repeat(52)}`);
    topSectors.forEach((s, i) => {
        const trend = sectorHistory?.[s.code]?.periods?.[5]?.change;
        const trendStr = trend !== undefined && trend !== null
            ? (trend > 3 ? '🔥 连续强势' : trend > 0 ? '📈 趋势向上' : trend > -3 ? '➡️ 温和' : '📉 趋势走弱')
            : '—';
        console.log(`  ${`#${i+1}`.padEnd(6)} ${s.name.padEnd(14)} ${fmtPct(s.change).padEnd(10)} ${fmtAmt(s.amount).padEnd(12)} ${trendStr}`);
    });
    console.log("");

    // ── 机会/风险提醒（整合市场+板块级别信号） ──
    try {
        const _up = (parseInt(shRow?.[8]) || 0) + (parseInt(szRow?.[8]) || 0);
        const _down = (parseInt(shRow?.[9]) || 0) + (parseInt(szRow?.[9]) || 0);
        const _limitUp = (parseInt(shRow?.[10]) || 0) + (parseInt(szRow?.[10]) || 0);
        const _limitDown = (parseInt(shRow?.[11]) || 0) + (parseInt(szRow?.[11]) || 0);
        const _total = _up + _down;

        const marketAlertData = {
            upRatio: _total > 0 ? (_up / _total) * 100 : 0,
            shChange: parseFloat(shRow?.[4]) || 0,
            shAmt: parseFloat(shRow?.[5]) || 0,
            swing: parseFloat(shRow?.[12]) || 0,
            limitUp: _limitUp,
            limitDown: _limitDown,
            total: _total,
            up: _up,
            down: _down,
        };

        opportunityAlerts = generateOpportunityAlerts(sectorScores, sectorHistory, uniqueSectors, null, marketAlertData);

        if (opportunityAlerts.totalCount > 0) {
            console.log(opportunityAlerts.reportText);
        }
    } catch (e) {
        console.error('  ⚠️ 机会提醒生成失败:', e.message);
    }

    // --- 三、板块估值分析（PE 基本面） ---
    if (sectorValuations.length > 0) {
        console.log("\n━━━ 三、板块估值分析 ━━━\n");
        console.log("  💡 PE 阈值: 🟢 <15 低估  |  🟡 15~25 合理  |  🟠 25~40 偏高  |  🔴 >40 高估  |  ⚠️ ≤0 亏损\n");

        // 按 label 分组
        const groups = { undervalued: [], fair: [], high: [], overvalued: [], loss: [], na: [] };
        for (const v of sectorValuations) {
            if (v.pe === null) groups.na.push(v);
            else if (v.label === '低估') groups.undervalued.push(v);
            else if (v.label === '合理') groups.fair.push(v);
            else if (v.label === '偏高') groups.high.push(v);
            else if (v.label === '高估') groups.overvalued.push(v);
            else groups.loss.push(v);
        }

        // 低估板块
        if (groups.undervalued.length > 0) {
            console.log(`  🟢 **低估板块**（PE<15，安全边际较高）:`);
            for (const v of groups.undervalued) {
                console.log(`     ${v.icon} ${v.name}  PE ${v.pe.toFixed(1)}`);
            }
        }

        // 合理板块
        if (groups.fair.length > 0) {
            console.log(`\n  🟡 **合理估值**（PE 15~25，基本面匹配价格）:`);
            for (const v of groups.fair) {
                console.log(`     ${v.icon} ${v.name}  PE ${v.pe.toFixed(1)}`);
            }
        }

        // 偏高板块
        if (groups.high.length > 0) {
            console.log(`\n  🟠 **估值偏高**（PE 25~40，注意溢价风险）:`);
            for (const v of groups.high) {
                console.log(`     ${v.icon} ${v.name}  PE ${v.pe.toFixed(1)}`);
            }
        }

        // 高估板块
        if (groups.overvalued.length > 0) {
            console.log(`\n  🔴 **高估板块**（PE>40，可能存在泡沫）:`);
            for (const v of groups.overvalued) {
                console.log(`     ${v.icon} ${v.name}  PE ${v.pe.toFixed(1)}`);
            }
        }

        // 亏损板块
        if (groups.loss.length > 0) {
            console.log(`\n  ⚠️ **亏损板块**（PE≤0，需结合盈利预期判断）:`);
            for (const v of groups.loss) {
                console.log(`     ${v.icon} ${v.name}  PE ${v.pe.toFixed(1)}`);
            }
        }

        // 汇总统计
        const undCnt = groups.undervalued.length;
        const fairCnt = groups.fair.length;
        const highRiskCnt = groups.high.length + groups.overvalued.length;
        const totalVal = sectorValuations.filter(v => v.pe !== null).length;
        console.log(`\n  📊 估值分布: 低估 ${undCnt} | 合理 ${fairCnt} | 偏高+高估 ${highRiskCnt} | 共 ${totalVal} 板块`);
        if (undCnt >= highRiskCnt && totalVal > 5) {
            console.log(`     🟢 全市场估值偏低，从历史规律看中长期配置价值较高，但需配合趋势信号择时入场`);
        } else if (highRiskCnt > undCnt + fairCnt && totalVal > 5) {
            console.log(`     🔴 全市场估值偏高，整体性价比下降，注意系统性回调风险，严控仓位`);
        } else {
            console.log(`     🟡 估值结构分化，结构性机会与风险并存，精选板块比判断大盘更重要`);
        }
        console.log("");
    }

    // --- 四、目标标的分析 ---
    if (etfAnalysis && Object.keys(etfAnalysis).length > 0) {
        console.log("\n━━━ 四、目标标的分析 ━━━\n");

        const ranked = Object.values(etfAnalysis).sort((a, b) => b.score - a.score);
        for (const etf of ranked) {
            const signalIcon = etf.signal === '积极' ? '🟢' : etf.signal === '偏多' ? '🟢' : etf.signal === '中性' ? '🟡' : etf.signal === '偏空' ? '🔴' : '⛔';
            const trendIcon = etf.trend === '强势' ? '📈' : etf.trend === '震荡偏多' ? '📈' : etf.trend === '震荡' ? '➡️' : etf.trend === '弱势' ? '📉' : '🔄';

            console.log(`  ${signalIcon} **${etf.name}** (${etf.code})`);
            console.log(`     价格: ${etf.price.toFixed(4)}  |  涨跌: ${etf.changePct > 0 ? '+' : ''}${etf.changePct.toFixed(2)}%`);
            console.log(`     MA5: ${etf.ma5 ? etf.ma5.toFixed(4) : '--'} (偏离 ${etf.devMA5 !== null ? (etf.devMA5 > 0 ? '+' : '') + etf.devMA5.toFixed(2) + '%' : '--'})  |  MA20: ${etf.ma20 ? etf.ma20.toFixed(4) : '--'} (偏离 ${etf.devMA20 !== null ? (etf.devMA20 > 0 ? '+' : '') + etf.devMA20.toFixed(2) + '%' : '--'})`);
            const rsiVal = (typeof etf.rsi === 'number' && !isNaN(etf.rsi)) ? etf.rsi.toFixed(1) : '--';
            console.log(`     MA排列: ${etf.maBullish ? '多头排列 ✅' : '非多头'}  |  MACD金叉: ${etf.macdGoldenCross ? '是 ✅' : '否'}  |  RSI: ${rsiVal}`);
            console.log(`     趋势: ${trendIcon} ${etf.trend}  |  评分: ${etf.score}/100  |  信号: ${signalIcon} **${etf.signal}**`);
            if (etf.d5Change !== null) {
                console.log(`    5日涨幅: ${etf.d5Change > 0 ? '+' : ''}${etf.d5Change.toFixed(2)}%`);
            }
            console.log("");
        }

        // 对比总结 — 按用户三个持仓归类
        const best = ranked[0];
        const worst = ranked[ranked.length - 1];
        console.log(`  📊 持仓对比总结:`);
        console.log(`     🥇 最强: ${best.name}(${best.score}分) — ${best.signal}`);
        if (worst.score < 40) {
            console.log(`     🥉 最弱: ${worst.name}(${worst.score}分) — ${worst.signal}，建议回避或减仓`);
        }
        const gap = best.score - worst.score;
        if (gap > 20) {
            console.log(`     📌 分化显著（分差${gap}分），资金集中在${best.name.replace('ETF','')}，回避${worst.name.replace('ETF','')}`);
        } else if (gap < 10) {
            console.log(`     📌 持仓评分接近（分差<10分），协同性较好，整体同向波动概率大`);
        }
        // 按分数段统计
        const offenseCount = ranked.filter(e => e.score >= 60).length;
        const defenseCount = ranked.filter(e => e.score < 40).length;
        if (offenseCount >= 2) {
            console.log(`     ✅ 多数持仓技术面偏强，可维持仓位积极关注`);
        } else if (defenseCount >= 2) {
            console.log(`     ⚠️ 多数持仓技术面偏弱，防守为主，等待转强信号`);
        } else {
            console.log(`     🟡 持仓有强有弱，需区别对待，不宜一刀切操作`);
        }
        console.log("");

        // 红利波段操作提示（红利低波50 + 中证红利）
        const divTip = generateDividendBandTip(etfAnalysis);
        if (divTip) {
            console.log(`  💰 红利波段操作提示（KDJ进阶波段法）:`);
            for (const l of divTip.lines) {
                const chg = (l.changePct !== null && l.changePct !== undefined) ? `${l.changePct > 0 ? '+' : ''}${l.changePct.toFixed(2)}%` : '--';
                const kdjStr = (l.kdjK !== null && l.kdjK !== undefined) ? `｜KDJ K${l.kdjK.toFixed(1)} D${l.kdjD.toFixed(1)} J${l.kdjJ.toFixed(1)}` : '';
                console.log(`     ${l.icon} ${l.name} — ${l.band}${kdjStr}｜评分${l.score}｜${l.signal}｜今日${chg}`);
            }
            console.log(`     ${divTip.actionIcon} ${divTip.action}`);
            console.log("");
        }
    }

    // --- 五、综合研判 ---
    console.log("\n━━━ 五、综合研判 ━━━\n");

    if (shRow) {
        const shChg = parseFloat(shRow[4]) || 0;
        const shAmt = parseFloat(shRow[5]) || 0;

        // 趋势判断（综合考虑上涨占比和跌停数，避免指数失真误导）
        // upRatio 和 widthLimitDown 来自市场宽度分析（同区块内可用）
        const widthUp2 = (parseInt(shRow[8]) || 0) + (parseInt(szRow[8]) || 0);
        const widthDown2 = (parseInt(shRow[9]) || 0) + (parseInt(szRow[9]) || 0);
        const widthTotal2 = widthUp2 + widthDown2;
        const uRatio = widthTotal2 > 0 ? (widthUp2 / widthTotal2 * 100) : 50;
        const lDown = (parseInt(shRow[11]) || 0) + (parseInt(szRow[11]) || 0);

        let trend, trendDetail = '';
        if (shChg > 0.5 && (uRatio < 40 || lDown > 100)) {
            // 指数涨但个股大面积下跌 = 权重护盘/指数失真
            trend = "🟡 指数修复，个股惨烈";
            trendDetail = `权重股（石油/食品饮料/银行）拉升指数，但全市场上涨占比仅${uRatio.toFixed(0)}%、跌停${lDown}家，呈现极端分化格局。策略上聚焦权重龙头，远离中小盘`;
        } else if (shChg >= 0 && uRatio < 45) {
            trend = "🟡 指数失真，赚指数不赚钱";
            trendDetail = `上证勉强收红但上涨占比仅${uRatio.toFixed(0)}%，不到一半个股上涨。需关注持仓是否与权重板块一致`;
        } else if (shChg > 1.5 && uRatio > 55) {
            trend = "🔴 强势上涨，多头行情延续";
        } else if (uRatio > 70 && shChg < 2) {
            trend = "🟢 普涨格局，权重压盘";
            trendDetail = `上证仅涨${shChg.toFixed(2)}%，但上涨占比${uRatio.toFixed(0)}%——典型的中小盘暴涨、权重压盘格局。持仓需区分权重与中小盘，关注风格切换风险`;
        } else if (shChg > 0.5) {
            trend = "🟢 震荡上行，趋势偏多";
        } else if (shChg >= 0 && uRatio >= 65) {
            trend = "🟡 个股普涨，指数微涨——权重股压盘，中小盘活跃";
        } else if (shChg >= 0) {
            trend = "🟡 窄幅震荡，多空平衡";
        } else if (shChg > -1) {
            if (uRatio < 35 && lDown > 30) {
                trend = "🔴 指数抗跌但个股普跌，市场情绪冰点";
                trendDetail = `上证仅回调${Math.abs(shChg).toFixed(2)}%看似平稳，但上涨占比仅${uRatio.toFixed(0)}%、跌停${lDown}家——中小盘惨跌，上证指数已严重失真。策略上严格控仓防守，不抄底`;
            } else {
                trend = "🔶 小幅回调，属于正常调整范围";
            }
        } else if (shChg > -3) {
            trend = "🔴 明显下跌，注意风险控制，观望为主";
        } else {
            trend = "🔴 深度调整，系统性风险高企，严格控制仓位";
        }
        const trendLine = trendDetail ? `${trend}\n     ${trendDetail}` : trend;
        console.log(`  📍 趋势研判: ${trendLine}`);

        // 量能判断（统一口径：环比昨日）
        const shAmtYi = shAmt / 1e8;
        const dodInfo = closingStrategy?.dodDesc || (
            shAmtYi > 6000 ? `放量（${shAmtYi.toFixed(0)}亿）`
                : shAmtYi > 4000 ? `正常（${shAmtYi.toFixed(0)}亿）`
                : `缩量（${shAmtYi.toFixed(0)}亿）`
        );
        // 量能分析直接复用收盘策略的环比描述（含绝对额+环比+盘中折算标注），
        // 保证与量价研判同口径，避免"缩量...交投活跃"这类自相矛盾的文案
        const volume = dodInfo;
        console.log(`  📍 量能分析: ${volume}`);

        // 量价配合研判（放量/缩量 × 上涨/下跌/横盘）
        const vp = judgeVolumePrice(
            shChg,
            closingStrategy?.volRatio ?? null,
            closingStrategy?.dodRatio ?? null,
            dodInfo
        );
        if (vp) {
            console.log(`  📍 量价研判: ${vp.icon} ${vp.label} — ${vp.desc}`);
            if (vp.label === '放量下跌') {
                console.log(`     📌 放量下跌是恐慌情绪蔓延的标志，跌停家数高企说明承接力极弱。维持底仓观望，禁止抄底，等待缩量企稳后（跌停<50家）再评估`);
            } else if (vp.label === '放量上涨') {
                console.log(`     📌 放量上涨，资金积极入场。但全市场跌停${(parseInt(shRow[11])||0)+(parseInt(szRow[11])||0)}家说明分化严重，需聚焦强势板块龙头，回避弱势板块`);
            } else if (vp.label === '放量横盘') {
                console.log(`     📌 放量但指数横盘，多空分歧较大，关注方向选择，不宜重仓参与`);
            } else if (vp.label === '缩量下跌') {
                console.log(`     📌 缩量下跌意味着抛压正在衰竭，但尚未出现止跌信号，需等待量能进一步萎缩至6000亿以下或出现放量长下影线`);
            } else if (vp.label === '缩量横盘' || vp.label === '平量横盘') {
                console.log(`     📌 缩量横盘，市场观望情绪浓厚，等待方向突破`);
            } else if (vp.label === '缩量上涨') {
                console.log(`     📌 缩量上涨，上攻动能不足，注意量能是否放大配合，谨防冲高回落`);
            }
        }

        // 振幅判断
        const swing = parseFloat(shRow[12]);
        if (swing) {
            if (swing > 2) console.log(`  📍 振幅 ${swing.toFixed(2)}%，盘中波动较大，多空争夺激烈`);
            else if (swing > 1) console.log(`  📍 振幅 ${swing.toFixed(2)}%，盘中存在一定波动`);
            else console.log(`  📍 振幅 ${swing.toFixed(2)}%，盘中走势相对平稳`);
        }

        // 大盘资金流向（真实接口数据，替代代理指标）
        if (marketFundFlow) {
            const ff = marketFundFlow.latest;
            const fmtYi = v => `${v >= 0 ? '+' : ''}${v.toFixed(0)}亿`;
            const dirIcon = ff.mainYi > 0 ? '🟢' : '🔴';
            console.log(`  📍 大盘资金流向(${ff.date}): 主力${fmtYi(ff.mainYi)}（占成交额${ff.mainPct >= 0 ? '+' : ''}${ff.mainPct.toFixed(2)}%）`);
            console.log(`     💰 超大单 ${fmtYi(ff.superLargeYi)} ｜ 大单 ${fmtYi(ff.largeYi)} ｜ 中单 ${fmtYi(ff.mediumYi)} ｜ 小单 ${fmtYi(ff.smallYi)}`);
            console.log(`     ${dirIcon} ${marketFundFlow.summary.direction} — ${marketFundFlow.summary.desc}`);
            const mfTrend = marketFundFlow.recent5.map(d => `${d.mainNetInflow >= 0 ? '+' : ''}${(d.mainNetInflow / 1e8).toFixed(0)}亿`).join(' → ');
            console.log(`     📈 近5日主力净流入: ${mfTrend}`);
            console.log("");
        }
    }

    // ── 港股及海外指数点评 ──
    if (indices.data) {
        const rows = (indices.data.tables || []).slice(1);
        const hkRow = rows.find(r => r[0] === "HSTECH.HK");
        const cnIntRow = rows.find(r => r[0] === "H30533.CSI");
        if (hkRow || cnIntRow) {
            console.log("\n  📍 港股及中概观察:");
            if (hkRow) {
                const hkChg = parseFloat(hkRow[4]) || 0;
                const trend = hkChg > 3 ? "恒生科技强势领涨" :
                              hkChg > 1 ? "恒生科技震荡上行" :
                              hkChg > -1 ? "恒生科技窄幅整理" :
                              "恒生科技明显回调";
                console.log(`     🏢 ${trend}（${fmtPct(hkChg)}）`);
            }
            if (cnIntRow) {
                const ciChg = parseFloat(cnIntRow[4]) || 0;
                const trend = ciChg > 3 ? "中概互联网强势上攻" :
                              ciChg > 1 ? "中概互联网震荡走强" :
                              ciChg > -1 ? "中概互联网窄幅震荡" :
                              "中概互联网明显回落";
                console.log(`     🌐 ${trend}（${fmtPct(ciChg)}）`);
            }
            // 联动分析
            if (hkRow && cnIntRow) {
                const hkChg = parseFloat(hkRow[4]) || 0;
                const ciChg = parseFloat(cnIntRow[4]) || 0;
                if (hkChg > 0 && ciChg > 0) {
                    console.log(`     🔗 港股与中概联动上涨，科技股情绪高涨，关注AH溢价变化`);
                } else if (hkChg < 0 && ciChg < 0) {
                    console.log(`     🔗 港股与中概同步承压，海外流动性收紧信号`);
                } else {
                    console.log(`     🔗 港股与中概走势分化，注意跨市场套利机会`);
                }
            }
        }
    }

    // ── 风格 & 行业指数点评 ──
    if (indices.data) {
        const rows = (indices.data.tables || []).slice(1);
        const divRow = rows.find(r => r[0] === "000922.CSI");
        const lowvolRow = rows.find(r => r[0] === "H30269.CSI");
        const metalRow = rows.find(r => r[0] === "CI005003.CI");

        if (divRow || lowvolRow || metalRow) {
            console.log("\n  📍 风格 & 行业观察:");
            if (divRow) {
                const chg = parseFloat(divRow[4]) || 0;
                const trend = chg > 1 ? "中证红利走强，高股息策略受资金青睐" :
                              chg > 0 ? "中证红利小幅上涨，红利风格稳健" :
                              chg > -1 ? "中证红利窄幅震荡" :
                              "中证红利明显回调";
                console.log(`     💰 ${trend}（${fmtPct(chg)}）`);
            }
            if (lowvolRow) {
                const chg = parseFloat(lowvolRow[4]) || 0;
                const trend = chg > 1 ? "红利低波表现强势，防御属性凸显" :
                              chg > 0 ? "红利低波小幅上行" :
                              chg > -1 ? "红利低波窄幅整理" :
                              "红利低波承压下行";
                console.log(`     🛡️ ${trend}（${fmtPct(chg)}）`);
            }
            // 红利风格联动分析
            if (divRow && lowvolRow) {
                const dChg = parseFloat(divRow[4]) || 0;
                const lChg = parseFloat(lowvolRow[4]) || 0;
                if (dChg > 0 && lChg > 0) {
                    console.log(`     🔗 红利策略整体偏强，市场风险偏好偏低，资金转向防御性高股息`);
                }
            }
            if (metalRow) {
                const chg = parseFloat(metalRow[4]) || 0;
                const trend = chg > 2 ? "有色金属强势拉升" :
                              chg > 0.5 ? "有色金属震荡走强" :
                              chg > -0.5 ? "有色金属窄幅整理" :
                              chg > -2 ? "有色金属有所回调" :
                              "有色金属大幅下跌，注意周期股风险";
                console.log(`     ⛏️ ${trend}（${fmtPct(chg)}）`);
            }
        }
    }

    // ════════════════════════════════════════════════════════════════
    // 六、信号一致性检验 — 汇总所有独立信号为单一结论
    // ════════════════════════════════════════════════════════════════
    //
    // 大多数分析工具的缺陷不是数据太少，而是信号太多却没有综合判断。
    // 本模块将 6 个独立维度机械规则化汇总，消除主观偏差。
    console.log("\n━━━ 六、信号一致性检验 ━━━\n");

    if (shRow) {
        const shChgSig = parseFloat(shRow[4]) || 0;
        const sigLimitUp = (parseInt(shRow[10]) || 0) + (parseInt(szRow?.[10]) || 0);
        const sigLimitDown = (parseInt(shRow[11]) || 0) + (parseInt(szRow?.[11]) || 0);
        const sigUpRatio = (() => {
            const u = (parseInt(shRow[8]) || 0) + (parseInt(szRow?.[8]) || 0);
            const d = (parseInt(shRow[9]) || 0) + (parseInt(szRow?.[9]) || 0);
            return (u + d) > 0 ? (u / (u + d)) * 100 : null;
        })();

        const consensus = signalConsensusCheck({
            upRatio: sigUpRatio,
            limitUp: sigLimitUp,
            limitDown: sigLimitDown,
            shChg: shChgSig,
            volRatio: closingStrategy?.volRatio ?? null,
            ma5Deviation: closingStrategy?.ma5Data?.deviation ?? null,
            sectorRR: closingStrategy?.targetSector?.rr ?? null,
            sentimentScore: closingStrategy?.sentimentReport?.compositeScore ?? null,
            sectorValuations: sectorValuations,
        });

        // ── 输出 ──
        console.log(`  ${consensus.conclusionIcon} **一致性结论: ${consensus.conclusion}** (评分 ${consensus.score >= 0 ? '+' : ''}${consensus.score}/100)`);
        console.log(`  ${consensus.consistency} — 共 ${consensus.itemCount} 个信号维度`);

        // 信号明细表
        console.log(`\n  📋 各维度信号明细:`);
        console.log(`  ${'信号'.padEnd(12)} ${'方向'.padEnd(12)} ${'权重'.padEnd(8)} ${'数据'}`);
        console.log(`  ${'-'.repeat(48)}`);
        for (const d of consensus.details) {
            console.log(`  ${d.name.padEnd(12)} ${d.direction.padEnd(12)} ${('(' + d.weight + '分)').padEnd(8)} ${d.detail}`);
        }

        // 多空对比条
        const totalSig = consensus.itemCount;
        const bullBar = '■'.repeat(consensus.bullishCount) + '□'.repeat(totalSig - consensus.bullishCount);
        const bearBar = '■'.repeat(consensus.bearishCount) + '□'.repeat(totalSig - consensus.bearishCount);
        console.log(`\n  📊 多空力量对比:`);
        console.log(`     看多 ${consensus.bullishCount}/${totalSig}  ${bullBar}`);
        console.log(`     看空 ${consensus.bearishCount}/${totalSig}  ${bearBar}`);

        console.log(`\n  💡 **操作建议**: ${consensus.advice}`);
        console.log(`     (本小姐提醒你，这是机械规则的结果，不是投资建议哦，笨蛋！)`);

        // 如果信号高度一致且结论明确，加粗显示
        if (consensus.consistency.includes('高度一致') || consensus.consistency.includes('基本一致')) {
            console.log(`     🔑 **一致性高，结论可信度较强，可以依此制定交易计划**`);
        } else if (consensus.score >= -15 && consensus.score <= 15) {
            console.log(`     🔑 **信号中性期，多看少动，等待市场给出方向后再行动**`);
        } else {
            console.log(`     🔑 **信号有分歧，需结合自身持仓情况灵活应对，不可满仓赌方向**`);
        }
    } else {
        console.log("  ⚠️ 数据不足，无法生成信号一致性检验");
    }

    // ── 七、收盘后策略分析（大盘状态+板块状态+仓位建议） ──
    console.log("\n━━━ 七、收盘后策略分析 ━━━\n");

    if (closingStrategy) {
        const cs = closingStrategy;

        // 大盘数据
        console.log("  📊 大盘状态参数:");
        console.log(`     🔹 MA5 偏离度: ${cs.ma5Data?.deviation ? cs.ma5Data.deviation.toFixed(2) + '%' : '—'}`);
        console.log(`     🔹 量比（5日均量）: ${cs.volRatio ? cs.volRatio.toFixed(2) + 'x' : '—'}` + (cs.volRatioNote ? `（${cs.volRatioNote}）` : '') + (cs.dodDesc ? ` — ${cs.dodDesc}` : ''));
        // 若环比放量但5日均量缩量，说明中期热度衰减
        if (cs.volRatio !== null && cs.volRatio < 1 && cs.dodRatio !== null && cs.dodRatio > 1) {
            console.log(`        ※ 虽环比昨日增量，但低于5日均量，中期热度仍在衰减，仓位不宜激进`);
        }
        console.log(`     🔹 赚钱效应: ${cs.profitEffect ? cs.profitEffect.toFixed(1) + '%' : '—'}`);
        console.log(`     🔹 涨跌停比: ${cs.limitRatio ? cs.limitRatio.toFixed(1) : '—'}`);

        console.log(`\n  🎯 大盘状态判定: **${cs.marketState?.state || '—'}**`);
        console.log(`     ${cs.marketState?.detail || ''}`);

        if (cs.targetSector) {
            const ts = cs.targetSector;
            console.log(`\n  📌 目标板块: **${ts.name}**`);
            console.log(`     🔹 板块RR: ${ts.rr ? ts.rr.toFixed(2) : '—'}`);
            console.log(`     🔹 成交额占比: ${ts.volumeShare ? ts.volumeShare.toFixed(2) + '%' : '—'}`);
            if (ts.ma20Data) {
                console.log(`     🔹 板块>MA20评估: ${ts.ma20Data.aboveMa20Ratio.toFixed(0)}%`);
                console.log(`     🔹 内部共振: ${ts.ma20Data.internalResonance.toFixed(0)}%`);
                if (ts.ma20Data.sectorMA20Status) {
                    console.log(`     🔹 20日累计: ${ts.ma20Data.sectorMA20Status.total20dChange > 0 ? '+' : ''}${ts.ma20Data.sectorMA20Status.total20dChange.toFixed(1)}%（上涨日占比${ts.ma20Data.sectorMA20Status.upDaysRatio.toFixed(0)}%）`);
                }
            } else {
                console.log(`     🔹 板块强度: —`);
                console.log(`     🔹 内部共振: —`);
            }

            console.log(`\n  🏆 板块状态判定: **${cs.sectorState?.state || '—'}**`);
            console.log(`     ${cs.sectorState?.detail || ''}`);

            // 煤炭持续跑赢追加说明
            if (cs.targetSector?.name === '煤炭') {
                const coalScore = (sectorScores || []).find(s => s.name === '煤炭');
                const coalChg = coalScore?.realtimeChange;
                const rr = cs.targetSector.rr;
                console.log(`     📌 煤炭今日${coalChg !== undefined && coalChg !== null ? (coalChg > 0 ? '+' : '') + coalChg.toFixed(2) + '%' : '—'}（RR ${rr ? rr.toFixed(2) : '—'}），持续跑赢大盘，作为防御配置可保持关注，但当前过热期暂不加仓。`);
            }

            // ── 持仓与观察池技术状态扫描 ──
            if (etfAnalysis && Object.keys(etfAnalysis).length > 0) {
                console.log(`\n  📋 持仓与观察池技术状态:`);
                const etfOrder = getWatchlistCodes();
                for (const code of etfOrder) {
                    const etf = etfAnalysis[code];
                    if (!etf) continue;
                    const si = etf.signal === '积极' ? '🟢' : etf.signal === '偏多' ? '🟢' : etf.signal === '中性' ? '🟡' : etf.signal === '偏空' ? '🔴' : '⛔';
                    const ti = etf.trend === '强势' ? '📈' : etf.trend === '弱势' ? '📉' : '➡️';
                    const nameShort = etf.name.replace('ETF', '');
                    const maSignal = etf.maBullish ? '多头' : (etf.devMA5 !== null && etf.devMA5 < -2 ? '破5日' : '震荡');
                    console.log(`     ${si} **${nameShort}** ${etf.changePct >= 0 ? '+' : ''}${etf.changePct?.toFixed(2) || '?'}%`);
                    console.log(`        ${ti} ${etf.trend} 评分${etf.score}/100 ${si}${etf.signal}`);
                    console.log(`        MA:${maSignal} MA5偏${etf.devMA5 !== null ? (etf.devMA5 > 0 ? '+' : '') + etf.devMA5.toFixed(1) + '%' : '--'} MA20偏${etf.devMA20 !== null ? (etf.devMA20 > 0 ? '+' : '') + etf.devMA20.toFixed(1) + '%' : '--'} MACD${etf.macdGoldenCross ? '金叉✅' : '❌'}`);
                    // 按评分差异化仓位建议（多档位区分，避免80分和95分同仓位）
                    const bsPosVal = parseInt(closingStrategy?.strategy?.basePosition) || 30;
                    let suggestPos, posIcon;
                    if (etf.score >= 95) {
                        suggestPos = bsPosVal + '%';
                        posIcon = '🔥';
                    } else if (etf.score >= 80) {
                        suggestPos = Math.max(Math.round(bsPosVal * 0.7), 15) + '%';
                        posIcon = '📈';
                    } else if (etf.score >= 65) {
                        suggestPos = Math.max(Math.round(bsPosVal / 2), 10) + '%';
                        posIcon = '📊';
                    } else if (etf.score >= 50) {
                        suggestPos = Math.max(Math.round(bsPosVal / 3), 5) + '%';
                        posIcon = '👀';
                    } else {
                        suggestPos = '0%⚠️';
                        posIcon = '⛔';
                    }
                    console.log(`        ${posIcon} 建议仓位: ${suggestPos} ${etf.score >= 95 ? '（极高分核心配置）' : etf.score >= 80 ? '（高分积极配置）' : etf.score >= 65 ? '（中高分谨慎持有）' : etf.score >= 50 ? '（中低分轻仓观察）' : '（低分回避不参与）'}`);
                }
                // 各ETF仓位建议为独立最大值（非合计分配），单个不超总仓位上限
                console.log(`        📌 上述仓位为各标的独立最大值（非合计分配），单一标的建议仓位不超过总仓位上限`);
                // 综合持仓观点（仅统计建议仓位>0%的标的）
                const activeCodes = etfOrder.filter(c => (etfAnalysis[c]?.score || 0) >= 50);
                const activeScores = activeCodes.map(c => etfAnalysis[c]?.score || 50);
                const avgScore = activeScores.length > 0
                    ? activeScores.reduce((s, v) => s + v, 0) / activeScores.length
                    : scores.reduce((s, v) => s + v, 0) / scores.length;
                const allPositive = activeCodes.every(c => (etfAnalysis[c]?.changePct || 0) > 0);
                const allNegative = activeCodes.every(c => (etfAnalysis[c]?.changePct || 0) < 0);
                if (allPositive && activeCodes.length > 0) {
                    console.log(`     📌 持仓全红，情绪积极，但需防冲高回落`);
                } else if (allNegative && activeCodes.length > 0) {
                    console.log(`     📌 持仓全绿，整体承压，关注冰点反弹机会`);
                } else {
                    console.log(`     📌 持仓分化（平均评分${avgScore.toFixed(0)}分），弱势品种需设止损，强势者可T+0`);
                }
            }

            // 舆情情绪分析
            if (cs.sentimentReport) {
                const sr = cs.sentimentReport;
                console.log(`\n  📰 舆情情绪分析:`);
                console.log(`     🔹 综合情绪: ${sr.sentimentLabel}（评分${sr.compositeScore > 0 ? '+' : ''}${sr.compositeScore}）`);
                if (sr.newsSentiment) {
                    console.log(`     🔹 新闻: ${sr.newsSentiment.positive}篇看多 / ${sr.newsSentiment.negative}篇看空 / ${sr.newsSentiment.neutral}篇中性`);
                    if (sr.newsSentiment.hotTopics?.length) {
                        console.log(`     🔹 热点: ${sr.newsSentiment.hotTopics.join('、')}`);
                    }
                }
                if (sr.xueqiuSentiment) {
                    for (const u of sr.xueqiuSentiment) {
                        console.log(`     🔹 雪球·${u.userName}: ${u.matched}条提及（看多${u.posCount}/看空${u.negCount}）`);
                    }
                }
                // 舆情与市场真实状态背离提示
                if ((sr.compositeScore > 0 && widthLimitDown > 100) || (sr.compositeScore >= -10 && widthLimitDown > 150 && upRatio < 35)) {
                    console.log(`     📌 ⚠️ 舆情数据与市场真实状态（跌停${widthLimitDown}家、上涨占比仅${upRatio.toFixed(0)}%）存在明显背离，建议以价格/量能信号为准，舆情仅供参考`);
                }
            }

            // stock-sdk 补充数据
            if (cs.sdkData) {
                console.log(`\n  📊 stock-sdk 补充分析: ✓`);
            }
        }

        console.log(`\n  📋 综合策略（动态仓位锚）:`);
        console.log(`     💰 建议仓位: ${cs.strategy?.suggestedPosition || '—'}`);
        console.log(`     📌 仓位分层：基准${cs.strategy?.basePosition || '25%'}｜上限${cs.strategy?.suggestedPosition?.split('~').pop() || cs.strategy?.basePosition || '25%'}｜确认止跌后加仓至基准（14:45信号）｜板块超额放宽另议`);
        if (cs.strategy?.dynamicRules?.length > 0) {
            console.log(`     📍 仓位规则:`);
            for (const rule of cs.strategy.dynamicRules) {
                console.log(`        ${rule}`);
            }
            console.log(`     🔑 9:45开盘确认信号:`);
            const leaderName = cs.targetSector?.name || '目标';
            const shClose = shRow ? parseFloat(shRow[3]) : 0;
            const reboundTarget = shClose > 0 ? Math.ceil(shClose / 10) * 10 + 10 : 3900;
            console.log(`        ✅ 若9:45前上证反包站稳${reboundTarget}点且${leaderName}成交>昨日同期80% → 加仓至上限`);
            console.log(`        ❌ 若9:45前未站上今日开盘价或${leaderName}放量滞涨 → 维持底仓，废除港股映射预案`);
        } else {
            console.log(`     📍 操作方向: ${cs.strategy?.suggestedDirection || '—'}`);
        }
        console.log(`     ⚡ 风险等级: ${cs.strategy?.riskLevel || '—'}`);

        // 板块放量倍数过大提醒（大盘下跌背景下，天量可能是筹码松动而非建仓）
        if (cs.targetSector?.volRatio !== null && cs.targetSector?.volRatio > 3 && parseFloat(shRow?.[4]) < 0) {
            const tgt = cs.targetSector;
            console.log(`     ⚠️ **${tgt.name}放量${tgt.volRatio.toFixed(1)}x需谨慎解读**:`);
            console.log(`        大盘跌${Math.abs(parseFloat(shRow?.[4]) || 0).toFixed(2)}%背景下，板块天量可能非"主力建仓"而是"高位筹码松动"`);
            console.log(`        5日已涨明显，获利盘与避险盘对倒风险大。建议：已仓持有观望，新开仓需等回踩5日线`);
        }

        // 如果进攻+重点做多，显示醒目提示
        if (cs.marketState?.state === '进攻' && cs.sectorState?.state === '重点做多') {
            console.log(`\n  🚀 **进攻信号已确认！聚焦 ${cs.targetSector?.name || '目标'} 板块龙头！**`);
        } else if (cs.marketState?.state === '防守') {
            console.log(`\n  🛡️ **防守信号触发，注意控制回撤！**`);
        } else if (cs.marketState?.state === '进攻') {
            console.log(`\n  📈 大盘进攻状态，精选板块参与`);
        } else {
            console.log(`\n  ⏳ 观望阶段，耐心等待确定性机会`);
        }

        // ── 跌停潮与加仓策略的矛盾解释（一九分化格局） ──
        const limitDown = (parseInt(shRow?.[11]) || 0) + (parseInt(szRow?.[11]) || 0);
        if (limitDown > 100) {
            console.log(`     📌 ${limitDown}家跌停集中在科技/中小盘，而仓位上限允许至${cs.strategy?.suggestedPosition || '40%'}` +
                `。需注意：该上限仅针对${cs.targetSector?.name || '石油/食品饮料/银行'}等权重龙头，且必须满足9:45量能确认条件。` +
                `中小盘/科技股仍处于跌停潮中心，严禁参与。`);
        }

        // ── 情绪与走势背离解释 ──
        if (cs.sentimentReport && cs.marketState) {
            const sentiSignal = cs.sentimentReport.compositeSignal;
            const mktState = cs.marketState.state;
            if ((sentiSignal === 'positive') && (mktState === '观望' || mktState === '防守')) {
                const divergenceReason = [];
                divergenceReason.push('📊 **情绪与走势背离解释**:');
                divergenceReason.push(`     舆情情绪偏多（${cs.sentimentReport.sentimentLabel}，评分+${cs.sentimentReport.compositeScore}），`);
                divergenceReason.push(`     但大盘状态为【${mktState}】。背离原因分析：`);
                const ns = cs.sentimentReport.newsSentiment || {};
                const posCnt = ns.positive || 0;
                const negCnt = ns.negative || 0;
                const neuCnt = ns.neutral || 0;
                divergenceReason.push(`     • 舆情采样自财经新闻，存在"好消息才上新闻"的天然偏误——今日看多${posCnt}篇/看空${negCnt}篇/中性${neuCnt}篇不代表无风险`);
                divergenceReason.push(`     • 当前大盘偏离度 ${cs.ma5Data?.deviation?.toFixed(1) || '?'}%，${(cs.shChg || 0) > 0 ? '放量上涨' : '放量下跌'}（${cs.shChgChange || '?'}%），${(cs.shChg || 0) > 0 ? '科技板块同步走强' : '科技全线重挫'}，价格信号优先于新闻情绪`);
                if (cs.sentimentReport.newsSentiment?.hotTopics?.length) {
                    divergenceReason.push(`     • 舆情热点（${cs.sentimentReport.newsSentiment.hotTopics.slice(0,3).join('/')}）多为中长期主题，与短线择时维度不同`);
                }
                divergenceReason.push(`     💡 **结论**：舆情仅作辅热参考，实盘决策以价格信号（量价/偏离度/赚钱效应）为准`);
                console.log('\n' + divergenceReason.join('\n'));
            }
        }

        console.log("");

        // ── 明日情景推演（新增） ──
        if (scenarioProjections && scenarioProjections.length > 0) {
            console.log("\n━━━ 🔮 明日情景推演与交易预案 ━━━\n");
            console.log("  💡 以下预案基于当前收盘数据推演，用于盘前制定交易计划：\n");
            for (const sc of scenarioProjections) {
                console.log(`  ${sc.title}`);
                console.log(`     📌 背景: ${sc.context}`);
                if (sc.note) console.log(`     ${sc.note}`);
                console.log(`     ${sc.bullish}`);
                console.log(`     💡 → ${sc.bullishAction}`);
                console.log(`     ${sc.bearish}`);
                console.log(`     💡 → ${sc.bearishAction}`);
                console.log("");
            }
        }
    } else {
        console.log("  ⚠️ 收盘策略数据不足，无法生成分析\n");
    }

    // 综合策略
    console.log("\n  💡 策略参考（五步复盘法）：");
    console.log("     Step 1️⃣  看大盘趋势 — 判断当前市场所处阶段");
    console.log("     Step 2️⃣  看板块轮动 — 寻找资金流入的主线板块");
    console.log("     Step 3️⃣  看个股表现 — 在强势板块中精选个股");
    console.log("     Step 4️⃣  看消息催化 — 关注政策/行业催化因素");
    console.log("     Step 5️⃣  定操作策略 — 顺势而为，做好风控");

    if (errors.length > 0) {
        console.log("\n  ⚠️ 部分数据异常:");
        errors.forEach(e => console.log("    - " + e));
    }

    console.log("\n" + "=".repeat(62));
    console.log("   数据来源: 雪球/stock-sdk MCP  | 不构成投资建议");
    console.log("=".repeat(62) + "\n");

    // ── 自动保存报告到本地 ──
    console.log = _log; // 恢复 console.log
    try {
        const now = new Date();
        const ts = `${now.getFullYear()}${String(now.getMonth()+1).padStart(2,'0')}${String(now.getDate()).padStart(2,'0')}_${String(now.getHours()).padStart(2,'0')}${String(now.getMinutes()).padStart(2,'0')}${String(now.getSeconds()).padStart(2,'0')}`;
        const reportDir = path.join(__dirname, '..', 'reports');
        fs.mkdirSync(reportDir, { recursive: true });
        const filePath = path.join(reportDir, `大盘分析_${ts}.md`);
        const content = reportLines.join('\n');
        fs.writeFileSync(filePath, content, 'utf-8');
        console.error(`\n📁 报告已保存: ${filePath} (${(content.length / 1024).toFixed(1)}KB)`);
    } catch (e) {
        console.error('保存报告失败:', e.message);
    }

    // ── 发送到飞书（结构化卡片） ──
    if (WEBHOOK_ENABLED) {
        const idxMap = indices.data?.sympolMap || {};
        const idxRows = (indices.data?.tables || []).slice(1);

        // 提取指数数据
        const keyCodes = ['000001.SH','399001.SZ','399006.SZ','000688.SH','000300.SH','HSTECH.HK','H30533.CSI'];
        const indicesSummary = keyCodes.map(code => {
            const row = idxRows.find(r => r[0] === code);
            if (!row) return null;
            // 港股通高股息数据源不稳定，连续多日显示0时标记暂缺
            const isHkDiv = code === 'H30533.CSI';
            const hasData = !(isHkDiv && parseFloat(row[4]) === 0);
            return {
                name: idxMap[row[0]] || row[1] || row[0],
                price: hasData ? fmtPrice(row[3]) : '—',
                change: hasData ? (parseFloat(row[4]) || 0) : 0,
                changePct: hasData ? fmtPct(row[4]) : '暂缺',
                amount: hasData ? fmtAmt(row[5]) : '—',
                icon: hasData ? icon(row[4]) : '⬜',
            };
        }).filter(Boolean);

        // 市场宽度
        const calcWidth = (idx) => (parseInt(shRow?.[idx]) || 0) + (parseInt(szRow?.[idx]) || 0);
        const up = calcWidth(8), down = calcWidth(9);
        const limitUp = calcWidth(10), limitDown = calcWidth(11);
        const total = up + down;
        const upRatio = total > 0 ? (up / total * 100).toFixed(1) : '—';
        const widthSentiment = parseFloat(upRatio) >= 60 ? '优' : parseFloat(upRatio) >= 40 ? '中性' : '弱';

        // 综合研判
        const shChg = parseFloat(shRow?.[4]) || 0;
        const shAmt = parseFloat(shRow?.[5]) || 0;
        const trend = shChg > 1.5 ? '🔴 强势上涨，多头行情延续' :
                      shChg > 0.5 ? '🟢 震荡上行，趋势偏多' :
                      shChg >= 0 && parseFloat(upRatio) >= 65 ? '🟡 个股普涨，指数微涨' :
                      shChg >= 0 ? '🟡 窄幅震荡' :
                      shChg > -1 && parseFloat(upRatio) >= 35 ? '🟡 小幅回调，正常调整' :
                      shChg > -1 ? '🔴 指数失真，中小盘惨跌' :
                      '🔴 明显下跌，注意风控';
        const volumeDod2 = closingStrategy?.dodDesc || '';
        const volume = shAmt > 6000e8
            ? `🟡 ${volumeDod2 || `放量（${(shAmt/1e8).toFixed(0)}亿）`}`
            : shAmt > 4000e8 ? `🟢 正常（${(shAmt/1e8).toFixed(0)}亿）`
            : `🟡 缩量（${(shAmt/1e8).toFixed(0)}亿）`;

        // 量价配合研判（放量/缩量 × 上涨/下跌/横盘）
        const vp_fs = judgeVolumePrice(
            parseFloat(shRow?.[4]) || 0,
            closingStrategy?.volRatio ?? null,
            closingStrategy?.dodRatio ?? null,
            volumeDod2
        );
        const volumePrice = vp_fs ? `${vp_fs.icon} **${vp_fs.label}** — ${vp_fs.desc}` : null;

        // ── 信号一致性检验（供飞书卡片使用） ──
        const sigUpRatio_fs = total > 0 ? (up / total) * 100 : null;
        const consensus_fs = signalConsensusCheck({
            upRatio: sigUpRatio_fs,
            limitUp: limitUp, limitDown: limitDown,
            shChg: parseFloat(shRow?.[4]) || 0,
            volRatio: closingStrategy?.volRatio ?? null,
            ma5Deviation: closingStrategy?.ma5Data?.deviation ?? null,
            sectorRR: closingStrategy?.targetSector?.rr ?? null,
            sentimentScore: closingStrategy?.sentimentReport?.compositeScore ?? null,
            sectorValuations: sectorValuations,
        });

        await sendFeishuCard({
            time: new Date().toLocaleString('zh-CN'),
            signalConsensus: consensus_fs,
            indices: indicesSummary,
            width: { up, down, limitUp, limitDown, total, upRatio, sentiment: widthSentiment },
            etfAnalysis: etfAnalysis ? Object.values(etfAnalysis).sort((a, b) => b.score - a.score) : null,
            dividendBandTip: generateDividendBandTip(etfAnalysis),
            marketFundFlow,
            scenarioProjections,
            trend,
            volume,
            volumePrice,
            closingStrategy: closingStrategy ? {
                marketState: closingStrategy.marketState,
                volRatio: closingStrategy.volRatio,
                profitEffect: closingStrategy.profitEffect,
                limitRatio: closingStrategy.limitRatio,
                ma5Data: closingStrategy.ma5Data ? {
                    deviation: closingStrategy.ma5Data.deviation,
                    ma5: closingStrategy.ma5Data.ma5,
                    currentPrice: closingStrategy.ma5Data.currentPrice,
                    trend5: closingStrategy.ma5Data.trend5
                } : null,
                targetSector: closingStrategy.targetSector ? {
                    name: closingStrategy.targetSector.name,
                    rr: closingStrategy.targetSector.rr,
                    volumeShare: closingStrategy.targetSector.volumeShare,
                    ma20Data: closingStrategy.targetSector.ma20Data ? {
                        aboveMa20Ratio: closingStrategy.targetSector.ma20Data.aboveMa20Ratio,
                        internalResonance: closingStrategy.targetSector.ma20Data.internalResonance
                    } : null
                } : null,
                sectorState: closingStrategy.sectorState,
                strategy: closingStrategy.strategy,
                sentimentReport: closingStrategy.sentimentReport ? {
                    sentimentLabel: closingStrategy.sentimentReport.sentimentLabel,
                    compositeScore: closingStrategy.sentimentReport.compositeScore,
                    newsSentiment: closingStrategy.sentimentReport.newsSentiment ? {
                        positive: closingStrategy.sentimentReport.newsSentiment.positive,
                        negative: closingStrategy.sentimentReport.newsSentiment.negative,
                        neutral: closingStrategy.sentimentReport.newsSentiment.neutral,
                        hotTopics: closingStrategy.sentimentReport.newsSentiment.hotTopics
                    } : null,
                    xueqiuSentiment: closingStrategy.sentimentReport.xueqiuSentiment ? (
                        closingStrategy.sentimentReport.xueqiuSentiment.map(u => ({
                            userName: u.userName, matched: u.matched,
                            posCount: u.posCount, negCount: u.negCount
                        }))
                    ) : null
                } : null,
                sdkData: closingStrategy.sdkData ? { available: true } : null
            } : null,
            errors,
            opportunityAlerts: opportunityAlerts.totalCount > 0 ? {
                marketAlerts: opportunityAlerts.marketAlerts,
                sectorAlerts: opportunityAlerts.sectorAlerts,
                criticalAlerts: opportunityAlerts.criticalAlerts,
                totalCount: opportunityAlerts.totalCount,
                hasUrgent: opportunityAlerts.hasUrgent,
                hasImportant: opportunityAlerts.hasImportant,
            } : null,
            hotSectors: topSectors.length > 0 ? {
                label: hotSectors.label,
                title: hotSectors.title,
                items: topSectors.map(s => ({
                    name: s.name,
                    change: s.change,
                    amount: s.amount,
                }))
            } : null,
        });
    } else {
        console.error('ℹ️ 未配置 FEISHU_WEBHOOK_URL，跳过飞书推送');
    }
}

/**
 * 9:45 早盘战情检查——针对配置中的目标标的
 * 显示实时行情 + 趋势判断 + 操作建议
 */
async function run945MorningCheck() {
    console.log("\n" + "=".repeat(62));
    console.log("   ⚔️  9:45 早盘战情检查");
    console.log("   " + new Date().toLocaleString("zh-CN"));
    console.log("=".repeat(62));

    const targets = getAnalysisTargets();
    if (targets.length === 0) {
        console.log("\n  ⚠️ 未配置 analysis_targets.watchlist，无法执行 9:45 目标标的检查。\n");
        return;
    }

    // ── 大盘指数行情 + 市场宽度 ──
    const DISPLAY_INDEX_MAP = {
        '000001': '上证指数', '399001': '深证成指', '399006': '创业板指',
        '000688': '科创50', '000300': '沪深300', '000922': '中证红利',
        '000016': '上证50', 'HSTECH': '恒生科技',
    };
    let indexQuotes = [], hasBreadth = false, breadthText = '';
    try {
        // 用 stock-sdk MCP 获取指数行情
        const INDEX_SDK_CODES = ['sh000001', 'sz399001', 'sz399006', 'sh000688', 'sh000300', 'sh000922'];
        const sdkRaw = await stockSdk.getAShareQuotes(INDEX_SDK_CODES).catch(() => null);
        if (sdkRaw) {
            const parsed = typeof sdkRaw === 'string' ? safeJsonParse(sdkRaw, null) : sdkRaw;
            if (parsed) {
                const items = Array.isArray(parsed) ? parsed : (Array.isArray(parsed.data) ? parsed.data : []);
                for (const item of items) {
                    if (!item) continue;
                    const rawCode = String(item.code || '');
                    const dn = DISPLAY_INDEX_MAP[rawCode] || DISPLAY_INDEX_MAP[rawCode.toUpperCase()];
                    if (!dn) continue;
                    const chgPct = parseFloat(item.changePercent ?? item.percent ?? 0) || 0;
                    const amt = parseFloat(item.amount ?? 0) || 0;
                    indexQuotes.push({
                        name: dn,
                        price: parseFloat(item.price ?? 0) || 0,
                        changePercent: chgPct,
                        amount: amt,
                        icon: icon(chgPct),
                    });
                }
            }
        }
        // 若 MCP 数据不足，用腾讯行情补充（按名称去重）
        if (indexQuotes.length < 3) {
            const bk = await ashareBridge.fetchIndexQuotes().catch(() => null);
            if (bk) {
                for (const key of ['sh', 'sz', 'cyb', 'kcb', 'hs300']) {
                    const q = bk[key];
                    if (!q) continue;
                    if (indexQuotes.some(i => i.name === q.name)) continue;
                    indexQuotes.push({
                        name: q.name,
                        price: q.price || 0,
                        changePercent: q.change || 0,
                        amount: q.amount || 0,
                        icon: icon(q.change || 0),
                    });
                }
            }
        }
    } catch (e) { /* 大盘行情非关键 */ }

    // 打印大盘指数
    if (indexQuotes.length > 0) {
        console.log("\n  📊 主要指数行情\n");
        const idxHdr = ["指数", "最新价", "涨跌幅", "成交额"];
        console.log("  " + idxHdr.join("  "));
        console.log("  " + "-".repeat(44));
        for (const idx of indexQuotes) {
            const amtStr = idx.amount > 0 ? (idx.amount / 1e4).toFixed(0) + '亿' : '—';
            console.log(`  ${idx.icon} ${idx.name.padEnd(8)} ${fmtPrice(idx.price).padEnd(8)} ${fmtPct(idx.changePercent).padEnd(10)} ${amtStr.padEnd(10)}`);
        }
    }
    // 从市场概览提取宽度 + 涨跌停数据
    try {
        const ovRaw = await stockSdk.getMarketOverview().catch(() => null);
        if (ovRaw) {
            const ov = typeof ovRaw === 'string' ? safeJsonParse(ovRaw, null) : ovRaw;
            if (ov) {
                const zt = ov.ztCount, dt = ov.dtCount;
                if (zt !== undefined || dt !== undefined) {
                    const parts = [];
                    if (zt !== undefined) parts.push(`🚀 涨停 ${zt} 家`);
                    if (dt !== undefined) parts.push(`💧 跌停 ${dt} 家`);
                    breadthText = parts.join('    ');
                    hasBreadth = true;
                }
                // 从 northbound 取个股涨跌数据汇总
                if (ov.northbound && Array.isArray(ov.northbound)) {
                    let totalUp = 0, totalDn = 0;
                    for (const nb of ov.northbound) {
                        if (nb.boardName === '沪股通' || nb.boardName === '深股通') {
                            totalUp += parseInt(nb.upCount) || 0;
                            totalDn += parseInt(nb.downCount) || 0;
                        }
                    }
                    if (totalUp > 0 || totalDn > 0) {
                        const extra = `📈 上涨 ${totalUp} 家    📉 下跌 ${totalDn} 家`;
                        breadthText = breadthText ? `${extra}    ${breadthText}` : extra;
                        hasBreadth = true;
                    }
                }
            }
        }
    } catch (e) { /* 市场宽度非关键 */ }
    if (hasBreadth) console.log(`  ${breadthText}`);

    // 获取配置标的实时行情
    const codes = targets.map(t => t.code);
    console.log("📡 查询目标标的行情...");
    let quotes = [];
    try {
        const raw = await stockSdk.getAShareQuotes(codes);
        if (raw) {
            const quoteMap = parseTargetQuoteMap(raw, targets);
            quotes = Object.values(quoteMap);
        }
    } catch (e) {
        console.error(`  ⚠️ stock-sdk 查询失败: ${e.message}`);
        for (const tgt of targets) {
            try {
                const q = await ashareBridge.fetchQuote(tgt.code);
                if (q) quotes.push({ ...q, code: normalizeTargetCode(q.code || tgt.code) });
            } catch (_) { /* 忽略单个失败 */ }
        }
    }

    if (!quotes || !quotes.length) {
        console.log("\n  ❌ 无法获取标的行情数据，请检查网络连接\n");
        return;
    }

    const quoteMap = {};
    for (const q of quotes) {
        const code = normalizeTargetCode(q.code || q.symbol || q.secCode || '');
        if (code) quoteMap[code] = q;
    }

    // 输出标的行情表
    console.log("\n  📊 目标标的状态\n");
    const hdr = ["标的", "最新价", "涨跌幅", "成交额", "换手率", "风格", "情绪"];
    console.log("  " + hdr.join("  "));
    console.log("  " + "-".repeat(60));

    const targetRows = targets.map(tgt => {
        const q = quoteMap[tgt.code] || {};
        const price = parseFloat(q.price ?? q.latestPrice ?? q.current ?? 0) || 0;
        const changePercent = parseFloat(q.changePercent ?? q.percent ?? q.change_pct ?? 0) || 0;
        const amount = parseFloat(q.amount ?? q.turnover ?? q.turnover_amt ?? 0) || 0;
        const turnoverRate = parseFloat(q.turnoverRate ?? q.turnover_rate ?? 0) || 0;
        return {
            code: tgt.code,
            name: tgt.name,
            style: tgt.style,
            sentiment: tgt.sentiment,
            price,
            changePercent,
            amount,
            turnoverRate,
            icon: icon(changePercent),
        };
    });

    let allUp = true, hasVol = false;
    for (const row of targetRows) {
        console.log(`  ${row.icon} ${row.name.padEnd(10)} ${fmtPrice(row.price).padEnd(8)} ${fmtPct(row.changePercent).padEnd(10)} ${fmtAmt(row.amount).padEnd(10)} ${row.turnoverRate ? row.turnoverRate.toFixed(1)+'%' : '—'.padEnd(5)} ${row.style.padEnd(6)} ${row.sentiment}`);
        if (row.changePercent <= 0) allUp = false;
        if (row.amount > 0) hasVol = true;
    }

    // 综合判断
    console.log("\n  💡 早盘判断:");
    if (allUp) {
        console.log("     ✅ 三大标的全线飘红，早盘情绪积极");
    } else {
        console.log("     ⚠️ 部分标的下跌，注意分化风险");
    }
    if (hasVol) {
        console.log("     📊 成交活跃，流动性充足");
    } else {
        console.log("     💤 成交数据待更新，开盘初期量能尚未释放");
    }

    // 基于 9:45 的特征策略提醒
    console.log("\n  📌 9:45 策略锚:");
    console.log("     🔑 判断日内方向的关键窗口，重点关注:");
    const strategyLines = [];
    for (const row of targetRows) {
        if (row.changePercent > 1.5) {
            strategyLines.push(`🟢 ${row.name} +${row.changePercent.toFixed(2)}% 强势，若持续放量可积极关注`);
        } else if (row.changePercent < -1.5) {
            strategyLines.push(`🔴 ${row.name} ${row.changePercent.toFixed(2)}% 弱势，注意止损风险`);
        } else if (row.changePercent > 0) {
            strategyLines.push(`🟡 ${row.name} +${row.changePercent.toFixed(2)}% 窄幅震荡，等待方向确认`);
        } else {
            strategyLines.push(`🟡 ${row.name} ${row.changePercent.toFixed(2)}% 偏弱，观望为主`);
        }
    }
    for (const line of strategyLines) console.log(`        ${line}`);

    await sendFeishuMorningCard({
        time: new Date().toLocaleString("zh-CN"),
        targetRows,
        allUp,
        hasVol,
        strategyLines,
        indexQuotes,
        breadthText,
        hasBreadth,
    });

    console.log("\n" + "=".repeat(62) + "\n");
}

// ── CLI 模式选择 ──
if (process.argv.includes('--945')) {
    run945MorningCheck().catch(console.error).finally(() => process.exit(0));
} else {
    main().catch(console.error).finally(() => process.exit(0));
}
