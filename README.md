# 码桌 · 德州扑克（双模式）

打开即选模式：

- **计分模式** — 牌在现实里发，手机逐街记注并同步底池；摊牌由房主点选赢家
- **在线模式** — 电子荷官发牌，底牌仅本人可见，系统自动比牌型并结算底池

散场按筹码差额分摊（赢家/亏家承担规则），给出最少转账方案并记录实际转账。

- **打开即玩**：<https://luoxy6969.github.io/mazhuo/>（演示桌为在线模式，对手模拟）
- **设计总览画布**：<https://luoxy6969.github.io/mazhuo/canvas.html>
- 人数不限（2–9 人）· 支持加买 / 取走 / 离场结算 · 筹码全程守恒校验

> 当前为前端原型：多人打开同一链接暂不互通（本地数据），实时同步将接入后端（CloudBase）。

## 流程

创建牌桌（定每人初始筹码与盲注档）→ 朋友输房间码入座 → 房主发牌 → 翻牌前 / 翻牌 / 转牌 / 河牌逐街记注（预设按钮：跟 X / 加注到 Y / 过牌 / 弃牌）→ 摊牌（在线模式自动比牌型；计分模式点选赢家）→ 离场结算 → 转账明细。

## 记账规则

- 摊牌边池分层、未获跟注自动退回；筹码全程守恒（Σ手里 + 底池 = Σ买入）
- 差额按规则分摊（赢家 / 亏家承担，Σ=0）
- 结算输出最少转账路径 + 实际转账记录（待收 / 应付 / 已清）

## 后端服务（多人实时同步）

`server.js` 为零依赖 Node 服务（服务端权威牌局引擎 + SSE 实时推送 + 文件持久化）。

部署到任意服务器：`node server.js`（PORT 环境变量可改，默认 8788；数据落盘 `./data/`）。

接口契约（前端已按此预留网络层）：
- `POST /api/rooms` `{name,mode:'score'|'online',sb,bb,buyinPer}` → `{code,playerId,token}`
- `POST /api/rooms/:code/join` `{name}` → `{playerId,token,code}`
- `GET  /api/rooms/:code/state?pid=&token=` → 按玩家过滤的房间快照（对手底牌不下发）
- `GET  /api/rooms/:code/stream?pid=&token=` → SSE 实时推送快照
- `POST /api/rooms/:code/act` `{pid,token,action:{type,...}}` — 动作类型：`start_hand`(房主) / `act{move,to}` / `rebuy{chips}` / `take{chips}` / `cashout` / `award{sel}`(计分模式)

本地调试：`node server.js` 后用 `test-api.js` 走通 建房→入座→发牌→校验 全链路。
