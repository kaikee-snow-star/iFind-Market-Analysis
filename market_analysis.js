const { call } = require('./call-node.js');
const fs = require('fs');
const path = require('path');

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

// 格式化数字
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
    return (n / 1e8).toFixed(1) + "亿";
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
            symbols: "000001.SH,399001.SZ,399006.SZ,000688.SH,000300.SH",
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
    let shRow, szRow, cybRow;
    if (indices.data) {
        const idxMap = indices.data.sympolMap || {};
        const rows = (indices.data.tables || []).slice(1);
        shRow = rows.find(r => r[0] === "000001.SH");
        szRow = rows.find(r => r[0] === "399001.SZ");
        cybRow = rows.find(r => r[0] === "399006.SZ");

        console.log("\n━━━ 一、主要指数行情 ━━━\n");

        // 表头
        const hdr = ["指数", "最新价", "涨跌幅", "成交额", "振幅", "最高", "最低"];
        console.log("  " + hdr.join("    "));
        console.log("  " + "-".repeat(58));

        for (const row of rows) {
            const name = (idxMap[row[0]] || row[1] || row[0]).padEnd(8);
            const price = fmtPrice(row[3]).padEnd(10);
            const chg = fmtPct(row[4]).padEnd(10);
            const amt = fmtAmt(row[5]).padEnd(10);
            const swing = row[12] ? fmtPct(row[12]) : "—";
            const high = fmtPrice(row[6]).padEnd(9);
            const low = fmtPrice(row[7]).padEnd(9);
            console.log(`  ${icon(row[4])} ${name} ${price} ${chg} ${amt} ${swing.padEnd(8)} ${high} ${low}`);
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

    // 建立完整的code→name映射
    const nameMap = {};
    for (const s of SECTOR_CODES) nameMap[s[0]] = s[1];

    // 收集所有板块数据
    const allSectors = [];
    for (const block of sectorDataRaw) {
        const rows = (block.tables || []).slice(1);
        for (const row of rows) {
            allSectors.push({
                code: row[0],
                name: nameMap[row[0]] || block.sympolMap?.[row[0]] || row[1] || row[0],
                change: parseFloat(row[4]) || 0,
                amount: parseFloat(row[5]) || 0
            });
        }
    }

    // 去重（取最后一次出现的值，避免分块查询的重复）
    const seen = new Set();
    const uniqueSectors = [];
    for (const s of allSectors) {
        if (!seen.has(s.code)) {
            seen.add(s.code);
            uniqueSectors.push(s);
        }
    }

    // 排序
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
        const reportDir = path.join(__dirname, 'reports');
        fs.mkdirSync(reportDir, { recursive: true });
        const filePath = path.join(reportDir, `大盘分析_${ts}.md`);
        const content = reportLines.join('\n');
        fs.writeFileSync(filePath, content, 'utf-8');
        console.error(`\n📁 报告已保存: ${filePath} (${(content.length / 1024).toFixed(1)}KB)`);
    } catch (e) {
        console.error('保存报告失败:', e.message);
    }
}

main().catch(console.error);
