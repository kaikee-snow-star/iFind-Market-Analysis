/**
 * 机会提醒模块 — 智能检测市场机会与风险信号
 *
 * 融合多维度数据，自动识别以下机会类型：
 * - 市场级：恐慌超跌、强势行情、波动异常、量能异动
 * - 板块级：趋势突破、资金涌入、底部反转、超买预警、恐慌杀跌
 * - 组合信号：多指标共振
 *
 * 本小姐提醒你，机会检测不是投资建议，笨蛋！(￣^￣)ゞ
 */

// ── 默认阈值配置（可通过 config.json 覆盖） ──
const DEFAULT_THRESHOLDS = {
    // 市场宽度
    panicBreadth: 20,       // 上涨占比低于此值 → 恐慌超跌预警
    strongBreadth: 65,      // 上涨占比高于此值 → 强势市场预警
    extremeBreadth: 85,     // 上涨占比高于此值 → 过热预警

    // 波动
    volatilitySpike: 2.5,   // 振幅大于此值(%) → 波动异常预警

    // 板块突破
    sectorBreakout5d: 5,    // 5日涨跌幅大于此值(%) → 趋势突破
    sectorBreakoutVol: 1.3, // 今日成交额 / 5日均量 > 此值 → 放量确认

    // 资金涌入
    capitalSurgeVol: 1.8,   // 今日成交额 / 5日均量 > 此值 → 资金涌入
    capitalSurgeChange: 2,  // 5日涨跌幅 > 此值(%) → 配合上涨

    // 底部反转
    reversalDrop: -4,       // 5日涨跌幅 < 此值(%) → 超跌
    reversalRT: 0,          // 今日实时涨跌幅 > 此值(%) → 开始企稳或反弹

    // 超买预警
    overbought5d: 10,       // 5日涨跌幅 > 此值(%) → 短期超买

    // 恐慌杀跌
    panicDrop: -6,          // 5日涨跌幅 < 此值(%) → 恐慌杀跌
    panicVol: 1.3,          // 今日成交额 / 5日均量 > 此值 → 放量下跌

    // 涨停跌停
    limitUpSurge: 80,       // 涨停家数 > 此值 → 追涨热情高
    limitDownPanic: 50,     // 跌停家数 > 此值 → 恐慌情绪浓
};

/**
 * 从 config.json 加载阈值配置（合并到默认值上）
 */
function loadThresholds() {
    try {
        const fs = require('fs');
        const path = require('path');
        const cfgPath = path.join(__dirname, '..', 'config.json');
        if (fs.existsSync(cfgPath)) {
            const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf-8'));
            if (cfg.alert_thresholds && typeof cfg.alert_thresholds === 'object') {
                return { ...DEFAULT_THRESHOLDS, ...cfg.alert_thresholds };
            }
        }
    } catch (e) {
        // 配置文件不可用，使用默认值
    }
    return { ...DEFAULT_THRESHOLDS };
}

/**
 * 检测市场级机会信号
 *
 * @param {Object} marketData
 * @param {number} marketData.upRatio - 上涨占比(%)
 * @param {number} marketData.shChange - 上证涨跌幅(%)
 * @param {number} marketData.shAmt - 上证成交额(元)
 * @param {number} marketData.swing - 上证振幅(%)
 * @param {number} marketData.limitUp - 涨停家数
 * @param {number} marketData.limitDown - 跌停家数
 * @param {number} marketData.total - 总交易家数
 * @returns {Array<Object>} alerts
 */
