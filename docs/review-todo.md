# 全仓库审查待办清单

> 来源：对 `dev` 分支（1.9.6）的一次只读全量审查，覆盖 `worker/`、`packages/`、`scripts/`、
> `test/` 与 CI 配置。本文件是**待办清单**，不是已完成记录；每项都写了「证据 → 方案 → 验证 → 验收」，
> 便于单独开 PR 跟踪。
>
> 约定：`[ ]` 未开始 / `[~]` 进行中 / `[x]` 已完成。优先级 `P0` 先做，`P0` 未清空不要动 `P2`。
> 所有凭据、地址一律用占位符，不写真实值。

---

## 0. 优先级总览

| 优先级 | 主题 | 项数 | 说明 |
| --- | --- | --- | --- |
| P0 | 未授权即可触发的资源耗尽 | 3 | 不打补丁就有可复现的 DoS 路径 |
| P1 | 存储模型、密钥与抓取预算 | 8 | 上限自相矛盾、无法轮换密钥、并发丢更新 |
| P2 | 可观测性与接口一致性 | 6 | 排障与数据一致性 |
| P3 | 工程基线（CI / 测试 / 校验脚本） | 8 | 让上面这些不再回归 |
| P4 | 管理端体验与性能 | 6 | 客户端可感知部分 |

---

## P0 — 未授权即可触发的资源耗尽

### [x] P0-1 限流器改用 Cloudflare Rate Limiting，且不要在鉴权前写 KV

- **证据**：`worker/src/router.ts:280`（限流在 `requireAdmin` 之前）、`worker/src/rate-limit.ts:84`（每次请求一次 `kv.put`）。
- **影响**：`/api/*` 的未授权请求也会消耗限流计数写入。KV 免费额度为每天 1000 次写，任何人发约 1000 次
  不带 `Authorization` 的 `GET /api/state` 就能把当日写入配额打空，连带打死「保存源」「写快照」「写状态」等路径，
  而这些路径出问题只表现为 500，肉眼很难和限流联系起来。
- **方案**：改用 Workers 原生 Rate Limiting binding（`env.RATE_LIMITER.limit({ key })`，不落 KV、无写入），
  或在没有绑定时降级为「只对鉴权失败计数」。限流顺序调整为：`/api/health` 免限 → 校验 token →
  失败按 IP 计数（锁定爆破）→ 成功后按 IP 做业务限流。
- **验证**：`worker/src/rate-limit.test.ts` 补「未授权请求不产生 KV 写」用例；本地用 `wrangler dev`
  并发打 200 次无 token 请求，确认 KV 无新增 `ratelimit:*` 键。
- **验收**：无 token 的请求不再写 KV；`429` 仍带 `retry-after`；`RateLimitOutcome` 的 fail-open 行为有测试说明。

### [x] P0-2 `/sub/*` 与 `/s/*` 增加限流与负缓存

- **证据**：`worker/src/router.ts:874`（`/sub/`）、`:896`（`/s/`）两条路径完全没有限流；
  `worker/src/store.ts:385`（未知 token 一次请求 = `tokidx:*` + 整个 `meta:subs` 两次读）。
- **影响**：KV 免费额度为每天 10 万次读，未授权请求发 5 万次即可打空；同时未命中路径会走
  `generateSubscription` 触发上游抓取（`worker/src/pipeline.ts:333`），构成放大。
- **方案**：给两条入口加「IP + 凭据」双维度限流；未命中结果用 Cache API（`caches.default`，免费、不占 KV 配额）
  做 60 秒负缓存；`no-nodes` 也做短负缓存，避免每次请求都重试上游。
- **验证**：`worker/src/router.test.ts` 补「未知 token 第二次请求不再读 KV」「超过阈值返回 429」。
- **验收**：未知 token 的热路径只读 `tokidx:*`；连续请求的第二跳开始命中缓存。

### [x] P0-3 短码熵从 48 bit 提到 ≥ 96 bit

- **证据**：`worker/src/crypto.ts:128`（6 字节 → 8 字符）、`worker/src/types.ts:51`（`SHORT_CODE_LENGTH = 8`）、
  `worker/src/store.ts:408`（去重靠 get-then-put，非原子）。
- **影响**：短码是**只带凭据即可访问的公开链接**，48 bit 在无前置限流（见 P0-2）时可被离线/在线枚举；
  去重竞态本身也可能两条订阅拿到同一码。
- **方案**：短码改 12 字节（16 字符 base64url，96 bit）；`SHORT_CODE_PATTERN`、`generateShortCode` 同步改；
  已签发的 8 字符短码按原长度继续接受（读路径放宽正则即可），不做强制迁移。
- **验证**：`worker/src/crypto.test.ts`、`worker/src/store.test.ts` 补新长度与「旧短码仍可解析」用例。
- **验收**：新签发短码为 16 字符；存量 8 字符短码不失效；`/s/<code>` 的 404 与 200 语义不变。

---

## P1 — 存储模型、密钥与抓取预算

### [x] P1-1 修掉源存储的两套上限自相矛盾

- **证据**：`worker/src/types.ts:20`（`MAX_SOURCES = 50`）、`:34`（`MAX_MANUAL_TEXT_BYTES = 512 KiB`）、
  `worker/src/errors.ts:24`（`BODY_LIMITS.large = 1 MiB`）、`worker/src/store.ts:181`（所有源写成一个 KV 值）。
- **影响**：512 KiB 明文经加密 + base64url 后约 700 KB/源，50 个约 34 MB，超过 KV 单值 25 MiB；
  反向上限更早触发——`PUT /api/sources` 的 body 只允许 1 MiB，**两个 512 KiB 的手动源就存不进去**，
  用户看到的是 413，与界面提示的「每源最多 512 KiB」互相矛盾。
- **方案**：改为「总量预算 + 单源上限」双约束，例如单源 256 KiB、全仓库手动文本合计 2 MiB，
  超限时在 `validateSources` 里给出明确中文报错；同时令 `BODY_LIMITS.large` 不小于总量预算。
- **验证**：`worker/src/router.test.ts` 补总量超限用例；`worker/src/store.test.ts` 补「接近上限仍可保存」。
- **验收**：任意「界面允许的组合」都能保存成功；超限报错指出具体是哪个源。

### [ ] P1-2 源与订阅改「单记录 + 索引」

- **证据**：`worker/src/store.ts:181`、`:274`、`:300`（读写整个数组）；`:558`（`acquireLock` 非原子）。
- **影响**：两个管理员/脚本同时保存会丢更新；每次保存重写整表，KV 值与写入成本随规模线性上涨；
  `/sub/<token>` 为了找一个订阅要读整张表。
