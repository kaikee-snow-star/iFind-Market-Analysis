const { call } = require('./call-node.js');
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const { generateOpportunityAlerts } = require('./opportunity_alerts.js');
const { generateSentimentReport } = require('./market_sentiment.js');
const stockSdk = require('./stock_sdk_bridge.js');
const ashareBridge = require('./ashare_bridge.js');
const xueqiu = require('./xueqiu_data_source.js');
const { NAME_TO_SL } = xueqiu;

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

// 热门概念板块——通过 index_data 动态获取今日热点排名
// 不再使用硬编码列表，改为每日自动拉取 TOP N
const HOT_CONCEPT_CODES = []; // 将由动态查询结果填充

// ── 动态获取今日热门概念板块 TOP N ──
// 通过 index_data"同花顺概念板块今日涨跌幅排名"查询所有概念板块
// 按涨跌幅降序取 TOP N（含代码和名称），无需维护白名单
async function queryDynamicHotConcepts(topN = 10) {
    try {
        const r = await call("index", "index_data", {
            query: '同花顺概念板块今日涨跌幅排名'
        });
        const raw = r.data?.result?.content?.[0]?.text;
        if (!raw) return [];

        const p = JSON.parse(raw);
        if (p.code !== 1) return [];
        const text = p.data.text;
        if (!text) return [];

        const lines = text.split('\n');
        const tableLines = lines.filter(l => l.trim().startsWith('|'));
        const dataRows = tableLines.filter(l => !l.includes('证券代码') && !l.includes('---'));

        const concepts = [];
        for (const row of dataRows) {
            const cols = row.split('|').filter(c => c.trim());
            if (cols.length >= 4) {
                const code = cols[0].trim();
                const name = cols[1].trim();
                const chg = parseFloat(cols[3].trim());
                if (code.endsWith('.TI') && !isNaN(chg)) {
                    concepts.push({ code, name, change: chg });
                }
            }
        }

        concepts.sort((a, b) => b.change - a.change);
        const top = concepts.slice(0, topN);
        console.error(`  ✅ 动态获取 ${top.length} 个热门概念板块（从 ${concepts.length} 个中筛选）`);
        if (top.length > 0) {
            console.error(`      #1 ${top[0].name} ${top[0].change > 0 ? '+' : ''}${top[0].change.toFixed(2)}%`);
        }
        return top.map(c => [c.code, c.name]);
    } catch (e) {
        console.error('  ⚠️ 动态概念板块查询失败:', e.message);
        return [];
    }
}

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
                // 行业板块5日涨跌幅超过30%极不现实，直接丢弃
                if (Math.abs(change) > 30) {
                    console.error(`  ⚠️ 过滤异常数据: ${nameMap[code] || row[1] || code} 5日涨跌 ${change.toFixed(2)}%（不合理）`);
                    continue;
                }
                const volume = parseVolumeStr(row[4]);
                // 过滤异常成交量数据（某些板块/概念返回的成交额单位为"元"而非"亿"，导致解析为极小值）
                if (volume > 0 && volume < 1e7) {
                    console.error(`  ⚠️ 过滤异常数据: ${nameMap[code] || row[1] || code} 5日成交额异常（${volume}），疑似单位错误`);
                    continue;
                }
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
function analyzeSectorRotation(sectorHistory, realtimeSectors, market5dChange) {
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
            periods: sectorHistory[c].periods,
            // 板块相对强度 RS = 板块5日涨幅 - 大盘5日涨幅（超额收益）
            // RS > +3pp → 显著强于大盘（资金聚焦），RS < -3pp → 显著弱于大盘（资金流出）
            // 使用差值而非比值，避免大盘下跌时分母为负导致的符号混乱
            rs: market5dChange !== undefined
                ? (sectorHistory[c].d5Change - market5dChange)
                : null
        }))
        .sort((a, b) => b.change5d - a.change5d);

    // 添加RS信号分类
    for (const item of withData) {
        const { change5d, realtime, rs } = item;
        // 动量趋势判断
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

        // RS信号：超额收益为正说明跑赢大盘，为负说明跑输
        // RS单位 = 百分点(pp)，正值表示板块比大盘多涨/少跌
        if (rs !== null) {
            if (rs > 5) {
                item.rsSignal = '🔥 显著强于大盘（超额+' + rs.toFixed(1) + 'pp）';
            } else if (rs > 2) {
                item.rsSignal = '✅ 强于大盘（超额+' + rs.toFixed(1) + 'pp）';
            } else if (rs > -2) {
                item.rsSignal = '➖ 与大盘同步';
            } else if (rs > -5) {
                item.rsSignal = '⚠️ 弱于大盘（超额' + rs.toFixed(1) + 'pp）';
            } else {
                item.rsSignal = '❌ 显著弱于大盘（超额' + rs.toFixed(1) + 'pp）';
            }
        } else {
            item.rsSignal = '—';
        }
    }

    const top5 = withData.slice(0, 5);
    const bot5 = withData.slice(-5);
    const isRiskOn = top5.filter(s => s.change5d > 0).length >= 3;
    const growthSectors = ['电子','计算机','传媒','通信','电力设备','国防军工','医药生物'];
    const defSectors = ['银行','食品饮料','医药生物','煤炭','石油石化'];
    const isGrowth = top5.filter(s => growthSectors.includes(s.name)).length >= 2;
    const isDef = bot5.filter(s => defSectors.includes(s.name)).length >= 2;

    // 计算成长/防御板块今日实时平均表现（用于精准风格判断）
    // 纯5日动量判断会被"前期涨今日跌"的板块误导，必须叠加今日实时数据
    const growthWithRt = withData.filter(s => growthSectors.includes(s.name));
    const defWithRt = withData.filter(s => defSectors.includes(s.name));
    const avgGrowthRt = growthWithRt.length > 0
        ? growthWithRt.reduce((s, item) => s + item.realtime, 0) / growthWithRt.length : 0;
    const avgDefRt = defWithRt.length > 0
        ? defWithRt.reduce((s, item) => s + item.realtime, 0) / defWithRt.length : 0;

    // 叠加判断：今日实时优先，5日动量辅助
    let rotationSignal;
    // 检查TOP5中是否有消费/能源板块今日强势领涨
    const top5TodayStrong = top5.filter(s => s.realtime > 1.5);
    const top5DefStrong = top5.filter(s => s.realtime > 1.5 && defSectors.includes(s.name));

    if (avgGrowthRt > 0.5 && isGrowth) {
        // 成长板块今日普涨且5日动量TOP5有≥2个 → 真成长领涨
        rotationSignal = '成长风格占优，科技板块领涨';
    } else if (top5DefStrong.length >= 2 && avgGrowthRt < -0.5) {
        // 防御板块今日大涨（非单纯"护盘"）且成长重挫 → 消费/能源双主线进攻
        const leaders = top5DefStrong.slice(0, 2).map(s => s.name);
        const laggards = growthWithRt.filter(s => s.realtime < -3).slice(0, 2).map(s => s.name);
        rotationSignal = `消费（${leaders.join('、')}）领涨，科技（${laggards.join('、')}）延续暴跌，市场呈现极度分化格局`;
    } else if (avgDefRt > avgGrowthRt && avgGrowthRt < -0.5) {
        // 成长板块今日平均跌超0.5%且防御表现更好 → 防御占优，科技重挫
        rotationSignal = '防御风格占优，资金趋于保守，科技板块整体承压';
    } else if (isDef) {
        rotationSignal = '防御风格占优，资金趋于保守';
    } else if (isGrowth) {
        rotationSignal = '成长风格占优，但板块内部分化明显';
    } else {
        rotationSignal = '风格分化，关注结构性机会';
    }

    // 今日暴跌(rtChange<-3)板块应从"最强"中剔除并单独标注
    const top5Filtered = top5.filter(s => (s.realtime || 0) >= -3);
    const top5Crashed = top5.filter(s => (s.realtime || 0) < -3);
    let detailStr = `5日最强: ${top5Filtered.length > 0 ? top5Filtered.map(s => `${s.name}(${(s.change5d).toFixed(1)}%)`).join('、') : '无'}`;
    if (top5Crashed.length > 0) {
        detailStr += `；⚠️ ${top5Crashed.map(s => `${s.name}虽5日+${s.change5d.toFixed(1)}%但今日暴跌${Math.abs(s.realtime).toFixed(2)}%已转弱`).join('、')}`;
    }

    return {
        composite: withData,
        topSectors: top5,
        bottomSectors: bot5,
        rotationSignal,
        rotationDetail: detailStr
    };
}

/**
 * 检测风格切换（成长/防御切换）
 *
 * 核心洞察：当5日防御强势 + 今日成长暴涨、防御补跌 = 风格切换发生。
 * 此时5日动量评分完全失效，必须用今日实时数据 override 结论。
 *
 * 判断逻辑：
 * 1. 计算成长板块（电子/计算机/通信/电力设备等）vs 防御（银行/食品/煤炭等）
 * 2. 今日成长平均涨 - 防御平均涨 > 3pp
 * 3. 5日趋势相反：防御5日表现 > 成长5日表现
 * 4. 排除"全面暴涨"（防御不跌）——那是增量资金入场，非切换
 *
 * @param {Array} uniqueSectors - 今日板块实时数据 [{name, change, amount}]
 * @param {Object} sectorHistory - 板块5日历史数据 {slCode: {name, periods: {5: {change}}}}
 * @returns {Object|null} 风格切换信息或 null
 */
function detectStyleSwitch(uniqueSectors, sectorHistory) {
    const GROWTH = new Set(['电子','计算机','通信','传媒','电力设备','国防军工','医药生物','机械设备','有色金属']);
    const DEFENSE = new Set(['银行','食品饮料','煤炭','石油石化','钢铁','交通运输','房地产','商贸零售','基础化工']);

    // 匹配同时有今日实时 + 5日历史数据的行业
    const matched = [];
    for (const s of uniqueSectors) {
        if (!GROWTH.has(s.name) && !DEFENSE.has(s.name)) continue;
        const slCode = NAME_TO_SL[s.name];
        const hist = slCode ? sectorHistory[slCode] : null;
        const d5 = hist?.periods?.[5]?.change;
        if (d5 === undefined || d5 === null) continue;
        matched.push({ name: s.name, todayChg: s.change || 0, d5Chg: d5, amount: s.amount || 0 });
    }
    if (matched.length < 4) return null;

    const growth = matched.filter(s => GROWTH.has(s.name));
    const defense = matched.filter(s => DEFENSE.has(s.name));
    if (growth.length < 2 || defense.length < 2) return null;

    const avgGrowthToday = growth.reduce((s, x) => s + x.todayChg, 0) / growth.length;
    const avgDefToday = defense.reduce((s, x) => s + x.todayChg, 0) / defense.length;
    const avgGrowth5d = growth.reduce((s, x) => s + x.d5Chg, 0) / growth.length;
    const avgDef5d = defense.reduce((s, x) => s + x.d5Chg, 0) / defense.length;

    const todaySpread = avgGrowthToday - avgDefToday;
    const d5Spread = avgGrowth5d - avgDef5d;
    const switchIntensity = todaySpread - d5Spread;

    // 领涨驱动检测：单个成长板块极度强势触发
    // 注：amount 条件在 MCP 不可用时为 0（行业数据降级），故仅以涨幅+强度判断
    const growthSorted = [...growth].sort((a, b) => b.todayChg - a.todayChg);
    const leaderGrowth = growthSorted[0] || null;
    const hasStrongGrowthLeader = leaderGrowth && leaderGrowth.todayChg > 4.5;

    // 全面暴涨（防御不跌甚至涨）——增量资金入场，非切换
    const isBroadRally = avgDefToday > -0.5 && avgGrowthToday > 1.8;

    // ── 防御→进攻切换判定 ──
    // 核心：成长板块今日表现显著优于防御板块，且5日趋势相反（防御曾领涨）
    // 注：不要求 avgDefToday < -1，因为部分"防御"板块（如基础化工）会跟着涨，
    //    且 MCP 数据缺口导致某些板块今日=0 拉高均值。
    //    改用 todaySpread（成长-防御 实时差距）作为主要信号。
    //    同时不依赖 amount 条件（MCP 行业数据失败时为 0）。
    let isDefenseToOffense = false;
    if (!isBroadRally && avgDef5d > avgGrowth5d && todaySpread > 2.5) {
        // 条件A：持续领先的成长龙头（>4.5%）+ 5日防御 > 成长 = 明确切换
        if (hasStrongGrowthLeader) {
            isDefenseToOffense = true;
        }
        // 条件B：成长全面碾压（avg > 2%）+ 差距 > 3.5pp（防御被大幅抽血）
        if (avgGrowthToday > 2 && todaySpread > 3.5) {
            isDefenseToOffense = true;
        }
    }
    // 全面暴涨但成长明显更强 → 也是进攻信号（增量入场）
    if (isBroadRally && hasStrongGrowthLeader && todaySpread > 2) {
        isDefenseToOffense = true;
    }

    // 进攻→防御切换：防御今日走强 > 成长今日走弱, 且5日成长 > 防御
    const isOffenseToDefense = avgDefToday > 1.5 && avgGrowthToday < -1 && avgGrowth5d > avgDef5d;

    if (!isDefenseToOffense && !isOffenseToDefense && switchIntensity < 5) return null;

    // 今日领涨板块 TOP3
    const todayRanked = [...uniqueSectors]
        .filter(s => NAME_TO_SL[s.name] && sectorHistory[NAME_TO_SL[s.name]]?.periods?.[5]?.change !== undefined)
        .sort((a, b) => (b.change || 0) - (a.change || 0));
    const top3Today = todayRanked.slice(0, 3).map(s =>
        `${s.name}(${s.change > 0 ? '+' : ''}${(s.change || 0).toFixed(2)}%)`
    );

    // 5日领涨板块 TOP3（用于对比凸显切换）
    const d5Ranked = [...todayRanked].sort((a, b) => {
        const aD5 = sectorHistory[NAME_TO_SL[a.name]]?.periods?.[5]?.change || 0;
        const bD5 = sectorHistory[NAME_TO_SL[b.name]]?.periods?.[5]?.change || 0;
        return bD5 - aD5;
    });
    const top3D5 = d5Ranked.slice(0, 3).map(s => {
        const d5 = sectorHistory[NAME_TO_SL[s.name]]?.periods?.[5]?.change || 0;
        return `${s.name}(${d5 > 0 ? '+' : ''}${d5.toFixed(2)}%)`;
    });

    // 确认领涨强度：领涨板块成交额巨大（>500亿）或涨幅极强（>5%，MCP降级时代替）
    // 注：MCP 行业数据降级时 amount=0，使用 change（今日涨跌幅）作为成交确认的代理指标
    const leader = todayRanked[0] || null;
    const leaderConfirmed = leader && (leader.amount > 5e10 || leader.change > 5);

    return {
        isSwitch: isDefenseToOffense || isOffenseToDefense,
        switchDirection: isDefenseToOffense ? 'defense_to_offense' : 'offense_to_defense',
        switchIntensity: Math.round(switchIntensity * 10) / 10,
        avgGrowthToday: Math.round(avgGrowthToday * 100) / 100,
        avgDefToday: Math.round(avgDefToday * 100) / 100,
        avgGrowth5d: Math.round(avgGrowth5d * 100) / 100,
        avgDef5d: Math.round(avgDef5d * 100) / 100,
        isBroadRally,
        leaderConfirmed,
        todayLeader: leader,
        todayTop3: top3Today,
        d5Top3: top3D5,
        signal: isDefenseToOffense
            ? '防御→进攻切换确认'
            : (isOffenseToDefense ? '进攻→防御切换确认' : ''),
    };
}