function detectMarketAlerts(marketData) {
    const T = loadThresholds();
    const alerts = [];

    if (!marketData || marketData.total <= 0) return alerts;

    const { upRatio, shChange, shAmt, swing, limitUp, limitDown, total } = marketData;

    // 1) 恐慌超跌预警
    if (upRatio < T.panicBreadth) {
        const severity = upRatio < 15 ? '🔴 紧急' : '🟠 重要';
        alerts.push({
            type: 'market_oversold',
            severity,
            title: '市场恐慌超跌',
            description: `上涨占比仅 ${upRatio.toFixed(1)}%，普跌格局，可能存在超跌反弹机会`,
            detail: `上涨 ${marketData.up} 家 / 下跌 ${marketData.down} 家，跌停 ${limitDown} 家`,
            action: '关注超跌反弹机会，等待企稳信号后分批布局',
            score: Math.max(10, 100 - upRatio * 2),
        });
    }

    // 2) 强势行情预警
    if (upRatio > T.strongBreadth) {
        const severity = upRatio > T.extremeBreadth ? '🟠 重要' : '🟢 关注';
        alerts.push({
            type: 'market_strong',
            severity,
            title: upRatio > T.extremeBreadth ? '市场情绪过热' : '市场强势行情',
            description: `上涨占比 ${upRatio.toFixed(1)}%，赚钱效应显著`,
            detail: `上涨 ${marketData.up} 家 / 下跌 ${marketData.down} 家，涨停 ${limitUp} 家`,
            action: upRatio > T.extremeBreadth
                ? '情绪过热，注意追高风险，可适当减仓锁定利润'
                : '市场偏强，可适当参与强势板块',
            score: upRatio,
        });
    }

    // 3) 波动异常预警
    if (swing && swing > T.volatilitySpike) {
        const isDown = shChange < 0;
        alerts.push({
            type: 'market_volatility',
            severity: swing > 4 ? '🔴 紧急' : '🟡 提示',
            title: '盘中波动加剧',
            description: `上证振幅达 ${swing.toFixed(1)}%，多空争夺激烈`,
            detail: `方向: ${isDown ? '下行' : '上行'}震荡，成交额 ${(shAmt / 1e8).toFixed(0)}亿`,
            action: isDown
                ? '宽幅下跌震荡，严格控制仓位，不宜盲目抄底'
                : '宽幅上涨震荡，注意获利盘回吐压力',
            score: Math.min(100, swing * 25),
        });
    }

    // 4) 涨停潮 / 跌停潮
    if (limitUp > T.limitUpSurge) {
        alerts.push({
            type: 'market_limitUp_surge',
            severity: '🟢 关注',
            title: '涨停潮出现',
            description: `全市场 ${limitUp} 家涨停，短线追涨热情高`,
            detail: `跌停 ${limitDown} 家，市场情绪积极`,
            action: '短线情绪高涨，关注涨停板块的持续性，警惕次日分化',
            score: Math.min(100, 50 + limitUp * 0.5),
        });
    }

    if (limitDown > T.limitDownPanic) {
        alerts.push({
            type: 'market_limitDown_panic',
            severity: limitDown > 100 ? '🔴 紧急' : '🟠 重要',
            title: '跌停潮预警',
            description: `全市场 ${limitDown} 家跌停，恐慌情绪蔓延`,
            detail: `涨停 ${limitUp} 家，空头占据绝对优势`,
            action: '恐慌情绪浓厚，不宜盲目抄底，等待市场企稳后再行操作',
            score: Math.min(100, 30 + limitDown * 0.5),
        });
    }

    // 5) 量能异动
    if (shAmt > 6000e8 && shChange < -1.5) {
        alerts.push({
            type: 'market_volume_panic',
            severity: '🔴 紧急',
            title: '放量下跌预警',
            description: `上证放量成交 ${(shAmt / 1e8).toFixed(0)}亿，下跌 ${Math.abs(shChange).toFixed(2)}%${limitDown > 50 ? `，跌停${limitDown}家` : ''}`,
            detail: '放量下跌说明恐慌情绪蔓延，承接力极弱',
            action: `放量下跌是恐慌情绪蔓延的标志${limitDown > 50 ? `，跌停${limitDown}家说明承接力极弱` : ''}。绝对禁止抄底，等待缩量企稳后（成交额降至8000亿以下且跌停<50家）再评估`,
            score: 95,
        });
    }

    return alerts;
}

/**
 * 检测板块级机会与风险信号
 *
 * @param {Array<Object>} sectorScores - 综合评分结果
 * @param {Object} sectorHistory - 板块历史数据（含5日数据）
 * @param {Array<Object>} uniqueSectors - 板块实时数据
 * @param {Array<Object>} fundFlow - 资金流向分析结果
 * @returns {Array<Object>} alerts
 */
