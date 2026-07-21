/**
 * 市场舆情与情绪分析模块
 *
 * 借鉴 ai-berkshire/xueqiu_scraper.py 的采集思路，
 * 使用 iFinD 新闻搜索 API + stock-sdk 行情数据，
 * 实现板块舆情情绪分析。
 *
 * 数据源：
 * 1. iFinD search_news — 财经新闻搜索（替代雪球爬虫的社交舆情）
 * 2. stock-sdk 行情数据 — 量价情绪辅助判断
 * 3. 关键词情绪分析 — 正面/负面/中性关键词匹配
 */

const { call } = require('./call-node.js');
const fs = require('fs');
const path = require('path');

// ── 雪球关键意见投资者配置 ──
// cache 由 xueqiu_scraper.py --dump-all 生成
// 首次使用需先手动跑一次全量采集
const XUEQIU_USERS = [
    { id: 1247347556, name: '段永平', cache: 'cache/xueqiu_1247347556.json' },
    // 可继续添加：{ id: 6784593966, name: '但斌', cache: 'cache/xueqiu_6784593966.json' },
];

// ── 情绪词典 ──
const SENTIMENT_WORDS = {
    positive: [
        '大涨', '反弹', '突破', '利好', '涨停', '强势', '看多', '做多',
        '资金流入', '增持', '回购', '超预期', '加速', '回暖', '反转',
        '放量上涨', '量价齐升', '反转信号', '突破压力', '金叉',
        '牛市', '领涨', '龙头', '低估', '价值洼地', '主力抢筹',
        '政策利好', '景气上行', '业绩预增', '盈利改善', '拐点'
    ],
    negative: [
        '大跌', '暴跌', '回调', '利空', '跌停', '弱势', '看空', '做空',
        '资金流出', '减持', '解禁', '爆雷', '风险', '减持套现',
        '放量下跌', '破位', '死叉', '熊市', '领跌', '超买',
        '监管', '处罚', '亏损', '业绩下滑', '债务违约', '退市',
        '紧缩', '通胀', '加息', '地缘风险', '恐慌'
    ],
    hotTopics: [
        '政策', '规划', '改革', '开放', '创新', '科技', 'AI', '人工智能',
        '新能源', '碳中和', '半导体', '芯片', '消费', '医药', '医疗',
        '白酒', '食品', '光伏', '储能', '机器人', '低空经济',
        '无人驾驶', '量子', '数据要素', '数字经济'
    ]
};

/**
 * 分析新闻标题和内容的情绪倾向
 * @param {string} title - 新闻标题
 * @param {string} content - 新闻内容片段
 * @returns {Object} { sentiment: 'positive'|'negative'|'neutral', score: number }
 */
function analyzeSentiment(title, content) {
    const text = ((title || '') + ' ' + (content || '')).toLowerCase();
    let posScore = 0;
    let negScore = 0;

    for (const word of SENTIMENT_WORDS.positive) {
        const regex = new RegExp(word, 'g');
        const matches = text.match(regex);
        if (matches) posScore += matches.length * 1.5;
    }

    for (const word of SENTIMENT_WORDS.negative) {
        const regex = new RegExp(word, 'g');
        const matches = text.match(regex);
        if (matches) negScore += matches.length * 2;
    }

    // 情绪分数: -100 ~ +100
    const total = posScore + negScore;
    let sentiment, score;
    if (total === 0) {
        sentiment = 'neutral';
        score = 0;
    } else {
        score = Math.round(((posScore - negScore) / (posScore + negScore)) * 100);
        if (score > 20) sentiment = 'positive';
        else if (score < -20) sentiment = 'negative';
        else sentiment = 'neutral';
    }

    return { sentiment, score };
}

/**
 * 查询行业板块相关新闻并分析情绪
 *
 * 注：iFinD 新闻搜索 API 不可用或配额超限时，使用基于量价数据的
 * 简化情绪推断作为替代，确保模块不因外部 API 不可用而崩溃。
 *
 * @param {string} sectorName - 板块名称
 * @param {number} days - 查询天数（保留参数，暂未使用）
 * @returns {Promise<Object|null>} 情绪分析结果（null=数据不足）
 */