- **方案**：改为 `src:{id}` / `sub:{id}` 单记录 + `idx:sources` / `idx:subs` 顺序表；`/sub/<token>` 只读索引与非命中时的单条记录。
  控件的排序只改索引表。
- **验证**：`worker/src/store.test.ts` 补并发写（两条并行 `saveSources`）不丢记录的用例；
  `MemoryKV` 需支持并发语义（或在测试里显式串行化并加注释说明限制）。
- **验收**：单条记录的读写在一次 KV 操作内完成；`/sub/<token>` 热路径读数 ≤ 2。

### [x] P1-3 快照与缓存里的节点凭据按同一威胁模型处理

- **证据**：`worker/src/types.ts:103`（源 payload 加密）vs `:161`（`SnapshotRecord.nodes` 明文）、
  `:170`（`CacheRecord.yaml` 明文），`worker/src/store.ts:514`、`:528`。
- **影响**：`payloadEnc` 想保护的「静态不落明文凭据」被下游快照与 YAML 缓存抵消——同样的
  server / port / 密码 / UUID 在 `nodes:*` 与 `cache:*` 里是明文。要么补齐，要么明确写进文档当已知取舍。
- **方案二选一**（建议 A）：
  - A. 快照与缓存同样用 `encryptString` 包裹（读写各一次 AES，成本可接受），键名前缀改为 `nodes:`/`cache:` 不变；
  - B. 不加密，但把「KV 内快照与缓存为明文」写进 `docs/`，并在 README 的安全说明里点出前置条件（Cloudflare 账号隔离）。
- **验证**：选 A 时补「写入后 KV 原文不含密码字段」的断言测试。
- **验收**：威胁模型在代码与文档里一致，不再「源加密、快照明文」。

### [x] P1-4 密文加 key id，支持密钥轮换

- **证据**：`worker/src/crypto.ts:84`（`v1:iv:ct`，无 key id）、`worker/src/store.ts:54`（`requireEncryptionKey` 单密钥）。
- **影响**：`ENCRYPTION_KEY` 一换，全部源与订阅不可解，只能重新录入（`package.json` 的 binding 描述已承认）。
  运维上等于「密钥永不能轮换」，这在发生过泄露时是无法接受的。
- **方案**：密文格式改为 `v2:<keyid>:<iv>:<ct>`，其中 `keyid = HKDF(secret)` 前 8 字节或显式配置的 id；
  解密按 keyid 选密钥，环境变量支持「新密钥在前、旧密钥在后」的多值形式；`v1:` 继续可解。
- **验证**：`worker/src/crypto.test.ts` 补「新密钥解密旧密文」「未知 keyid 报明确错误」。
- **验收**：换 `ENCRYPTION_KEY` 后存量数据仍可读，新写入用新密钥。

### [x] P1-5 `ADMIN_TOKEN` 支持多值并存（无损轮换）

- **证据**：`worker/src/auth.ts:5`（单值 `env.ADMIN_TOKEN`）。
- **影响**：轮换 token 必须「改环境变量 → 立刻重新部署」，期间所有已登录端掉线；也不支持临时下发第二把凭据。
- **方案**：`ADMIN_TOKEN` 允许逗号/空白分隔多值，任一匹配即通过；比较仍走 `timingSafeEqual` 并遍历全部候选
  （不做短路，避免泄露「第几把是有效的」）。
- **验证**：`worker/src/auth.test.ts` 补「旧 token + 新 token 同时可用」「都不匹配时仍 401」。
- **验收**：轮换流程可写成「先加新、再用新登录、最后删旧」，无需停机。

### [x] P1-6 刷新锁改原子实现，并与软超时对齐

- **证据**：`worker/src/store.ts:558`（get-then-put）、`worker/src/types.ts:17`（`TTL_LOCK = 600`）vs
  `:37`（`REFRESH_SOFT_DEADLINE_MS = 12 min`）。
- **影响**：cron 与手动刷新可同时进入；且锁 TTL 短于刷新预算，长跑一定被第二个实例闯入，可能出现
  同一订阅被两个刷新并发重写缓存。
- **方案**：短期把 `TTL_LOCK` 提到 `REFRESH_SOFT_DEADLINE_MS + 余量`（≥ 15 min）；中期改 Durable Object
  单例或 Queues 单消费者做互斥。
- **验证**：`worker/src/pipeline.test.ts` 补「锁被占用时返回 skipped」与「TTL ≥ 预算」断言。
- **验收**：并发触发刷新时只有一个真的跑；锁不会在刷新过程中过期。

### [x] P1-7 按需生成的时间预算与 `fetchText` 的尝试预算对齐

- **证据**：`worker/src/pipeline.ts:323`（`ON_DEMAND_SOFT_DEADLINE_MS = 20s`，只在发起抓取前检查）、
  `worker/src/sources.ts:64`（不传 `timeoutMs`/`maxRetries`）、`worker/src/safe-fetch.ts:44`（默认 15s × 3 次尝试）。
- **影响**：单源最坏 45s，6 并发时客户端早已超时，用户看到「订阅拉取失败」而服务端还在跑。
- **方案**：`refreshSource` 接受并透传 `timeoutMs`/`maxRetries`；pipeline 用「剩余预算」计算单次超时，
  并在预算耗尽时直接放弃剩余源（而不是发起新的完整超时）。
- **验证**：`worker/src/safe-fetch.test.ts`、`worker/src/pipeline.test.ts` 用假时钟补「预算耗尽后不再发起抓取」。
- **验收**：按需生成路径的总耗时上限可被常量推导，不再依赖运气。

### [x] P1-8 SSRF 补端口白名单与整链预算

- **证据**：`worker/src/ssrf.ts:185`（只校验协议与主机）、`worker/src/safe-fetch.ts:97`（每跳同等 15s）。
- **影响**：`http://<host>:22` 之类的非常规端口可用于探测内网服务；重定向链最坏 4 × 15s。
- **方案**：`validatePublicHttpUrl` 增加端口白名单（默认 80/443，可配置少量常用替代端口）；
  重定向链共享一个 `AbortSignal.timeout` 与总字节预算。
- **验证**：`worker/src/ssrf.test.ts` 补端口用例；`worker/src/safe-fetch.test.ts` 补「整链超时」。
- **验收**：非常规端口被拒绝且错误信息可读；重定向链有确定的时间上限。

---

