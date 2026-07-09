const { call } = require('./call-node.js');
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');

// ── 飞书 Webhook 配置（优先级：配置文件 > 环境变量） ──
let FEISHU_WEBHOOK_URL = process.env.FEISHU_WEBHOOK_URL || '';
if (!FEISHU_WEBHOOK_URL) {
    try {
        const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config.json'), 'utf-8'));
        FEISHU_WEBHOOK_URL = cfg.feishu_webhook_url || '';
    } catch (e) { /* config.json 不存在或格式错误，忽略 */ }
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
 * 2. 行业板块资金活跃度（成交额排名 + 涨跌幅 = 资金流向代理指标）
 * 3. 市场情绪度量（涨跌比、涨停跌停比、振幅）
 * 4. 成交量能分析
 */

// 热门概念板块（同花顺概念板块 885xxx.TI / 886xxx.TI）
const HOT_CONCEPT_CODES = [
    ["885517.TI", "机器人概念"],
    ["886033.TI", "共封装光学(CPO)"],
    ["885959.TI", "PCB概念"],
    ["801150.SL", "医药生物"],  // 复用申万行业代码
];

const SECTOR_CODES = [
    // 第一组：核心行业
    ["801080.SL", "电子"],
    ["801150.SL", "医药生物"],
    ["801780.SL", "银行"],
    ["801790.SL", "非银金融"],
    ["801120.SL", "食品饮料"],
    ["801730.SL", "电力设备"],
    ["801750.SL", "计算机"],
    ["801740.SL", "国防军工"],
    ["801880.SL", "机械设备"],
    ["801140.SL", "轻工制造"],
    // 第二组：周期与制造
    ["801030.SL", "基础化工"],
    ["801050.SL", "有色金属"],
    ["801760.SL", "传媒"],
    ["801770.SL", "通信"],
    ["801170.SL", "交通运输"],
    ["801180.SL", "房地产"],
    ["801200.SL", "商贸零售"],
    ["801020.SL", "煤炭"],
    ["801040.SL", "钢铁"],
    ["801960.SL", "石油石化"],
];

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

// ── 新增：查询板块多周期历史数据（5日/10日/20日/60日） ──
// 查询板块5日历史数据（涨跌幅+成交额），过滤不合理数据
// API说明：板块代码(SL)只支持短期历史查询，20日及以上数据不可靠
async function querySector5dData(sectorCodes) {
    const nameMap = Object.fromEntries(sectorCodes);
    const result = {};
    const groups = chunkArray(sectorCodes, 3);
    for (let g = 0; g < groups.length; g++) {
        if (g > 0) await new Promise(r => setTimeout(r, 600));
        const nameExprs = groups[g].map(([code, name]) => `${name}(${code})`).join('、');
        try {
            const r = await call("index", "index_data", {
                query: `${nameExprs}过去5个交易日的涨跌幅和成交额`
            });
            const parsed = parseIndexDataTable(r.data?.result?.content?.[0]?.text);
            if (!parsed) continue;
            const seenInBatch = new Set();
            for (const row of parsed.rows) {
                const code = row[0];
                if (!code || code === '证券代码' || code.startsWith('#')) continue;
                if (seenInBatch.has(code)) continue;
                seenInBatch.add(code);
                if (row.length < 4) continue;
                const change = parseFloat(row[3]) || 0;
                // 过滤不合理数据（API在某些板块代码上返回异常值）
                if (Math.abs(change) > 100) continue;
                const volume = parseVolumeStr(row[4]);
                if (!result[code]) result[code] = { name: nameMap[code] || row[1] || code, code, periods: {} };
                result[code].periods[5] = { change, volume };
                result[code].d5Change = change;
            }
        } catch (e) {
            console.error(`  ⚠️ 5日数据查询失败(组${g+1}):`, e.message);
        }
    }
    return result;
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

// ── 板块动量分析（基于5日数据 + 实时数据） ──
function analyzeSectorRotation(sectorHistory, realtimeSectors) {
    const codes = Object.keys(sectorHistory);
    if (!codes.length) return null;

    // 综合5日动量排序
    const withData = codes
        .filter(c => sectorHistory[c].d5Change !== undefined)
        .map(c => ({
            code: c,
            name: sectorHistory[c].name,
            change5d: sectorHistory[c].d5Change,
            realtime: (realtimeSectors.find(s => s.code === c) || {}).change || 0,
            periods: sectorHistory[c].periods
        }))
        .sort((a, b) => b.change5d - a.change5d);

    // 动量趋势判断：比较5日动量和今日实时涨跌
    for (const item of withData) {
        const { change5d, realtime } = item;
        if (change5d > 2) {
            item.momentum = realtime > 0 ? '强势延续 ✅' : '高位回调 ⚠️';
        } else if (change5d > 0.5) {
            item.momentum = realtime > 0 ? '稳步上行 📈' : '小幅回落 ➖';
        } else if (change5d > 0) {
            item.momentum = realtime > 0 ? '温和反弹 ➖' : '弱势震荡 ➖';
        } else if (change5d > -2) {
            item.momentum = realtime < 0 ? '持续走弱 📉' : '底部企稳 🔄';
        } else {
            item.momentum = realtime < 0 ? '加速下跌 ❌' : '触底反弹 🔄';
        }
    }

    const top5 = withData.slice(0, 5);
    const bot5 = withData.slice(-5);
    const isRiskOn = top5.filter(s => s.change5d > 0).length >= 3;
    const growthSectors = ['电子','计算机','传媒','通信','电力设备','国防军工','医药生物'];
    const defSectors = ['银行','食品饮料','医药生物','煤炭','石油石化'];
    const isGrowth = top5.filter(s => growthSectors.includes(s.name)).length >= 2;
    const isDef = bot5.filter(s => defSectors.includes(s.name)).length >= 2;

    let rotationSignal;
    if (isGrowth) rotationSignal = '成长风格占优，科技板块领涨';
    else if (isDef) rotationSignal = '防御风格占优，资金趋于保守';
    else rotationSignal = '风格分化，关注结构性机会';

    return {
        composite: withData,
        topSectors: top5,
        bottomSectors: bot5,
        rotationSignal,
        rotationDetail: `5日最强: ${top5.map(s => `${s.name}(${(s.change5d).toFixed(1)}%)`).join('、')}`
    };
}

// ── 新增：量价资金流向分析（基于5日成交额 + 实时成交额） ──
function analyzeFundFlow(sectorHistory, realtimeSectors) {
    const codes = Object.keys(sectorHistory);
    const results = [];

    for (const code of codes) {
        const info = sectorHistory[code];
        const { periods, name } = info;
        const realtimeSector = realtimeSectors.find(s => s.code === code);

        // 必须有 5日涨跌幅 + 实时/5日成交额数据才能分析
        const d5 = periods[5];
        if (!d5 || !d5.change) continue;

        const d5Change = d5.change;
        const d5Vol = d5.volume; // 5日累计成交额
        const realtimeAmt = realtimeSector?.amount || 0;

        let flowSignal, flowScore;
        const hasVolume = d5Vol > 0 && realtimeAmt > 0;

        if (hasVolume) {
            // 计算5日日均成交额 vs 今日实时成交额占比
            const dailyAvg5 = d5Vol / 5;
            const intradayRatio = realtimeAmt / dailyAvg5; // 今日成交额 / 5日均量

            // 量价配合判断
            if (d5Change > 0 && intradayRatio > 1.3) {
                flowSignal = '🔥 资金大幅流入（价涨量增）';
                flowScore = 90;
            } else if (d5Change > 0 && intradayRatio > 1.0) {
                flowSignal = '✅ 资金温和流入（量价配合）';
                flowScore = 70;
            } else if (d5Change > 0) {
                flowSignal = '➖ 价涨量平，资金平稳流入';
                flowScore = 55;
            } else if (d5Change < -1 && intradayRatio > 1.3) {
                flowSignal = '💧 资金恐慌流出（放量下跌）';
                flowScore = 10;
            } else if (d5Change < -0.5 && intradayRatio > 1.1) {
                flowSignal = '🔴 资金流出（放量下跌）';
                flowScore = 20;
            } else if (d5Change < -1 && intradayRatio < 0.8) {
                flowSignal = '🟡 缩量下跌（抛压减弱，可能见底）';
                flowScore = 40;
            } else if (d5Change < 0) {
                flowSignal = '🔶 价跌量平，资金谨慎';
                flowScore = 35;
            } else {
                flowSignal = '➖ 量价关系平稳';
                flowScore = 50;
            }
        } else {
            // 无成交额数据时，仅基于涨跌幅判断
            if (d5Change > 3) { flowSignal = '📈 短期强势（无成交量数据）'; flowScore = 60; }
            else if (d5Change > 1) { flowSignal = '📈 短期上涨（无成交量数据）'; flowScore = 55; }
            else if (d5Change > 0) { flowSignal = '➖ 窄幅震荡（无成交量数据）'; flowScore = 45; }
            else if (d5Change > -2) { flowSignal = '📉 短期下跌（无成交量数据）'; flowScore = 30; }
            else { flowSignal = '📉 大幅下跌（无成交量数据）'; flowScore = 15; }
        }

        results.push({
            code, name,
            period5: d5,
            d5Change: d5Change.toFixed(2),
            flowSignal, flowScore,
            hasVolume
        });
    }

    results.sort((a, b) => b.flowScore - a.flowScore);
    return results;
}

// ── 板块综合评分与投资建议（基于5日动量+资金流） ──
function computeSectorScores(sectorHistory, sectorRotation, fundFlow, realtimeSectors) {
    const codes = Object.keys(sectorHistory);
    // 使用旋转分析中的排序来获取排名
    const rankList = sectorRotation?.composite || [];

    // 只保留有有效5日数据的板块
    const validCodes = codes.filter(c => {
        const d5 = sectorHistory[c].periods?.[5];
        return d5 && d5.change !== undefined;
    });

    const scores = validCodes.map(code => {
        const info = sectorHistory[code];
        const rankIdx = rankList.findIndex(s => s.code === code);
        const rotItem = rankIdx >= 0 ? rankList[rankIdx] : null;
        const flowItem = fundFlow?.find(s => s.code === code);
        const realtime = realtimeSectors?.find(s => s.code === code);

        let totalScore = 0;
        const details = [];

        // 1) 短期动量 (5日) - 25分
        const d5Change = info.periods[5]?.change || 0;
        const d5Score = Math.min(25, Math.max(0, (d5Change / 6 + 1) * 12));
        details.push({ factor: '短期动量', score: d5Score.toFixed(0), desc: `${d5Change > 0 ? '+' : ''}${d5Change.toFixed(2)}%` });
        totalScore += d5Score;

        // 2) 今日实时强度 - 15分
        const rtChange = realtime?.change || 0;
        const rtScore = Math.min(15, Math.max(0, (rtChange / 3 + 1) * 7));
        details.push({ factor: '今日强度', score: rtScore.toFixed(0), desc: `${rtChange > 0 ? '+' : ''}${rtChange.toFixed(2)}%` });
        totalScore += rtScore;

        // 3) 动量排名 - 15分
        const rankScore = rotItem ? Math.max(0, 15 - rankIdx * 1.5) : 7;
        details.push({ factor: '动量排名', score: rankScore.toFixed(0), desc: rotItem ? `第${rankIdx + 1}名` : '—' });
        totalScore += rankScore;

        // 4) 资金流向 - 30分（最重要）
        const flowScore = flowItem ? (flowItem.flowScore / 100) * 30 : 15;
        details.push({ factor: '资金流向', score: flowScore.toFixed(0), desc: flowItem?.flowSignal || '—' });
        totalScore += flowScore;

        // 5) 当日活跃度 - 15分
        const activeRatio = realtime && info.periods[5]?.volume
            ? Math.min(2, realtime.amount / (info.periods[5].volume / 5)) : 1;
        const vpScore = activeRatio > 1.2 ? 12 : activeRatio > 0.9 ? 10 : activeRatio > 0.6 ? 7 : 5;
        details.push({ factor: '盘中活跃', score: vpScore.toFixed(0), desc: activeRatio > 1 ? '活跃' : '正常' });
        totalScore += vpScore;

        // 评级
        let rating;
        if (totalScore >= 72) rating = '🔥 强烈关注';
        else if (totalScore >= 55) rating = '✅ 可以关注';
        else if (totalScore >= 40) rating = '➖ 中性观望';
        else if (totalScore >= 25) rating = '⚠️ 谨慎回避';
        else rating = '❌ 建议回避';

        return {
            code,
            name: info.name,
            totalScore: totalScore.toFixed(1),
            rating,
            details,
            momentum: rotItem?.momentum || '—',
            flowSignal: flowItem?.flowSignal || '—',
            realtimeChange: realtime ? realtime.change : null
        };
    });

    scores.sort((a, b) => parseFloat(b.totalScore) - parseFloat(a.totalScore));
    return scores;
}

function generateSectorRecommendations(scores, shChg, marketWidth) {
    if (!scores || !scores.length) return null;

    const top3 = scores.slice(0, 3);
    const bot3 = scores.slice(-3);
    const strongCount = scores.filter(s => parseFloat(s.totalScore) >= 60).length;
    const weakCount = scores.filter(s => parseFloat(s.totalScore) < 30).length;

    // 总体策略
    let marketAdvice;
    if (shChg > 1 && strongCount >= 5) {
        marketAdvice = '🟢 **进攻策略**：市场强势，聚焦评分最高的成长板块，适当提高仓位';
    } else if (shChg > 0 && strongCount >= 3) {
        marketAdvice = '🟢 **稳健策略**：市场震荡偏强，精选优势板块，控制仓位在适中水平';
    } else if (shChg > -1) {
        marketAdvice = '🟡 **防御策略**：市场震荡偏弱，降低仓位，聚焦防御性板块';
    } else {
        marketAdvice = '🔴 **避险策略**：市场明显下跌，以减仓/观望为主，等待企稳信号';
    }

    // 板块轮动预测
    const rotationAdvice = strongCount > weakCount
        ? '当前市场机会多于风险，建议关注强势板块的持续性'
        : '当前市场风险大于机会，建议减少操作频率，等待趋势明朗';

    // 具体建议
    const buyRecs = top3.map(s =>
        `${s.rating} **${s.name}**（${s.totalScore}分）— ${s.momentum}，${s.flowSignal}`
    ).join('\n');

    const avoidRecs = bot3.map(s =>
        `${s.rating} **${s.name}**（${s.totalScore}分）— ${s.momentum}，${s.flowSignal}`
    ).join('\n');

    return { marketAdvice, rotationAdvice, buyRecs, avoidRecs, top3, bot3 };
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

        // 1) 关键指数 — 每个指数独立一行，简洁
        if (summary.indices.length) {
            const lines = summary.indices.map(i =>
                `${i.icon} **${i.name}** ${i.price}  ${i.changePct}  ${i.amount}`
            );
            els.push({ tag: 'div', text: { tag: 'lark_md', content: '**📊 主要指数**\n' + lines.join('\n') } });
            els.push({ tag: 'hr' });
        }

        // 2) 市场宽度 — 两行，一行数据一行结论
        if (w.total > 0) {
            els.push({ tag: 'div', text: { tag: 'lark_md', content:
                `**📈 涨跌**  ${w.up}/${w.total} ｜ **🚀 涨停** ${w.limitUp} ｜ **💧 跌停** ${w.limitDown}`
            }});
            els.push({ tag: 'div', text: { tag: 'lark_md', content:
                `上涨占比 **${w.upRatio}%** — ${w.sentiment}`
            }});
            els.push({ tag: 'hr' });
        }

        // 3) 板块 TOP — 三项，一行一项
        if (summary.topSectors.length || summary.flopSectors.length || summary.activeSectors.length) {
            const lines = [];
            if (summary.topSectors.length)
                lines.push(`🚀 **涨幅**  ${summary.topSectors.map(s => `${s.name} ${s.change}`).join('、')}`);
            if (summary.flopSectors.length)
                lines.push(`📉 **跌幅**  ${summary.flopSectors.map(s => `${s.name} ${s.change}`).join('、')}`);
            if (summary.activeSectors.length)
                lines.push(`🔥 **资金**  ${summary.activeSectors.map(s => `${s.name} ${s.amount}`).join('、')}`);
            els.push({ tag: 'div', text: { tag: 'lark_md', content: '**🏭 板块 TOP3**\n' + lines.join('\n') } });
            els.push({ tag: 'hr' });
        }

        // 3.5) 热门概念
        if (summary.concepts?.length) {
            els.push({ tag: 'div', text: { tag: 'lark_md', content:
                '**📌 热门概念**\n' + summary.concepts.map(c => `${c.icon} ${c.name} ${c.change}`).join('  ')
            }});
            els.push({ tag: 'hr' });
        }

        // 4) 综合研判 — 每个判断一行
        const jLines = [];
        if (summary.trend) jLines.push(`📌 ${summary.trend}`);
        if (summary.volume) jLines.push(`📌 ${summary.volume}`);
        if (summary.hkSummary) jLines.push(`📌 ${summary.hkSummary}`);
        if (jLines.length) {
            els.push({ tag: 'div', text: { tag: 'lark_md', content: '**🔍 研判**\n' + jLines.join('\n') } });
            els.push({ tag: 'hr' });
        }

        // 4.5) 板块轮动
        if (summary.sectorRotation) {
            els.push({ tag: 'div', text: { tag: 'lark_md', content:
                '**🌊 板块轮动**\n' + summary.sectorRotation
            }});
            els.push({ tag: 'hr' });
        }

        // 4.6) 投资建议
        if (summary.recommendations) {
            els.push({ tag: 'div', text: { tag: 'lark_md', content:
                '**🎯 投资建议**\n' + summary.recommendations
            }});
        }

        // 5) 异常
        if (summary.errors?.length) {
            els.push({ tag: 'div', text: { tag: 'lark_md', content: `⚠️ ${summary.errors.join('；')}` } });
        }

        // 6) 底部
        els.push({ tag: 'note', elements: [
            { tag: 'plain_text', content: `${summary.time}  •  数据源 iFinD  •  不构成投资建议` }
        ]});

        const card = {
            msg_type: 'interactive',
            card: {
                header: { title: { tag: 'plain_text', content: '📊 大盘分析' }, template: senti },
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

function parseResp(raw) {
    try {
        const p = JSON.parse(raw);
        if (p.code !== 1) return null;
        return JSON.parse(p.data);
    } catch (e) {
        return null;
    }
}

async function main() {
    const indices = { raw: null, data: null };
    const sectorDataRaw = [];
    const errors = [];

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

    // ===== Phase 2: 行业板块 + 热门概念（分块查询） =====
    console.error("📡 查询行业板块与热门概念数据...");
    // 合并行业板块和热门概念代码一起查询（节省请求次数）
    const allSectorCodes = [...SECTOR_CODES, ...HOT_CONCEPT_CODES];
    const chunks = chunkArray(allSectorCodes, 10);
    for (let i = 0; i < chunks.length; i++) {
        try {
            // 避免触发API限流（免费用户2req/s）
            if (i > 0) await new Promise(r => setTimeout(r, 600));
            const symbols = chunks[i].map(c => c[0]).join(",");
            const r = await call("index", "index_highfreq_quotes", {
                symbols: symbols,
                indicators: "最新价,涨跌幅,成交额",
                data_mode: "real_time"
            });
            const d = parseResp(r.data?.result?.content?.[0]?.text);
            if (d) sectorDataRaw.push(d);
            else console.error("  ⚠️ 组" + (i+1) + "返回为空");
        } catch (e) {
            errors.push("板块查询组" + (i + 1) + ": " + e.message);
        }
    }

    // ===== Phase 3: 热门概念板块（从行业查询结果中提取） =====
    // HOT_CONCEPT_CODES 已合并到 Phase 2 查询中，从结果中提取概念板块数据
    let conceptData = null;
    const conCodes = new Set(HOT_CONCEPT_CODES.map(c => c[0]));
    const conNameMap = Object.fromEntries(HOT_CONCEPT_CODES);
    const allConceptRows = [];
    const allConceptMap = {};
    for (const block of sectorDataRaw) {
        const rows = (block.tables || []).slice(1);
        for (const row of rows) {
            if (conCodes.has(row[0])) {
                allConceptRows.push(row);
                allConceptMap[row[0]] = conNameMap[row[0]] || block.sympolMap?.[row[0]] || row[1] || row[0];
            }
        }
    }
    if (allConceptRows.length > 0) {
        // 去重（按代码取最后一条）
        const deduped = new Map();
        for (const row of allConceptRows) deduped.set(row[0], row);
        const header = sectorDataRaw[0]?.tables?.[0] || ["代码","简称","时间","最新价","涨跌幅","成交额"];
        conceptData = {
            sympolMap: allConceptMap,
            tables: [header, ...deduped.values()]
        };
    }

    // ===== Phase 4: 收集板块实时数据（用于后续分析） =====
    const nameMap2 = {};
    for (const s of SECTOR_CODES) nameMap2[s[0]] = s[1];
    const allSectors = [];
    for (const block of sectorDataRaw) {
        const rows = (block.tables || []).slice(1);
        for (const row of rows) {
            allSectors.push({
                code: row[0],
                name: nameMap2[row[0]] || block.sympolMap?.[row[0]] || row[1] || row[0],
                change: parseFloat(row[4]) || 0,
                amount: parseFloat(row[5]) || 0
            });
        }
    }
    const seen = new Set();
    const uniqueSectors = [];
    for (const s of allSectors) {
        if (!seen.has(s.code)) { seen.add(s.code); uniqueSectors.push(s); }
    }

    // ===== Phase 5: 板块历史数据 + 指数趋势 =====
    console.error("📡 查询板块5日历史数据（轮动追踪）...");
    const sectorHistory = await querySector5dData(SECTOR_CODES);
    console.error("📡 查询指数20日趋势...");
    const indexTrend = await queryIndexTrend();

    // ===== Phase 6: 板块轮动、资金流向、综合评分 =====
    console.error("📡 计算板块轮动分析与综合评分...");
    let shRow, szRow, cybRow;
    const rotation = analyzeSectorRotation(sectorHistory, uniqueSectors);
    const fundFlow = analyzeFundFlow(sectorHistory, uniqueSectors);
    const sectorScores = computeSectorScores(sectorHistory, rotation, fundFlow, uniqueSectors);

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
    console.log("=".repeat(62));

    // --- 一、主要指数 ---
    if (indices.data) {
        const idxMap = indices.data.sympolMap || {};
        const rows = (indices.data.tables || []).slice(1);
        shRow = rows.find(r => r[0] === "000001.SH");
        szRow = rows.find(r => r[0] === "399001.SZ");
        cybRow = rows.find(r => r[0] === "399006.SZ");

        const aShareCodes = new Set(["000001.SH","399001.SZ","399006.SZ","000688.SH","000300.SH","000922.CSI","H30269.CSI","CI005003.CI"]);
        const hkOverseasCodes = new Set(["HSTECH.HK","H30533.CSI"]);
        const aShareRows = rows.filter(r => aShareCodes.has(r[0]));
        const hkRows = rows.filter(r => hkOverseasCodes.has(r[0]));

        const fmtRow = (row) => {
            const name = (idxMap[row[0]] || row[1] || row[0]).padEnd(8);
            const price = fmtPrice(row[3]).padEnd(10);
            const chg = fmtPct(row[4]).padEnd(10);
            const amt = fmtAmt(row[5]).padEnd(10);
            const swing = row[12] ? fmtPct(row[12]) : "—";
            const high = fmtPrice(row[6]).padEnd(9);
            const low = fmtPrice(row[7]).padEnd(9);
            return `  ${icon(row[4])} ${name} ${price} ${chg} ${amt} ${swing.padEnd(8)} ${high} ${low}`;
        };

        console.log("\n━━━ 一、主要指数行情 ━━━\n");

        // ── A股指数 ──
        console.log("  【A股指数】");
        const hdr = ["指数", "最新价", "涨跌幅", "成交额", "振幅", "最高", "最低"];
        console.log("  " + hdr.join("    "));
        console.log("  " + "-".repeat(58));
        for (const row of aShareRows) console.log(fmtRow(row));

        // ── 港股及海外指数 ──
        if (hkRows.length > 0) {
            console.log("");
            console.log("  【港股及海外指数】");
            console.log("  " + hdr.join("    "));
            console.log("  " + "-".repeat(58));
            for (const row of hkRows) console.log(fmtRow(row));

            // 港股/海外指数综合点评
            const sortedHk = hkRows
                .map(r => ({ code: r[0], name: idxMap[r[0]] || r[1] || r[0], change: parseFloat(r[4]) || 0 }))
                .sort((a, b) => b.change - a.change);
            const hkAvg = (sortedHk.reduce((s, x) => s + x.change, 0) / sortedHk.length).toFixed(2);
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
            const c = parseInt(cybRow?.[idx]) || 0;
            return a + b + c;
        };
        const up = calc(8);
        const down = calc(9);
        const limitUp = calc(10);
        const limitDown = calc(11);
        const total = up + down;

        console.log(`  📈 上涨 ${up} 家    📉 下跌 ${down} 家    📊 总计 ${total} 家`);
        console.log(`  🚀 涨停 ${limitUp} 家    💧 跌停 ${limitDown} 家`);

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
        }
    }

    // --- 三、行业板块 ---
    console.log("\n━━━ 三、行业板块分析（涨跌幅 & 资金活跃度）━━━\n");

    // 排序（已从 Phase 4 提前计算）
    const byChg = [...uniqueSectors].filter(s => s.change !== 0).sort((a, b) => b.change - a.change);
    const byAmt = [...uniqueSectors].filter(s => s.amount > 0).sort((a, b) => b.amount - a.amount);

    if (byChg.length > 0) {
        console.log("  【涨幅 TOP5】            【跌幅 TOP5】            【资金活跃 TOP5】");
        console.log("  " + "-".repeat(62));
        const topCount = Math.min(5, byChg.length);
        for (let i = 0; i < topCount; i++) {
            const up = byChg[i];
            const dn = byChg[byChg.length - 1 - i];
            const act = byAmt[i];

            const upStr = `${icon(up.change)} ${up.name.padEnd(10)} ${fmtPct(up.change).padEnd(8)}`;
            const dnStr = `${icon(dn.change)} ${dn.name.padEnd(10)} ${fmtPct(dn.change).padEnd(8)}`;
            const actStr = `🔥 ${act.name.padEnd(10)} ${fmtAmt(act.amount).padEnd(8)}`;
            console.log(`  ${upStr}  ${dnStr}  ${actStr}`);
        }

        console.log("\n  【💡 板块资金流向研判】");
        if (byAmt[0]) {
            const top = byAmt[0];
            if (top.change > 0.5) {
                console.log(`   ✅ "${top.name}" 成交额最大且大涨 ${fmtPct(top.change)}，资金主动流入，主力看多！`);
            } else if (top.change > 0) {
                console.log(`   ✅ "${top.name}" 成交额最大且微涨 ${fmtPct(top.change)}，资金温和流入`);
            } else if (top.change > -1) {
                console.log(`   ⚠️ "${top.name}" 成交额最大但跌 ${fmtPct(top.change)}，多空分歧较大，资金博弈中`);
            } else {
                console.log(`   💧 "${top.name}" 成交额最大且跌 ${fmtPct(top.change)}，放量下跌，主力资金流出压力大`);
            }
        }

        if (byChg[0] && byChg[byChg.length - 1]) {
            const spread = (byChg[0].change - byChg[byChg.length - 1].change).toFixed(2);
            console.log(`   📊 板块分化度：最强"${byChg[0].name}"(${fmtPct(byChg[0].change)}) vs 最弱"${byChg[byChg.length - 1].name}"(${fmtPct(byChg[byChg.length - 1].change)})，相差 ${spread} 个百分点`);
            if (parseFloat(spread) > 6) {
                console.log(`   ⚡ 板块分化极其显著，结构性行情突出，注意轮动节奏`);
            } else if (parseFloat(spread) > 3) {
                console.log(`   ⚡ 板块分化明显，资金在不同行业间快速切换`);
            } else {
                console.log(`   ➖ 板块分化较小，市场整体方向一致`);
            }
        }
    }

    // --- 📌 热门概念板块追踪 ---
    if (conceptData) {
        const conMap = conceptData.sympolMap || {};
        const conRows = (conceptData.tables || []).slice(1);

        console.log("\n━━━ 📌 热门概念板块追踪 ━━━\n");
        console.log("  " + "板块名称".padEnd(16) + "最新价".padEnd(12) + "涨跌幅".padEnd(10) + "成交额");
        console.log("  " + "-".repeat(48));

        for (const row of conRows) {
            const name = (conMap[row[0]] || row[1] || row[0]).padEnd(12);
            const price = fmtPrice(row[3]).padEnd(10);
            const chg = fmtPct(row[4]);
            const amt = fmtAmt(row[5]).padEnd(10);
            const chgVal = parseFloat(row[4]) || 0;
            const ic = icon(chgVal);
            console.log(`  ${ic} ${name} ${price} ${chg.padEnd(10)} ${amt}`);
        }

        // 概念板块综合点评
        const sortedCon = conRows
            .map(r => ({ name: conMap[r[0]] || r[1] || r[0], change: parseFloat(r[4]) || 0 }))
            .sort((a, b) => b.change - a.change);

        if (sortedCon.length > 0) {
            const best = sortedCon[0];
            const worst = sortedCon[sortedCon.length - 1];
            console.log(`\n  💡 最强"${best.name}"(${fmtPct(best.change)})  最弱"${worst.name}"(${fmtPct(worst.change)})`);
            if (best.change > 0 && worst.change < 0) {
                console.log(`  ⚡ 概念板块分化明显，结构性机会与风险并存`);
            } else if (best.change < 0) {
                console.log(`  💧 热门概念全线回调，短期注意回避`);
            } else {
                console.log(`  ✅ 热门概念整体偏强，市场热点集中`);
            }
        }
    }

    // --- 四、综合研判 ---
    console.log("\n━━━ 四、综合研判 ━━━\n");

    if (shRow) {
        const shChg = parseFloat(shRow[4]) || 0;
        const shAmt = parseFloat(shRow[5]) || 0;

        // 趋势判断
        let trend;
        if (shChg > 1.5) trend = "🔴 强势上涨，多头行情延续";
        else if (shChg > 0.5) trend = "🟢 震荡上行，趋势偏多";
        else if (shChg >= 0) trend = "🟡 窄幅震荡，多空平衡";
        else if (shChg > -1) trend = "🔶 小幅回调，属于正常调整范围";
        else trend = "🔴 明显下跌，注意风险控制，观望为主";
        console.log(`  📍 趋势研判: ${trend}`);

        // 量能判断
        const shAmtYi = shAmt / 1e8;
        let volume;
        if (shAmtYi > 6000) volume = "放量（>" + shAmtYi.toFixed(0) + "亿），交投活跃";
        else if (shAmtYi > 4000) volume = "正常水平（" + shAmtYi.toFixed(0) + "亿）";
        else volume = "缩量（<" + shAmtYi.toFixed(0) + "亿），市场观望情绪较浓";
        console.log(`  📍 量能分析: ${volume}`);

        // 振幅判断
        const swing = parseFloat(shRow[12]);
        if (swing) {
            if (swing > 2) console.log(`  📍 振幅 ${swing.toFixed(2)}%，盘中波动较大，多空争夺激烈`);
            else if (swing > 1) console.log(`  📍 振幅 ${swing.toFixed(2)}%，盘中存在一定波动`);
            else console.log(`  📍 振幅 ${swing.toFixed(2)}%，盘中走势相对平稳`);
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

    // ── 生成投资建议（需要 shRow 已赋值） ──
    const shChg_val = parseFloat(shRow?.[4]) || 0;
    const marketWidth_total = (parseInt(shRow?.[8]) || 0) + (parseInt(szRow?.[8]) || 0) + (parseInt(cybRow?.[8]) || 0)
        + (parseInt(shRow?.[9]) || 0) + (parseInt(szRow?.[9]) || 0) + (parseInt(cybRow?.[9]) || 0);
    const recommendations = generateSectorRecommendations(sectorScores, shChg_val, marketWidth_total);

    // ── 五、板块轮动追踪（多周期动量分析） ──
    console.log("\n━━━ 五、板块轮动追踪（多周期动量） ━━━\n");

    if (rotation && rotation.composite.length > 0) {
        console.log("  📊 板块5日动量排名（含实时对比）:\n");
        console.log(`  ${"排名".padEnd(6)} ${"板块".padEnd(12)} ${"5日涨跌".padEnd(10)} ${"今日实时".padEnd(10)} ${"动量趋势".padEnd(16)}`);
        console.log("  " + "-".repeat(54));
        const topN = Math.min(8, rotation.composite.length);
        for (let i = 0; i < topN; i++) {
            const s = rotation.composite[i];
            const d5 = fmtPct(s.change5d);
            const rt = fmtPct(s.realtime);
            console.log(`  ${String(i+1).padEnd(6)} ${s.name.padEnd(12)} ${d5.padEnd(10)} ${rt.padEnd(10)} ${s.momentum.padEnd(16)}`);
        }

        console.log(`\n  🌊 轮动信号: ${rotation.rotationSignal}`);

        // 底部板块（最弱）
        console.log(`\n  ⚠️ 弱势板块（5日跌幅最大）:`);
        const botN = Math.min(3, rotation.bottomSectors.length);
        for (let i = 0; i < botN; i++) {
            const s = rotation.bottomSectors[i];
            console.log(`     ${s.name}（5日:${fmtPct(s.change5d)} / 今日:${fmtPct(s.realtime)}）— ${s.momentum}`);
        }
    } else {
        console.log("  ⚠️ 数据不足，无法分析板块轮动");
    }

    // ── 指数中期趋势（20日） ──
    if (indexTrend) {
        console.log("\n  📈 指数中期趋势（20日）:");
        const idxNames = { '000001.SH': '上证指数', '399006.SZ': '创业板指', '000300.SH': '沪深300' };
        for (const [code, defName] of Object.entries(idxNames)) {
            const data = indexTrend[code];
            if (data) {
                const icon20 = data.change20d > 0 ? '🟢' : '🔴';
                const vol20 = data.volume20d ? fmtAmt(data.volume20d) : '';
                console.log(`     ${icon20} ${data.name} 20日${fmtPct(data.change20d)}${vol20 ? ' 成交额' + vol20 : ''}`);
            }
        }
    }

    // 六、量价资金流向分析
    console.log("\n━━━ 六、量价资金流向分析 ━━━\n");

    if (fundFlow && fundFlow.length > 0) {
        const inflow = fundFlow.filter(s => s.flowScore >= 55);
        const outflow = fundFlow.filter(s => s.flowScore < 30);

        if (inflow.length > 0) {
            console.log("  🔥 资金流入信号:\n");
            console.log(`  ${"板块".padEnd(12)} ${"5日涨跌".padEnd(10)} ${"资金信号".padEnd(36)}`);
            console.log("  " + "-".repeat(58));
            for (const s of inflow.slice(0, 5)) {
                const chg = s.d5Change ? fmtPct(parseFloat(s.d5Change)) : '—';
                console.log(`  ${s.name.padEnd(12)} ${String(chg).padEnd(10)} ${s.flowSignal.padEnd(36)}`);
            }
        }

        if (outflow.length > 0) {
            console.log(`\n  💧 资金流出风险:\n`);
            console.log(`  ${"板块".padEnd(12)} ${"5日涨跌".padEnd(10)} ${"资金信号".padEnd(36)}`);
            console.log("  " + "-".repeat(58));
            for (const s of outflow.slice(0, 5)) {
                const chg = s.d5Change ? fmtPct(parseFloat(s.d5Change)) : '—';
                console.log(`  ${s.name.padEnd(12)} ${String(chg).padEnd(10)} ${s.flowSignal.padEnd(36)}`);
            }
        }

        if (inflow.length === 0 && outflow.length === 0) {
            console.log("  ➖ 无明显资金流入/流出信号，板块间资金相对均衡");
        }
    } else {
        console.log("  ⚠️ 数据不足，无法分析资金流向");
    }

    // ── 七、板块综合评分与投资建议 ──
    console.log("\n━━━ 七、板块综合评分与投资建议 ━━━\n");

    if (sectorScores && sectorScores.length > 0) {
        console.log("  📊 板块综合评分（满分100分）:\n");
        console.log(`  ${"评分".padEnd(6)} ${"板块".padEnd(12)} ${"5日动量".padEnd(10)} ${"今日强度".padEnd(10)} ${"资金流向".padEnd(10)} ${"活跃度".padEnd(8)} ${"综合评级".padEnd(16)}`);
        console.log("  " + "-".repeat(72));
        for (const s of sectorScores.slice(0, 10)) {
            const dShort = s.details.find(d => d.factor === '短期动量');
            const dRt = s.details.find(d => d.factor === '今日强度');
            const dFlow = s.details.find(d => d.factor === '资金流向');
            const dAct = s.details.find(d => d.factor === '盘中活跃');
            const shortScore = dShort ? dShort.score : '—';
            const rtScore = dRt ? dRt.score : '—';
            const flowScore = dFlow ? dFlow.score : '—';
            const actScore = dAct ? dAct.score : '—';
            console.log(`  ${String(s.totalScore).padStart(4).padEnd(6)} ${s.name.padEnd(12)} ${String(shortScore).padEnd(10)} ${String(rtScore).padEnd(10)} ${String(flowScore).padEnd(10)} ${String(actScore).padEnd(8)} ${s.rating}`);
        }

        // 投资建议
        if (recommendations) {
            console.log(`\n  🎯 总体策略:\n     ${recommendations.marketAdvice}`);
            console.log(`\n  📌 板块轮动判断:\n     ${recommendations.rotationAdvice}`);

            console.log(`\n  ✅ 建议关注（评分最高 TOP3）:`);
            console.log(recommendations.buyRecs);

            console.log(`\n  ⛔ 建议回避（评分最低 BOTTOM3）:`);
            console.log(recommendations.avoidRecs);

            const topCode = recommendations.top3[0]?.code;
            const topName = recommendations.top3[0]?.name;
            if (topCode) {
                console.log(`\n  💡 ${topName}板块的投资逻辑:`);
                const topS = sectorScores.find(s => s.code === topCode);
                if (topS) {
                    for (const d of topS.details) {
                        console.log(`     • ${d.factor}: ${d.desc}（+${d.score}分）`);
                    }
                }
            }
        }
    } else {
        console.log("  ⚠️ 数据不足，无法生成综合评分");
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
    console.log("   数据来源: 同花顺 iFinD MCP  | 不构成投资建议");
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
            return {
                name: idxMap[row[0]] || row[1] || row[0],
                price: fmtPrice(row[3]),
                change: parseFloat(row[4]) || 0,
                changePct: fmtPct(row[4]),
                amount: fmtAmt(row[5]),
                icon: icon(row[4]),
            };
        }).filter(Boolean);

        // 市场宽度
        const calcWidth = (idx) => (parseInt(shRow?.[idx]) || 0) + (parseInt(szRow?.[idx]) || 0) + (parseInt(cybRow?.[idx]) || 0);
        const up = calcWidth(8), down = calcWidth(9);
        const limitUp = calcWidth(10), limitDown = calcWidth(11);
        const total = up + down;
        const upRatio = total > 0 ? (up / total * 100).toFixed(1) : '—';
        const widthSentiment = parseFloat(upRatio) >= 60 ? '优' : parseFloat(upRatio) >= 40 ? '中性' : '弱';

        // 板块 TOP3
        const topSectors = (byChg || []).slice(0, 3).map(s => ({ name: s.name, change: fmtPct(s.change), amount: fmtAmt(s.amount) }));
        const flopSectors = (byChg || []).slice(-3).reverse().map(s => ({ name: s.name, change: fmtPct(s.change) }));
        const activeSectors = (byAmt || []).slice(0, 3).map(s => ({ name: s.name, amount: fmtAmt(s.amount) }));

        // 热门概念
        let conceptSummary = [];
        if (conceptData) {
            const conMap = conceptData.sympolMap || {};
            const conRows = (conceptData.tables || []).slice(1);
            conceptSummary = conRows.slice(0, 4).map(r => ({
                name: conMap[r[0]] || r[1] || r[0],
                change: fmtPct(r[4]),
                icon: icon(r[4]),
            }));
        }

        // 综合研判
        const shChg = parseFloat(shRow?.[4]) || 0;
        const shAmt = parseFloat(shRow?.[5]) || 0;
        const trend = shChg > 1.5 ? '🔴 强势上涨，多头行情延续' :
                      shChg > 0.5 ? '🟢 震荡上行，趋势偏多' :
                      shChg >= 0 ? '🟡 窄幅震荡' :
                      shChg > -1 ? '🟡 小幅回调，正常调整' :
                      '🔴 明显下跌，注意风控';
        const volume = shAmt > 6000e8 ? `🟡 放量（${(shAmt/1e8).toFixed(0)}亿）` :
                       shAmt > 4000e8 ? `🟢 正常（${(shAmt/1e8).toFixed(0)}亿）` :
                       `🟡 缩量（${(shAmt/1e8).toFixed(0)}亿）`;

        // HKT summary
        const hkRow = idxRows.find(r => r[0] === 'HSTECH.HK');
        const ciRow = idxRows.find(r => r[0] === 'H30533.CSI');
        let hkSummary = '';
        if (hkRow || ciRow) {
            const hk = parseFloat(hkRow?.[4]) || 0;
            const ci = parseFloat(ciRow?.[4]) || 0;
            const avg = ((hk + ci) / 2).toFixed(2);
            hkSummary = `🌏 港股/中概 ${avg > 0 ? '🟢' : '🔴'}（平均 ${avg}%）`;
        }

        // 评分建议
        const recommendStr = recommendations ?
            `${recommendations.marketAdvice}\n✅ 关注: ${recommendations.top3.map(s => s.name).join('/')}\n⛔ 回避: ${recommendations.bot3.map(s => s.name).join('/')}`
            : '';

        await sendFeishuCard({
            time: new Date().toLocaleString('zh-CN'),
            indices: indicesSummary,
            width: { up, down, limitUp, limitDown, total, upRatio, sentiment: widthSentiment },
            topSectors,
            flopSectors,
            activeSectors,
            concepts: conceptSummary,
            trend,
            volume,
            hkSummary,
            sectorRotation: rotation ? `${rotation.rotationSignal}\n${rotation.rotationDetail}` : '',
            recommendations: recommendStr,
            errors,
        });
    } else {
        console.error('ℹ️ 未配置 FEISHU_WEBHOOK_URL，跳过飞书推送');
    }
}

main().catch(console.error);
