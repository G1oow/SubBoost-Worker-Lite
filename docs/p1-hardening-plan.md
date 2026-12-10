# P1 加固计划（1.13.3）

> 承接 [`p0-hardening-plan.md`](p0-hardening-plan.md)。P0 四项已落地（1.13.2），
> 这里处理策略复审里剩下的 **P1 四项**：并发写入、热路径读放大、锁的可靠性、可观测性。
>
> 逐文件改动见 [`p1-hardening-build.md`](p1-hardening-build.md)。

---

## 0. 范围与明确不做

| 编号 | 主题 | 问题 |
| --- | --- | --- |
| P1-1 | 订阅 token 索引内联 | `findSubscriptionByToken` 一次要读 `tokidx:*` + 整张 `meta:subs`，订阅拉取热路径多一次全表读 |
| P1-2 | 写接口乐观并发 | 保存源 / 修改订阅都是「读整表 → 改 → 写整表」，两个标签页同时写会静默丢一次更新 |
| P1-3 | 锁回读校验 + 测试双约束 | `acquireLock` 是 get-then-put 非原子；`MemoryKV` 不模拟 KV 的真实上限，测试测不到「写不进去」 |
| P1-4 | Analytics Engine 指标 | 只有 console 日志，刷新成功率、订阅 404 率、鉴权失败量都看不到 |

**本轮明确不做（并说明理由）**

- **`/api/state` 摘要化**：它与 `PUT /api/sources` 的**整表替换**语义直接冲突。
  `saveSources(inputs)` 每次都要拿到所有源的完整字段，列表一旦不返回 `manualText`，
  保存就得先把每个源的详情重拉一遍。要摘要化必须先有增量写接口（`PATCH /api/sources/:id`），
  那是结构性改动，单独一轮做。
- **按记录拆 KV、Durable Object、Cookie 会话**：各自 2–3 天且改变部署形态，当前规模不需要。
- **状态页常驻轮询 / 面板懒加载**：属体验优化，与并发正确性无关，排在下一轮。

**版本口径**：本轮没有新增用户可见功能，全是并发安全、读放大、观测与接口形状收敛；
`/api/*` 仅管理端自用且 UI 同步更新。按 patch 升 **1.13.3**。

---

## 1. P1-1 订阅 token 索引内联

### 现状

- `store.findSubscriptionByToken`：`kv.get(tokidx:<hash>)` 拿 id，再 `listStoredSubscriptions()`
  读整张 `meta:subs` 做二次校验（`tokenHash` 必须匹配，防残留索引）。
- 单次订阅拉取因此固定多一次全表读；订阅越多，这个值越大。

### 方案

把**整条 `StoredSubscription` 写进索引值**，而不是只写 id：

```
tokidx:<sha256(token)>  ->  JSON.stringify(StoredSubscription)
```

- 读：解析后校验 `record.tokenHash === hash`，一致即命中，热路径只读 1 次 KV。
- 兼容：索引值仍是**裸 id 字符串**（升级前写入）时，回退到 `meta:subs` 查找，行为和现在一致；
  不做数据迁移。
- 写：所有会改订阅记录的路径都要同步索引 —— `createSubscription`、`updateSubscription`、
  `rotateSubscriptionToken`、`deleteSubscription`、`createShortLink`/`revokeShortLink`/
  `rotateShortLink`（记录变了），`reorderSubscriptions` 不改记录内容、不需要重写。
- 正确性边界：`meta:subs` 仍是**唯一真相**（列表、排序、管理端都用它）；索引只是快路径。
  索引与记录不一致时以「校验不过 → 回退全表」收场，绝不把索引当权威。

### 验收

- `findSubscriptionByToken` 命中时 KV 读次数为 1（`MemoryKV.operationCount` 断言）。
- 裸 id 的旧索引仍能解析（回退路径），且回退后不改变语义。
- 改源绑定、轮换 token、撤销/轮换短链之后，索引与 `meta:subs` 一致（逐条断言）。
- 删除订阅后索引被清掉，旧 token 立刻 404。

---

## 2. P1-2 写接口乐观并发（baseUpdatedAt → 409）

### 现状

`PUT /api/sources` 与 `PATCH /api/subscriptions/:id` 都是「读整表 → 改 → 写整表」，
谁后写谁生效，先写的那次静默丢失。两个浏览器标签页同时编辑就能复现。

### 方案

两个写接口接受**可选的** `baseUpdatedAt`（客户端读到的记录时间戳）：

- `PUT /api/sources`：`baseUpdatedAt` 取客户端所持源列表里**最大的 `updatedAt`**；
  服务端比对当前存储里最大的 `updatedAt`，不一致 → 409 `CONFLICT`
  「数据已被其他标签页修改，请刷新后重试」。
- `PATCH /api/subscriptions/:id`：比对目标订阅的 `updatedAt`。
- 不传 `baseUpdatedAt` 时保持旧行为（老客户端、脚本不受影响）。