function detectSectorAlerts(sectorScores, sectorHistory, uniqueSectors, fundFlow) {
    const T = loadThresholds();
    const alerts = [];

    if (!sectorScores || !sectorScores.length) return alerts;

    // 构建板块历史映射
    const histMap = {};
    if (sectorHistory) {
        for (const [code, data] of Object.entries(sectorHistory)) {
            histMap[code] = data;
        }
    }

    // 构建资金流向映射
    const flowMap = {};
    if (fundFlow) {
        for (const item of fundFlow) {
            flowMap[item.code] = item;
        }
    }

    // 构建实时数据映射
    const rtMap = {};
    if (uniqueSectors) {
        for (const s of uniqueSectors) {
            rtMap[s.code] = s;
        }
    }

    for (const score of sectorScores) {
        const { code, name, totalScore, realtimeChange, details } = score;
        const hist = histMap[code];
        const flow = flowMap[code];
        const rt = rtMap[code];

        const d5Change = hist?.periods?.[5]?.change;
        const d5Volume = hist?.periods?.[5]?.volume;
        const rtAmount = rt?.amount || 0;
        const dailyAvg5 = d5Volume ? d5Volume / 5 : 0;

        if (d5Change === undefined || d5Change === null) continue;

        // ── 趋势突破 / 高位放量补跌 ──
        if (d5Change > T.sectorBreakout5d && dailyAvg5 > 0) {
            const volRatio = rtAmount / dailyAvg5;
            if (volRatio > T.sectorBreakoutVol) {
                // ★ 关键修正：今日大跌+放量=高位出货，不是突破
                if (realtimeChange < -1.5) {
                    alerts.push({
                        type: 'sector_breakdown',
                        severity: '🔴 紧急',
                        title: `${name} 高位放量补跌`,
                        description: `5日大涨 ${d5Change.toFixed(1)}% 后今日暴跌 ${Math.abs(realtimeChange).toFixed(2)}% 且放量 ${volRatio.toFixed(1)}x，典型获利盘涌出`,
                        detail: `综合评分 ${totalScore}分，高位长阴+放量=出货信号`,
                        action: '持有者止盈，未持者绝对禁止抄底，等待缩量（量比<0.8）且回踩20日线后再评估',
                        score: Math.min(100, 60 + d5Change * 3),
                        sector: name,
                    });
                } else {
                    alerts.push({
                        type: 'sector_breakout',
                        severity: '🔴 紧急',
                        title: `${name} 趋势突破`,
                        description: `5日大涨 ${d5Change.toFixed(1)}%，今日放量 ${volRatio.toFixed(1)}x 确认突破`,
                        detail: `综合评分 ${totalScore}分，今日实时 ${fmtPct(realtimeChange)}`,
                        action: '放量突破趋势确认，可关注回调低吸机会，注意设置止损',
                        score: Math.min(100, 60 + d5Change * 3),
                        sector: name,
                    });
                }
            } else if (d5Change > T.overbought5d) {
                // 高动量但成交量不足 → 超买预警
                alerts.push({
                    type: 'sector_overbought',
                    severity: '🟡 提示',
                    title: `${name} 短期超买`,
                    description: `5日大涨 ${d5Change.toFixed(1)}%，但成交量未能同步放大`,
                    detail: `综合评分 ${totalScore}分，短期涨幅较大需警惕回调`,
                    action: '短期涨幅已大，不宜追高，等待回调后再评估介入时机',
                    score: Math.min(80, 40 + d5Change * 2),
                    sector: name,
                });
            }
        }

        // ── 资金涌入信号 ──
        if (d5Change > T.capitalSurgeChange && dailyAvg5 > 0) {
            const volRatio = rtAmount / dailyAvg5;
            if (volRatio > T.capitalSurgeVol) {
                alerts.push({
                    type: 'sector_capital_inflow',
                    severity: '🟢 关注',
                    title: `${name} 资金涌入`,
                    description: `今日成交额达5日均量的 ${volRatio.toFixed(1)}x，资金加速流入`,
                    detail: `5日涨幅 ${d5Change.toFixed(1)}%，综合评分 ${totalScore}分`,
                    action: '资金持续流入，关注板块内龙头个股机会',
                    score: Math.min(85, 50 + volRatio * 15),
                    sector: name,
                });
            }
        }

        // ── 底部反转信号 ──
        if (d5Change < T.reversalDrop && realtimeChange !== null && realtimeChange > T.reversalRT) {
            alerts.push({
                type: 'sector_reversal',
                severity: '🟠 重要',
                title: `${name} 底部反转`,
                description: `5日大跌 ${d5Change.toFixed(1)}% 后今日企稳${realtimeChange > 0 ? '反弹' : ''}`,
                detail: `今日实时 ${fmtPct(realtimeChange)}，综合评分 ${totalScore}分`,
                action: '超跌后出现企稳迹象，关注是否形成底部反转，轻仓试探',
                score: Math.min(85, 70 + Math.abs(d5Change) * 2),
                sector: name,
            });
        }

        // ── 今日巨量暴跌（捕捉5日动量不高但当日暴跌+巨量的高位补跌，如电子-5.59%/6243亿） ──
        if (realtimeChange < -4 && d5Change > 0 && dailyAvg5 > 0) {
            const volRatio = rtAmount / dailyAvg5;
            if (volRatio > 1.5 && !alerts.some(a => a.sector === name && a.type === 'sector_breakdown')) {
                alerts.push({
                    type: 'sector_massive_drop',
                    severity: '🔴 紧急',
                    title: `${name} 今日巨量暴跌`,
                    description: `今日暴跌 ${Math.abs(realtimeChange).toFixed(2)}%，成交额 ${(rtAmount / 1e8).toFixed(0)}亿，天量抛售`,
                    detail: `5日涨幅 ${d5Change.toFixed(1)}%，今日一天吞噬多日涨幅`,
                    action: '天量抛售，主力资金出逃明显，暂时回避，等缩量止跌后再评估',
                    score: Math.min(90, 60 + Math.abs(realtimeChange) * 5),
                    sector: name,
                });
            }
        }

        // ── 恐慌杀跌信号 ──
        if (d5Change < T.panicDrop && dailyAvg5 > 0) {
            const volRatio = rtAmount / dailyAvg5;
            if (volRatio > T.panicVol) {
                alerts.push({
                    type: 'sector_panic_drop',
                    severity: '🔴 紧急',
                    title: `${name} 恐慌杀跌`,
                    description: `5日暴跌 ${d5Change.toFixed(1)}%，今日继续放量下跌`,
                    detail: `成交额达5日均量 ${volRatio.toFixed(1)}x，抛压沉重`,
                    action: '恐慌性杀跌，暂时回避，等缩量止跌后再评估',
                    score: Math.min(90, 50 + Math.abs(d5Change) * 3),
                    sector: name,
                });
            } else if (d5Change < T.panicDrop) {
                // 缩量下跌 → 可能接近底部
                alerts.push({
                    type: 'sector_bottom_watch',
                    severity: '🟡 提示',
                    title: `${name} 超跌关注`,
                    description: `5日暴跌 ${d5Change.toFixed(1)}%，成交量未放大可能接近底部`,
                    detail: `如果后续出现缩量止跌+放量反弹，即是入场信号`,
                    action: '加入观察列表，等待放量反弹确认底部后介入',
                    score: Math.min(70, 40 + Math.abs(d5Change) * 2),
                    sector: name,
                });
            }
        }

        // ── 资金流出风险 ──
        if (flow && flow.flowScore < 25) {
            alerts.push({
                type: 'sector_capital_outflow',
                severity: '🟡 提示',
                title: `${name} 资金流出`,
                description: flow.flowSignal,
                detail: `5日涨跌 ${d5Change.toFixed(1)}%，综合评分 ${totalScore}分`,
                action: '资金持续流出，短期回避为主',
                score: Math.min(60, 30 + (25 - flow.flowScore)),
                sector: name,
            });
        }
    }

    // 按严重性和评分排序
    const severityOrder = { '🔴 紧急': 0, '🟠 重要': 1, '🟢 关注': 2, '🟡 提示': 3 };
    alerts.sort((a, b) => {
        const sa = severityOrder[a.severity] ?? 99;
        const sb = severityOrder[b.severity] ?? 99;
        if (sa !== sb) return sa - sb;
        return (b.score || 0) - (a.score || 0);
    });

    return alerts;
}