// ── 量价资金流向分析（基于5日成交额 + 实时成交额）+ 涨跌预测 ──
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
        const rtChange = realtimeSector?.change ?? null;

        let flowSignal, flowScore, volRatio = null;
        const hasVolume = d5Vol > 0 && realtimeAmt > 0;

        if (hasVolume) {
            // 计算5日日均成交额 vs 今日实时成交额占比
            const dailyAvg5 = d5Vol / 5;
            volRatio = Math.round((realtimeAmt / dailyAvg5) * 100) / 100; // 今日成交额 / 5日均量（保留2位小数）

            // 量价配合判断
            if (d5Change > 0 && volRatio > 1.3) {
                flowSignal = '🔥 资金大幅流入（价涨量增）';
                flowScore = 90;
            } else if (d5Change > 0 && volRatio > 1.0) {
                flowSignal = '✅ 资金温和流入（量价配合）';
                flowScore = 70;
            } else if (d5Change > 0) {
                flowSignal = '➖ 价涨量平，资金平稳流入';
                flowScore = 55;
            } else if (d5Change < -1 && volRatio > 1.3) {
                flowSignal = '💧 资金恐慌流出（放量下跌）';
                flowScore = 10;
            } else if (d5Change < -0.5 && volRatio > 1.1) {
                flowSignal = '🔴 资金流出（放量下跌）';
                flowScore = 20;
            } else if (d5Change < -1 && volRatio < 0.8) {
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

        // ── 基于资金流向的综合涨跌预测 ──
        const prediction = predictDirection(flowScore, volRatio, d5Change, rtChange);

        results.push({
            code, name,
            period5: d5,
            d5Change: d5Change.toFixed(2),
            rtChange,
            flowSignal, flowScore,
            volRatio,
            hasVolume,
            prediction
        });
    }

    results.sort((a, b) => b.flowScore - a.flowScore);
    return results;
}

/**
 * 基于资金流向多因子综合判断板块涨跌方向
 *
 * @param {number} flowScore - 资金流向评分 (0-100)
 * @param {number|null} volRatio - 量比 (今日成交额/5日均量)
 * @param {number} d5Change - 5日涨跌幅(%)
 * @param {number|null} rtChange - 今日实时涨跌幅(%)
 * @returns {Object} { direction, label, confidence, reason }
 */
function predictDirection(flowScore, volRatio, d5Change, rtChange) {
    // 因子1: 资金流向评分 → 多空基础
    const flowBull = flowScore >= 70;
    const flowNeutral = flowScore >= 40 && flowScore < 70;
    const flowBear = flowScore < 40;

    // 因子2: 量比 → 量能确认
    const volConfirmed = volRatio !== null && volRatio > 1.2;   // 放量确认方向
    const volShrinking = volRatio !== null && volRatio < 0.85;  // 缩量
    const volNormal = !volConfirmed && !volShrinking;

    // 因子3: 5日动量趋势
    const momentumUp = d5Change > 1.5;
    const momentumDown = d5Change < -1.5;

    // 因子4: 今日实时涨跌
    const todayUp = rtChange !== null && rtChange > 0.5;
    const todayDown = rtChange !== null && rtChange < -0.5;

    // ── 看涨条件 ──
    // 条件1: 资金大幅流入 + (放量确认或上涨)
    if (flowBull && volConfirmed && (momentumUp || todayUp)) {
        return { direction: 'up', label: '📈 看涨', confidence: '高',
            reason: '资金大幅流入+放量确认+趋势向上，多头强势' };
    }
    // 条件2: 资金温和流入 + 5日动量向上 + 今日不跌
    if (flowScore >= 60 && volConfirmed && momentumUp && !todayDown) {
        return { direction: 'up', label: '📈 看涨', confidence: '中高',
            reason: '资金持续流入+量价配合，趋势健康' };
    }
    // 条件3: 缩量止跌（抛压衰竭，酝酿反弹）
    if (flowBear && volShrinking && momentumDown && (todayUp || (rtChange !== null && rtChange > -0.3))) {
        return { direction: 'up', label: '📈 看涨', confidence: '低',
            reason: '缩量止跌，抛压衰竭，可能酝酿反弹' };
    }

    // ── 看跌条件 ──
    // 条件1: 资金恐慌流出 + 放量下跌
    if (flowScore <= 20 && volConfirmed && (momentumDown || todayDown)) {
        return { direction: 'down', label: '📉 看跌', confidence: '高',
            reason: '资金恐慌流出+放量下跌，空头主导' };
    }
    // 条件2: 资金流出 + 放量
    if (flowBear && volConfirmed && !momentumUp) {
        return { direction: 'down', label: '📉 看跌', confidence: '中',
            reason: '资金流出+放量，抛压较大' };
    }
    // 条件3: 放量滞涨（高位换手见顶）
    if (flowNeutral && volConfirmed && momentumUp && todayDown) {
        return { direction: 'down', label: '📉 看跌', confidence: '中',
            reason: '高位放量回调，获利盘兑现' };
    }
    // 条件4: 动量向下 + 放量下跌
    if (flowBear && volNormal && momentumDown && todayDown) {
        return { direction: 'down', label: '📉 看跌', confidence: '中',
            reason: '趋势向下+今日继续下跌，弱势延续' };
    }

    // ── 震荡/观望条件 ──
    // 缩量横盘/量价平稳 → 观望
    if (flowNeutral && volShrinking) {
        return { direction: 'neutral', label: '➖ 观望', confidence: '低',
            reason: '缩量横盘，方向不明' };
    }
    if (flowNeutral && volNormal) {
        return { direction: 'neutral', label: '➖ 震荡', confidence: '低',
            reason: '量价平稳，无明确方向信号' };
    }
    // 价涨量缩（顶背离）
    if (flowNeutral && volShrinking && momentumUp) {
        return { direction: 'neutral', label: '➖ 观望', confidence: '中',
            reason: '价涨量缩出现顶背离，上涨动力衰减' };
    }
    // 缩量下跌但未止跌
    if (flowBear && volShrinking && momentumDown && !todayUp) {
        return { direction: 'neutral', label: '➖ 观望', confidence: '低',
            reason: '缩量下跌中，等待止跌信号' };
    }

    // 默认：震荡
    return { direction: 'neutral', label: '➖ 震荡', confidence: '低',
        reason: '多因子信号不明确，建议观望' };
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

        // 6) 当日暴跌惩罚：跌幅>3%扣10分（防止5日动量虚高掩盖当日出货风险）
        if (rtChange < -3) {
            totalScore -= 10;
            details.push({ factor: '当日暴跌', score: '-10', desc: `${rtChange.toFixed(2)}%，扣10分` });
        }

        // 7) 多空反转惩罚：5日涨>2%但今日暴跌>3%（高位反转信号，扣15分）
        if (d5Change > 2 && rtChange < -3) {
            totalScore -= 15;
            details.push({ factor: '多空反转', score: '-15', desc: `5日+${d5Change.toFixed(1)}%但今日${rtChange.toFixed(1)}%，高位反转信号` });
        }

        // 评级
        let rating;
        if (totalScore >= 72) rating = '🔥 强烈关注';
        else if (totalScore >= 55) rating = '✅ 可以关注';
        else if (totalScore >= 40) rating = '➖ 中性观望';
        else if (totalScore >= 25) rating = '⚠️ 谨慎回避';
        else rating = '❌ 建议回避';

        // 高位回调降档：5日动量虽高但今日转弱，不宜"强烈关注"
        if (rating === '🔥 强烈关注' && rotItem?.momentum?.includes('高位回调')) {
            rating = '✅ 可以关注';
        }

        // 高位补跌降档：高位回调+当日暴跌>3% → 降为观望，防止诱导抄底
        if (rating === '✅ 可以关注' && rtChange < -3 && rotItem?.momentum?.includes('高位回调')) {
            rating = '➖ 中性观望';
        }

        // 无成交量数据降档：量价判断缺乏核心依据，评分权重打折
        if (flowItem && !flowItem.hasVolume && totalScore >= 55) {
            totalScore -= 12;  // 无成交量数据扣12分
            // 根据降分后总分重新评定级
            if (totalScore >= 72) rating = '🔥 强烈关注';
            else if (totalScore >= 55) rating = '✅ 可以关注';
            else if (totalScore >= 40) rating = '➖ 中性观望';
            else if (totalScore >= 25) rating = '⚠️ 谨慎回避';
            else rating = '❌ 建议回避';
        }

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

    // ── 补充：API数据异常时，加入有实时数据但5日数据缺失的强势板块 ──
    if (realtimeSectors) {
        const existingCodes = new Set(scores.map(s => s.code));
        for (const rt of realtimeSectors) {
            if (existingCodes.has(rt.code)) continue;
            // 只有当日涨幅>1%或成交额较大的板块才纳入（避免过多弱势板块充斥评分表）
            if (rt.change < 1 && rt.amount < 5e10) continue;

            const flowItem = fundFlow?.find(s => s.code === rt.code);
            let totalScore = 0;
            const details = [];
            const rtChange = rt.change || 0;

            // 5日数据缺失 → 短期动量给基础分10分并标注
            details.push({ factor: '短期动量', score: '10', desc: '无5日数据（API异常）' });
            totalScore += 10;

            // 今日实时强度 - 15分
            const rtScore = Math.min(15, Math.max(0, (rtChange / 3 + 1) * 7));
            details.push({ factor: '今日强度', score: rtScore.toFixed(0), desc: `${rtChange > 0 ? '+' : ''}${rtChange.toFixed(2)}%` });
            totalScore += rtScore;

            // 动量排名 - 基础分7分（无法参与排序）
            details.push({ factor: '动量排名', score: '7', desc: '数据缺失' });
            totalScore += 7;

            // 资金流向 - 30分
            const flowScore = flowItem ? (flowItem.flowScore / 100) * 30 : (rtChange > 2 ? 24 : rtChange > 1 ? 18 : 15);
            const flowDesc = flowItem?.flowSignal || (rtChange > 0 ? '实时走强' : '—');
            details.push({ factor: '资金流向', score: flowScore.toFixed(0), desc: flowDesc });
            totalScore += flowScore;

            // 盘中活跃度 - 15分，基于当日成交额估算
            const hugeAmt = rt.amount > 3e11;
            const bigAmt = rt.amount > 1e11;
            const midAmt = rt.amount > 3e10;
            const actScore = hugeAmt ? 13 : bigAmt ? 11 : midAmt ? 8 : 5;
            details.push({ factor: '盘中活跃', score: actScore.toFixed(0), desc: hugeAmt || bigAmt ? '活跃' : '正常' });
            totalScore += actScore;

            // 评级：连续大涨（>3%）可突破上限到"强烈关注"
            // 单日大涨但5日数据缺失有脉冲风险，但持续强势值得关注
            let rating;
            if (rtChange > 3) {
                rating = '🔥 强烈关注';
            } else if (totalScore >= 65) {
                rating = '✅ 可以关注';
            } else if (totalScore >= 43) {
                rating = '➖ 中性观望';
            } else if (totalScore >= 28) {
                rating = '⚠️ 谨慎回避';
            } else {
                rating = '❌ 建议回避';
            }

            // 无成交量数据降档（rt.amount=0 或极小，无法判断量价配合）
            if (rt.amount < 1e8 && totalScore >= 55) {
                totalScore -= 12;
                // 根据降分后总分重新评定级
                if (totalScore >= 72) rating = '🔥 强烈关注';
                else if (totalScore >= 65) rating = '✅ 可以关注';
                else if (totalScore >= 43) rating = '➖ 中性观望';
                else if (totalScore >= 28) rating = '⚠️ 谨慎回避';
                else rating = '❌ 建议回避';
            }

            scores.push({
                code: rt.code, name: rt.name,
                totalScore: totalScore.toFixed(1), rating, details,
                momentum: '今日强势', flowSignal: flowDesc,
                realtimeChange: rt.change
            });
        }
    }

    scores.sort((a, b) => parseFloat(b.totalScore) - parseFloat(a.totalScore));
    return scores;
}