## P2 — 可观测性与接口一致性

### [x] P2-1 `/api/dashboard` 改用批量快照读

- **证据**：`worker/src/router.ts:346`（逐源 `getSnapshot`，N 次往返）vs `worker/src/store.ts:489`（已有 `getSnapshots`）。
- **方案**：改用 `getSnapshots` 后组装 `Map`；顺手把 `/api/state` 与 `/api/dashboard` 共用的读取抽成一个函数。
- **验收**：仪表板请求的 KV 操作次数为常数级（分片读），并有测试断言读次数。

### [x] P2-2 结构化日志与耗时

- **证据**：`worker/src/router.ts:924`、`worker/src/index.ts:44`（只打 `err.name`，无路径、无耗时、无 request id）。
- **方案**：加轻量 `logEvent({ event, path, status, ms, requestId })`，错误码与 message 白名单化；
  不打印 URL、token、节点凭据。
- **验收**：线上日志能定位「哪条路径、哪个阶段、耗时多少」；仓库卫生检查仍通过（无敏感值）。

### [x] P2-3 刷新状态可反映「多久没成功刷新」

- **证据**：`worker/src/pipeline.ts`（此前只在正常结束的路径写 `StatusRecord`）、`worker/src/types.ts`。
- **方案**：失败也写状态（带 `error`），`/api/state` 暴露 `staleAfterMs`，管理端据此提示。
- **验收**：cron 连续失败时管理端能看出「上次成功刷新在 N 小时前」。
- **本轮实现**：`StatusRecord` 新增可选 `ok` / `lastSuccessAt` / `error`（旧记录缺省按「未知」处理，
  不误报）；整轮刷新抛异常时也落状态并保留上次成功时间，锁照旧释放。`/api/state` 新增 `statusStaleAfterMs`
  （`STATUS_STALE_AFTER_MS = 24h`，连续两轮定时刷新未成功才提示陈旧）。管理端新增
  `worker/ui/src/lib/status-staleness.ts` 纯函数与状态页「上次成功」指标 + 告警条。

### [ ] P2-4 cron 增加自愈与告警

- **证据**：`wrangler.jsonc` 的 `triggers.crons` 只有 `0 */12 * * *`（每天两次，失败不重试）。
- **方案**：加一条每小时触发的轻量任务，只刷新「快照超过 24h 或上次失败」的源；保持幂等，仍走同一把锁。
- **验收**：人为让一次 cron 失败，下一小时能自动补上；日志中有触发来源区分。

### [x] P2-5 `/api/config` 加 schema 校验

- **证据**：`worker/src/router.ts`（原 `PUT /api/config` 收任意 JSON 对象直接落库，靠 `preview` 兜底）。
- **方案**：至少校验顶层键类型（数值/布尔/字符串），非法时 400 并指出字段；
  未知键保留（前向兼容），但要受 `MAX_*` 预算约束。
- **验收**：写入明显非法配置不会污染 KV；管理端拿到可读报错。
- **本轮实现**：新增 `packages/core/src/config/validate.ts`（零依赖，`packages/core` 仍是纯函数）。
  `CONFIG_FIELD_SPECS` 登记已知顶层字段的形状与预算（端口范围、`dnsYaml` 256 KiB、URL 2048 字符等）；
  `ConfigFieldCoverage` 是编译期护栏——`UserConfig` 新增字段而没登记时直接编译失败，避免手工清单漂移。
  未知键原样保留、只写部分字段的配置照旧可保存。路由在写入前校验，失败返回 400 `VALIDATION_ERROR`
  并列出「字段名 + 期望类型」（最多 6 条）。

### [x] P2-6 确认 `_headers` 在生产部署上真的生效

- **证据**：`worker/ui/public/_headers`（SPA 的 CSP/XFO/HSTS），`wrangler.jsonc` 用 `assets.directory`。
- **风险**：若 Cloudflare 静态资源不消费该文件，管理端就没有 CSP 与 `X-Frame-Options`，
  而 `localStorage` 里存着管理 token。
- **方案**：部署后校验 `content-security-policy` / `x-frame-options`；
  不生效则在 Worker 侧对 HTML 响应补头（`env.ASSETS.fetch` 的响应加 `withSecurityHeaders`）。
- **验收**：线上页面响应带完整安全头，并有回归测试锁住。
- **本轮实现（实测通过，无需改代码）**：
  在 Cloudflare 账号上临时部署一份与生产同构的静态资源配置（同名 assets 目录，同样的
  `not_found_handling` / `run_worker_first`），Worker 侧用 `env.ASSETS.fetch()` 取页面并把
  响应头回传为 JSON。以文档路径 `/`（真实访问的管理页地址）为目标实测，静态资源响应带全：
  `content-security-policy`（含主题脚本哈希）、`x-frame-options: DENY`、`strict-transport-security`、
  `x-content-type-options: nosniff`、`referrer-policy: strict-origin-when-cross-origin`、`permissions-policy`，
  且 `cache-control` 被 `_headers` 的 `/` 规则覆盖为 `no-store`（`/index.html` 单独取也是同样一组头）。
  结论：`_headers` 生效，**不需要**在 Worker 侧补头。
  Cloudflare 文档另有一条硬约束：`_headers` 不作用于「Worker 代码生成的响应」，
  因此文档路径必须留在静态资源侧——已由 `test/regression/tooling/worker-assets-headers.test.ts` 锁住。
  临时 Worker 验证完即删除，未留残余资源。

---

## P3 — 工程基线

### [x] P3-1 CI 触发补 `dev`，并加显式构建断言

- **证据**：`.github/workflows/ci.yml:7`（只监听 `main` 与 `ryan/**`），而仓库远端只有 `dev` / `main`。
- **方案**：`push.branches` 改为 `[main, dev]`；加 `npm run worker:build` 步骤并断言
  `worker/dist/index.html` 与 `assets/*.js` 存在；补 `cache: npm`、`concurrency` 取消、`timeout-minutes`。
- **验收**：直推 `dev` 会跑 CI；构建失败能让流水线红。

### [x] P3-2 `test:unit` 补跑 `test/regression/core/**`

- **证据**：`vitest.config.ts:33`（include 未含 `test/regression/core/**`），18 个回归文件只在 `test:coverage` 里跑。
- **方案**：include 补该 glob（或让 `test:unit` 直接复用 coverage 配置的 include）。
- **验收**：`npm run test:unit` 的用例数包含 `test/regression/core` 下的全部文件。

### [x] P3-3 覆盖率纳入 `worker/**`