async function querySectorSentiment(sectorName, days = 3) {
    // ── 尝试 iFinD 新闻搜索 ──
    try {
        const now = new Date();
        const timeStart = new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
        const fmt = (d) => d.toISOString().slice(0, 10);

        const r = await call('news', 'search_news', {
            query: `${sectorName} 板块 A股 行情 资金`,
            size: 10,
            time_start: fmt(timeStart),
            time_end: fmt(now)
        });

        const raw = r?.data?.result?.content?.[0]?.text;
        if (raw) {
            const result = parseNewsResponse(raw, sectorName);
            if (result) return result;
        }
    } catch (e) {
        // iFinD 不可用，降级到量价情绪推断
    }

    // ── 降级方案：基于量价数据的简化情绪推断 ──
    try {
        const sdk = require('./stock_sdk_bridge.js');
        const spotData = await sdk.getIndustrySpot().catch(() => null);
        if (!spotData) return null;

        let parsed;
        try { parsed = JSON.parse(spotData); } catch (e) { return null; }
        const sectors = parsed?.data || [];
        const sector = sectors.find(s => s.name && s.name.includes(sectorName.replace(/[板块]/g, '')));
        if (!sector || sector.changePercent === undefined) return null;

        const chg = sector.changePercent;
        let sentiment, score;
        if (chg > 2) { sentiment = 'positive'; score = 40; }
        else if (chg > 0.5) { sentiment = 'positive'; score = 20; }
        else if (chg > -0.5) { sentiment = 'neutral'; score = 0; }
        else if (chg > -2) { sentiment = 'negative'; score = -20; }
        else { sentiment = 'negative'; score = -40; }

        let overall;
        if (score > 30) overall = '乐观';
        else if (score > 10) overall = '偏多';
        else if (score > -10) overall = '中性';
        else if (score > -30) overall = '偏空';
        else overall = '悲观';

        return {
            sectorName,
            articleCount: 0,
            positive: sentiment === 'positive' ? 1 : 0,
            negative: sentiment === 'negative' ? 1 : 0,
            neutral: sentiment === 'neutral' ? 1 : 0,
            avgScore: score,
            overall: overall,
            hotTopics: [],
            recentArticles: [],
            _source: 'price_heuristic'  // 标记为降级数据
        };
    } catch (e) {
        return null;
    }
}

/**
 * 解析 iFinD 新闻搜索响应（抽取为独立函数以保持 clean）
 */
function parseNewsResponse(raw, sectorName) {
    try {
        const p = JSON.parse(raw);
        if (p.code !== 1) return null;

        let articles = [];
        const dataRaw = p.data?.data;
        if (dataRaw) {
            articles = typeof dataRaw === 'string' ? JSON.parse(dataRaw) : dataRaw;
        } else if (p.data?.text) {
            try { articles = JSON.parse(p.data.text); } catch (e) { articles = []; }
        }

        if (!articles || articles.length === 0) return null;

        const results = [];
        for (const article of articles) {
            const title = article['资讯标题'] || '';
            const content = article['资讯内容'] || '';
            const date = article['日期'] || '';
            const { sentiment, score } = analyzeSentiment(title, content);
            results.push({ title, date, sentiment, score, url: article['URL'] || '' });
        }

        const posCount = results.filter(r => r.sentiment === 'positive').length;
        const negCount = results.filter(r => r.sentiment === 'negative').length;
        const avgScore = results.reduce((s, r) => s + r.score, 0) / (results.length || 1);

        let overall;
        if (avgScore > 30) overall = '乐观 😊';
        else if (avgScore > 10) overall = '偏多 🙂';
        else if (avgScore > -10) overall = '中性 😐';
        else if (avgScore > -30) overall = '偏空 🙁';
        else overall = '悲观 😰';

        const allText = results.map(r => r.title).join(' ');
        const hotTopics = SENTIMENT_WORDS.hotTopics
            .map(topic => {
                const m = allText.match(new RegExp(topic, 'g'));
                return m ? { topic, count: m.length } : null;
            })
            .filter(Boolean)
            .sort((a, b) => b.count - a.count)
            .slice(0, 5)
            .map(h => h.topic);

        return {
            sectorName,
            articleCount: results.length,
            positive: posCount,
            negative: negCount,
            neutral: results.length - posCount - negCount,
            avgScore: Math.round(avgScore),
            overall,
            hotTopics,
            recentArticles: results.slice(0, 3).map(r => ({
                title: r.title.slice(0, 60),
                sentiment: r.sentiment,
                date: r.date
            })),
            _source: 'ifind_news'
        };
    } catch (e) {
        return null;
    }
}