时间戳字符串是 ISO 8601，字典序即时间序，直接比较即可，不引入版本号字段。

### 验收

- 传过期 `baseUpdatedAt` → 409 `CONFLICT`，且**没有发生写入**（快照/记录均不变）。
- 传当前值 → 正常成功。
- 不传 → 老行为成功（向后兼容）。
- 前端收到 409 → 提示「数据已变化」并自动重拉一次 `/api/state`，不清空用户正在编辑的内容。

---

## 3. P1-3 锁回读校验 + MemoryKV 双约束

### 现状

- `acquireLock`：`get` 判空 → `put`。两个实例可以同时看到空、同时写，各自都认为拿到了锁。
- `MemoryKV` 只存字符串，不模拟 KV 的 25 MiB 单值上限与 `expirationTtl` 最小 60 秒，
  于是「值太大写不进去」这类问题只能等到线上才暴露。

### 方案

1. `acquireLock` 写入后**回读校验**：写入自己的 owner，等待一个可注入的短延迟
   （`LOCK_SETTLE_MS = 150`），再读一次；仍是自己才返回 `true`，否则视为竞争失败、返回 `false`
   （**不删除**对方可能刚写入的值）。
2. `createStore(env, deps?)` 增加可注入的 `sleep`，测试用瞬时实现，不真实等待。
3. `MemoryKV.put` 补三条与线上一致的限制并抛错：单值 > 25 MiB、`expirationTtl` 存在且 < 60 秒、
   key > 512 字节。既有测试都在合法区间（快照 7 天、缓存 48 小时、锁 900 秒、限流 ≥60 秒），
   不需要改断言。

这是**降低窗口**而非彻底互斥（KV 没有条件写）；真正的原子互斥要 Durable Object，
已在计划文档里明确不做，`docs/review-todo.md` 的 P1-6 记录同样结论。

### 验收

- 竞争场景（注入的 sleep 期间另一个实例写入）→ `acquireLock` 返回 `false`，且不删对方的值。
- 无竞争 → 返回 `true`，锁值就是自己的 owner。
- `MemoryKV` 三条限制各有一条用例，且现有全量测试仍然通过。

---

## 4. P1-4 Analytics Engine 指标（opt-in）

### 现状

只有 `request-failed` / `request-slow` 两类 console 日志（`worker/src/log.ts`），
刷新成功率、订阅 404 率、鉴权失败量、限流触发都没有可聚合的口径。

### 方案

- 新增 `worker/src/metrics.ts`：一个 `recordMetric(env, event, fields)`，内部读可选的
  `env.ANALYTICS`（`AnalyticsEngineDataset`），未绑定时**静默 no-op**。
- 指标点固定枚举，字段只有低基数、非敏感值（不接受 URL、token、路径、节点名）：
  - `refresh`：`trigger`、`ok`、`durationMs` 档位
  - `subscription`：`result`（`ok` / `not-found` / `no-nodes`）
  - `auth`：`result`（`unauthenticated` / `invalid` / `locked`）
  - `generation-error`：`stage`
- **不改 `wrangler.jsonc`**：绑定由运维按需添加。理由是这个仓库的部署脚本会校验配置，
  加一个需要账号先建数据集才能工作的 binding，会把「没配也能跑」变成「没配就部署失败」。

### 验收

- 未注入 binding 时 `recordMetric` 不抛错、不产生写。
- 注入假的 dataset 后，事件名与索引字段符合契约（单测断言 `writeDataPoint` 的入参）。
- 任何一条指标的字段里都不含 token / URL / 路径（用例显式断言）。

---

## 5. 分工与文件所有权

| 批次 | 独占路径 | 负责项 |
| --- | --- | --- |
| D（后端并发） | `worker/src/store.ts`、`worker/src/store.test.ts`、`worker/src/router.ts`、`worker/src/router.test.ts`、`worker/src/test-utils/memory-kv.ts` | P1-1、P1-2（服务端）、P1-3 |
| E（管理端） | `worker/ui/src/app.tsx`、`worker/ui/src/app.test.tsx` | P1-2（客户端） |
| F（观测） | `worker/src/metrics.ts`、`worker/src/metrics.test.ts`、`worker/src/router.ts`、`worker/src/pipeline.ts` | P1-4 |
| 主会话 | `docs/**`、版本号、`changelog.ts` | 文档、审查、版本、四项校验、预览、提交 |

D 与 E 的文件互不重叠，可并行；F 要动 `router.ts`，必须等 D 结束。

---

## 6. 完成判据

1. 四项验收条款全部满足，且各有回归测试。
2. `npm run lint`、`npm run test:unit`、`npm run worker:typecheck`、`npm run worker:build` 全绿。
3. 版本 1.13.3 在 12 处同步，`changelog.ts` 顶部有条目。
4. 本地预览重启并探活：`/api/state` 返回 200 且版本为 1.13.3。
5. 只在本地 `dev` 提交，不 push。
