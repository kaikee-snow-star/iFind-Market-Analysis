/**
 * 雪球数据源模块 - 替代 iFinD MCP API
 *
 * 通过 stock-sdk MCP 桥接获取 A 股市场数据，输出与 iFinD API 兼容的格式，
 * 供 market_analysis.js 直接使用。
 */

const stockSdk = require('./stock_sdk_bridge.js');

// ── 申万行业代码 → 行业名称映射 ──
const SECTOR_NAME_MAP = {
    "801080.SL": "电子",
    "801150.SL": "医药生物",
    "801780.SL": "银行",
    "801790.SL": "非银金融",
    "801120.SL": "食品饮料",
    "801730.SL": "电力设备",
    "801750.SL": "计算机",
    "801740.SL": "国防军工",
    "801880.SL": "机械设备",
    "801140.SL": "轻工制造",
    "801030.SL": "基础化工",
    "801050.SL": "有色金属",
    "801760.SL": "传媒",
    "801770.SL": "通信",
    "801170.SL": "交通运输",
    "801180.SL": "房地产",
    "801200.SL": "商贸零售",
    "801020.SL": "煤炭",
    "801040.SL": "钢铁",
    "801960.SL": "石油石化",
};

// 反向映射：行业名称 → SL 代码
const NAME_TO_SL = {};
for (const [sl, name] of Object.entries(SECTOR_NAME_MAP)) {
    NAME_TO_SL[name] = sl;
}

const SECTOR_SL_CODES = Object.keys(SECTOR_NAME_MAP);
const SECTOR_NAMES = Object.values(SECTOR_NAME_MAP);

// ── 需要查询的主要指数 ──
const INDEX_SYMBOLS = [
    { code: "000001.SH", name: "上证指数",     queryCode: "000001",     source: "overview" },
    { code: "399001.SZ", name: "深证成指",     queryCode: "399001",     source: "overview" },
    { code: "399006.SZ", name: "创业板指",     queryCode: "399006",     source: "overview" },
    { code: "000688.SH", name: "科创50",       queryCode: "000688",     source: "overview" },
    { code: "000300.SH", name: "沪深300",      queryCode: "000300",     source: "overview" },
    { code: "HSTECH.HK", name: "恒生科技指数", queryCode: "HSTECH",     source: "hk"      },
    { code: "H30533.CSI", name: "港股通高股息", queryCode: "H30533",   source: "ashare"  },
    { code: "000922.CSI", name: "中证红利",     queryCode: "000922",    source: "ashare"  },
    { code: "H30269.CSI", name: "中证软件",     queryCode: "",          source: "none"    },
    { code: "CI005003.CI", name: "中信证券II",  queryCode: "",          source: "none"    },
];

// ── 硬编码的行业名称 → BK 代码映射（当 API 限流时备用） ──
const HARDCODED_INDUSTRY_BK = {
    "电子": "BK1201",
    "医药生物": "BK1216",
    "银行": "BK1283",
    "非银金融": "BK1203",
    "食品饮料": "BK0438",
    "电力设备": "BK1200",
    "计算机": "BK1207",
    "国防军工": "BK1204",
    "机械设备": "BK1205",
    "轻工制造": "BK1212",
    "基础化工": "BK1206",
    "有色金属": "BK0478",
    "传媒": "BK0486",
    "通信": "BK1215",
    "交通运输": "BK1210",
    "房地产": "BK1202",
    "商贸零售": "BK1213",
    "煤炭": "BK0437",
    "钢铁": "BK0479",
    "石油石化": "BK0464",
};

// 固定追踪题材板块——即使不在当日热门前 10 也始终出现在报告中
const ALWAYS_TRACKED_CONCEPTS = [
    { name: "通信", code: "BK1215" },
];

// ── 并发限制器 ──
class ConcurrencyLimiter {
    constructor(limit) {
        this.limit = limit;
        this.running = 0;
        this.queue = [];
    }
    async run(fn) {
        if (this.running >= this.limit) {
            await new Promise(resolve => this.queue.push(resolve));
        }
        this.running++;
        try {
            return await fn();
        } finally {
            this.running--;
            this.queue.shift()?.();
        }
    }
}