/**
 * 生成机会提醒报告文本
 *
 * @param {Array<Object>} marketAlerts
 * @param {Array<Object>} sectorAlerts
 * @returns {string} 格式化的报告文本
 */
function formatAlertReport(marketAlerts, sectorAlerts, upRatio) {
    const allAlerts = [...marketAlerts, ...sectorAlerts];
    // 去重：同一板块（sector）只保留优先级最高的一条提醒
    const seenSectors = new Set();
    const deduped = [];
    for (const a of allAlerts) {
        if (a.sector) {
            if (seenSectors.has(a.sector)) continue;
            seenSectors.add(a.sector);
        }
        deduped.push(a);
    }
    // 用去重后的列表替换
    allAlerts.length = 0;
    allAlerts.push(...deduped);

    if (!allAlerts.length) {
        return (
            '  📋 当前未检测到明显的交易机会或风险信号\n' +
            '     市场运行平稳，建议维持当前策略观望\n'
        );
    }

    const lines = [];
    lines.push('  📋 机会与风险提醒（按优先级排序）:\n');

    // 按严重性分组
    const groups = {
        '🔴 紧急': [],
        '🟠 重要': [],
        '🟢 关注': [],
        '🟡 提示': [],
    };

    for (const alert of allAlerts) {
        if (groups[alert.severity]) {
            groups[alert.severity].push(alert);
        }
    }

    for (const [sevLabel, sevAlerts] of Object.entries(groups)) {
        if (sevAlerts.length === 0) continue;

        const groupTitle = sevLabel === '🔴 紧急' ? '  🚨 紧急提醒' :
                          sevLabel === '🟠 重要' ? '  ⚠️ 重要提醒' :
                          sevLabel === '🟢 关注' ? '  👀 机会关注' :
                          '  💡 温馨提示';
        lines.push(`  ${groupTitle}`);
        lines.push(`  ${'-'.repeat(54)}`);

        for (const alert of sevAlerts.slice(0, 5)) {
            lines.push(`  ${alert.severity} ${alert.title}`);
            lines.push(`     ${alert.description}`);
            lines.push(`     📌 ${alert.action}`);
            // 如果是板块级提醒，显示板块名称
            if (alert.sector) {
                lines.push(`     🏷️ ${alert.sector}`);
            }
            lines.push('');
        }
    }

    // 统计
    const total = allAlerts.length;
    const urgent = groups['🔴 紧急'].length;
    const important = groups['🟠 重要'].length;
    lines.push(`  📊 共 ${total} 条提醒（紧急 ${urgent} 条 / 重要 ${important} 条）\n`);

    // 大盘过热时，底部反转仅作观察不操作
    const hasReversal = allAlerts.some(a => a.type === 'sector_reversal');
    if (upRatio !== undefined && upRatio > 65 && hasReversal) {
        lines.push(`     📌 以上超跌反弹机会仅作观察，因大盘处于过热区间（上涨占比${upRatio.toFixed(1)}%），暂不执行开仓，等待回调后再评估。\n`);
    }

    return lines.join('\n');
}