- **证据**：`vitest.coverage.ts:20`（include 只有 `packages/**`、`scripts/**`）。
- **方案**：加入 `worker/src/**`（先只做报告不加阈值，一个版本后按实际值设阈值）。
- **验收**：`npm run test:coverage` 输出里能看到 `worker/src` 的覆盖率数字。

### [ ] P3-4 ESLint 升 type-checked

- **证据**：`eslint.config.mjs:24`（关掉 `no-explicit-any` / `no-unused-vars`），无 `no-floating-promises`。
- **方案**：引入 `tseslint.configs.recommendedTypeChecked`（或先只开 `no-floating-promises`、
  `no-misused-promises`、`await-thenable`），逐包修。
- **验收**：改动后 `npm run lint` 仍 0 warning；新增的 `void somePromise` 会被拦。

### [x] P3-5 `check:version` 覆盖 `TEST_FILES` 与 `README.en.md`

- **证据**：`scripts/check-version.cjs:102`（`check()` 只校验 `PACKAGE_FILES` + `TEXT_TARGETS`）、
  `:53`（`TEST_FILES` 只被 `--set` 写、从不被校验）；`README.en.md:16` 仍是 `0.14.1`。
- **方案**：`collectVersions` 遍历 `[...TEXT_TARGETS, ...TEST_FILES]`；把 `README.en.md` 徽章加入 `TEXT_TARGETS`；
  修正 `:42` 正则字符类缺 `-` 的问题（否则带 `-beta-1` 的版本匹配不到）。
- **验收**：`npm run check:version` 能发现 README.en.md 的漂移与测试里的旧版本号。

### [x] P3-6 部署脚本：dry-run 无副作用、失败可回滚、错误不吞

- **证据**：`scripts/lib/deploy-runner.cjs:103`（先上传 Secret 再 deploy，新密钥先落到旧代码）、
  `:44`（dry-run 仍会真实 list/create KV namespace）、`scripts/deploy-worker.cjs:56`（`runWrangler` 未设 `maxBuffer`）。
- **方案**：dry-run 走纯本地校验分支；`maxBuffer` 提到 32 MB 并截断输出；
  密钥上传顺序改为「先 deploy 代码（兼容新旧密钥）→ 再轮换密钥」；失败时输出「已上传的 Secret 名称」清单（不打印值）。
- **验收**：`npm run worker:deploy:dry-run` 不产生任何远端副作用；错误信息不再被 ENOBUFS 掩盖。

### [x] P3-7 依赖巡检与生成数据校验

- **证据**：`.github/` 下无 `dependabot.yml`；`package.json` 无 `audit` 脚本；`geo:build --check` 未在 CI 执行。
- **方案**：加 Dependabot（npm + actions，周更）；CI 加 `npm audit --omit=dev --audit-level=high`；
  IP 库校验独立成定时工作流 `.github/workflows/geo-data-check.yml`——`--check` 要联网下载上游 9 MB CSV，
  放进每次推送的 CI 会让无关改动替上游发版买单，所以它只按周巡检、不拦 PR。
- **验收**：依赖告警在 PR 上暴露；IP 库漂移在定时巡检里暴露且不拦 PR。
- **登记偏差**：本条在 1.10.0 就标了 `[x]`，但当时 `.github/` 下只有 `ci.yml` 与 `codeql.yml`：
  Dependabot 与 IP 库校验都没落地，只有 `npm audit` 是真的。1.13.8 补齐后两项。

### [x] P3-8 统一 tsconfig 链与 target

- **证据**：`tsconfig.json:21`（`target: ES2017`）vs `tsconfig.base.json:16`（`target: ES2020`），两条 extends 链并存。
- **方案**：删掉重复选项，只留 `tsconfig.base.json` 作为唯一来源，根配置 `extends` 它。
- **验收**：`npm run worker:typecheck` 与各包 typecheck 行为不变。

---

## P4 — 管理端体验与性能

### [x] P4-1 `api-client` 支持取消与超时

- **证据**：`worker/ui/src/lib/api-client.ts:25`（无 `signal`、无超时）。
- **方案**：`ApiClientOptions` 加 `timeoutMs`（默认 20s）与 `signal`；组件卸载/切页时 abort。
- **验收**：`api-client.test.ts` 补「超时抛可读错误」「abort 后不再写回 state」。

### [x] P4-2 去掉保存后的重复往返

- **证据**：`worker/ui/src/app.tsx:347`（`PUT /api/sources` → `await loadState()` → `/api/dashboard` effect → `POST /api/refresh`）。
- **方案**：直接用响应体更新 state，不再 `loadState()`；`/api/refresh` 只更新 `status` 字段；
  仪表板统计改为「数据版本号变化才刷新」而不是挂在 `state` 上。
- **验收**：一次保存的请求数从 4 降到 2；网络面板可核对。

### [x] P4-3 `loadState` 加请求序号守卫

- **证据**：`worker/ui/src/app.tsx:138`（无 requestId/abort），对比 `config-chains-section.tsx:140` 已有守卫。
- **方案**：抽 `useAsyncResource` / `useLatestRequest`，统一处理序号与卸载。
- **验收**：连续两次刷新乱序返回时，旧响应不覆盖新状态（补组件测试）。

### [x] P4-4 修未处理 Promise 拒绝

- **证据**：`worker/ui/src/app.tsx:303`（`handleRefresh` 只有 `try/finally`），调用点 `void handleRefresh()`。
- **方案**：`handleRefresh` 内部 `catch` 并 toast；所有 `void promise` 改为显式 `.catch()` 或包一层 `fireAndForget()`。
- **验收**：断网点击刷新不产生 unhandled rejection（控制台无红字）。

### [x] P4-5 修 O(n²) 渲染

- **证据**：`worker/ui/src/components/config-nodes-section.tsx:456`（`canvasOrder.indexOf` 每卡片一次）。
- **方案**：渲染前建 `Map<key, index>`；同类问题（`visibleIds.map(id => list.find(...))` 三处）一并改。
- **验收**：1000 节点画布的拖拽帧率有实测对比（至少给出一次 before/after 的 `performance` 采样）。

### [x] P4-6 弹窗与键盘可达性补齐

- **证据**：`sources-panel.tsx:419`、`subscriptions-panel.tsx:592`、`subscription-share-dialog.tsx:314` 等缺 `DialogDescription`；
  `packages/ui/src/motion/segmented-control.tsx:48` 有 `role="tablist"` 但无 roving tabIndex。