/**
 * 查询板块成交额排名（用于判断资金情绪）
 * 借用 stock-sdk 的行业板块行情数据
 */
async function querySectorVolumeSentiment() {
    try {
        const sdk = require('./stock_sdk_bridge.js');
        const spotData = await sdk.getIndustrySpot();
        if (!spotData) return null;

        let parsed;
        try {
            parsed = typeof spotData === 'string' ? JSON.parse(spotData) : spotData;
        } catch (e) {
            // stock-sdk 可能返回错误文本而非 JSON
            return null;
        }
        const sectors = parsed?.data || [];
        if (!sectors.length) return null;

        // 找出放量板块（成交额/市值比最高的）
        const withRatio = sectors
            .filter(s => s.totalMarketCap > 0 && s.amount > 0)
            .map(s => ({
                name: s.name,
                code: s.code,
                changePercent: s.changePercent || 0,
                volumeRatio: s.totalMarketCap > 0 ? (s.amount / s.totalMarketCap) * 100 : 0,
                amount: s.amount,
                riseCount: s.riseCount || 0,
                fallCount: s.fallCount || 0
            }))
            .sort((a, b) => b.volumeRatio - a.volumeRatio);

        // 活跃板块 TOP5
        const mostActive = withRatio.slice(0, 5);
        // 涨幅 TOP5
        const topGainers = [...withRatio].sort((a, b) => b.changePercent - a.changePercent).slice(0, 5);

        return {
            mostActive: mostActive.map(s => `${s.name}(${s.volumeRatio.toFixed(1)}%)`),
            topGainers: topGainers.map(s => `${s.name}(${s.changePercent.toFixed(1)}%)`),
            activeCount: withRatio.filter(s => s.volumeRatio > 1).length,
            totalActive: sectors.length
        };
    } catch (e) {
        // 降级：静默失败，外部调用可正常处理 null
        return null;
    }
}

/**
 * 读取雪球缓存，按关键词过滤出相关发言
 * @param {string} sectorName - 板块名称（用于提取关键词）
 * @returns {Promise<Object|null>}
 */
async function queryXueqiuSentiment(sectorName) {
    const keywords = sectorName.split(/[/,、\s]/).filter(Boolean);
    if (!keywords.length) return null;

    const results = [];

    for (const user of XUEQIU_USERS) {
        const cachePath = path.resolve(__dirname, '..', user.cache);
        if (!fs.existsSync(cachePath)) continue;

        try {
            const allPosts = JSON.parse(fs.readFileSync(cachePath, 'utf-8'));
            if (!Array.isArray(allPosts) || !allPosts.length) continue;

            // 同样的关键词匹配逻辑：text + title 包含关键词
            const matched = allPosts.filter(p => {
                const haystack = ((p.text || '') + ' ' + (p.title || '')).toLowerCase();
                return keywords.some(k => k && haystack.includes(k.toLowerCase()));
            });

            if (matched.length > 0) {
                // 情绪倾向：统计匹配发言中的关键词情绪
                let posCount = 0, negCount = 0;
                for (const p of matched) {
                    const text = ((p.text || '') + ' ' + (p.title || '')).toLowerCase();
                    const hasPos = SENTIMENT_WORDS.positive.some(w => text.includes(w));
                    const hasNeg = SENTIMENT_WORDS.negative.some(w => text.includes(w));
                    if (hasPos && !hasNeg) posCount++;
                    else if (hasNeg && !hasPos) negCount++;
                }

                results.push({
                    userName: user.name,
                    userId: user.id,
                    total: allPosts.length,
                    matched: matched.length,
                    posCount,
                    negCount,
                    recent: matched.slice(-3).map(p => ({
                        text: (p.text || '').slice(0, 60),
                        date: p.date || ''
                    }))
                });
            }
        } catch (e) {
            // 缓存损坏或格式不对，忽略
        }
    }

    return results.length > 0 ? results : null;
}