function generateSectorRecommendations(scores, shChg, marketWidth, upRatio, limitDown, rotation) {
    if (!scores || !scores.length) return null;

    const top3 = scores.slice(0, 3);
    const bot3 = scores.slice(-3);
    const strongCount = scores.filter(s => parseFloat(s.totalScore) >= 60).length;
    const weakCount = scores.filter(s => parseFloat(s.totalScore) < 30).length;

    // 总体策略（考虑涨跌比和跌停数）
    let marketAdvice;
    const breadthWeak = (upRatio !== undefined && upRatio < 40) || (limitDown !== undefined && limitDown > 100);
    if (shChg > 1 && strongCount >= 5 && !breadthWeak) {
        marketAdvice = '🟢 **进攻策略**：市场强势，聚焦评分最高的成长板块，适当提高仓位';
    } else if (shChg > 0 && strongCount >= 3 && !breadthWeak) {
        marketAdvice = '🟢 **稳健策略**：市场震荡偏强，精选优势板块，控制仓位在适中水平';
    } else if (breadthWeak) {
        marketAdvice = `🟡 **极端分化策略**：指数失真，全市场上涨仅${upRatio !== undefined ? upRatio.toFixed(0) : '?'}%，跌停${limitDown || '?'}家。仅限权重龙头，远离中小盘`;
    } else if (shChg > -1) {
        marketAdvice = '🟡 **防御策略**：市场震荡偏弱，降低仓位，聚焦防御性板块';
    } else {
        marketAdvice = '🔴 **避险策略**：市场明显下跌，以减仓/观望为主，等待企稳信号';
    }

    // 板块轮动预测（考虑市场宽度，避免极端分化时误判"机会多于风险"）
    const rotationAdvice = breadthWeak
        ? `当前市场呈现极端"一九分化"：权重龙头（${top3.map(s => s.name).join('、')}）趋势强劲，但中小盘/科技股跌停潮持续。机会集中在主线龙头，风险集中在非主线品种`
        : (strongCount > weakCount
            ? '当前市场机会多于风险，建议关注强势板块的持续性'
            : '当前市场风险大于机会，建议减少操作频率，等待趋势明朗');

    // 具体建议（含板块相对强度RR/超额收益数据）
    const _getSectorRR = (name) => {
        const rotItem = rotation?.composite?.find(r => r.name === name);
        if (rotItem && rotItem.rs !== null) return rotItem.rs;
        return null;
    };
    const buyRecs = top3.map(s => {
        const rr = _getSectorRR(s.name);
        const rrStr = rr !== null ? `超额${rr > 0 ? '+' : ''}${rr.toFixed(1)}pp` : '';
        return `${s.rating} **${s.name}**（${s.totalScore}分）${rrStr ? '— ' + rrStr : ''}— ${s.momentum}，${s.flowSignal}`;
    }).join('\n');

    const avoidRecs = bot3.map(s =>
        `${s.rating} **${s.name}**（${s.totalScore}分）— ${s.momentum}，${s.flowSignal}`
    ).join('\n');

    return { marketAdvice, rotationAdvice, buyRecs, avoidRecs, top3, bot3 };
}

// ── 热门板块量价走势分析与趋势预测 ──
/**
 * 分析热点板块的量价关系模式，并据此预测短期趋势走向。
 *
 * 量价关系是技术分析的核心，通过分析价格变动与成交量变化的关系，
 * 可以判断趋势的健康程度和持续性。
 *
 * 典型量价模式：
 * 1. 量价齐升（价涨量增）→ 强势延续，趋势健康
 * 2. 放量上攻（价大涨量暴增）→ 加速上涨，但警惕过热
 * 3. 价涨量缩 → 上涨动力不足，可能回调
 * 4. 价涨量平 → 温和上涨，趋势正常
 * 5. 放量滞涨（价平量增）→ 高位换手，可能见顶
 * 6. 价跌量增（放量下跌）→ 恐慌抛售或主力出货
 * 7. 价跌量缩（缩量下跌）→ 下跌动能减弱，可能见底
 * 8. 价跌量平 → 正常下跌趋势
 * 9. 底部放量反转（先跌后涨，量增）→ 可能反转
 * 10. 量价平稳 → 方向不明确，观望
 */
function analyzeHotSectorVolumePrice(uniqueSectors, sectorHistory, conceptHistory, conceptData) {
    // 1. 确定热门板块池 —— 涨幅 TOP8 行业 + 所有热门概念
    const hotSectors = [];

    // 按涨跌幅排序取 TOP8 行业
    const sortedIndustry = (uniqueSectors || [])
        .filter(s => s.code.endsWith('.SL'))
        .sort((a, b) => b.change - a.change)
        .slice(0, 8);

    // 热门概念（从 conceptData 中提取）
    let hotConcepts = [];
    if (conceptData && conceptData.tables) {
        const conMap = conceptData.sympolMap || {};
        const conRows = (conceptData.tables || []).slice(1);
        hotConcepts = conRows.map(r => ({
            code: r[0],
            name: conMap[r[0]] || r[1] || r[0],
            change: parseFloat(r[4]) || 0,
            amount: parseFloat(r[5]) || 0
        }));
    }

    // 合并所有热门板块（行业 + 概念，去重）
    const seenCodes = new Set();
    const allHot = [];

    for (const s of [...sortedIndustry, ...hotConcepts]) {
        if (!seenCodes.has(s.code)) {
            seenCodes.add(s.code);
            allHot.push(s);
        }
    }

    if (allHot.length === 0) return null;

    // 2. 合并历史数据（行业 + 概念）
    const mergedHistory = { ...sectorHistory, ...conceptHistory };

    // 3. 逐个分析量价模式
    const results = [];

    for (const sector of allHot) {
        const { code, name, change: rtChange, amount: rtAmount } = sector;
        const hist = mergedHistory[code];

        const d5 = hist?.periods?.[5];
        const d5Change = d5?.change;
        const d5Volume = d5?.volume;
        const dailyAvg5 = d5Volume ? d5Volume / 5 : 0;
        const volRatio = (dailyAvg5 > 0 && rtAmount > 0) ? rtAmount / dailyAvg5 : null;

        // 需要至少 5 日涨跌幅数据才能分析
        if (d5Change === undefined || d5Change === null) continue;

        // 量价模式识别
        const pattern = classifyVolumePricePattern(d5Change, rtChange, volRatio);

        // 趋势预测
        const forecast = generateTrendForecast(pattern, d5Change, rtChange, volRatio);

        // 短期趋势强度评分（0-100）
        const strengthScore = computeTrendStrength(d5Change, rtChange, volRatio);

        results.push({
            code,
            name,
            type: code.startsWith('BK') ? '概念' : '行业',
            d5Change: d5Change,
            rtChange: rtChange,
            volRatio: volRatio,
            dailyAvg5: dailyAvg5,
            todayAmount: rtAmount,
            pattern: pattern,
            forecast: forecast,
            strengthScore: strengthScore
        });
    }

    // 按短期趋势强度降序排列
    results.sort((a, b) => b.strengthScore - a.strengthScore);

    return {
        hotSectors: results,
        bullishCount: results.filter(r => r.forecast.direction === 'up').length,
        bearishCount: results.filter(r => r.forecast.direction === 'down').length,
        neutralCount: results.filter(r => r.forecast.direction === 'neutral' || r.forecast.direction === 'watch').length,
        summary: generateVolumePriceSummary(results)
    };
}

/**
 * 量价模式分类
 *
 * @param {number} d5Change - 5日涨跌幅(%)
 * @param {number} rtChange - 今日实时涨跌幅(%)
 * @param {number|null} volRatio - 今日成交额 / 5日均量
 * @returns {Object} { type, label, desc }
 */
function classifyVolumePricePattern(d5Change, rtChange, volRatio) {
    const up = d5Change > 1.5;
    const slightUp = d5Change > 0.3 && d5Change <= 1.5;
    const down = d5Change < -1.5;
    const slightDown = d5Change < -0.3 && d5Change >= -1.5;
    const flat = !up && !slightUp && !down && !slightDown;

    const volHigh = volRatio !== null && volRatio > 1.25;
    const volSlightHigh = volRatio !== null && volRatio > 1.05 && volRatio <= 1.25;
    const volLow = volRatio !== null && volRatio < 0.8;
    const volSlightLow = volRatio !== null && volRatio >= 0.8 && volRatio < 0.95;
    const volNormal = volRatio === null || (volRatio >= 0.95 && volRatio <= 1.05);

    // 今日实时涨跌也参与判断
    const rtUp = rtChange > 0.3;
    const rtDown = rtChange < -0.3;

    // 量价齐升（价涨量增）
    if (up && volHigh) {
        return { type: 'bullish_strong', label: '量价齐升', desc: '5日上涨且今日放量，量价配合良好', signal: 'strong_buy' };
    }
    // 放量上攻（价大涨量暴增）
    if (up && volRatio !== null && volRatio > 1.5) {
        return { type: 'bullish_heated', label: '放量上攻', desc: '5日强势上涨，成交量暴增，资金加速涌入', signal: 'buy_caution' };
    }
    // 价涨量缩（上涨缩量）
    if (up && volLow) {
        return { type: 'bearish_divergence', label: '价涨量缩', desc: '5日上涨但缩量，上涨动力不足，警惕回调', signal: 'caution' };
    }
    // 价涨量平（温和上涨）
    if ((up || slightUp) && volNormal) {
        return { type: 'bullish_normal', label: '价涨量平', desc: '温和上涨，量能正常，趋势平稳', signal: 'hold' };
    }
    // 价涨量微增
    if ((up || slightUp) && volSlightHigh) {
        return { type: 'bullish_mild', label: '温和放量上涨', desc: '价格上涨伴随温和放量，趋势健康', signal: 'buy' };
    }
    // 放量滞涨（价平量增）
    if (flat && volHigh) {
        return { type: 'distribution', label: '放量滞涨', desc: '价格未涨但成交量放大，高位换手，可能见顶', signal: 'sell' };
    }
    // 放量下跌
    if (down && volHigh) {
        return { type: 'bearish_panic', label: '放量下跌', desc: '5日下跌且放量，抛压沉重，继续看跌', signal: 'strong_sell' };
    }
    // 放量小幅下跌
    if (slightDown && volHigh) {
        return { type: 'bearish_volume', label: '放量回调', desc: '小幅下跌但放量，资金流出压力大', signal: 'sell' };
    }
    // 缩量下跌（价跌量缩）
    if (down && volLow) {
        // 今日是否企稳？
        if (rtUp) {
            return { type: 'reversal_possible', label: '缩量止跌', desc: '5日下跌缩量且今日企稳，抛压减轻，可能见底', signal: 'watch_buy' };
        }
        return { type: 'bearish_exhaustion', label: '缩量下跌', desc: '5日下跌缩量，下跌动能减弱，关注止跌信号', signal: 'watch' };
    }
    // 底部放量反转（今日上涨 + 放量，之前下跌）
    if (down && rtUp && volHigh) {
        return { type: 'reversal_confirm', label: '底部放量反弹', desc: '前期下跌后今日放量反弹，可能形成反转', signal: 'buy_reversal' };
    }
    // 今日暴涨逆转（5日下跌 + 量能数据缺失 + 今日暴涨 > 3% → 强制推翻看跌结论）
    // 适用场景：风格切换日/板块暴涨日，MCP 数据降级导致 volRatio=null 时误判为"价跌量平"
    if (down && rtChange > 3 && volRatio === null) {
        return { type: 'reversal_surge', label: '今日暴涨逆转',
            desc: `5日下跌${d5Change.toFixed(1)}%但今日暴涨${rtChange.toFixed(1)}%，量能数据缺失但涨幅足够确认反转`,
            signal: 'buy' };
    }
    // 价跌量平
    if (down && volNormal) {
        return { type: 'bearish_normal', label: '价跌量平', desc: '正常下跌趋势，量能无异常', signal: 'avoid' };
    }
    // 价跌量微缩
    if (down && volSlightLow) {
        return { type: 'bearish_weakening', label: '缩量调整', desc: '下跌缩量，调整接近尾声', signal: 'watch' };
    }
    // 价平量缩
    if (flat && volLow) {
        return { type: 'quiet', label: '缩量横盘', desc: '缩量横盘整理，等待方向选择', signal: 'wait' };
    }

    // 默认：走势平稳
    return { type: 'neutral', label: '走势平稳', desc: '量价关系无显著异常', signal: 'hold' };
}

/**
 * 根据量价模式生成短期趋势预测
 *
 * @param {Object} pattern - 量价模式
 * @param {number} d5Change - 5日涨跌幅
 * @param {number} rtChange - 今日实时涨跌幅
 * @param {number|null} volRatio - 量比
 * @returns {Object} { direction, confidence, signal, suggestion }
 */
