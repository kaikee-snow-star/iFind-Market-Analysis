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
 * @param {string} sectorName - 板块名称
 * @param {number} days - 查询天数
 * @returns {Promise<Object>} 情绪分析结果
 */
async function querySectorSentiment(sectorName, days = 3) {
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

        const raw = r.data?.result?.content?.[0]?.text;
        if (!raw) return null;

        const p = JSON.parse(raw);
        if (p.code !== 1) return null;

        // 解析新闻数据
        let articles = [];
        const dataRaw = p.data?.data;
        if (dataRaw) {
            articles = typeof dataRaw === 'string' ? JSON.parse(dataRaw) : dataRaw;
        } else if (p.data?.text) {
            // 尝试从 text 字段解析
            try {
                articles = JSON.parse(p.data.text);
            } catch (e) {
                articles = [];
            }
        }

        if (!articles || articles.length === 0) return null;

        // 逐条分析情绪
        const results = [];
        for (const article of articles) {
            const title = article['资讯标题'] || '';
            const content = article['资讯内容'] || '';
            const date = article['日期'] || '';
            const url = article['URL'] || '';

            const { sentiment, score } = analyzeSentiment(title, content);
            results.push({ title, date, sentiment, score, url });
        }

        // 汇总情绪
        const posCount = results.filter(r => r.sentiment === 'positive').length;
        const negCount = results.filter(r => r.sentiment === 'negative').length;
        const neuCount = results.filter(r => r.sentiment === 'neutral').length;
        const avgScore = results.reduce((s, r) => s + r.score, 0) / (results.length || 1);

        // 整体情绪判定
        let overall;
        if (avgScore > 30) overall = '乐观 😊';
        else if (avgScore > 10) overall = '偏多 🙂';
        else if (avgScore > -10) overall = '中性 😐';
        else if (avgScore > -30) overall = '偏空 🙁';
        else overall = '悲观 😰';

        // 提取热点关键词
        const allText = results.map(r => r.title).join(' ');
        const hotTopics = SENTIMENT_WORDS.hotTopics
            .map(topic => {
                const regex = new RegExp(topic, 'g');
                const matches = allText.match(regex);
                return matches ? { topic, count: matches.length } : null;
            })
            .filter(Boolean)
            .sort((a, b) => b.count - a.count)
            .slice(0, 5);

        return {
            sectorName,
            articleCount: results.length,
            positive: posCount,
            negative: negCount,
            neutral: neuCount,
            avgScore: Math.round(avgScore),
            overall,
            hotTopics: hotTopics.map(h => h.topic),
            recentArticles: results.slice(0, 3).map(r => ({
                title: r.title.slice(0, 60),
                sentiment: r.sentiment,
                date: r.date
            }))
        };
    } catch (e) {
        console.error(`  ⚠️ ${sectorName} 情绪分析失败:`, e.message);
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

        const parsed = typeof spotData === 'string' ? JSON.parse(spotData) : spotData;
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
        const topGainers = withRatio.sort((a, b) => b.changePercent - a.changePercent).slice(0, 5);

        return {
            mostActive: mostActive.map(s => `${s.name}(${s.volumeRatio.toFixed(1)}%)`),
            topGainers: topGainers.map(s => `${s.name}(${s.changePercent.toFixed(1)}%)`),
            activeCount: withRatio.filter(s => s.volumeRatio > 1).length,
            totalActive: sectors.length
        };
    } catch (e) {
        console.error('  ⚠️ 板块成交情绪分析失败:', e.message);
        return null;
    }
}

/**
 * 综合市场情绪报告（整合新闻情绪 + 量价情绪）
 * @param {string} targetSector - 目标板块名称
 */
async function generateSentimentReport(targetSector) {
    console.error('  📡 采集市场情绪数据...');

    const [newsSentiment, volumeSentiment] = await Promise.all([
        querySectorSentiment(targetSector),
        querySectorVolumeSentiment().catch(() => null)
    ]);

    // 综合情绪信号
    let compositeSignal = 'neutral';
    let compositeScore = 0;
    let signals = [];

    if (newsSentiment) {
        compositeScore += newsSentiment.avgScore * 0.6; // 新闻权重60%
        signals.push({
            source: '新闻情绪',
            sentiment: newsSentiment.overall,
            score: newsSentiment.avgScore,
            detail: `共${newsSentiment.articleCount}篇相关新闻，看多${newsSentiment.positive}篇/看空${newsSentiment.negative}篇`
        });
    }

    if (volumeSentiment) {
        // 放量上涨 → 积极
        const activeBoost = Math.min(30, volumeSentiment.mostActive.length * 6);
        compositeScore += activeBoost * 0.4;
        signals.push({
            source: '量价情绪',
            sentiment: activeBoost > 15 ? '积极' : '中性',
            score: activeBoost,
            detail: `${volumeSentiment.activeCount}个板块放量，最活跃: ${volumeSentiment.mostActive.slice(0, 3).join(', ')}`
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
        signals
    };
}

module.exports = {
    analyzeSentiment,
    querySectorSentiment,
    querySectorVolumeSentiment,
    generateSentimentReport,
    SENTIMENT_WORDS
};