function safeJsonParse(str, fallback = null) {
    if (!str) return fallback;
    try { return JSON.parse(str); } catch (e) { return fallback; }
}

// ════════════════════════════════════════════════════════════════
//  公开 API
// ════════════════════════════════════════════════════════════════

/**
 * 获取所有实时数据（一次性调用）
 *
 * @returns {Promise<Object>} {
 *   indices: { data: { sympolMap, tables }, raw },
 *   conceptCodes: [[code, name], ...],
 *   sectorDataRaw: [{ tables, sympolMap }],
 *   uniqueSectors: [{ code, name, change, amount }],
 *   sectorHistory: { slCode: { name, code, d5Change, periods } },
 *   indexTrend: { ... } | null,
 *   market5dChange: number,
 * }
 */
async function fetchAll() {
    console.error("📡 [雪球数据源] 正在获取市场数据...");

    // ── 带重试的数据获取 ──
    const retry = (fn, label, retries = 2) => {
        const tryIt = (n) => fn()
            .then(r => {
                if (typeof r === 'string' && r.startsWith('Error:')) throw new Error(r);
                return r;
            })
            .catch(e => {
                if (n < retries) {
                    console.error(`  ⚠️ ${label}失败(重试${n+1}/${retries}):`, e.message);
                    return new Promise(r => setTimeout(r, 1000 * (n + 1))).then(() => tryIt(n + 1));
                }
                console.error(`  ⚠️ ${label}获取失败(已重试):`, e.message);
                return null;
            });
        return tryIt(0);
    };

    // 先获取大盘概览（最稳定）
    const overviewRaw = await retry(() => stockSdk.getMarketOverview(), "大盘概览");
    let overview = safeJsonParse(overviewRaw, {});

    // 立即启动涨跌家数统计（与行业列表并行，不阻塞后续流程）
    const riseFallPromise = Promise.all([
        retry(() => stockSdk.scanMarket({ minChange: 0.01, limit: 1, sortBy: 'changePercent', market: 'all' }), "上涨家数统计", 0).catch(() => null),
        retry(() => stockSdk.scanMarket({ maxChange: -0.01, limit: 1, sortBy: 'changePercent', order: 'asc', market: 'all' }), "下跌家数统计", 0).catch(() => null),
    ]);

    // ── 等待涨跌家数统计完成 ──
    const [riseScanRaw, fallScanRaw] = await riseFallPromise;

    // 获取行业 + 概念列表（各只尝试一次，因为 API 经常限流）
    const [industryRaw, conceptRaw] = await Promise.all([
        retry(() => stockSdk.getIndustryList(), "行业板块列表", 0),
        retry(() => stockSdk.getConceptList(), "概念板块列表", 0),
    ]);

    // 记录 MCP 是否可用（用于跳过后续 fund flow 历史等重调用）
    const mcpServedIndustry = industryRaw && typeof industryRaw === 'string' && !industryRaw.includes('EastMoney') && !industryRaw.includes('雪球');

    const industryAll = safeJsonParse(industryRaw, { data: [] });
    const conceptAll = safeJsonParse(conceptRaw, { data: [] });

    // 从全量列表（496个）中筛选 20 个申万一级行业
    const allFromApi = industryAll.data || [];
    const allConcepts = conceptAll.data || [];

    let industries = allFromApi.filter(ind => SECTOR_NAMES.includes(ind.name));
    let concepts = allConcepts;

    // 热点概念 top 10（即使 industry 失败也能拿到）
    if (!concepts || concepts.length === 0) {
        concepts = overview.conceptTop10 || [];
    }

    // ── 行业列表失败：用 overview 热门数据 + 硬编码 BK 码 ──
    if (!industries || industries.length === 0) {
        console.error('  ⚠️ 申万一级行业 API 限流，用硬编码映射');

        // 从 overview 的 top10/bottom10 中提取行业数据
        const allHot = [
            ...(overview.industryTop10 || []),
            ...(overview.industryBottom10 || []),
        ];
        const seenCodes = new Set();
        const hotMap = {};
        for (const h of allHot) {
            if (h.name && !seenCodes.has(h.code)) {
                seenCodes.add(h.code);
                hotMap[h.name] = h;
            }
        }

        // 对 SECTOR_NAMES 逐个查找
        for (const name of SECTOR_NAMES) {
            const fromHot = hotMap[name];
            if (fromHot) {
                // 用 overview 返回的数据
                industries.push({
                    name: fromHot.name,
                    code: HARDCODED_INDUSTRY_BK[name] || fromHot.code,
                    changePercent: fromHot.changePercent || 0,
                    price: fromHot.price || 0,
                    totalMarketCap: fromHot.totalMarketCap || 0,
                    turnoverRate: fromHot.turnoverRate || 0,
                });
            } else {
                // 不在 hot 列表里的行业给个空数据
                industries.push({
                    name: name,
                    code: HARDCODED_INDUSTRY_BK[name] || '',
                    changePercent: 0,
                    price: 0,
                    totalMarketCap: 0,
                    turnoverRate: 0,
                });
            }
        }
    }

    // ── 行业列表降级时，尝试用 getIndustrySpot 补实时涨跌幅 ──
    // getIndustryList 挂了但 getIndustrySpot 可能还能用（不同 MCP 端点）
    if (!mcpServedIndustry && industries.length > 0 && industries.every(ind => !ind.changePercent || ind.changePercent === 0)) {
        console.error('  ⚠️ 行业列表 MCP 失败，尝试用 getIndustrySpot 补充...');
        try {
            const spotRaw = await stockSdk.getIndustrySpot();
            const spotParsed = safeJsonParse(spotRaw, { data: [] });
            const spotMap = {};
            if (spotParsed?.data?.length > 0) {
                for (const s of spotParsed.data) {
                    if (s.name) spotMap[s.name] = s;
                }
                for (const ind of industries) {
                    const match = spotMap[ind.name];
                    if (match && match.changePercent !== undefined) {
                        ind.changePercent = match.changePercent || 0;
                        ind.price = match.price || 0;
                        ind.totalMarketCap = match.totalMarketCap || 0;
                        ind.turnoverRate = match.turnoverRate || 0;
                    }
                }
                const filled = industries.filter(ind => ind.changePercent && ind.changePercent !== 0).length;
                console.error(`  ✅ getIndustrySpot 补充了 ${filled}/${industries.length} 个行业数据`);
            }
        } catch (e) {
            console.error('  ⚠️ getIndustrySpot 补充失败:', e.message);
        }
    }

    // ── 用资金流历史补充行业实时涨跌幅和价格 ──
    // 仅在 MCP 行业数据正常时尝试（MCP 已挂时跳过，省 20 个调用）
    if (mcpServedIndustry && industries.length > 0 && industries.every(ind => !ind.changePercent || ind.changePercent === 0)) {
        console.error('  ⚠️ 行业实时涨跌幅为空，用资金流历史补充...');
        const ffLimiter = new ConcurrencyLimiter(3);
        const ffTasks = industries
            .filter(ind => HARDCODED_INDUSTRY_BK[ind.name])
            .map(ind =>
                ffLimiter.run(async () => {
                    try {
                        const bkCode = HARDCODED_INDUSTRY_BK[ind.name];
                        const raw = await stockSdk.getSectorFundFlowHistory(`90.${bkCode}`);
                        const parsed = safeJsonParse(raw, null);
                        if (parsed?.data?.length > 0) {
                            const latest = parsed.data[parsed.data.length - 1];
                            ind.changePercent = latest.changePercent || 0;
                            ind.price = latest.close || 0;
                        }
                    } catch (e) {
                        console.error(`  ⚠️ 行业 ${ind.name} 资金流历史获取失败:`, e.message);
                    }
                })
            );
        await Promise.all(ffTasks);
        const filled = industries.filter(ind => ind.changePercent && ind.changePercent !== 0).length;
        console.error(`  ✅ 已补充 ${filled}/${industries.length} 个行业的数据`);
    }

    // ── 并行获取港股指数 + A 股指数数据 ──
    const [hkDataRaw, ashareDataRaw] = await Promise.all([
        stockSdk.getHKQuotes(["HSTECH", "HSI"]).catch(e => {
            console.error("  ⚠️ 港股指数获取失败:", e.message);
            return null;
        }),
        stockSdk.getAShareQuotes(["sh000922", "shH30533"]).catch(e => {
            console.error("  ⚠️ 中证红利获取失败:", e.message);
            return null;
        }),
    ]);

    if (hkDataRaw && hkDataRaw.length > 200) console.error(`  📋 HK 数据长度: ${hkDataRaw.length}`);
    if (ashareDataRaw && ashareDataRaw.length > 200) console.error(`  📋 中证红利数据长度: ${ashareDataRaw.length}`);

    const hkData = hkDataRaw ? safeJsonParse(hkDataRaw, {}) : {};
    const ashareData = ashareDataRaw ? safeJsonParse(ashareDataRaw, {}) : {};

    // ── 解析涨跌家数 ──
    const riseScan = safeJsonParse(riseScanRaw, null);
    const fallScan = safeJsonParse(fallScanRaw, null);
    if (riseScan?.totalMatched > 0 || fallScan?.totalMatched > 0) {
        overview._riseCount = riseScan?.totalMatched || 0;
        overview._fallCount = fallScan?.totalMatched || 0;
        console.error(`  📊 涨跌家数: ${overview._riseCount} / ${overview._fallCount}`);
    }

    // ── 构建 index data（兼容 iFinD 格式） ──
    const indices = buildIndexData(overview, industries, hkData, ashareData);

    // ── 获取热门概念 TOP N ──
    const conceptCodes = buildConceptCodes(concepts);

    // ── 获取板块5日历史数据（并发限制 3 路） ──
    // ── 注意：必须先查历史再构建板块数据 ──
    //     querySectorHistory 会回填 industries[].changePercent（K线 backfill），
    //     buildSectorData 使用 industries 构建 uniqueSectors，
    //     顺序颠倒会导致今日涨跌幅全为 0。
    console.error("📡 [雪球数据源] 查询板块5日历史数据...");
    const sectorHistory = await querySectorHistory(industries, concepts, conceptCodes);

    // ── 构建板块实时数据（BK→SL 代码映射） ──
    const { sectorDataRaw, uniqueSectors } = buildSectorData(industries, concepts, conceptCodes);

    // ── 大盘5日涨跌幅、指数趋势 ──
    const market5dChange = computeMarket5dChange(overview);
    const indexTrend = buildIndexTrend(overview, hkData);

    console.error(`  ✅ [雪球数据源] 就绪: 指数 ${Object.keys(indices.data?.sympolMap || {}).length} 个, ` +
        `板块历史 ${Object.keys(sectorHistory).length} 个`);

    return { indices, conceptCodes, sectorDataRaw, uniqueSectors, sectorHistory, indexTrend, market5dChange };
}