- **方案**：补 `aria-describedby`（或显式 `aria-describedby={undefined}`）；分段控件补方向键与 roving tabIndex；
  加 skip link 与换页 `document.title`。
- **验收**：`npm run lint`（含 jsx-a11y）通过；Tab 键从浏览器地址栏到主内容不超过 2 次。

---

## 明确不做（避免下次重复讨论）

- **不引入数据库 / Durable Objects 作为主存储**：项目定位是「只依赖 Workers + KV」，P1-1/P1-2 用记录拆分解决，
  不改成 DO 存业务数据；DO 只考虑用于互斥锁（P1-6）。
- **不做多用户与 RBAC**：单 `ADMIN_TOKEN` 是这个形态的既定取舍，只补轮换能力（P1-5）。
- **不换成前端框架无关的状态库**：`app.tsx` 的 props 下发结构保留，只抽公共 hook（P4-3）。
- **不为前端加虚拟化**：与跨行拖拽不兼容（见 `AGENTS.md` 已知陷阱），只做 `Map` 索引优化（P4-5）。
- **不给排序接口（`PUT /api/sources/order`、`PUT /api/subscriptions/order`）加 `baseUpdatedAt` 冲突检测**：`reorderByIds` 已挡住「别人新增或删除了条目」（长度、重复 id、未知 id 一律 409），没挡的只有「两个标签页同时对同一集合排序」，后果是顺序不同，不丢数据也不丢凭据。要让检测生效，排序就必须改写 `updatedAt`，而那样每次拖拽都会让所有订阅缓存失效，还会与保存源的 409 互相误报——代价远大于收益。结论：排序是「最后写赢」，因为它不改数据版本。

---

## 待确认事项（静态审查无法定论）

| 项 | 为什么不能定论 | 怎么确认 |
| --- | --- | --- |
| `_headers` 是否被 Workers 静态资源消费 | 本地无部署环境，仓库里看不出运行时行为 | **已确认（P2-6）：真实部署实测生效**，另加回归测试防止文档路径被收进 Worker |
| `deploy-runner` 的 dry-run 真实副作用 | 需要实际跑一次才会创建/列举 KV | 在测试账号上跑 `worker:deploy:dry-run`（对应 P3-6） |
| `check-repo-hygiene` 在无 git 环境下的行为 | 只在 CI/本地两种环境下有意义，未构造环境验证 | 在无 `.git` 的临时副本里跑一次 |
| Workers KV 单值上限触发的真实报错形态 | 未构造 25 MiB 以上的值实测 | 用本地 mock KV 或临时命名空间灌一个超限值 |

---

## 建议的执行批次

1. **批次一（安全，1 个 PR）**：P0-1、P0-2、P0-3 + P1-8。
2. **批次二（存储与密钥，1–2 个 PR）**：P1-1、P1-2、P1-4、P1-5（P1-3 先定方案 A/B 再动）。
3. **批次三（基线，1 个 PR）**：P3-1 ~ P3-5、P3-7、P3-8。
4. **批次四（运行质量）**：P1-6、P1-7、P2-1 ~ P2-5。
5. **批次五（管理端）**：P4-1 ~ P4-6。

每批次完成都要跑 `npm run lint && npm run test:unit && npm run worker:typecheck && npm run worker:build`，
涉及管理端改动还要按 `AGENTS.md` 的要求重启本地预览并交回可用访问信息。

---

## 本轮进度

### 1.10.0（已完成）

已完成（`[x]`）：P0-1、P0-2、P0-3、P1-1、P1-3、P1-4、P1-5、P1-6、P1-7、P1-8、P2-1、P2-2、P2-3、
P2-5、P2-6、P3-1、P3-2、P3-3、P3-5、P3-6、P3-7、P3-8、P4-1、P4-2、P4-3、P4-4、P4-5、P4-6。

（刷新陈旧度、`/api/config` 类型校验、`_headers` 实机确认与前面的安全加固、密钥轮换、工程基线、
管理端修正同批作为 1.10.0 发布；`v1.10.0` 此前从未打 tag。）

仍未做（保持 `[ ]`），原因写在下面：

| 项 | 原因 |
| --- | --- |
| P1-2 单记录 + 索引 | 结构性重写，会同时动 `store.ts` 全部读写路径与 `MemoryKV` 的并发语义。注意 KV 没有条件写：改完只能降写入成本与读放大，并发丢更新窗口不会真正消除。建议单独一个版本做，并补真实 Workers 运行时的集成测试 |
| P2-4 cron 自愈 | 属于新功能，且**依赖 P2-3 已落地的「上次成功/上次失败」判据**；需要给 `refreshAll` 增加「只刷陈旧源」的模式并配 `crons` 第二条触发。用户已确认本轮不做 |
| P3-4 ESLint type-checked | 一次开全量会暴露大量既有告警；两条合法路径（整仓清债 / 按模块分批）都超出本轮范围。用户已确认本轮不做 |

审查中另外记录、但未列入本清单的两点：

- `resolveClientIp` 在缺少 `cf-connecting-ip` 时信任 `x-forwarded-for`：在「Workers 前面再挂一层代理」的部署形态下限流键可被伪造。当前云端部署一定带 `cf-connecting-ip`，所以未改。
- `negativeCacheKey` 把订阅 token 直接拼进 Cache API 的 key。Cache key 不进 HTTP 日志也不进 Logpush，属于可接受的取舍；若要更严，可改成把凭据先 sha256 再入 key（函数与调用点需改异步）。
- 文档里长期写作 `AES-256-GCM`，实际实现是 AES-256-GCM。这是既有笔误，不属于本轮改动范围，建议单独修正。

### 1.13.16（已完成）—— 节点排序页的订阅选择改用分段滑块

`config-nodes-section.tsx` 的订阅单选原先是一排 `Button`（`role="radiogroup"` / `role="radio"`），
与同页的「每行显示几个」以及生成配置页的「规则 / 高级 JSON」两处分段控件视觉不一致。
现在统一走 `SegmentedControl`：

- 高亮块用 Motion `layoutId` 在选项间滑动，`layoutGroupId` 取 `node-canvas-subscription`，
  不与页面里其它分段控件的共享布局串号。
- 语义按 [`docs/frontend-guidelines.md`](frontend-guidelines.md) 第 8 节用 `tablist` / `tab` +
  `aria-selected`；roving tabIndex、方向键、Home/End 都由组件负责，原来的
  `handleRadioKeyDown` 直接删掉。