/**
 * 汇总机会提醒（同时包含市场和板块）
 */
function generateOpportunityAlerts(sectorScores, sectorHistory, uniqueSectors, fundFlow, marketData) {
    const marketAlerts = detectMarketAlerts(marketData);
    const sectorAlerts = detectSectorAlerts(sectorScores, sectorHistory, uniqueSectors, fundFlow);
    const marketUpRatio = marketData?.upRatio;
    const reportText = formatAlertReport(marketAlerts, sectorAlerts, marketUpRatio);

    // 返回给飞书的结构化数据
    const criticalAlerts = [...marketAlerts, ...sectorAlerts]
        .filter(a => a.severity === '🔴 紧急')
        .slice(0, 3);

    return {
        marketAlerts,
        sectorAlerts,
        criticalAlerts,
        reportText,
        hasUrgent: marketAlerts.some(a => a.severity === '🔴 紧急') || sectorAlerts.some(a => a.severity === '🔴 紧急'),
        hasImportant: marketAlerts.some(a => a.severity === '🟠 重要') || sectorAlerts.some(a => a.severity === '🟠 重要'),
        totalCount: marketAlerts.length + sectorAlerts.length,
    };
}

function fmtPct(val) {
    if (val === null || val === undefined) return '—';
    const n = parseFloat(val);
    if (isNaN(n)) return '—';
    return (n > 0 ? '+' : '') + n.toFixed(2) + '%';
}

module.exports = {
    generateOpportunityAlerts,
    detectMarketAlerts,
    detectSectorAlerts,
    formatAlertReport,
    DEFAULT_THRESHOLDS,
};