// ════════════════════════════════════════════════════════════════
//  内部实现
// ════════════════════════════════════════════════════════════════

function buildIndexData(overview, industries, hkData, ashareData) {
    const sympolMap = {};
    const header = ["代码", "简称", "时间", "最新价", "涨跌幅", "成交额", "最高价", "最低价",
                     "上涨家数", "下跌家数", "涨停家数", "跌停家数", "振幅"];

    const timeStr = new Date().toLocaleTimeString("zh-CN", { hour12: false }).slice(0, 5);
    const idxData = overview.indices || [];
    const ztCount = overview.ztCount || 0;
    const dtCount = overview.dtCount || 0;

    // 全市场涨跌家数：优先用 scan_market 统计，次之 sectorBreadth，
    // 最后回退到从行业列表汇总
    const totalRise = overview._riseCount ||
        overview.sectorBreadth?.industryRiseBoardCount ||
        industries.reduce((s, ind) => s + (ind.riseCount || 0), 0);
    const totalFall = overview._fallCount ||
        overview.sectorBreadth?.industryFallBoardCount ||
        industries.reduce((s, ind) => s + (ind.fallCount || 0), 0);

    // HK / A 股指数查找
    // 注意：stock-sdk 返回扁平对象（数字键），不是 {data: []}
    const hkMap = {};
    for (const k of Object.keys(hkData)) {
        const item = hkData[k];
        if (item && item.code) hkMap[item.code] = item;
    }
    const ashareMap = {};
    for (const k of Object.keys(ashareData)) {
        const item = ashareData[k];
        if (item && item.code) ashareMap[item.code] = item;
    }

    const rows = [];
    for (const idx of INDEX_SYMBOLS) {
        sympolMap[idx.code] = idx.name;
        let matched = null;
        if (idx.source === "overview") matched = idxData.find(i => i.code === idx.queryCode);
        else if (idx.source === "hk") matched = hkMap[idx.queryCode];
        else if (idx.source === "ashare") matched = ashareMap[idx.queryCode];

        if (matched) {
            rows.push([idx.code, idx.name, timeStr,
                String(matched.price || 0),
                String(matched.changePercent || 0),
                String(Math.round((matched.amount || 0) * 10000)),
                String(matched.high || 0), String(matched.low || 0),
                String(idx.code === "000001.SH" ? totalRise : 0),
                String(idx.code === "000001.SH" ? totalFall : 0),
                String(idx.code === "000001.SH" ? ztCount : 0),
                String(idx.code === "000001.SH" ? dtCount : 0),
                String(matched.amplitude || 0)
            ]);
        } else {
            rows.push([idx.code, idx.name, timeStr, "0","0","0","0","0","0","0","0","0","0"]);
            if (idx.source !== "none") {
                console.error(`  ⚠️ 指数 ${idx.name}(${idx.code}) 未找到数据`);
            }
        }
    }

    return {
        data: { sympolMap, tables: [header, ...rows] },
        raw: JSON.stringify({ sympolMap, tables: [header, ...rows] }),
    };
}

