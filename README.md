# 📊 iFinD Market Analysis

> 基于同花顺 iFinD MCP 服务的**大盘综合分析工具** — 一键输出完整的 A 股市场研判报告

[![Node.js](https://img.shields.io/badge/Node.js-18%2B-339933?logo=node.js)](https://nodejs.org)
[![Python](https://img.shields.io/badge/Python-3.8%2B-3776AB?logo=python)](https://python.org)
[![License](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![iFinD](https://img.shields.io/badge/Data-iFinD-1a73e8)](https://www.51ifind.com)

---

## 📋 项目简介

本项目是同花顺金融数据接口的封装与高级分析工具，覆盖 **A股、基金、债券、港美股、指数板块、宏观经济、新闻公告** 等全品类金融数据。

**核心亮点：**
- 🔥 **大盘综合分析** — 一键生成完整的市场研判报告（含指数、市场宽度、行业板块、热门概念、趋势研判）
- ⚡ **实时行情** — A股/基金/债券/指数日内高频数据与实时快照
- 🧠 **智能选股选基** — 自然语言条件筛选
- 📰 **新闻公告搜索** — 语义检索财经资讯与公司公告

---

## 🚀 快速开始

### 1. 获取密钥

1. 前往 [同花顺 MCP 官网](https://www.51ifind.com) 注册账号
2. 进入「个人中心 → 密钥」页面获取 `auth_token`
3. 在项目根目录创建 `mcp_config.json`：

```json
{
  "auth_token": "your-auth-token-here"
}
```

### 2. 环境要求

- **推荐**：Node.js 18+（`call-node.js`，零依赖）
- **备选**：Python 3.8+ + `requests` 库（`call.py`）

### 3. 运行大盘分析报告

**方式一：双击批处理文件（推荐）**
```bash
# 双击 run.bat（带环境检测和友好提示）
```

**方式二：命令行运行**
```bash
cd iFind-Market-Analysis
node src/market_analysis.js
```

### 4. 查看历史报告

每次运行结果会自动保存到 `reports/` 目录：
```
reports/
├── 大盘分析_20260708_111749.md   # 文件名包含时间戳
├── 大盘分析_20260708_111223.md
└── ...
```

> 💡 报告为 Markdown 格式，直接用浏览器或文本编辑器打开即可查看。

---

## 📊 大盘综合分析

本工具融合了网上主流的分析策略框架，一键输出完整的市场研判报告。

### 策略框架

| 框架 | 来源 | 核心逻辑 |
|:---|:---|:---|
| 🏛 资产择时模型 | 中信建投 | 筹码(3) + 资金流(2) + 技术指标(1) 加权评分 |
| 📈 市场情绪分析 | 华西证券 | 成交集中度、涨跌分布、振幅度量 |
| 🔄 五步复盘法 | 和讯投顾郭旭光 | 看大盘 → 看板块 → 看个股 → 看消息 → 定策略 |

### 分析维度

| 维度 | 数据内容 | 指标 |
|:---:|:---|:---|
| 📈 **主要指数行情** | 上证指数、深证成指、创业板指、科创50、沪深300 | 最新价、涨跌幅、成交额、最高/最低价、振幅 |
| 📊 **市场宽度分析** | 全市场涨跌分布 | 上涨/下跌家数、涨停/跌停家数、涨跌比、情绪判断 |
| 🏢 **行业板块分析** | 20个申万一级行业 + 热门概念 | 涨跌幅、资金活跃度排行、板块分化度 |
| 💰 **板块资金流向** | 量价关系分析 | 成交额最大板块的涨跌方向、资金流入/流出研判 |
| 📌 **热门概念板块** | 机器人、CPO光模块、PCB、医药 | 概念板块实时行情与点评 |
| 🧠 **综合研判** | 趋势判断 + 量能分析 | 趋势方向、放量/缩量、盘中波动、策略参考 |

### 代码参考

**申万一级行业板块（`.SL` 后缀）：**

| 分组 | 行业 |
|:---|:---|
| 🏭 **核心行业** | 电子、医药生物、银行、非银金融、食品饮料、电力设备、计算机、国防军工、机械设备、轻工制造 |
| 🔧 **周期与制造** | 基础化工、有色金属、传媒、通信、交通运输、房地产、商贸零售、煤炭、钢铁、石油石化 |

**热门概念板块（`.TI` 后缀）：**

| 代码 | 板块名称 | 说明 |
|:---:|:---|:---|
| `885517.TI` | 机器人概念 | 机器人产业链 |
| `886033.TI` | 共封装光学(CPO) | 光模块/AI算力 |
| `885959.TI` | PCB概念 | 印制线路板 |
| `801150.SL` | 医药生物 | 医药行业（复用申万） |

### 输出示例

```
==============================================================
   📊  大 盘 综 合 分 析 报 告
   2026/7/8 10:07:23
==============================================================

━━━ 一、主要指数行情 ━━━
  🔴 上证指数    3980.95    -0.23%    4699.6亿    +0.83%

━━━ 二、市场宽度分析 ━━━
  📈 上涨 2167 家    📉 下跌 4296 家    💡 情绪: 偏弱

━━━ 三、行业板块分析 ━━━
  【涨幅TOP5】           【跌幅TOP5】           【资金活跃TOP5】
  🟢 石油石化 +1.97%    🔴 PCB概念 -3.35%    🔥 电子 3473.6亿
  ...

━━━ 📌 热门概念板块追踪 ━━━
  🔴 机器人概念  -1.73%  3059.7亿
  🔴 共封装光学  -2.70%  2020.2亿
  🔴 PCB概念    -3.35%  1025.3亿
  ...

━━━ 四、综合研判 ━━━
  📍 趋势: 小幅回调，正常调整范围
  📍 量能: 正常水平（4700亿）
==============================================================
```

---

## 📚 数据服务说明

| 服务 | `server_type` | 主要工具 | 参考文档 |
|:---|:---:|:---|:---:|
| 实时行情 | `stock` / `fund` / `bond` / `index` | `*_highfreq_quotes` | [quotes.md](references/quotes.md) |
| A股数据 | `stock` | `search_stocks`, `get_stock_*` | [cn_stock.md](references/cn_stock.md) |
| 基金数据 | `fund` | `search_funds`, `get_fund_*` | [fund.md](references/fund.md) |
| 债券数据 | `bond` | `bond_*` | [bond.md](references/bond.md) |
| 港美股 | `global_stock` | `hk_us_*` | [global_stock.md](references/global_stock.md) |
| 指数板块 | `index` | `index_data`, `sector_data` | [index.md](references/index.md) |
| 宏观行业 | `edb` | `search_edb`, `get_edb_data` | [edb.md](references/edb.md) |
| 新闻公告 | `news` | `search_news`, `search_notice` | [news_notices.md](references/news_notices.md) |

### 发起自定义查询

```javascript
const { call } = require('./call-node.js');

// 查询股票行情
const result = await call("stock", "get_stock_performance", {
    query: "贵州茅台近5日涨跌幅"
});
console.log(result);
```

```python
from call import call

result = call("stock", "get_stock_performance", {
    "query": "贵州茅台近5日涨跌幅"
})
print(result);
```

---

## 📁 项目结构

```
iFind-Market-Analysis/
├── src/                    # 📦 源代码目录
│   ├── market_analysis.js  # 📊 大盘综合分析脚本（核心功能）
│   ├── call-node.js        # 📡 Node.js 数据请求封装（推荐）
│   └── call.py             # 🐍 Python 数据请求封装
├── run.bat                 # 🪟 Windows 批处理调用（双击运行）
├── reports/                # 📁 自动保存的历史报告（.gitignore）
│   └── archive/            # 📦 历史归档报告
├── references/             # 📚 子服务参考文档
│   ├── quotes.md           # 高频实时行情
│   ├── cn_stock.md         # A股数据
│   ├── fund.md             # 基金数据
│   ├── bond.md             # 债券数据
│   ├── global_stock.md     # 港美股数据
│   ├── index.md            # 指数板块数据
│   ├── edb.md              # 宏观经济/行业经济指标
│   └── news_notices.md     # 新闻资讯与公告
├── SKILL.md                # 🎯 iFinD 金融数据技能定义
├── config.json             # ⚙️ 飞书 Webhook 配置（用户自行创建）
├── README.md               # 项目文档
├── LICENSE                 # MIT 许可证
└── .gitignore              # Git 忽略规则
```

---

## ⚠️ 注意事项

1. **🔑 密钥安全**：`mcp_config.json` 已加入 `.gitignore`，请勿提交到仓库
2. **⏱ 请求限频**：免费用户 ≤ 2 req/s，个人版 ≤ 5 req/s，企业版 ≤ 10 req/s
3. **📏 查询上限**：单次请求主体数和指标数控制在 5 个以内（高频行情为 10 个）
4. **📅 数据边界**：高频行情仅支持交易日日内数据，不支持历史数据
5. **💻 编码问题**：Windows 下使用 PowerShell 时注意 UTF-8 编码（`chcp 65001`）
6. **⚠️ 投资提示**：本工具提供的数据与分析仅供参考，**不构成投资建议**

---

## 📄 许可证

本项目基于 [MIT License](LICENSE) 开源。

> _数据源：同花顺 iFinD 金融数据终端 · [https://www.51ifind.com](https://www.51ifind.com)_