- 传 `flex-wrap`：订阅多时照旧折行，不退化成一条隐藏滚动条的横向滑条。
- `SegmentedOption` 新增可选 `title`，标签包一层 `truncate`，调用方给
  `max-w-[min(100%,14rem)]`：长订阅名收成省略号、悬停看全名，不会再把这一行撑出横向滚动。
- 空态（还没有订阅）行为不变。

回归：`config-nodes-section.test.tsx` 的选中断言改为 `role="tab"` / `aria-selected`，方向键用例补
「整组只有一个 Tab 落点」的前后两组断言；`motion-branches.test.ts` 新增 `title` + `truncate`
透传断言。版本 1.13.16，更新日志补一条「变更」。

### 1.13.15（已完成）—— 第 5 条：组级测速地址对 fallback / load-balance 生效

1.13.14 里只登记的这条，确认是真缺陷而不是「有意为之」：`buildTypedProxyGroup` 本来就会给
url-test / fallback / load-balance 三类都写 `url`（mihomo 的 fallback 与 load-balance 也支持
健康检查地址），而 `createGeneratedProxyGroup` 的取值写成
`groupType === "url-test" ? groupTestUrl || testUrl : testUrl`，于是另外两类填的组级地址被静默
换成全局地址。`proxy-groups.test.ts` 里那个 `.../ignored` 只是当时不够显眼的写法，不是契约。

- 取值规则改为 `options.groupTestUrl || context.testUrl`：所有会输出 `url` 的类型都认组级地址，
  留空回落全局；内置分组仍要先被高级设置改成测速/均衡类型，才会从固定成员 select 变成带 url 的组。
- 顺手把 `createGeneratedProxyGroup` 的 6 个位置参数收成一个 options 对象（strategy / extraFields /
  groupTestUrl），调用点从「一串 undefined 占位」变成具名参数，避免这次改错位。
- 用例：`proxy-groups.test.ts` 覆盖 url-test / fallback / load-balance 的自定义组、被改成
  fallback / load-balance 的内置组（「国内直连」「广告拦截」）、以及留空回落全局；
  仍是 select 的分组断言不输出 `url`。

### 1.13.14（已完成）—— dev 累计改动的二次 review 与端到端回归

对 `main..dev`（12 个提交、60 文件、+3107/−758，1.13.7 → 1.13.13）做了一轮只读 review
加一轮真实运行时 E2E（本地 `wrangler dev` / workerd，71 项断言）。E2E 覆盖：鉴权与 401、
SSRF 拦截（回环 + 非白名单端口 + 云元数据主机名）、源保存的整表版本 409 与「无半写」、
刷新与快照、`/api/sources/:id/nodes`、归属地 gzip 查表（公网 IP 命中两位码、保留地址空）、
命名模板 `{flag}{name}`、`/api/nodes/parse`（ws / tcp+http 伪装 / 坏链接 / 空白）、
订阅 YAML 与 `?format=b64` / `?format=age`、ETag 304、`PATCH` 409、
短链创建与轮换后旧码 404、链式代理（`PUT /api/config` → 绑定订阅 → YAML 里 `dialer-proxy`）、
`/api/dashboard`、删除后 404。**过程中还实测到 60 次/分钟的业务限流生效（429 RATE_LIMITED）。**

review 找到 5 条，本版修掉 4 条（每条都补了会红的回归用例）：

- **VMess httpupgrade 标记被丢（中）**：`applyVmessWsTransport` 决定「要不要产出 `ws-opts`」
  的条件漏了 `isHttpUpgrade`，`vmess://uuid@host:443?type=httpupgrade&security=tls`（不带
  `path`/`host`）会只输出 `network: ws`，`v2ray-http-upgrade` / `-fast-open` 静默丢失，
  mihomo 按普通 WS 握手。已把 `isHttpUpgrade` 纳入条件；`vmess.test.ts` 新增用例，
  **临时去掉修复后该用例正好红在缺这两个字段**。
- **删除不存在的订阅先报 404（低）**：`deleteSubscription` 把「记录还在不在」放在版本校验之前，
  另一个标签页已删除时，老客户端拿到 404 而管理端只对 409 重拉，卡片会一直留在界面上。
  已把 `assertSubsVersion` 提前；`store.test.ts` 新增用例（删除最新一条 → 版本回退 → 409）。
- **`PUT /api/sources` 静默忽略查询串版本（低）**：其余写接口都走 `readBaseUpdatedAt(body, url)`，
  只有它没传 `url`。已统一；`router.test.ts` 新增「查询串过期 → 409 / 当前值 → 200 /
  body 与查询串冲突 → 400」。
- **保留头大小写变体（低）**：`safe-fetch` 用对象展开挡 `User-Agent`/`Accept`，调用方传
  `user-agent`/`accept` 时两份值会被 `Headers` 拼成逗号重复头。改为统一收口函数按小写过滤；
  `safe-fetch.test.ts` 新增用例。

第 5 条来自浏览器端 E2E（review 没看出来）：`subscriptions-panel.tsx` 把「源为空」的空态放在
订阅列表之前，**源被全部删除后已存在的订阅会整块消失**——卡片、链接、改名与删除入口都没了，
而后端在源全删时仍保留订阅（指定源的空绑定，链接照常输出「当前订阅暂无绑定源」提示节点）。
已改成「有订阅就先渲染订阅」，空态只在没有订阅时按有无源分两种文案；
`subscriptions-panel.test.ts` 新增用例（`sources: []` 时仍能看到订阅名与「修改…的源」按钮）。

### 1.13.13（已完成）—— P2 批次⑤：VMess 解析与代理组生成拆分

对应 [`docs/p2-hardening-plan.md`](p2-hardening-plan.md) 第 5 节方案 3，逐项数据见同文件
「施工记录（1.13.13 已完成）」。**纯重构，没有用户可见改动**。

- **`generateProxyGroups`（365 → 24 行）**：原来的闭包堆改成 `createGroupBuildContext`
  （一次算出 `moduleNames`、`availableMemberNames` 与三档成员列表）+ `resolveModuleMemberNames` /
  `resolveGroupProxyNames` / `createGeneratedProxyGroup` / `buildModuleGroup` / `buildCustomGroup`；
  顺带删掉两个只声明、从未被引用的变量（`moduleBaseProxies`、`processedModules`）。
- **`buildNodeFromConfig`（176 → 53 行）**：按传输层拆成 `applyVmessWsTransport` /
  `applyVmessH2Transport` / `applyVmessGrpcTransport` / `applyVmessHttpTransport`，由
  `applyVmessTransport` 分派；`applyVmessExtraFields` 收拢包编码/填充/指纹/ALPN/证书校验/ECH，
  `resolveVmessTransportHints` 一次性解析 `host` / `path` / `edge` / gRPC 相关字段。