/**
 * 短线风格概念过滤名单
 * 同花顺概念板块中混入了大量短线交易分类（昨日涨停、连板、打板等），
 * 这些不是真正的行业/产业概念，在报告中会挤占真正有价值的概念 TOP10 位置。
 * 使用正则模式匹配进行过滤。
 */
const STYLE_CONCEPT_FILTER = [
    /^昨日/,              // 昨日涨停、昨日连板、昨日首板、昨日打二板以上表现等
    /打板/,               // 打板系列
    /连板/,               // 连板系列（含含一字）
    /首板/,               // 首板系列
    /炸板/,               // 炸板系列
    /多板/,               // 多板系列（如最近多板）
    /^(题材股|强势股|东方财富热股)$/,  // 特定非行业概念
];

function isStyleConcept(name) {
    return STYLE_CONCEPT_FILTER.some(pattern => pattern.test(name));
}

function buildConceptCodes(concepts, topN = 10) {
    const filtered = concepts.filter(c => !isStyleConcept(c.name));
    // 防止过滤过头：如果全被过滤掉就回退到原始列表
    const candidates = filtered.length > 0 ? filtered : concepts;
    const sorted = [...candidates].sort((a, b) => (a.rank || 999) - (b.rank || 999));
    const dynamic = sorted.slice(0, topN).map(c => [c.code, c.name]);

    // 合并固定追踪题材板块（去重，确保始终在列表中）
    const seen = new Set(dynamic.map(([code]) => code));
    for (const ac of ALWAYS_TRACKED_CONCEPTS) {
        if (!seen.has(ac.code)) {
            dynamic.push([ac.code, ac.name]);
            seen.add(ac.code);
        }
    }
    return dynamic;
}