function generateTrendForecast(pattern, d5Change, rtChange, volRatio) {
    const forecasts = {
        'bullish_strong': {
            direction: 'up',
            confidence: '高',
            signal: '量价配合极佳，趋势有望延续',
            suggestion: '持有多单，关注量能是否持续放大，若缩量则考虑减仓'
        },
        'bullish_heated': {
            direction: 'up',
            confidence: '中',
            signal: '资金加速涌入，短期可能出现快速拉升，但需警惕过热回调',
            suggestion: '短线可参与，但需设好止损，若放量滞涨则立即离场'
        },
        'bearish_divergence': {
            direction: 'neutral',
            confidence: '中',
            signal: '价涨量缩出现顶背离，上涨动能衰减',
            suggestion: '逐步减仓锁定利润，不宜追高，等待回调后的放量信号再介入'
        },
        'bullish_normal': {
            direction: 'up',
            confidence: '中',
            signal: '温和上涨趋势，量价配合正常',
            suggestion: '持有为主，关注能否放量加速突破'
        },
        'bullish_mild': {
            direction: 'up',
            confidence: '中高',
            signal: '温和放量上涨，资金有序流入',
            suggestion: '持有或逢低加仓，趋势未改前不必离场'
        },
        'distribution': {
            direction: 'down',
            confidence: '中',
            signal: '放量滞涨是典型的出货信号，主力可能在高位派发',
            suggestion: '减仓或清仓离场，等待缩量回调后的低位机会'
        },
        'bearish_panic': {
            direction: 'down',
            confidence: '高',
            signal: '放量下跌，抛压沉重，空头占据主导',
            suggestion: '坚决离场观望，不宜抄底，等缩量止跌信号出现'
        },
        'bearish_volume': {
            direction: 'down',
            confidence: '中',
            signal: '放量回调，资金流出迹象明显',
            suggestion: '减仓回避，等待缩量企稳'
        },
        'reversal_possible': {
            direction: 'neutral',
            confidence: '低',
            signal: '缩量止跌，抛压减弱，但反转尚未确认',
            suggestion: '列入观察列表，等待放量反弹信号确认后再介入'
        },
        'bearish_exhaustion': {
            direction: 'neutral',
            confidence: '低',
            signal: '缩量下跌，下跌动能减弱，可能接近底部区域',
            suggestion: '观望为主，关注是否出现放量反弹的企稳信号'
        },
        'reversal_confirm': {
            direction: 'up',
            confidence: '中',
            signal: '底部放量反弹，可能形成趋势反转',
            suggestion: '轻仓试探介入，若后续持续放量上涨则加仓，否则止损'
        },
        'reversal_surge': {
            direction: 'up',
            confidence: '中',
            signal: '5日下跌后今日暴涨逆转，量能数据缺失但涨幅足够确认反转',
            suggestion: '风格切换日信号，确认主线后积极跟随，止损设在今日最低点'
        },
        'bearish_normal': {
            direction: 'down',
            confidence: '中',
            signal: '正常下跌趋势，量能无明显异常',
            suggestion: '暂时回避，等待底部信号出现'
        },
        'bearish_weakening': {
            direction: 'neutral',
            confidence: '低中',
            signal: '缩量调整，调整接近尾声的概率较大',
            suggestion: '观望为主，可小仓试探性布局'
        },
        'quiet': {
            direction: 'watch',
            confidence: '低',
            signal: '缩量横盘，市场在等待新的催化因素',
            suggestion: '暂时观望，等放量突破方向明确后再行动'
        },
        'neutral': {
            direction: 'neutral',
            confidence: '低',
            signal: '量价关系平稳，无明确方向信号',
            suggestion: '维持现有策略，等待市场给出更明确的信号'
        }
    };

    return forecasts[pattern.type] || forecasts.neutral;
}

/**
 * 计算趋势强度评分（0-100）
 *
 * 综合考量：5日涨跌幅贡献、量价配合度、实时走势
 */
function computeTrendStrength(d5Change, rtChange, volRatio) {
    let score = 50; // 基础分

    // 1) 5日涨跌幅贡献（±25分）
    score += Math.min(25, Math.max(-25, d5Change * 4));

    // 2) 量价配合贡献（±15分）
    if (volRatio !== null) {
        if (d5Change > 0 && volRatio > 1.1) {
            score += Math.min(15, (volRatio - 1) * 30); // 价涨量增加分
        } else if (d5Change < 0 && volRatio > 1.1) {
            score -= Math.min(15, (volRatio - 1) * 30); // 价跌量增减分
        } else if (d5Change > 0 && volRatio < 0.85) {
            score -= 10; // 价涨量缩减分
        } else if (d5Change < 0 && volRatio < 0.85) {
            score += 8;  // 价跌量缩加分（抛压减弱）
        }
    }

    // 3) 今日实时走势贡献（±10分）
    score += Math.min(10, Math.max(-10, rtChange * 3));

    return Math.min(100, Math.max(0, Math.round(score)));
}

/**
 * 生成量价趋势摘要
 */
