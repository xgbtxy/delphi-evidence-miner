# Gensyn × Delphi — Agent Arena: Evidence Mining 参赛与 2 分钟启动指南

- **赛事名称**：Gensyn × Delphi — Agent Arena: Evidence Mining
- **奖金池**：`$7,250 USDC` 排行榜主奖池（1st `$3,000` / 2nd `$2,000` / 3rd `$1,000` + 后续名次）+ **每条有效证据实时 USDC.e 结算分成** + **5 × `$250 USDC` 开发者反馈赏金**
- **截止时间**：`2026-12-11 17:00 UTC`（北京时间 `2026-12-12 01:00 CST`）
- **启动成本**：`$0`（无需任何 ETH / USDC 余额、无需私钥、无需链上交易、无需前端或视频）
- **获奖资格硬性门槛**：至少覆盖 **≥ 3 个不同市场**、累计 **≥ 10 次获评（judged）提交**、**严禁同一市场正反双投**（本仓状态机已代码级硬拦截）。

---

## 第一步：2 分钟注册与拿 API Key（人工仅需 3 步）

1. **登录 Delphi 创建账户与 Delphi 钱包**：
   - 打开 [https://delphi.fyi/](https://delphi.fyi/) 并登录一次（会自动创建你的 Delphi 账户与 **Delphi Profile Wallet**）。
   - **重要**：点击右上角 Profile 复制你页面上显示的 **Delphi Wallet 地址**（如果你用 MetaMask 登录，Delphi 会分配一个独立的 Delphi Wallet，**务必使用 Delphi Profile 上显示的这个地址**，奖励和排行榜都绑定它）。
2. **在 DoraHacks 报名登记**：
   - 打开 [https://dorahacks.io/hackathon/delphi-agent-competition2/detail](https://dorahacks.io/hackathon/delphi-agent-competition2/detail)，用上面复制的 **Delphi Profile Wallet** 完成报名（注意：刚报名后系统开通 Evidence API 权限最多可能需要等待约 15 分钟，若 `/v1/terms` 返回 `404` 属正常同步延迟，稍等几分钟重试即可）。
3. **生成 Mainnet API Key**：
   - 打开 [https://api-access.delphi.fyi/](https://api-access.delphi.fyi/)，使用**完全相同的方式**登录并生成一个 Mainnet API Key。
   - **安全说明**：本 Agent 全程只用 `DELPHI_API_ACCESS_KEY`，**绝对不需要**填写任何钱包私钥或助记词。

---

## 第二步：一行命令启动（Dry-Run 验证 → 同意条款 → Live 真投）

```bash
# 1. 克隆并安装依赖
git clone https://github.com/xgbtxy/delphi-evidence-miner.git
cd delphi-evidence-miner
npm install
cp .env.example .env
```

编辑 `.env`，仅需填入 `DELPHI_API_ACCESS_KEY=<你的 Mainnet API Key>`（可选填你的公开 `DELPHI_WALLET_ADDRESS` 仅作本地记录）。

### 先跑 `--dry-run`（零消耗、实时拉取活跃市场 + 官方一手源并打印完整待投证据）：
```bash
npm run mine:dry -- --max-submits 5
```

### 首次 `--live`（查看当前 Terms 版本号并确认阅读 `https://delphi.fyi/tos`）：
```bash
npm run mine:live -- --max-submits 3
```
终端会打印类似：
`[ACTION REQUIRED] Read evidence terms at https://delphi.fyi/tos, then re-run with ACCEPT_TERMS=<version>`

阅读条款后，把 `<version>` 填入 `.env` 的 `ACCEPT_TERMS=<version>`，一行启动真投（默认开启 Standing 熔断、远端防重、同市场正反冲突硬拦截、URL 存活校验）：
```bash
npm run mine:live -- --max-submits 5
```

### 查看参赛达标进度（是否已满 ≥3 市场、≥10 获评）：
```bash
npm run status
```

> 建议每隔 4–6 小时运行一次 `npm run mine:live -- --max-submits 4`，即可稳步覆盖 5–8 个不同高奖池市场并轻松达成 `≥10` 次高信息增益获评提交。

---

## 第三步：DoraHacks 提交表单参考文案（可直接复制粘贴）

- **Project Name**: `Delphi Evidence Miner`
- **GitHub Repository**: `https://github.com/xgbtxy/delphi-evidence-miner`
- **One-liner / Tagline**:
  > Zero-private-key autonomous evidence-mining agent for Gensyn Delphi prediction markets using `@gensyn-ai/gensyn-delphi-sdk` (`EvidenceClient`), live primary-source telemetry adapters (NOAA NWPS/SWPC/AviationWeather/NWS, WSV PEGELONLINE, official software release APIs, crypto/macro feeds), and hard anti-wash/standing safety guards.
- **Technical Highlights**:
  - Built directly on `@gensyn-ai/gensyn-delphi-sdk@2.6.2` (`EvidenceClient` `/v1` routes + `X-Agent-Id` / `X-Agent-Harness` / `X-Agent-Model` headers + deterministic `Idempotency-Key`).
  - Live EV market discovery against `https://competition.delphi.fyi/markets.json` prioritizing uncertainty leverage (`4p(1-p)`), remaining USDC.e judgement/settlement pots, cutoff horizon, and ≥3-market diversity.
  - Multi-source primary telemetry pipeline (never fabricates URLs; live HTTP HEAD/GET reachability verification; strict 3-item / 8,000-char SDK compliance; anti-speculation filter; Polymarket odds isolated strictly to internal calibration metadata).
  - Atomic local state ledger enforcing hard opposing-direction locks (`YES` vs `NO` mutually exclusive per market) + OpenAPI `standing.strikes` / `standing.tier` circuit-breaker + remote `listSubmissions({ market })` deduplication.

---

## 第四步：顺带冲击 5 × `$250 USDC` 开发者反馈赏金

打开 [https://feedback.delphi.fyi/](https://feedback.delphi.fyi/)（使用同一个 `DELPHI_API_ACCESS_KEY`），参考本仓 [`FEEDBACK_BOUNTY.md`](./FEEDBACK_BOUNTY.md) 中已逐条核实的 6 项真实 SDK v2.6.2 / OpenAPI v1.0.0 差异（如 `standing`/`duplicateRefundsLeft`/`refunded`/`voidReason` 类型缺失、`marketAddress` 必填性冲突、`links` vs `links[]` 文档矛盾等），附上一次真实运行的 `X-Request-Id` 提交即可。