/**
 * 构建板块实时数据
 * 关键：行业板块使用 SL 代码（匹配 sectorHistory），概念板块使用原始 BK 代码
 */
function buildSectorData(industries, concepts, conceptCodes) {
    const sympolMap = {};
    const header = ["代码", "简称", "时间", "最新价", "涨跌幅", "成交额"];
    const timeStr = new Date().toLocaleTimeString("zh-CN", { hour12: false }).slice(0, 5);

    const sectorNameSet = new Set(SECTOR_NAMES);
    const sectorRows = [];

    for (const ind of industries) {
        if (sectorNameSet.has(ind.name)) {
            const slCode = NAME_TO_SL[ind.name] || ind.code;
            sympolMap[slCode] = ind.name;
            sectorRows.push([slCode, ind.name, timeStr,
                String(ind.price || 0),
                String(ind.changePercent || 0),
                String(Math.round((ind.totalMarketCap || 0) * (ind.turnoverRate || 0) / 100))
            ]);
        }
    }

    // 热门概念板块
    const conceptCodeSet = new Set(conceptCodes.map(c => c[0]));
    const conceptRows = [];
    for (const c of concepts) {
        if (conceptCodeSet.has(c.code)) {
            sympolMap[c.code] = c.name;
            conceptRows.push([c.code, c.name, timeStr,
                String(c.price || 0),
                String(c.changePercent || 0),
                String(Math.round((c.totalMarketCap || 0) * (c.turnoverRate || 0) / 100))
            ]);
        }
    }

    const allRows = [...sectorRows, ...conceptRows];

    // uniqueSectors：行业用 SL 码，概念用 BK 码
    const uniqueSectors = allRows.map(r => ({
        code: r[0],
        name: sympolMap[r[0]] || r[1] || r[0],
        change: parseFloat(r[4]) || 0,
        amount: parseFloat(r[5]) || 0,
    }));

    return {
        sectorDataRaw: [{ sympolMap, tables: [header, ...allRows] }],
        uniqueSectors,
        sectorNameMap: sympolMap,
    };
}