- **逐字对拍的证据**：把 HEAD 版两个文件临时复制进树内，写一次性用例比较 `generateProxyGroups`
  70 组（7 种启用分组 × 10 种选项组合）与 `parseVMess` 23 条（tcp / http 伪装 / ws / h2 / grpc /
  httpupgrade / DingTalk UA / ECH 有 TLS 与无 TLS / 缺字段 / 越界端口 / 不支持的 `net` / vmess1 /
  uri 风格），输出与**错误消息**逐字相同；用例跑完即删，工作区无残留。
  黄金基线 `golden-output.test.ts` 与 216 文件 / 2300 用例同时全绿。
- **行数**：`git diff --stat -- packages/core` 为 3 文件 **+503 / −382**（含一行版本号）。
  减少的是单函数长度与嵌套深度，不是总行数。
- **版本与更新日志**：版本号 1.13.13，changelog 补一条「与上一版逐字一致、无需操作」的说明。

### 1.13.12（已完成）—— P2 批次④：Worker 产物一半是 IP 库

对应 [`docs/p2-hardening-plan.md`](p2-hardening-plan.md) 的 P2-A **方案 A**，实测数字见
[`docs/p2-hardening-build.md`](p2-hardening-build.md)。

- **构建期**：`scripts/lib/ip-country-data.cjs` 的 `renderModule` 把段表先 `gzipSync(level: 9)`
  再 base64，导出名从 `IP_COUNTRY_RUNS` 改为 `IP_COUNTRY_RUNS_GZIP`；
  `buildModule` 的 stats 补 `gzipBytes`，生成脚本的日志同时打印段表、gzip 与字面量体积。
- **运行期**：`geo/ip-country.ts` 拆成 `decodeRunsBytes` → `decodeIpCountryTable`（未压缩 base64，
  单测与合成数据）/ `decodeGzipIpCountryTable`（gzip+base64）/ `createGzipIpCountryLookup`
  （失败退化成「永远查不到」）/ `ensureIpCountryReady`（幂等，每个 isolate 一次）。
  **同步查表 API 没变**（`IpCountryLookup` 仍是 `(ip) => string`），只是在入口先 await。
- **收益**：Worker 脚本 Total Upload **2190.63 → 1582.62 KiB**（−27.8%），
  gzip **712.55 → 632.58 KiB**（−11.2%）；字面量 1,162,512 → **538,824** 字节（−53.7%）。
  段表内容本身没动（871,884 字节，与改前逐字节相同）。
- **修正方案的预期**：原方案写「gzip 后产物体积几乎不变」，实测上传体积也降了 11%
  （因为整体打包再压一次也受益）；但真正的收益仍在原始体积与冷启动解析的字符串。
- **退化路径**：解压失败或运行时没有 `DecompressionStream` 时查表返回空串，
  `{flag}` / `{region}` 回到「查不到」，订阅照常生成，不抛异常。
- **回归**：`ip-country.test.ts` 新增 3 条（解开后能查到公网地址、坏字面量退化、
  无 `DecompressionStream` 退化）；`ip-country-data.test.ts` 新增 2 条
  （模块字面量 gzip 往返、不再出现未压缩字面量）。216 文件 / 2300 用例全绿。
- **未做**：方案 B（数据挪 KV / 静态资源）保持原判断，先看 A 的效果。

### 1.13.11（已完成）—— P2 批次③：`packages/core` 重复实现与超长函数

对应 [`docs/p2-hardening-plan.md`](p2-hardening-plan.md) 的 P2-E 方案 1 + 方案 2（方案 3 明确不做），
逐项数据见该文件第 5 节「施工记录」。**纯重构，没有用户可见改动**。

- **重复合并**：`toTrimmedString` / `getEnabledCustomProxyGroups` / `customTargetIsDisabled`
  统一到 `rules/custom-rule-utils.ts`（`generator/rules.ts` 与 `generator/proxy-groups.ts`
  各删一份，共 −36 行）；协议白名单提到 `parser/canonical-fields.ts` 并导出；
  `mergeUniqueErrors` 统一到 `parser/normalize.ts`；`safeDecodeURIComponent` 统一到
  `parser/protocols/url-decode.ts`；IPv4 形态判定抽成新文件 `ipv4.ts` 的 `looksLikeIpv4`。
- **保留差异的一处**：`geo/ip-country.ts` 的 `parseIpv4ToNumber` 与 `looksLikeIpv4` 语义不同
  （前者带 0-255 校验，且模块自带 1MB 地址表、只能进 Worker 产物），只加了交叉说明注释，没有合并。
- **阶段拆分**：`generateClashConfig` 从约 500 行拆成
  `prepareGenerationContext` / `resolveChains` / `applyYamlOverrides` / `buildGroups` /
  `buildRules` / `applyRenames`，主函数只剩 6 行串联；导出签名与 `collect.chains` 语义不变。
- **逐字一致的证据**：新增 `generator/__fixtures__/{standard-template,rich-config}.yaml` +
  `golden-output.test.ts`。独立复核方式是把 `packages/core` **临时回退到重构前**再跑该用例
  （3 条全绿），证明 fixture 确实来自旧实现；恢复重构后再跑仍全绿。
- **行数目标未达成（如实登记）**：`git diff --stat -- packages/core` 为 14 文件
  **+372 / −246 = 净 +126**。原方案的「净减少 ≥150 行」做不到：六处重复本身每处只有 5–18 行，
  合并后还要补共享定义与中文注释，而阶段拆分带来签名/返回类型/串联的开销。
  没有为凑行数删注释或合并无关逻辑。
- **fixture 换行**：`.gitattributes` 里给 `packages/core/src/generator/__fixtures__/*.yaml`
  声明 `eol=lf`。仓库 `core.autocrlf=true`，不声明的话 Windows 检出后 fixture 会变 CRLF，
  逐字比较的黄金测试在全新克隆上必红；已用 `git checkout-index` 模拟重新检出验证（CR 计数仍为 0）。
- **未做（只登记；已由 1.13.13 接手完成）**：`parser/protocols/vmess.ts` 的 `buildNodeFromConfig`（约 176 行、20+ 分支）
  按方案 3 不动；`generator/proxy-groups.ts` 的 `generateProxyGroups`（约 375 行）本轮也没拆。