function generateVolumePriceSummary(results) {
    if (!results || results.length === 0) return null;

    const bullish = results.filter(r => r.forecast.direction === 'up');
    const bearish = results.filter(r => r.forecast.direction === 'down');
    const neutral = results.filter(r => r.forecast.direction === 'neutral' || r.forecast.direction === 'watch');

    const avgVolRatio = results
        .filter(r => r.volRatio !== null)
        .reduce((s, r) => s + r.volRatio, 0) / (results.filter(r => r.volRatio !== null).length || 1);

    let marketVolumeAssessment;
    if (avgVolRatio > 1.15) {
        marketVolumeAssessment = '整体放量，市场交投活跃';
    } else if (avgVolRatio < 0.85) {
        marketVolumeAssessment = '整体缩量，市场观望情绪较浓';
    } else {
        marketVolumeAssessment = '量能处于正常水平';
    }

    let trendAssessment;
    const bullishPct = results.length > 0 ? (bullish.length / results.length * 100) : 0;
    if (bullishPct >= 60 && bearish.length === 0) {
        trendAssessment = '热门板块量价配合良好，短期趋势偏多';
    } else if (bullishPct >= 60 && bearish.length > 0) {
        trendAssessment = '热门板块看涨为主，但存在分化风险';
    } else if (bullishPct >= 40) {
        trendAssessment = '热门板块涨跌互现，结构性分化明显';
    } else if (bullish.length > 0 && bearish.length > 0) {
        const topBull = bullish.slice(0, 2).map(r => r.name).join('、');
        const topBear = bearish.slice(0, 2).map(r => r.name).join('、');
        trendAssessment = `热门板块严重分化：${topBull}一枝独秀，${topBear}等放量杀跌，仅${topBull}具备短期参与价值`;
    } else if (bearish.length > results.length / 2) {
        trendAssessment = '热门板块整体偏弱，多数板块出现调整信号';
    } else {
        trendAssessment = '热点板块走势分化，需精选个股';
    }

    // Top bullish sectors
    const topBullish = bullish.slice(0, 3).map(r => `${r.name}(${r.pattern.label})`);
    const topBearish = bearish.slice(0, 3).map(r => `${r.name}(${r.pattern.label})`);

    // 成交量数据大面积缺失时标注
    const noVolumeData = results.filter(r => r.volRatio !== null).length === 0;
    const volRatioDisplay = noVolumeData ? '数据待补' : avgVolRatio.toFixed(2);
    if (noVolumeData) {
        marketVolumeAssessment = '成交量数据大面积缺失（iFinD API异常），以价格信号为主';
    }

    return {
        avgVolRatio: volRatioDisplay,
        marketVolumeAssessment,
        trendAssessment,
        bullishCount: bullish.length,
        bearishCount: bearish.length,
        neutralCount: neutral.length,
        topBullishSignals: topBullish,
        topBearishSignals: topBearish
    };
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
        sectorRR = null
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
        // 收紧：放量下跌 → 上限压至40%
        if (volRatio !== null && volRatio > 1.2) {
            upperLimit = Math.min(upperLimit, 40);
            rules.push(`🔴 放量下跌(x${volRatio.toFixed(2)})，上限压至40%`);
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
            positionDetail += `。若明日9:45前上证站稳3900点且${sectorName}板块成交>昨日同期80%，仅对该方向加仓至${upperLimit}%`;
        }
        positionDetail += `。大盘MA5偏离${ma5Deviation ? ma5Deviation.toFixed(1) + '%' : '为负'}且放量下跌是铁一般风控信号，总仓位不突破${upperLimit}%`;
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
function generateScenarioProjection(closingStrategy, sectorScores, hkChange, ciChange, marketBreadth, styleSwitch) {
    const scenarios = [];
    const targetName = closingStrategy?.targetSector?.name || '强势板块';
    const targetCode = closingStrategy?.targetSector?.code || '';

    // 从动态仓位锚中读取有界上限
    const basePos = closingStrategy?.strategy?.basePosition || '30%';
    const upperLimit = closingStrategy?.strategy?.upperLimit || '30%';
    const basePosVal = parseInt(basePos) || 30;
    const upperLimitVal = parseInt(upperLimit) || 30;
    const hasAddSpace = upperLimitVal > basePosVal;

    // ── 情景1：目标板块明日推演 ──
    // 风格切换日：使用切换领涨板块的条件
    const styleTargetName = (styleSwitch?.isSwitch && styleSwitch.switchDirection === 'defense_to_offense')
        ? (styleSwitch.todayTop3[0]?.split('(')[0] || targetName)
        : targetName;
    const targetBullishAction = hasAddSpace
        ? (styleSwitch?.isSwitch && styleSwitch.switchDirection === 'defense_to_offense'
            ? `底仓${basePos}不变。若9:45前${styleTargetName}成交继续放大（>昨日同期80%）且强势翻红，可追加至${upperLimit}，聚焦板块内市值前3龙头股低吸`
            : `底仓${basePos}不变。若9:45前板块成交>昨日同期80%且强势翻红，可追加至${upperLimit}，聚焦板块内市值前3龙头股低吸`)
        : `底仓${basePos}，与风控上限一致（${upperLimit}），无追加净多头空间。仅允许用现有底仓做T+0（先卖后买）降成本，严禁新增净多头仓位`;
    // 检查成交占比与量比的背离（量比高但成交占比低 = 资金集中在龙头，非全板块爆发）
    const volShare = closingStrategy?.targetSector?.volumeShare || 0;
    const tgtVolRatio = closingStrategy?.targetSector?.volRatio || 0;
    const volDivergenceNote = (volShare < 5 && tgtVolRatio > 3)
        ? `\n     ⚠️ ${targetName}成交占比仅${volShare.toFixed(1)}%，量比${tgtVolRatio.toFixed(1)}x说明资金集中在头部龙头。操作上仅限板块内市值前3的龙头股，严禁扩散至跟风品种。`
        : '';
    scenarios.push({
        title: `📈 ${targetName} 明日交易预案`,
        context: `${targetName} 今日${closingStrategy?.targetSector?.ma20Data?.internalResonance > 55 ? '内部共振良好' : '趋势上行中'}，5日涨幅显著${volDivergenceNote}`,
        bullish: `✅ **强势延续条件**：明日开盘30分钟成交额 > 今日同期，且站稳5日线不破`,
        bullishAction: targetBullishAction,
        bearish: `❌ **回调兑现条件**：明日高开低走（开盘30分钟回吐半数涨幅）或量能萎缩至今日70%以下`,
        bearishAction: `维持${basePos}底仓不追加，等待回踩10日线企稳后再接回`
    });

    // ── 情景2：港股暴涨映射A股预案（仓位严格受动态锚约束） ──
    const avgHkChange = ((hkChange || 0) + (ciChange || 0)) / 2;
    if (avgHkChange > 2) {
        const hkBullishAction = hasAddSpace
            ? `底仓${basePos}不变，条件满足时对${styleTargetName}/科技成长方向加仓至${upperLimit}（${styleTargetName}属进攻端板块，风格切换确认后优先。若板块评分未进前三则降为辅助观察）`
            : `底仓${basePos}，与风控上限一致（${upperLimit}），无追加净多头空间。仅允许用现有底仓通过港股ETF做T+0`;
        scenarios.push({
            title: `🌐 港股暴涨（+${avgHkChange.toFixed(2)}%）隔夜映射预案`,
            context: `恒生科技 ${hkChange > 0 ? '+' + hkChange.toFixed(1) : hkChange?.toFixed(1) || '?'}%，中概 ${ciChange > 0 ? '+' + ciChange.toFixed(1) : ciChange?.toFixed(1) || '?'}%。注意：大盘MA5偏离为负+放量下跌是风控底线，港股映射≠A股反转`,
            bullish: `✅ **高开高走条件**：明日A股高开 >0.5% 且开盘15分钟北上资金持续净流入，上证反包站稳3900点，恒生期指未回落`,
            bullishAction: hkBullishAction + '。关注恒生科技映射标的（港股ETF、中概互联ETF）——绝不允许突破' + upperLimit + '，大盘空头信号未解除',
            bearish: `❌ **高开低走条件**：A股高开但15分钟内回补缺口，或北上资金高开后反手流出，或电子板块继续放量杀跌`,
            bearishAction: `维持${basePos}底仓不追高，警惕"A股跟跌不跟涨"特性——若9:45前未站稳今日开盘价，立即废除港股映射预案，日内转防御`
        });
    }

    // ── 情景3：大盘整体明日推演（含9:45开盘确认信号） ──
    const ma5Dev = closingStrategy?.ma5Data?.deviation || 0;
    // 风格切换日：9:45条件改为关注领涨板块放量
    const bullish945 = (styleSwitch?.isSwitch && styleSwitch.switchDirection === 'defense_to_offense')
        ? `上证反包站上3900点（今日阴线实体一半），且${styleTargetName}板块成交继续放大（>昨日同期80%），且上涨家数>2500家`
        : `上证反包站上3900点（今日阴线实体一半），且目标板块成交额>昨日同期80%，且上涨家数>2500家`;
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
    // 量比 = 今日全市场成交额 / 近5日全市场日均成交额，反映当前量能相对于近期均值的变化
    // 全市场成交额 = 上证成交额 + 深证成交额（szRow也可从参数传递进来，但函数未接收szRow）
    let volRatio = null;
    if (shRow && ma5Data) {
        // 今日上证成交额（全市场约=上证+深证，这里用上证作为定向基准更稳定）
        const todayShAmt = parseFloat(shRow[5]) || 0;
        try {
            // 使用已验证可行的查询格式
            const r = await call('index', 'index_data', {
                query: '上证指数过去5个交易日的涨跌幅和成交额'
            });
            const raw = r.data?.result?.content?.[0]?.text;
            if (raw) {
                const p = JSON.parse(raw);
                if (p.code === 1 && p.data?.text) {
                    const lines = p.data.text.split('\n').filter(l => l.trim());
                    const dataRows = lines.filter(l => l.startsWith('|') && !l.includes('证券') && !l.includes('---'));
                    const amounts = [];
                    for (const line of dataRows) {
                        const cols = line.split('|').filter(c => c.trim());
                        // 成交金额在最后一列（格式: 1.2263万亿）
                        const lastCol = cols[cols.length - 1];
                        if (lastCol) {
                            const v = parseVolumeStr(lastCol);
                            if (v > 1e8) amounts.push(v);
                        }
                    }
                    if (amounts.length >= 3) {
                        const recentAmts = amounts.slice(-5);
                        const avg5Amt = recentAmts.reduce((s, v) => s + v, 0) / recentAmts.length;
                        // 今日上证成交额 / 5日日均全市场成交额
                        // 注意：全市场成交额约为上证成交额的2倍，但持续使用同一口径比较趋势有效
                        volRatio = avg5Amt > 0 ? todayShAmt / avg5Amt : null;

                        // 日环比成交变化（用于"放量"标注，口径：今日/昨日）
                        if (amounts.length >= 2) {
                            const yestShAmt = amounts[amounts.length - 2]; // 昨日的上证成交额
                            if (yestShAmt > 0 && todayShAmt > 0) {
                                const dodPct = (todayShAmt / yestShAmt - 1) * 100;
                                // 量能标签：绝对成交额>1万亿视为放量，否则看环比方向
                                const absLabel = todayShAmt > 1e12 ? '放量' : (dodPct > 0 ? '放量' : '缩量');
                                result.dodDesc = `${absLabel}（${(todayShAmt / 1e8).toFixed(0)}亿，环比昨日${dodPct > 0 ? '+' : ''}${dodPct.toFixed(0)}%）`;
                                result.dodRatio = todayShAmt / yestShAmt;
                            }
                        }
                    }
                }
            }
        } catch (e) {
            console.error('  ⚠️ 量比计算失败:', e.message);
        }

        // 降级方案：当5日数据API异常时，用今日成交额估算量比
        if (volRatio === null && shRow) {
            const todayShAmt = parseFloat(shRow[5]) || 0;
            if (todayShAmt > 0) {
                // 以近期上证日均1万亿为基准估算量比
                const estAvg5Sh = 1.0e12;
                const estRatio = todayShAmt / estAvg5Sh;
                if (estRatio > 0.3 && estRatio < 5) {
                    volRatio = Math.round(estRatio * 100) / 100;
                    result.volRatio = volRatio;
                    result.volRatioNote = '估算（5日API异常）';
                }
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
                new Promise((_, reject) => setTimeout(() => reject(new Error('超时')), 30000))
            ]);
            if (sdkAnalysis) {
                result.sdkData = { sectorAnalysis: sdkAnalysis.slice(0, 500) };
            }
            // 尝试获取行业板块K线数据（callMcpCached 60s 缓存去重）
            const indKline = await stockSdk.getIndustryKline(secCode, 'daily');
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
                sectorRR: sectorRR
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
                els.push({ tag: 'div', text: { tag: 'lark_md', content: '🚨 **过热区间**（>70%），历史上接近极值后短期回调概率 >60%' } });
            } else if (upPct > 65) {
                els.push({ tag: 'div', text: { tag: 'lark_md', content: '⚡ 接近过热区间，注意短期回调风险' } });
            } else if (upPct < 30) {
                els.push({ tag: 'div', text: { tag: 'lark_md', content: '🚨 **冰点区间**（<30%）\n冰点反弹是统计规律但不等于即时反转。\n策略：次日早盘若继续下探且下跌>3500家，视为冰点衰竭，14:45确认不创新低可升至35%仓位；若直接反弹则按兵不动\n📌 尚未出现恐慌长下影或放量V反等有效止跌信号，分批布局暂缓，以防守为主\n📌 仓位分层：基准25%｜冰点35%｜板块超额40%' } });
            } else if (upPct < 35) {
                els.push({ tag: 'div', text: { tag: 'lark_md', content: '⚡ 接近冰点区间，关注超跌反弹机会' } });
            }
            els.push({ tag: 'hr' });
        }

        // ── 3) 行业板块 TOP5 ──
        if (summary.topSectors.length) {
            const top5 = summary.topSectors.map(s => `🟢 ${s.name}  ${s.change}`).join('\n');
            const flop5 = summary.flopSectors.map(s => `🔴 ${s.name}  ${s.change}`).join('\n');
            const act5 = summary.activeSectors.map(s => `🔥 ${s.name}  ${s.amount}`).join('\n');
            els.push({ tag: 'div', text: { tag: 'lark_md', content:
                `**🏭 行业板块 TOP5**\n` +
                `【涨幅】\n${top5}\n\n` +
                `【跌幅】\n${flop5}\n\n` +
                `【资金活跃】\n${act5}`
            }});
            els.push({ tag: 'hr' });
        }

        // ── 4) 板块资金流向研判 ──
        if (summary.fundFlowAnalysis) {
            els.push({ tag: 'div', text: { tag: 'lark_md', content: '**💡 板块资金流向研判**\n' + summary.fundFlowAnalysis } });
            els.push({ tag: 'hr' });
        }

        // ── 4.5) 资金流向涨跌预测 ──
        if (summary.fundFlowPredictions) {
            els.push({ tag: 'div', text: { tag: 'lark_md', content: '**🔮 资金流向涨跌预测**\n' + summary.fundFlowPredictions } });
            els.push({ tag: 'hr' });
        }

        // ── 5) 热门概念 ──
        if (summary.concepts?.length) {
            els.push({ tag: 'div', text: { tag: 'lark_md', content:
                '**📌 热门概念**\n' + summary.concepts.map(c => `${c.icon} ${c.name}  ${c.change}`).join('\n')
            }});
            els.push({ tag: 'hr' });
        }

        // ── 5) 综合研判 ──
        const jLines = [];
        if (summary.trend) jLines.push(summary.trend);
        if (summary.volume) jLines.push(summary.volume);
        if (summary.hkSummary) jLines.push(summary.hkSummary);
        if (jLines.length) {
            els.push({ tag: 'div', text: { tag: 'lark_md', content: '**🔍 综合研判**\n' + jLines.join('\n') } });
            els.push({ tag: 'hr' });
        }

        // ── 6) 板块轮动 ──
        if (summary.sectorRotation) {
            let content = '**🌊 板块轮动**\n' + summary.sectorRotation;
            if (summary.rotationTransitions) {
                content += '\n\n📌 ' + summary.rotationTransitions;
            }
            els.push({ tag: 'div', text: { tag: 'lark_md', content: content } });
            els.push({ tag: 'hr' });
        }

        // ── 7) 量价趋势预测（新增）──
        if (summary.hotVolumePriceTrend) {
            const vpt = summary.hotVolumePriceTrend;
            const lines = [];
            if (vpt.summary) {
                lines.push(`📊 **量价趋势**: 看涨 ${vpt.summary.bullishCount} / 看跌 ${vpt.summary.bearishCount} / 观望 ${vpt.summary.neutralCount}`);
                lines.push(`📌 ${vpt.summary.trendAssessment}`);
                lines.push(`📈 平均量比（5日均量）: ${vpt.summary.avgVolRatio}x（${vpt.summary.marketVolumeAssessment}）`);
            }
            if (vpt.hotSignals && vpt.hotSignals.length > 0) {
                for (const s of vpt.hotSignals) {
                    lines.push(`${s.direction} **${s.name}**（${s.pattern}）\[${s.confidence}]`);
                }
            }
            if (lines.length) {
                els.push({ tag: 'div', text: { tag: 'lark_md', content:
                    '**🔮 热门板块量价趋势**\n' + lines.join('\n')
                }});
                els.push({ tag: 'hr' });
            }
        }

        // ── 8) 投资建议 ──
        if (summary.recommendations) {
            els.push({ tag: 'div', text: { tag: 'lark_md', content:
                '**🎯 投资建议**\n' + summary.recommendations
            }});
        }

        // ── 8) 机会提醒 ──
        if (summary.opportunityAlerts?.criticalAlerts?.length) {
            const alertLines = summary.opportunityAlerts.criticalAlerts.slice(0, 3).map(a =>
                `${a.severity} **${a.title}**\n${a.description}\n📌 ${a.action}`
            );
            els.push({ tag: 'div', text: { tag: 'lark_md', content:
                '**🚨 机会提醒**\n' + alertLines.join('\n\n')
            }});
            els.push({ tag: 'hr' });
        } else if (summary.opportunityAlerts?.totalCount > 0) {
            els.push({ tag: 'div', text: { tag: 'lark_md', content:
                `📋 共 ${summary.opportunityAlerts.totalCount} 条机会/风险提醒，详情见完整报告`
            }});
            els.push({ tag: 'hr' });
        }

        // ── 9a) 情景推演（新增） ──
        if (summary.scenarioProjections?.length) {
            const firstTwo = summary.scenarioProjections.slice(0, 2);
            const scenLines = [];
            for (const sc of firstTwo) {
                scenLines.push(`**${sc.title}**`);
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
    const indices = { raw: null, data: null, backup: null };
    const sectorDataRaw = [];
    const errors = [];

    // ── 优先使用雪球数据源（快10倍+，不消耗iFinD配额） ──
    let xueqiuData = null;
    try {
        xueqiuData = await xueqiu.fetchAll();
    } catch (e) {
        console.error('  ⚠️ 雪球数据源失败，回退 iFinD:', e.message);
    }

    let conceptCodes = [];
    let conceptData = null;
    let conceptHistory = {};
    let uniqueSectors = [];
    let sectorHistory = {};
    let market5dChange = 0;
    let indexTrend = null;

    if (xueqiuData) {
        // ── 雪球数据源成功：直接使用 ──
        indices.data = xueqiuData.indices.data;
        indices.raw = xueqiuData.indices.raw;
        sectorDataRaw.push(...(xueqiuData.sectorDataRaw || []));
        conceptCodes = xueqiuData.conceptCodes || [];
        uniqueSectors = xueqiuData.uniqueSectors || [];
        sectorHistory = xueqiuData.sectorHistory || {};
        market5dChange = xueqiuData.market5dChange || 0;
        indexTrend = xueqiuData.indexTrend || null;

        // 恢复：从 sectorDataRaw 中提取概念板块数据（同原 Phase 3 逻辑）
        const conCodes = new Set(conceptCodes.map(c => c[0]));
        const conNameMap = Object.fromEntries(conceptCodes);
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
            const deduped = new Map();
            for (const row of allConceptRows) deduped.set(row[0], row);
            const header = sectorDataRaw[0]?.tables?.[0] || ["代码","简称","时间","最新价","涨跌幅","成交额"];
            conceptData = { sympolMap: allConceptMap, tables: [header, ...deduped.values()] };
        }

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

        // ===== Phase 1.5: 动态获取今日热门概念板块 TOP 10 =====
        console.error("📡 获取今日热门概念板块排名...");
        const dynamicHotConcepts = await queryDynamicHotConcepts(10);
        conceptCodes = dynamicHotConcepts.length > 0 ? dynamicHotConcepts : [];
        if (dynamicHotConcepts.length > 0) {
            console.error("  ✅ TOP5:", dynamicHotConcepts.slice(0, 5).map(c => c[1]).join('、'));
        } else {
            console.error("  ⚠️ 动态获取失败，将仅显示行业板块数据");
        }

        // ===== Phase 2: 行业板块 + 热门概念（分块查询） =====
        console.error("📡 查询行业板块与热门概念实时数据...");
        const allSectorCodes = [...SECTOR_CODES, ...conceptCodes];
        const chunks = chunkArray(allSectorCodes, 10);
        for (let i = 0; i < chunks.length; i++) {
            try {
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
        conceptData = null;
        const conCodes = new Set(conceptCodes.map(c => c[0]));
        const conNameMap = Object.fromEntries(conceptCodes);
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
            const deduped = new Map();
            for (const row of allConceptRows) deduped.set(row[0], row);
            const header = sectorDataRaw[0]?.tables?.[0] || ["代码","简称","时间","最新价","涨跌幅","成交额"];
            conceptData = {
                sympolMap: allConceptMap,
                tables: [header, ...deduped.values()]
            };
        }

        // ===== Phase 4: 收集板块实时数据 =====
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
        uniqueSectors = [];
        for (const s of allSectors) {
            if (!seen.has(s.code)) { seen.add(s.code); uniqueSectors.push(s); }
        }

        // ===== Phase 5: 板块历史数据 + 指数趋势 =====
        console.error("📡 查询板块5日历史数据（轮动追踪）...");
        sectorHistory = await querySector5dData(SECTOR_CODES);

        if (conceptCodes.length > 0) {
            console.error("📡 查询热门概念板块历史量价数据...");
            conceptHistory = await querySector5dData(conceptCodes);
        }

        console.error("📡 查询指数20日趋势...");
        indexTrend = await queryIndexTrend();

        market5dChange = 0;
        try {
            const mktR = await call('index', 'index_data', {
                query: '上证指数过去5个交易日的涨跌幅'
            });
            const mktRaw = mktR.data?.result?.content?.[0]?.text;
            if (mktRaw) {
                const mktP = JSON.parse(mktRaw);
                if (mktP.code === 1 && mktP.data?.text) {
                    const mktLines = mktP.data.text.split('\n').filter(l => l.trim());
                    const mktRows = mktLines.filter(l => l.startsWith('|') && !l.includes('证券') && !l.includes('---'));
                    for (const row of mktRows) {
                        const cols = row.split('|').filter(c => c.trim());
                        const chg = parseFloat(cols[3]);
                        if (!isNaN(chg) && Math.abs(chg) > 0.01) {
                            market5dChange = chg;
                            break;
                        }
                    }
                }
            }
        } catch (e) {
            console.error('  ⚠️ 大盘5日涨跌幅查询失败:', e.message);
        }
    }

    // ===== Phase 6: 板块轮动、资金流向、综合评分、量价趋势 =====
    console.error("📡 计算板块轮动分析与综合评分...");
    let shRow, szRow, cybRow;
    const rotation = analyzeSectorRotation(sectorHistory, uniqueSectors, market5dChange);
    const fundFlow = analyzeFundFlow(sectorHistory, uniqueSectors);
    const sectorScores = computeSectorScores(sectorHistory, rotation, fundFlow, uniqueSectors);

    // 新增：热点板块量价走势分析与趋势预测
    console.error("📡 分析热门板块量价走势与趋势预测...");
    const hotVolumePriceTrend = analyzeHotSectorVolumePrice(
        uniqueSectors, sectorHistory, conceptHistory, conceptData
    );

    // ── 风格切换检测（在综合评分之后、收盘策略之前） ──
    const styleSwitch = detectStyleSwitch(uniqueSectors, sectorHistory);
    if (styleSwitch?.isSwitch) {
        console.error(`  🔄 风格切换检测: ${styleSwitch.signal}`);
        if (styleSwitch.switchDirection === 'defense_to_offense') {
            console.error(`  🔄 今日进攻端均值: ${styleSwitch.avgGrowthToday}% | 防御端均值: ${styleSwitch.avgDefToday}%`);
            console.error(`  🔄 领涨板块: ${styleSwitch.todayTop3.join(', ')}`);
            console.error(`  🔄 5日领涨(被替代): ${styleSwitch.d5Top3.join(', ')}`);
        }

        // ── 风格切换评分修正 ──
        // 防御→进攻：成长板块+15分，防御板块-10分，抵消5日动量滞后
        // 进攻→防御：防御板块+15分，成长板块-10分
        const GROWTH = new Set(['电子','计算机','通信','传媒','电力设备','国防军工','医药生物','机械设备','有色金属']);
        const DEFENSE = new Set(['银行','食品饮料','煤炭','石油石化','钢铁','交通运输','房地产','商贸零售','基础化工']);
        const bonus = styleSwitch.switchDirection === 'defense_to_offense' ? 15 : -10;
        const penalty = styleSwitch.switchDirection === 'defense_to_offense' ? -10 : 15;
        for (const s of sectorScores) {
            if (GROWTH.has(s.name)) {
                s.totalScore = (parseFloat(s.totalScore) + bonus).toFixed(1);
            } else if (DEFENSE.has(s.name)) {
                s.totalScore = Math.max(0, parseFloat(s.totalScore) + penalty).toFixed(1);
            }
            // 重算评级
            const ts = parseFloat(s.totalScore);
            if (ts >= 72) s.rating = '🔥 强烈关注';
            else if (ts >= 55) s.rating = '✅ 可以关注';
            else if (ts >= 40) s.rating = '➖ 中性观望';
            else if (ts >= 25) s.rating = '⚠️ 谨慎回避';
            else s.rating = '❌ 建议回避';
        }
        // 重排序
        sectorScores.sort((a, b) => parseFloat(b.totalScore) - parseFloat(a.totalScore));
        console.error(`  🔄 风格切换评分修正完成：成长+${bonus}分，防御${penalty}分`);
    }

    // ---- 提前提取 shRow/szRow（供 Phase 7 和后续报告使用） ----
    // ★★★ 注意：必须在这里提取，否则 Phase 7 读不到 shRow 导致量比/赚钱效应异常 ★★★
    if (indices.data) {
        const _rows = (indices.data.tables || []).slice(1);
        shRow = _rows.find(r => r[0] === "000001.SH");
        szRow = _rows.find(r => r[0] === "399001.SZ");
        cybRow = _rows.find(r => r[0] === "399006.SZ");
    }

    // ===== Phase 7: 收盘后策略分析（大盘状态+板块状态+仓位建议） =====
    console.error("📡 执行收盘后策略分析...");
    // 计算涨跌停比
    const calcUp = (idx) => (parseInt(shRow?.[idx]) || 0) + (parseInt(szRow?.[idx]) || 0);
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
    const avgHkChange = ((hkChgVal || 0) + (ciChgVal || 0)) / 2;

    const closingStrategy = await runClosingStrategyAnalysis(
        sectorHistory, uniqueSectors, sectorScores,
        shRow, szRow, breadthData, { hkAvgChange: avgHkChange, styleSwitch }
    );

    // ── 收盘情景推演（明日预案 + 港股联动） ──
    let scenarioProjections = [];
    try {
        const upVal = breadthData.up || 0;
        const downVal = breadthData.down || 0;
        const totalVal = upVal + downVal;
        const upRatioVal = totalVal > 0 ? ((upVal / totalVal) * 100).toFixed(1) : '?';
        const shAmtYi = shRow ? (parseFloat(shRow[5]) / 1e8).toFixed(0) : '?';
        scenarioProjections = generateScenarioProjection(
            closingStrategy, sectorScores, hkChgVal, ciChgVal,
            { upRatio: upRatioVal, shAmtDesc: shAmtYi + '亿' }, styleSwitch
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
    let recommendations = null;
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

        // ===== 机会与风险提醒计算 =====
        console.error("📡 生成机会与风险提醒...");
        opportunityAlerts = generateOpportunityAlerts(
            sectorScores, sectorHistory, uniqueSectors, fundFlow,
            { upRatio, up: widthUp, down: widthDown, shChange: shChg_val,
              shAmt: shAmt_val, swing: swing_val, limitUp: widthLimitUp,
              limitDown: widthLimitDown, total: widthTotal }
        );
        if (opportunityAlerts.criticalAlerts.length > 0) {
            console.error(`  🚨 检测到 ${opportunityAlerts.criticalAlerts.length} 条紧急提醒`);
        }
        if (opportunityAlerts.totalCount > 0) {
            console.error(`  📋 共 ${opportunityAlerts.totalCount} 条机会/风险提醒`);
        } else {
            console.error("  ✅ 当前无显著机会/风险信号");
        }

        // ── 生成投资建议（需要 shRow 已赋值） ──
        recommendations = generateSectorRecommendations(sectorScores, shChg_val, widthTotal, upRatio, widthLimitDown, rotation);

        // ── 用收盘后策略分析覆盖总体策略（确保风格切换日策略标签与市场状态同步） ──
        // generateSectorRecommendations 只用 shChg 和 strongCount 做简单判定，
        // 而 runClosingStrategyAnalysis 已综合考虑风格切换、强突破模式等更全面的信号
        if (closingStrategy?.marketState?.state) {
            const stateMap = {
                '进攻': '🟢 **进攻策略**：风格切换确认，聚焦强势板块，提高仓位至积极水平',
                '防御': '🟡 **防御策略**：市场震荡偏弱，降低仓位，聚焦防御性板块',
                '观望': '🟡 **稳健策略**：市场方向不明，精选优势板块，控制仓位在适中水平',
            };
            if (stateMap[closingStrategy.marketState.state]) {
                recommendations.marketAdvice = stateMap[closingStrategy.marketState.state];
            }
            // ── 同步修正板块轮动判断（避免"风险大于机会"与进攻策略矛盾） ──
            if (closingStrategy.marketState.state === '进攻' && styleSwitch?.isSwitch) {
                const leaderName = styleSwitch.todayTop3?.[0]?.split('(')[0] || '科技成长';
                recommendations.rotationAdvice = `风格切换已确认（防御→进攻），${leaderName}成交放量确认主线地位。机会集中在科技成长，风险集中在防御板块（石油/煤炭/银行）`;
            }
        }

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
                qualityNote = `  🏆 涨跌停比 ${ratioStr}:1，涨停 ${limitUp} 家远多于跌停，市场做多意愿极强，赚钱效应好`;
            } else if (ratioVal >= 1.5) {
                qualityNote = `  ✅ 涨跌停比 ${ratioStr}:1，涨停 ${limitUp} 家多于跌停，市场偏强，结构性机会存在`;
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
                extremeSignal = `  🚨 上涨占比 ${upRatio}%，**过热区间**（>70%），历史上接近极值后短期回调概率 >60%。建议：减仓锁定利润，不宜追高`;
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

    // --- 三、行业板块 ---
    console.log("\n━━━ 三、行业板块分析（涨跌幅 & 资金活跃度）━━━\n");

    // 排序（已从 Phase 4 提前计算）
    const byChg = [...uniqueSectors].filter(s => s.change !== 0).sort((a, b) => b.change - a.change);
    const byAmt = [...uniqueSectors].filter(s => s.amount > 0).sort((a, b) => b.amount - a.amount);

    if (byChg.length > 0) {
        console.log("  【涨幅 TOP5】            【跌幅 TOP5】            【资金活跃 TOP5】");
        console.log("  " + "-".repeat(62));
        const topCount = Math.min(5, byChg.length, byAmt.length);
        for (let i = 0; i < topCount; i++) {
            const up = byChg[i];
            const dn = byChg[byChg.length - 1 - i];
            const act = byAmt[i];
            if (!up || !dn || !act) continue;

            const upStr = `${icon(up.change)} ${(up.name||'未知').padEnd(10)} ${fmtPct(up.change).padEnd(8)}`;
            const dnStr = `${icon(dn.change)} ${(dn.name||'未知').padEnd(10)} ${fmtPct(dn.change).padEnd(8)}`;
            const actStr = `🔥 ${(act.name||'未知').padEnd(10)} ${fmtAmt(act.amount).padEnd(8)}`;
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
        console.log(`   📌 注：指数成交额为上证主板口径，板块成交额为全市场口径，两者不可直接相加比较`);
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

    // --- 4.5 热门板块量价走势分析与趋势预测（新） ---
    if (hotVolumePriceTrend && hotVolumePriceTrend.hotSectors.length > 0) {
        console.log("\n━━━ 📊 热门板块量价走势与趋势预测 ━━━\n");
        console.log("  💡 量价关系是判断趋势健康程度的核心指标。以下分析基于");
        console.log("      5日涨跌幅、今日实时涨跌幅与量比（今日成交额/5日均量）：\n");

        console.log(`  ${"板块".padEnd(14)} ${"类型".padEnd(6)} ${"5日涨跌".padEnd(10)} ${"今日".padEnd(10)} ${"量比".padEnd(8)} ${"量价模式".padEnd(20)} ${"趋势判断".padEnd(16)} ${"置信度"}`);
        console.log("  " + "=".repeat(108));

        const showCount = Math.min(12, hotVolumePriceTrend.hotSectors.length);
        for (let i = 0; i < showCount; i++) {
            const s = hotVolumePriceTrend.hotSectors[i];
            const d5 = fmtPct(s.d5Change);
            const rt = fmtPct(s.rtChange);
            const vr = s.volRatio !== null ? s.volRatio.toFixed(2) + 'x' : '—';
            const dirIcon = s.forecast.direction === 'up' ? '📈' :
                           s.forecast.direction === 'down' ? '📉' :
                           s.forecast.direction === 'watch' ? '⏳' : '➖';
            const dirLabel = s.forecast.direction === 'up' ? '看涨  ' :
                            s.forecast.direction === 'down' ? '看跌  ' : '观望  ';
            console.log(`  ${s.name.padEnd(14)} ${s.type.padEnd(6)} ${d5.padEnd(10)} ${rt.padEnd(10)} ${vr.padEnd(8)} ${s.pattern.label.padEnd(20)} ${dirIcon} ${dirLabel.padEnd(8)} [${s.forecast.confidence}]`);
        }

        // 量价趋势摘要
        const summ = hotVolumePriceTrend.summary;
        if (summ) {
            console.log(`\n  📊 量价趋势摘要:`);
            console.log(`     • 看涨 ${summ.bullishCount} 个 ｜ 看跌 ${summ.bearishCount} 个 ｜ 观望 ${summ.neutralCount} 个`);
            console.log(`     • 平均量比（5日均量）: ${summ.avgVolRatio}x（${summ.marketVolumeAssessment}）`);
            console.log(`     • ${summ.trendAssessment}`);

            if (summ.topBullishSignals.length > 0) {
                console.log(`     ✅ 量价向好: ${summ.topBullishSignals.join('、')}`);
            }
            if (summ.topBearishSignals.length > 0) {
                console.log(`     ⚠️ 量价预警: ${summ.topBearishSignals.join('、')}`);
            }
        }

        // 列出各板块操作建议
        console.log(`\n  🔮 短期趋势预测与操作建议:`);
        const topSignals = hotVolumePriceTrend.hotSectors.slice(0, 6);
        for (const s of topSignals) {
            const dirIcon = s.forecast.direction === 'up' ? '📈' :
                           s.forecast.direction === 'down' ? '📉' : '⏳';
            console.log(`     ${dirIcon} ${s.name}（${s.pattern.label}）: ${s.forecast.signal}`);
            console.log(`        💡 ${s.forecast.suggestion}`);
        }
        console.log("");
    } else {
        // 没有量价数据时跳过
    }

    // --- 四、综合研判 ---
    console.log("\n━━━ 四、综合研判 ━━━\n");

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
        } else if (shChg > 0.5) {
            trend = "🟢 震荡上行，趋势偏多";
        } else if (shChg >= 0) {
            trend = "🟡 窄幅震荡，多空平衡";
        } else if (shChg > -1) {
            trend = "🔶 小幅回调，属于正常调整范围";
        } else {
            trend = "🔴 明显下跌，注意风险控制，观望为主";
        }
        const trendLine = trendDetail ? `${trend}\n     ${trendDetail}` : trend;
        console.log(`  📍 趋势研判: ${trendLine}`);

        // 量能判断（统一口径：环比昨日）
        const shAmtYi = shAmt / 1e8;
        const dodInfo = closingStrategy?.dodDesc || (
            shAmtYi > 6000 ? `放量（${shAmtYi.toFixed(0)}亿，环比昨日大增）`
                : shAmtYi > 4000 ? `正常（${shAmtYi.toFixed(0)}亿）`
                : `缩量（${shAmtYi.toFixed(0)}亿）`
        );
        let volume;
        if (shAmtYi > 6000) volume = dodInfo + "，交投活跃";
        else if (shAmtYi > 4000) volume = "正常水平（" + shAmtYi.toFixed(0) + "亿）";
        else volume = "缩量（<" + shAmtYi.toFixed(0) + "亿），市场观望情绪较浓";
        console.log(`  📍 量能分析: ${volume}`);
        if (dodInfo && dodInfo.startsWith('放量')) {
            if (shChg < -0.5) {
                console.log(`     📌 放量下跌是恐慌情绪蔓延的标志，跌停家数高企说明承接力极弱。维持底仓观望，禁止抄底，等待缩量企稳后（跌停<50家）再评估`);
            } else if (shChg > 0.5) {
                console.log(`     📌 放量上涨，资金积极入场。但全市场跌停${(parseInt(shRow[11])||0)+(parseInt(szRow[11])||0)}家说明分化严重，需聚焦强势板块龙头，回避弱势板块`);
            } else {
                console.log(`     📌 放量但指数横盘，多空分歧较大，关注方向选择，不宜重仓参与`);
            }
        } else if (dodInfo && dodInfo.startsWith('缩量')) {
            if (shChg < -0.5) {
                console.log(`     📌 缩量下跌意味着抛压正在衰竭，但尚未出现止跌信号，需等待量能进一步萎缩至6000亿以下或出现放量长下影线`);
            } else {
                console.log(`     📌 缩量横盘，市场观望情绪浓厚，等待方向突破`);
            }
        }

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

    // ── ★ 风格切换预警 ★ ──
    if (styleSwitch?.isSwitch) {
        console.log("\n━━━ 🔄 风格切换预警 ⚠️ ━━━\n");
        if (styleSwitch.switchDirection === 'defense_to_offense') {
            const confirmed = styleSwitch.leaderConfirmed ? '✅ 成交确认' : '⚠️ 待成交确认';
            console.log(`  🚨 **防御→进攻风格切换已确认！**`);
            console.log(`     🔹 今日进攻端（电子/计算机/通信等）均值: **${styleSwitch.avgGrowthToday.toFixed(1)}%**`);
            console.log(`     🔹 今日防御端（银行/煤炭/石油等）均值: **${styleSwitch.avgDefToday.toFixed(1)}%**`);
            console.log(`     🔹 切换强度: **${styleSwitch.switchIntensity}pp**（5日进攻${styleSwitch.avgGrowth5d.toFixed(1)}%→防御${styleSwitch.avgDef5d.toFixed(1)}%→今日逆转）`);
            console.log(`     🔹 ${confirmed}`);
            console.log(`     🔹 今日领涨: ${styleSwitch.todayTop3.join('、')}`);
            console.log(`     🔹 5日领涨(被替代): ${styleSwitch.d5Top3.join('、')}`);
            if (styleSwitch.isBroadRally) {
                console.log(`     📌 防御端今日未跌（均值${styleSwitch.avgDefToday.toFixed(1)}%），属全面暴涨型增量资金入场，切换力度更强！`);
            }
            if (!styleSwitch.leaderConfirmed) {
                console.log(`     ⚠️ 领涨板块成交额不足500亿，需明日确认量能持续性`);
            }
            console.log(`     💡 **策略影响**: 推演标的应从5日评分第一切换为今日领涨板块，仓位从30%上调至${styleSwitch.leaderConfirmed ? '50%' : '40%'}，9:45确认条件应聚焦领涨板块放量`);
        } else if (styleSwitch.switchDirection === 'offense_to_defense') {
            console.log(`  🚨 **进攻→防御风格切换！**`);
            console.log(`     🔹 今日防御端均值: **${styleSwitch.avgDefToday.toFixed(1)}%**`);
            console.log(`     🔹 今日进攻端均值: **${styleSwitch.avgGrowthToday.toFixed(1)}%**`);
            console.log(`     🔹 切换强度: **${styleSwitch.switchIntensity}pp**`);
            console.log(`     💡 **策略影响**: 降低仓位至防守水平，回避进攻型板块`);
        }
        console.log("");
    }

    // ── 五、板块轮动追踪（多周期动量分析） ──
    console.log("\n━━━ 五、板块轮动追踪（多周期动量） ━━━\n");

    if (rotation && rotation.composite.length > 0) {
        console.log("  📊 板块5日动量排名（含实时对比）:\n");
        console.log(`  ${"排名".padEnd(6)} ${"板块".padEnd(12)} ${"5日涨跌".padEnd(10)} ${"今日实时".padEnd(10)} ${"相对强度".padEnd(16)} ${"动量趋势".padEnd(16)}`);
        console.log("  " + "-".repeat(70));
        const topN = Math.min(8, rotation.composite.length);
        for (let i = 0; i < topN; i++) {
            const s = rotation.composite[i];
            const d5 = fmtPct(s.change5d);
            const rt = fmtPct(s.realtime);
            const rs = s.rs !== null ? s.rs.toFixed(2) : '—';
            const rsDisplay = s.rs !== null ? (s.rs > 0 ? '+' : '') + s.rs.toFixed(1) + 'pp' : '—';
        console.log(`  ${String(i+1).padEnd(6)} ${s.name.padEnd(12)} ${d5.padEnd(10)} ${rt.padEnd(10)} ${rsDisplay.padEnd(16)} ${s.momentum.padEnd(16)}`);
        }

        console.log(`\n  🌊 轮动信号: ${rotation.rotationSignal}`);

        // ── 板块RS相对强度解读（超额收益分析） ──
        const strongRS = rotation.composite.filter(s => s.rs !== null && s.rs > 3);
        const weakRS = rotation.composite.filter(s => s.rs !== null && s.rs < -3);
        if (strongRS.length > 0) {
            console.log(`\n  🔥 **板块相对强度（RS）**：超额收益 >+3pp 表示显著跑赢大盘，资金集中流入`);
            console.log(`     ✅ **真突破确认**：${strongRS.slice(0,5).map(s => `${s.name}(+${s.rs.toFixed(1)}pp)`).join('、')}`);
            if (strongRS.length > 5) console.log(`     ... 共 ${strongRS.length} 个板块跑赢大盘`);
        }
        if (weakRS.length > 0) {
            console.log(`     ⚠️ **弱势板块**（超额<-3pp）：${weakRS.slice(0,4).map(s => `${s.name}(${s.rs.toFixed(1)}pp)`).join('、')}`);
            if (weakRS.length > 4) console.log(`     ... 共 ${weakRS.length} 个板块跑输大盘`);
        }
        // 真突破vs诱多研判：大盘缩量+板块放量 → 资金聚焦；大盘放量+板块冲高回落 → 分歧
        const topRS = strongRS[0];
        if (topRS) {
            const topRealtime = rotation.composite.find(s => s.code === topRS.code)?.realtime || 0;
            const topRSItem = rotation.composite.find(s => s.code === topRS.code);
            if (topRealtime > 0 && topRSItem?.change5d > 1) {
                console.log(`     📌 **${topRS.name}** 今日续涨 ${fmtPct(topRealtime)}，5日超额+${topRS.rs.toFixed(1)}pp，资金聚焦型真突破 ✅`);
            } else if (topRealtime > 0) {
                console.log(`     📌 **${topRS.name}** 今日微涨 ${fmtPct(topRealtime)}，超额收益显著，关注后续量能配合`);
            } else {
                console.log(`     📌 **${topRS.name}** 虽跑赢大盘但今日回调 ${fmtPct(topRealtime)}，警惕获利盘兑现 ⚠️`);
            }
        }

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
        console.log("     ※ 沪深300覆盖沪深两市300只大盘股；上证50是其核心成分子集（沪市前50大），上证50走势通常与沪深300高度一致但波动更大");
    }

    // 六、量价资金流向分析与涨跌预测
    console.log("\n━━━ 六、量价资金流向分析与涨跌预测 ━━━\n");

    if (fundFlow && fundFlow.length > 0) {
        const inflow = fundFlow.filter(s => s.flowScore >= 55);
        const outflow = fundFlow.filter(s => s.flowScore < 30);

        if (inflow.length > 0) {
            console.log("  🔥 资金流入信号（含量比 + 涨跌预测）:\n");
            console.log(`  ${"板块".padEnd(12)} ${"量比".padEnd(8)} ${"5日涨跌".padEnd(10)} ${"资金信号".padEnd(34)} ${"预测".padEnd(14)}`);
            console.log("  " + "-".repeat(80));
            for (const s of inflow.slice(0, 5)) {
                const chg = s.d5Change ? fmtPct(parseFloat(s.d5Change)) : '—';
                const volStr = s.volRatio ? s.volRatio.toFixed(2) + 'x' : '—';
                const predStr = s.prediction ? `${s.prediction.label}` : '';
                console.log(`  ${s.name.padEnd(12)} ${String(volStr).padEnd(8)} ${String(chg).padEnd(10)} ${s.flowSignal.padEnd(34)} ${predStr.padEnd(14)}`);
            }
        }

        if (outflow.length > 0) {
            console.log(`\n  💧 资金流出风险（含量比 + 涨跌预测）:\n`);
            console.log(`  ${"板块".padEnd(12)} ${"量比".padEnd(8)} ${"5日涨跌".padEnd(10)} ${"资金信号".padEnd(34)} ${"预测".padEnd(14)}`);
            console.log("  " + "-".repeat(80));
            for (const s of outflow.slice(0, 5)) {
                const chg = s.d5Change ? fmtPct(parseFloat(s.d5Change)) : '—';
                const volStr = s.volRatio ? s.volRatio.toFixed(2) + 'x' : '—';
                const predStr = s.prediction ? `${s.prediction.label}` : '';
                console.log(`  ${s.name.padEnd(12)} ${String(volStr).padEnd(8)} ${String(chg).padEnd(10)} ${s.flowSignal.padEnd(34)} ${predStr.padEnd(14)}`);
            }
        }

        if (inflow.length === 0 && outflow.length === 0) {
            console.log("  ➖ 无明显资金流入/流出信号，板块间资金相对均衡");
        }

        // ── 涨跌预测汇总 ──
        const downPreds = fundFlow.filter(s => s.prediction?.direction === 'down').slice(0, 5);
        const downCodes = new Set(downPreds.map(s => s.code));
        // 看涨列表排除同时出现在看跌的板块（避免同一板块既看涨又看跌的矛盾）
        let upPreds = fundFlow.filter(s => s.prediction?.direction === 'up').slice(0, 5);
        upPreds = upPreds.filter(s => !downCodes.has(s.code));
        if (upPreds.length > 0 || downPreds.length > 0) {
            console.log("\n  🔮 基于资金流向的涨跌预测:\n");
            if (upPreds.length > 0) {
                console.log(`  📈 看涨板块（资金驱动型上涨预期）:`);
                for (const s of upPreds) {
                    const volStr = s.volRatio ? `量比${s.volRatio.toFixed(2)}x` : '';
                    console.log(`     ${s.name.padEnd(12)} ${volStr ? volStr.padEnd(10) : ' '.padEnd(10)} [${
                        s.prediction.confidence === '高' ? '✅ 高置信度' :
                        s.prediction.confidence === '中高' ? '📊 中高置信度' :
                        s.prediction.confidence === '中' ? '📊 中等置信度' : '⚠️ 低置信度'}]`);
                    console.log(`     └ ${s.prediction.reason}`);
                }
            }
            if (downPreds.length > 0) {
                console.log(`\n  📉 看跌板块（资金流出型下跌风险）:`);
                for (const s of downPreds) {
                    const volStr = s.volRatio ? `量比${s.volRatio.toFixed(2)}x` : '';
                    console.log(`     ${s.name.padEnd(12)} ${volStr ? volStr.padEnd(10) : ' '.padEnd(10)} [${
                        s.prediction.confidence === '高' ? '✅ 高置信度' :
                        s.prediction.confidence === '中高' ? '📊 中高置信度' :
                        s.prediction.confidence === '中' ? '📊 中等置信度' : '⚠️ 低置信度'}]`);
                    console.log(`     └ ${s.prediction.reason}`);
                }
            }
        }

        // ── 数据质量检测：当成交量数据大面积缺失时提示 ──
        const withVol = fundFlow.filter(s => s.volRatio !== null && s.volRatio > 0).length;
        const total = fundFlow.length;
        if (total > 3 && withVol < total * 0.3) {
            console.log(`\n  ⚠️ 数据质量提示：仅 ${withVol}/${total} 个板块有有效成交量数据（${(withVol/total*100).toFixed(0)}%），`);
            console.log(`     因 iFinD API 返回的5日历史数据异常，资金流向判断暂以涨跌幅为主，量价配合分析受限。`);
            console.log(`     待API数据恢复后，量比、资金流入/流出信号等将自动恢复正常。`);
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

            // ── 无量能确认板块预警（评分高但缺成交量数据，可信度打折） ──
            const noVolTop = (recommendations.top3 || []).filter(t3 => {
                const f = fundFlow?.find(s => s.name === t3.name);
                return f && !f.hasVolume;
            });
            for (const s of noVolTop) {
                const f = fundFlow.find(f => f.name === s.name);
                const closingName = closingStrategy?.targetSector?.name;
                if (closingName && s.name !== closingName) {
                    console.log(`     📌 ${s.name}评分${s.totalScore}分但无量能确认，可信度打折扣。实战优先级低于${closingName}（量价共振确认），仅作观察，不急于建仓`);
                }
            }

            // 高位回调板块特别提示：5日动量高+当日暴跌 ↓ 降为观望并提示等待缩量
            const highRiskSectors = sectorScores.filter(
                s => s.rating === '➖ 中性观望' && s.momentum.includes('高位回调') && s.realtimeChange < -3
            );
            for (const hs of highRiskSectors) {
                const hsChange5d = rotation?.composite?.find(s => s.name === hs.name)?.change5d || 0;
                console.log(`     📌 ${hs.name}今日补跌${Math.abs(hs.realtimeChange).toFixed(2)}%超预期，虽5日动量仍高（${hsChange5d.toFixed(1)}%），但短期风险>机会。建议等待量能萎缩且不再创新低后再评估`);
            }

            // 检测板块轮动切换：5日动量TOP5中未被评分TOP3覆盖的板块
            if (rotation?.composite && sectorScores) {
                const rotTop5Names = rotation.composite.slice(0, 5).map(s => s.name);
                const scoreTop3Names = sectorScores.slice(0, 3).map(s => s.name);
                // 双重过滤：不在TOP3 + 在sectorScores任意位置（排除数据不一致的幽灵条目）
                const scoreAllNames = sectorScores.map(s => s.name);
                const overlooked = rotTop5Names.filter(n => n !== '—' && !scoreTop3Names.includes(n) && scoreAllNames.includes(n));
                if (overlooked.length > 0) {
                    const notes = [];
                    for (const name of overlooked) {
                        const item = rotation.composite.find(s => s.name === name);
                        if (item) {
                            const todayStr = item.realtime > 0 ? `+${item.realtime.toFixed(2)}%` : `${item.realtime.toFixed(2)}%`;
                            if (item.change5d > 1) {
                                notes.push(`     ${name} 5日动量+${item.change5d.toFixed(1)}%但今日${todayStr}，边际强度已被评分TOP3赶超，关注重心建议转移`);
                            } else {
                                notes.push(`     ${name}（5日${item.change5d > 0 ? '+' : ''}${item.change5d.toFixed(1)}% / 今日${todayStr}）虽进入5日最强，但强度不足，暂不列为优先关注`);
                            }
                        }
                    }
                    if (notes.length > 0) {
                        console.log(`\n  📌 板块轮动切换监测:`);
                        for (const n of notes) console.log(n);
                    }
                }
            }
        }
    } else {
        console.log("  ⚠️ 数据不足，无法生成综合评分");
    }

    // ── 八、机会与风险提醒 ──
    console.log("\n━━━ 八、机会与风险提醒 ━━━\n");
    console.log(opportunityAlerts.reportText);

    // ── 九、收盘后策略分析（大盘状态+板块状态+仓位建议） ──
    console.log("\n━━━ 九、收盘后策略分析 ━━━\n");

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
        console.log(`     📌 仓位分层：基准25%（防守）｜冰点35%（14:45确认止跌）｜超额40%（仅限银行等主线+9:45放量确认）`);
        if (cs.strategy?.dynamicRules?.length > 0) {
            console.log(`     📍 仓位规则:`);
            for (const rule of cs.strategy.dynamicRules) {
                console.log(`        ${rule}`);
            }
            console.log(`     🔑 9:45开盘确认信号:`);
            const leaderName = cs.targetSector?.name || '目标';
            console.log(`        ✅ 若9:45前上证反包站稳3900点且${leaderName}成交>昨日同期80% → 加仓至上限`);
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
                divergenceReason.push(`     • 舆情采样自财经新闻，存在"好消息才上新闻"的天然偏误——今日看多6篇/看空0篇不代表无风险`);
                divergenceReason.push(`     • 当前大盘偏离度 ${cs.ma5Data?.deviation?.toFixed(1) || '?'}%，放量下跌（${cs.shChgChange || '?'}%），科技全线重挫，价格信号优先于新闻情绪`);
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
        const calcWidth = (idx) => (parseInt(shRow?.[idx]) || 0) + (parseInt(szRow?.[idx]) || 0);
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
        const volumeDod2 = closingStrategy?.dodDesc || '';
        const volume = shAmt > 6000e8
            ? `🟡 ${volumeDod2 || `放量（${(shAmt/1e8).toFixed(0)}亿）`}`
            : shAmt > 4000e8 ? `🟢 正常（${(shAmt/1e8).toFixed(0)}亿）`
            : `🟡 缩量（${(shAmt/1e8).toFixed(0)}亿）`;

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
            `${recommendations.marketAdvice}\n\n✅ **建议关注**\n${recommendations.buyRecs}\n\n⛔ **建议回避**\n${recommendations.avoidRecs}\n\n📌 ${recommendations.rotationAdvice}`
            : '';

        await sendFeishuCard({
            time: new Date().toLocaleString('zh-CN'),
            indices: indicesSummary,
            width: { up, down, limitUp, limitDown, total, upRatio, sentiment: widthSentiment },
            topSectors,
            flopSectors,
            activeSectors,
            scenarioProjections,
            backupVerification: (() => {
                if (!indices.backup || !Object.keys(indices.backup).length) return '';
                const confirmNotes = [];
                for (const [code, bq] of Object.entries(indices.backup)) {
                    const iRow = idxRows.find(r => r[0] === code);
                    if (iRow) {
                        const iChg = parseFloat(iRow[4]) || 0;
                        if (Math.abs(iChg - bq.change) > 0.3) {
                            confirmNotes.push(bq.name + ' iFinD ' + iChg.toFixed(2) + '% vs 腾讯 ' + bq.change.toFixed(2) + '%');
                        }
                    } else if (bq.change !== 0) {
                        confirmNotes.push(bq.name + ' ' + (bq.change >= 0 ? '+' : '') + bq.change.toFixed(2) + '%');
                    }
                }
                return confirmNotes.length ? '⚡ 备用数据源: ' + confirmNotes.join(' · ') : '';
            })(),
            fundFlowAnalysis: (() => {
                if (!byAmt || !byAmt.length || !byChg || !byChg.length) return '';
                const topAct = byAmt[0];
                let text = '';
                if (topAct.change > 0.5) text = '✅ "' + topAct.name + '" 成交额最大且大涨，资金主动流入';
                else if (topAct.change > 0) text = '✅ "' + topAct.name + '" 成交额最大且微涨，资金温和流入';
                else if (topAct.change > -1) text = '⚠️ "' + topAct.name + '" 成交额最大但跌，多空分歧较大';
                else text = '💧 "' + topAct.name + '" 成交额最大且大跌，放量下跌主力资金流出';
                const spread = (byChg[0].change - byChg[byChg.length - 1].change).toFixed(2);
                text += '\n📊 板块分化度: ' + spread + 'pp';
                // ── 资金流向预测摘要 ──
                const upPreds = fundFlow ? fundFlow.filter(s => s.prediction?.direction === 'up').slice(0, 3) : [];
                const downPreds = fundFlow ? fundFlow.filter(s => s.prediction?.direction === 'down').slice(0, 3) : [];
                if (upPreds.length > 0) {
                    text += '\n📈 看涨: ' + upPreds.map(s =>
                        s.name + '（量比' + (s.volRatio ? s.volRatio.toFixed(1) + 'x' : '—') + '）[' + s.prediction.confidence + ']'
                    ).join('、');
                }
                if (downPreds.length > 0) {
                    text += '\n📉 看跌: ' + downPreds.map(s =>
                        s.name + '（量比' + (s.volRatio ? s.volRatio.toFixed(1) + 'x' : '—') + '）[' + s.prediction.confidence + ']'
                    ).join('、');
                }
                text += '\n📌 指数上证口径，板块全市场口径';
                return text;
            })(),
            fundFlowPredictions: (() => {
                if (!fundFlow || !fundFlow.length) return '';
                const upPreds = fundFlow.filter(s => s.prediction?.direction === 'up').slice(0, 5);
                const downPreds = fundFlow.filter(s => s.prediction?.direction === 'down').slice(0, 5);
                const lines = [];
                if (upPreds.length) {
                    lines.push('📈 **看涨板块**');
                    for (const s of upPreds) {
                        const volStr = s.volRatio ? '量比' + s.volRatio.toFixed(2) + 'x' : '';
                        const conf = s.prediction.confidence === '高' ? '✅高' : s.prediction.confidence === '中高' ? '📊中高' : s.prediction.confidence === '中' ? '📊中' : '⚠️低';
                        lines.push(s.name + (volStr ? '(' + volStr + ')' : '') + '[' + conf + '] ' + s.prediction.reason);
                    }
                }
                if (downPreds.length) {
                    lines.push('');
                    lines.push('📉 **看跌板块**');
                    for (const s of downPreds) {
                        const volStr = s.volRatio ? '量比' + s.volRatio.toFixed(2) + 'x' : '';
                        const conf = s.prediction.confidence === '高' ? '✅高' : s.prediction.confidence === '中高' ? '📊中高' : s.prediction.confidence === '中' ? '📊中' : '⚠️低';
                        lines.push(s.name + (volStr ? '(' + volStr + ')' : '') + '[' + conf + '] ' + s.prediction.reason);
                    }
                }
                return lines.join('\n');
            })(),
            concepts: conceptSummary,
            trend,
            volume,
            hkSummary,
            sectorRotation: rotation ? `${rotation.rotationSignal}\n${rotation.rotationDetail}` : '',
            // 📌 板块轮动切换监测
            rotationTransitions: (() => {
                if (!rotation?.composite || !sectorScores) return '';
                const rotTop5Names = rotation.composite.slice(0, 5).map(s => s.name);
                const scoreTop3Names = sectorScores.slice(0, 3).map(s => s.name);
                const scoreAllNames = sectorScores.map(s => s.name);
                const overlooked = rotTop5Names.filter(n => n !== '—' && !scoreTop3Names.includes(n) && scoreAllNames.includes(n));
                if (!overlooked.length) return '';
                const notes = [];
                for (const name of overlooked) {
                    const item = rotation.composite.find(s => s.name === name);
                    if (item && item.change5d > 1) {
                        const todayStr = item.realtime > 0 ? '+' + item.realtime.toFixed(2) + '%' : item.realtime.toFixed(2) + '%';
                        notes.push(name + ' 5日动量+' + item.change5d.toFixed(1) + '%但今日' + todayStr + '，边际强度已被评分TOP3赶超，关注重心建议转移');
                    }
                }
                return notes.join('\n');
            })(),
            recommendations: recommendStr,
            opportunityAlerts,
            hotVolumePriceTrend: hotVolumePriceTrend ? {
                summary: hotVolumePriceTrend.summary,
                hotSignals: hotVolumePriceTrend.hotSectors.slice(0, 5).map(s => ({
                    name: s.name,
                    type: s.type,
                    pattern: s.pattern.label,
                    direction: s.forecast.direction === 'up' ? '📈看涨' : s.forecast.direction === 'down' ? '📉看跌' : '⏳观望',
                    confidence: s.forecast.confidence,
                    signal: s.forecast.signal
                }))
            } : null,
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
        });
    } else {
        console.error('ℹ️ 未配置 FEISHU_WEBHOOK_URL，跳过飞书推送');
    }
}

main().catch(console.error);