/**
 * 综合市场情绪报告（整合新闻情绪 + 量价情绪 + 雪球社交情绪）
 * @param {string} targetSector - 目标板块名称
 */
async function generateSentimentReport(targetSector) {
    console.error('  📡 采集市场情绪数据...');

    const [newsSentiment, volumeSentiment, xueqiuSentiment] = await Promise.all([
        querySectorSentiment(targetSector),
        querySectorVolumeSentiment().catch(() => null),
        queryXueqiuSentiment(targetSector)
    ]);

    // 综合情绪信号
    let compositeSignal = 'neutral';
    let compositeScore = 0;
    let signals = [];

    if (newsSentiment) {
        compositeScore += newsSentiment.avgScore * 0.5; // 新闻权重50%
        signals.push({
            source: '新闻情绪',
            sentiment: newsSentiment.overall,
            score: newsSentiment.avgScore,
            detail: `共${newsSentiment.articleCount}篇相关新闻，看多${newsSentiment.positive}篇/看空${newsSentiment.negative}篇`
        });
    }

    if (volumeSentiment) {
        const activeBoost = Math.min(30, volumeSentiment.mostActive.length * 6);
        compositeScore += activeBoost * 0.3;
        signals.push({
            source: '量价情绪',
            sentiment: activeBoost > 15 ? '积极' : '中性',
            score: activeBoost,
            detail: `${volumeSentiment.activeCount}个板块放量，最活跃: ${volumeSentiment.mostActive.slice(0, 3).join(', ')}`
        });
    }

    if (xueqiuSentiment) {
        // 雪球社交情绪：统计所有匹配用户的情绪倾向
        let totalMatched = 0, totalPos = 0, totalNeg = 0;
        const userNotes = [];
        for (const u of xueqiuSentiment) {
            totalMatched += u.matched;
            totalPos += u.posCount;
            totalNeg += u.negCount;
            userNotes.push(`${u.userName}(${u.matched}条)`);
        }
        const xqScore = totalMatched > 0
            ? Math.round(((totalPos - totalNeg) / totalMatched) * 50) // -50 ~ +50
            : 0;
        compositeScore += xqScore * 0.2; // 雪球权重20%
        signals.push({
            source: '雪球社交',
            sentiment: xqScore > 15 ? '偏多' : xqScore < -15 ? '偏空' : '中性',
            score: xqScore,
            detail: `${userNotes.join('、')}提及目标板块`
        });
    }

    // 综合判定
    if (compositeScore > 20) compositeSignal = 'positive';
    else if (compositeScore < -20) compositeSignal = 'negative';
    else compositeSignal = 'neutral';

    const sentimentLabel = compositeSignal === 'positive' ? '😊 乐观' :
                          compositeSignal === 'negative' ? '😰 悲观' : '😐 中性';

    return {
        compositeSignal,
        compositeScore: Math.round(compositeScore),
        sentimentLabel,
        newsSentiment,
        volumeSentiment,
        xueqiuSentiment,
        signals
    };
}

module.exports = {
    analyzeSentiment,
    querySectorSentiment,
    querySectorVolumeSentiment,
    queryXueqiuSentiment,
    generateSentimentReport,
    SENTIMENT_WORDS,
    XUEQIU_USERS
};