- **版本与更新日志**：版本号 1.13.11。纯重构版本本来不该写 changelog，但
  `changelog.test.ts` 断言「当前 `package.json` 版本必须有条目」，所以补了一条说明
  「生成结果与上一版逐字一致、无需操作」的条目。

### 1.13.10（已完成）—— P2 批次②：管理端首屏拆包

对应 [`docs/p2-hardening-plan.md`](p2-hardening-plan.md) 的 P2-B，验收数据与施工记录见该文件第 2 节与第 10 节。

- **首屏字节**：入口 chunk 931.70 kB → **473.77 kB**（gzip 302.67 kB → **155.27 kB**），
  `worker:build` 的「chunks larger than 500 kB」警告消失。
- **分包**：vite 8 走 rolldown，`manualChunks` 已废弃，改用
  `build.rolldownOptions.output.codeSplitting.groups`，把 `react` / `radix` / `icons` /
  `dnd-kit` / `qrcode` 拆成独立 chunk（可长缓存）。
- **懒加载**：`subscriptions-panel.tsx` 用 `React.lazy` + `Suspense` 动态 import 分享弹窗与
  age 弹窗；`qrcode.react`（16.16 kB）因此只在点开分享时下载。弹窗**首次打开后常驻挂载**，
  关掉就卸载会掐掉 Radix 的退场动画与关闭后的焦点归位。
- **有意没做**：拖拽引擎仍随首屏加载（`44.26 kB`），只拆 chunk 不懒加载——懒加载会给
  第一次拖拽加一次网络往返，破坏「按下即拖」。与方案的取舍一致，留待主 chunk 再涨时重估。
- **回归**：`subscriptions-panel.test.ts` 新增 3 条——首屏无 `role="dialog"`、无 `canvas`，
  点开后才出现；age 弹窗同理；源码守卫断言两个弹窗保持 `import(...)`、
  且 `vite.config.ts` 仍带分包分组。

验证：`worker/dist/index.html` 的 preload 列表不含 `qrcode` / `subscription-share-dialog` /
`subscription-age-dialog` 三个 chunk；215 文件 / 2292 用例全绿。

### 1.13.9（已完成）—— P2 批次①：卫生检查 + 调色板守护 + 状态点无障碍

对应 [`docs/p2-hardening-plan.md`](p2-hardening-plan.md) 的 P2-D / P2-C / P2-F，方案与验收见该文件第 10 节「施工记录」。

- **P2-C 守护缺口**：`check-ui-consistency.cjs` 只拦 `text-*`/`placeholder-*` 的状态色，
  `bg-emerald-400`、`border-amber-500/30`、`from-amber-500` 这类写法能一路过 lint。
  现在前缀覆盖填充、描边、渐变两端、环与图标；协议徽标保留白名单。先红 9 处、改完转绿。
- **P2-C 存量写法**：新增 `--bar-*` 进度条令牌（两个主题块 + `@theme inline`），
  `status-panel.tsx` 与 `dashboard-panel.tsx` 的 8 处裸调色板改成主题令牌。
  之前浅色主题靠 `theme.css` 重映射调色板兜住，属于「碰巧没坏」。
- **P2-F 无障碍**：状态页每行的状态点补 `sr-only` 的「成功 / 失败」，读屏不再只拿得到颜色。
- **P2-D 仓库卫生**：`.gitignore` 覆盖本机下载的第三方客户端目录；`check-repo-hygiene.cjs`
  新增未跟踪体积检查（单文件 5 MB / 合计 50 MB），补上「只看 `git ls-files` 导致未跟踪目录隐身」的盲区。

遗留（登记，本轮不做）：`packages/core/src/package.json` 这个 `0.0.0` 游离文件仍在工作区未跟踪；
`dashboard-panel.tsx` 的状态点未补文字等价物（同行已有名称与来源，读屏不缺上下文）。

### 1.13.8（已完成）—— 一次只读全量审查发现的 P1 三项

审查范围：整仓 HEAD（1.13.7），`worker/`、`packages/`、`scripts/`、`test/` 与 CI 配置。
三项都不在上表的存量条目里，是这轮新发现：

| 项 | 证据 | 修法 |
| --- | --- | --- |
| 订阅侧的写接口是「读整表 → 改 → 写整表」，没有任何版本校验 | `store.ts` 的 `createSubscription` / `deleteSubscription` / `rotateSubscriptionToken` / 短链三件套全是无条件覆盖写；`updateSubscription` 只比**本条记录**的 `updatedAt`，挡不住「A 改订阅 1、B 改订阅 2」互相覆盖 | 统一按**整表版本**比对（`latestUpdatedAt`），与 `saveSources` 同一个函数、同一条文案；`meta:subs` 写整表，比较的就必须是整表。路由层补 `baseUpdatedAt`（无 body 的接口走查询串），管理端全部带上 |
| 跨主机重定向会把自定义请求头转给第三方域 | `safe-fetch.ts` 在重定向循环里对每一跳复用同一份 `options.headers`，只校验目标是否公网，不判断主机是否变化 | 只向「首跳主机」发送自定义头；UA / Accept 不含凭据，照发 |
| `P3-7` 标了 `[x]` 但没有实现 | `.github/` 下只有 `ci.yml` 与 `codeql.yml`，无 `dependabot.yml`；IP 库 `--check` 无人调用 | 补 Dependabot（npm + actions）+ 定时工作流 `geo-data-check.yml` + `npm run geo:check` |

有意**没有**做的两处，避免下次重复讨论：

- **不给 `meta:subs` 加锁**：KV 没有条件写，加锁只能用「写后回读 + 150 ms 等待」压窗口（刷新锁那套），
  代价是每次管理端写订阅都多 150 ms。整表版本校验同样能把「静默覆盖」变成「确定性 409」，且不增延迟。
- **排序接口仍按「最后写赢」**：`PUT /api/subscriptions/order` 不改数据版本，与「明确不做」里的
  排序取舍一致，本次不动。

仍然存在的残余窗口（本轮修不掉，必须留给 P1-2）：

- 版本校验与写入之间仍可能被另一次写插入——KV 无 CAS，这条只能靠「单记录 + 索引」从结构上消除。
- `saveSources` 删源时剔除订阅绑定的那次整表写，比较的是**源**的版本而不是订阅的版本：并发创建订阅
  仍可能被这一次剔除写覆盖。触发条件是「删源的同一瞬间别的标签页在建订阅」，窗口远小于原问题，
  一并记在 P1-2 的结构性重写里解。