/**
 * 获取板块5日历史数据（并发限制 3 路）
 */
async function querySectorHistory(industries, concepts, conceptCodes) {
    const result = {};

    // industry name → BK code
    const nameToBK = {};
    for (const ind of industries) nameToBK[ind.name] = ind.code;

    // 行业板块
    const sectorQueries = [];
    for (const slCode of SECTOR_SL_CODES) {
        const name = SECTOR_NAME_MAP[slCode];
        const bkCode = nameToBK[name];
        if (bkCode) {
            sectorQueries.push({ code: bkCode, name, slCode, type: 'industry' });
        } else {
            console.error(`  ⚠️ 未找到行业 "${name}" 的 BK 代码`);
            result[slCode] = { name, code: slCode, d5Change: 0, periods: {} };
        }
    }

    // 热门概念
    const conceptCodeSet = new Set(conceptCodes.map(c => c[0]));
    for (const c of concepts) {
        if (conceptCodeSet.has(c.code)) {
            sectorQueries.push({ code: c.code, name: c.name, type: 'concept' });
        }
    }

    const maxQueries = 18;
    const batch = sectorQueries.slice(0, maxQueries);
    const limiter = new ConcurrencyLimiter(3);

    // 计算起始日期：10 个自然日前（涵盖约 7-8 个交易日）
    const startDate = new Date(Date.now() - 10 * 86400000)
        .toISOString().slice(0, 10).replace(/-/g, '');

    const tasks = batch.map((q) =>
        limiter.run(async () => {
            try {
                const klineStr = q.type === 'concept'
                    ? await stockSdk.getConceptKline(q.code, 'daily', startDate)
                    : await stockSdk.getIndustryKline(q.code, 'daily', startDate);

                const klineData = safeJsonParse(klineStr, null);
                // stock-sdk 返回扁平数组；也兼容 {data: [...]} 格式
                const klineArr = Array.isArray(klineData) ? klineData : (klineData?.data || []);
                if (klineArr.length >= 2) {
                    const sorted = [...klineArr]
                        .sort((a, b) => (a.date || a.timestamp || 0) - (b.date || b.timestamp || 0));
                    const latest = sorted[sorted.length - 1];
                    const prev = sorted.length >= 2 ? sorted[sorted.length - 2] : null;
                    const oldest = sorted[0];
                    const lc = parseFloat(latest.close || latest.price || 0);
                    const oc = parseFloat(oldest.close || oldest.price || 0);
                    const d5Change = oc > 0 ? ((lc - oc) / oc * 100) : 0;
                    const totalVol = sorted.reduce((s, k) =>
                        s + parseFloat(k.amount || k.volume || 0), 0);
                    const rc = Math.round(d5Change * 100) / 100;
                    // 从 K 线末两根计算今日涨跌幅
                    let todayChange = 0;
                    if (prev) {
                        const prevClose = parseFloat(prev.close || prev.price || 0);
                        todayChange = prevClose > 0 ? Math.round((lc - prevClose) / prevClose * 10000) / 100 : 0;
                    }
                    // 优先使用 K 线中的 changePercent 字段
                    if (latest.changePercent !== undefined) todayChange = Math.round(parseFloat(latest.changePercent) * 100) / 100;
                    // 回填 industries 中对应行业的 changePercent
                    const matchedInd = industries.find(i => i.code === q.code || i.name === q.name);
                    if (matchedInd && !matchedInd.changePercent) {
                        matchedInd.changePercent = todayChange || 0;
                        matchedInd.price = lc || 0;
                        if (todayChange !== 0) console.error(`  ✅ K线回填 ${q.name}: todayChange=${todayChange}%`);
                    } else if (matchedInd && matchedInd.changePercent) {
                        // 已有点数据
                    } else if (!matchedInd) {
                        console.error(`  ⚠️ K线回填未匹配: ${q.name} code=${q.code}`);
                    }
                    return [q.slCode || q.code, {
                        name: q.name,
                        code: q.slCode || q.code,
                        d5Change: rc,
                        todayChange: todayChange,
                        periods: { 5: { change: rc, volume: Math.round(totalVol) } },
                    }];
                }
            } catch (e) { /* fall through to live data */ }

            const todayChange = findTodayChange(q, industries, concepts);
            const resultCode = q.slCode || q.code;
            return [resultCode, {
                name: q.name,
                code: resultCode,
                d5Change: todayChange,
                periods: { 5: { change: todayChange, volume: 0 } },
            }];
        })
    );

    const resolved = await Promise.all(tasks);
    for (const [code, data] of resolved) {
        if (code && data) result[code] = data;
    }

    // 未查询到的用今日实时数据
    for (const q of sectorQueries.slice(maxQueries)) {
        const resultCode = q.slCode || q.code;
        if (!result[resultCode]) {
            const todayChange = findTodayChange(q, industries, concepts);
            result[resultCode] = {
                name: q.name,
                code: resultCode,
                d5Change: todayChange,
                periods: { 5: { change: todayChange, volume: 0 } },
            };
        }
    }

    return result;
}

function findTodayChange(q, industries, concepts) {
    const pool = q.type === 'concept' ? concepts : industries;
    const found = pool.find(i => i.code === q.code);
    return found ? (found.changePercent || 0) : 0;
}

function computeMarket5dChange(overview) {
    const sh = (overview.indices || []).find(i => i.code === "000001");
    return sh?.changePercent ?? 0;
}

function buildIndexTrend(overview, hkData) {
    const result = {};
    for (const idx of (overview.indices || [])) {
        result[idx.code] = {
            name: idx.name,
            change20d: idx.changePercent || 0,
            volume20d: idx.amount || 0,
        };
    }
    for (const k of Object.keys(hkData)) {
        const item = hkData[k];
        if (item && item.code && !result[item.code]) {
            result[item.code] = {
                name: item.name || item.code,
                change20d: item.changePercent || 0,
                volume20d: item.amount || 0,
            };
        }
    }
    return Object.keys(result).length > 0 ? result : null;
}

module.exports = { fetchAll, buildIndexData, buildConceptCodes, buildSectorData, NAME_TO_SL, STYLE_CONCEPT_FILTER };
