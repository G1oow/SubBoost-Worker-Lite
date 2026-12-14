# P2 加固方案（待讨论）

> 来源：1.13.8 之前的一次整仓只读审查（HEAD = v1.13.7），结论与 P1 的施工记录见
> [`docs/review-todo.md`](review-todo.md) 的「1.13.8」小节。本文只处理 P2：
> **P1 是「会丢数据 / 会漏凭据」，P2 是「不该这样，但当前不丢数据」**。
> 每一项都写了「现状 → 影响 → 方案（含备选与取舍）→ 验收」，方案不是定稿，等讨论。

---

## 0. 范围与明确不做

| 编号 | 主题 | 会动到的地方 | 用户可感知 |
| --- | --- | --- | --- |
| P2-A | Worker 产物一半是 IP 库 | `packages/core/src/geo/`、`scripts/build-ip-country-data.cjs`、`worker/src/node-renames.ts` | 冷启动、免费版配额 |
| P2-B | 管理端单 chunk 909 KB，重依赖全在首屏 | `worker/ui/src/app.tsx`、分享弹窗、拖拽列表 | 首屏时间、移动端流量 |
| P2-C | 调色板守护只拦 `text-*`，`bg-`/`border-`/`from-` 漏网 | `scripts/check-ui-consistency.cjs` + 8 处存量写法 | 浅色主题一致性 |
| P2-D | 仓库卫生：416 MB 未跟踪目录、游离 `package.json` | `.gitignore`、`scripts/check-repo-hygiene.cjs` | 无（防事故） |
| P2-E | `packages/core` 的重复实现与超长函数 | `packages/core/src/{generator,rules,parser}/` | 无（可维护性） |
| P2-F | 状态点只有颜色，读屏拿不到等价信息 | `worker/ui/src/components/status-panel.tsx` | 无障碍 |

明确不做（沿用既有结论，别再重新讨论）：

- **不引入数据库 / Durable Objects 存业务数据**：`P1-2` 的结构性重写仍在「单记录 + 索引」这条路上，
  与本文无关。
- **不给前端加虚拟化**：与跨行拖拽不兼容，见 `AGENTS.md` 已知陷阱与 `review-todo.md` 的「明确不做」。
- **不为包体引入新的构建插件**：`vite` 自带 `build.rollupOptions.output.manualChunks` 与
  `React.lazy` 足够，不引入 rollup 分析器之类的额外依赖（`npm run worker:build` 已有 chunk 体积警告）。
- **不动 `wrangler.jsonc` 的 `compatibility_date` / `compatibility_flags`**：与本文无关，改动风险远大于收益。

---

## 1. P2-A Worker 产物一半是 IP 库数据

### 现状

实测（`npx wrangler deploy --dry-run --outdir <tmp>`，v1.13.7）：

- Worker 脚本 **2188.8 KiB 原始 / 724.0 KiB gzip**。
- 其中 `IP_COUNTRY_RUNS` + `IP_COUNTRY_CODES` 两段字面量 **≈1.14 MB（gzip 488.1 KB）**，
  占 gzip 后体积的 **67%**。
- 数据只被 [`packages/core/src/geo/ip-country.ts`](../packages/core/src/geo/ip-country.ts) 使用，
  而该模块只被 [`worker/src/node-renames.ts`](../worker/src/node-renames.ts) 引用——管理端产物不含它（这一点做对了）。

### 影响

- 免费版 Worker 的脚本上限是 gzip 后 3 MiB，现在还剩约 2.3 MiB 余量，**不是悬崖**；
  但每个 isolate 冷启动都要把 1.14 MB 字面量解析成字符串并建表，冷启动 CPU 有实打实的成本。
- `Lite` 是这个项目的定位，产物一半是「可选功能（`{flag}` / `{region}` 模板）」的数据，
  与定位不符；用户不用节点命名模板时也要为它付启动成本。

### 方案（三条，建议组合 A + C）

**A. 只保留国家码表 + 按需解码（保守，必做）**
`runs` 是 varint + 索引的紧凑格式，但**字面量本身仍是 base64**。改成
「构建期压缩 + 运行时 `DecompressionStream("gzip")` 解码」：数据以 gzip+base64 存放，
`ip-country.ts` 首次查询时异步解码并缓存。收益：字面量从 1.14 MB 降到约 0.49 MB，
gzip 后的产物体积几乎不变（因为整体本来就会 gzip），但**运行时解析的字符串小一半**。

> 注意：这不减少上传体积，只减少「解析 + 常驻内存」。如果目标是上传体积，看 B。

**B. 把数据挪出脚本，走 KV / 静态资源（收益最大，改动最大）**
表放进 `worker/dist` 静态资源或 KV，`ip-country.ts` 改为首次查询时 `fetch` + 缓存。
收益：脚本从 2.19 MB 降到约 1.05 MB（gzip 约 236 KB），冷启动最省。
代价：引入一次 IO 与失败分支（找不到数据时 `{flag}` 要退化成默认值），
且本地 `wrangler dev` 与演示构建都要能拿到这份数据。**建议单独一个版本做，先看 A 的效果够不够**。

**C. 让 `{flag}`/`{region}` 变成显式可选能力（方案确定，成本低）**
在管理端的节点命名模板里，把 `{flag}`/`{region}` 标成「需要 IP 库」并在界面上说明体积代价；
若用户从未用过这两个占位符，产物里仍会打包（静态 import），所以这条只能改善**认知**，不改善体积。
真正的开关是 B。

### 验收

- `npx wrangler deploy --dry-run` 的 gzip 体积与原始体积记进 `docs/p2-hardening-build.md`（施工单）。
- 新增回归测试：`ip-country.test.ts` 覆盖「解码失败 → 查询退化为空串」，不抛异常。
- `npm run worker:build` 后 `worker/dist/assets/*.js` 里**不出现** `IP_COUNTRY_RUNS`（现在就没有，防回归）。

### 施工记录（1.13.12 已完成，方案 A）

| 指标 | 改前 | 改后 |
| --- | --- | --- |
| Worker 脚本 Total Upload | 2190.63 KiB | **1582.62 KiB**（−608.01 KiB，−27.8%） |
| Worker 脚本 gzip | 712.55 KiB | **632.58 KiB**（−79.97 KiB，−11.2%） |
| `IP_COUNTRY_RUNS*` 字面量 | 1,162,512 字节 | **538,824 字节**（−53.7%） |

明细与复现命令见 [`docs/p2-hardening-build.md`](p2-hardening-build.md)。

- 构建期：`scripts/lib/ip-country-data.cjs` 的 `renderModule` 先 `gzipSync(level: 9)` 再 base64，
  导出名改成 `IP_COUNTRY_RUNS_GZIP`；`buildModule` 的 stats 补 `gzipBytes`。
- 运行期：`ip-country.ts` 拆出 `decodeRunsBytes`（未压缩字节流）/ `decodeIpCountryTable`
  （未压缩 base64，单测与合成数据用）/ `decodeGzipIpCountryTable`（gzip+base64）/
  `createGzipIpCountryLookup`（失败退化成「永远查不到」，不抛）/ `ensureIpCountryReady`
  （幂等，每个 isolate 一次）。
- **同步查表不受影响**：`IpCountryLookup` 仍是 `(ip) => string`，只是在入口先 await 一次。
  Worker 侧新增 await 的位置：`pipeline.ts` 的 `generateSubscription` / `loadSubscriptionNodes` /
  `previewConfig`，`router.ts` 的 `/api/nodes/parse`、`/api/monitor/servers`、
  `/api/sources/:id/nodes`。
- 回归：`ip-country.test.ts` 新增「解开后能查到公网地址」「坏字面量→查表退化为空串且不抛」
  「运行时没有 DecompressionStream 时同样退化」；`ip-country-data.test.ts` 新增 gzip 往返
  （模块里的字面量必须能被运行时解开）与「模块里不再有未压缩字面量」。
- 期望修正：方案里写「gzip 后的产物体积几乎不变」只对了一半——字面量本身是 base64（熵高），
  整体再压缩几乎压不动；真实收益在**原始体积与冷启动解析的字符串**，gzip 上传体积顺带降 11%。
- 未做的 B 方案（数据挪到 KV / 静态资源）保持原判断：先看 A 的效果，需要再开单独版本。

---

## 2. P2-B 管理端单 chunk 909 KB，重依赖全在首屏

### 现状

- `worker/dist/assets/index-*.js` = **908.6 KB**（单个 chunk），CSS 114.7 KB；`worker:build` 已经在报 chunk 体积警告。
- 全仓 **0 处** `React.lazy` / 动态 `import()`（`demo/*` 的动态加载除外）。
- 首屏依赖链：
  - `qrcode.react`（分享弹窗）→ `subscription-share-dialog.tsx` → `subscriptions-panel.tsx` → `app.tsx`；
  - `@dnd-kit/*`（拖拽排序）→ `packages/ui/src/components/ui/sortable-list.tsx` → 各面板。

### 影响

首屏必须下载并解析「二维码生成 + 拖拽引擎」，而这两者只在打开分享弹窗 / 开始拖拽时才用到。
移动端（这个项目的主要使用场景之一）流量与 TTI 都为此付费。

### 方案

1. **`manualChunks` 按依赖拆 vendor chunk**：`react`、`qrcode.react`、`@dnd-kit/*` 各归一组。
   只做这一步就能让主 chunk 变小，但总量不变（仍要下载），属于「先止血」。
2. **`React.lazy` + `Suspense` 懒加载分享弹窗与 age 弹窗**（`qrcode.react` 只被它们引用）。
   这是真正减少首屏字节的一步；弹窗有 `DialogDescription` 缺失的历史坑，懒加载不会改变 a11y 结构。
3. **拖拽列表改为「按需启用」**：`sortable-list.tsx` 只在条目数 ≥2 且用户点「排序」时加载
   `@dnd-kit/*`。备选：保留常驻，但接受它留在主 chunk——需要讨论，见下。

### 待讨论的取舍

- **拖拽要不要也懒加载？** 懒加载会让「第一次拖拽」有一次网络往返（几十 ms），
  与 `AGENTS.md` 里「常驻覆盖层不许用位移」那类体验约束不冲突，但会破坏「按下即拖」的直觉。
  倾向：**先做 1 + 2，观察主 chunk 是否已降到可接受区间**，拖拽留到下一轮再定。
- 拆分会让 `worker/dist/assets` 出现多个 chunk，`wrangler.jsonc` 的 `assets` 配置不用改，
  但 CI 的「断言构建产物」脚本按 `assets` 目录非空判断，仍然通过。

### 验收

- `worker:build` 无 chunk 体积警告，主 chunk < 600 KB（原始）。
- 新增回归：`worker/ui/src/components/render.test.ts` 或新用例断言「首屏不请求分享弹窗的 chunk」——
  用 `vi.mock` 拦 `import("qrcode.react")` 计数更稳，不做像素级断言。
- 本地预览（`http://127.0.0.1:8799`）手动过一遍：订阅页 → 分享弹窗 → 拖拽排序，行为不变。
### 施工记录（1.13.10 已完成）

| 项 | 落地内容 | 结果 |
| --- | --- | --- |
| 分包 | vite 8 用 rolldown，`manualChunks` 已废弃，改用 `build.rolldownOptions.output.codeSplitting.groups`：`react`（218.75 kB）/ `radix`（108.76 kB）/ `icons`（18.16 kB）/ `dnd-kit`（44.26 kB）/ `qrcode`（16.16 kB）各自成 chunk | 入口 chunk 931.70 kB → **473.77 kB**（gzip 302.67 → **155.27 kB**），500 kB 警告消失 |
| 懒加载 | `subscriptions-panel.tsx` 用 `React.lazy` + `Suspense` 动态 import `subscription-share-dialog` 与 `subscription-age-dialog`；首次打开后才挂载并常驻（卸载会掐掉 Radix 的 `data-[state=closed]` 退场动画与关闭后的焦点归位） | `worker/dist/index.html` 的 preload 列表不含 `qrcode` / 两个弹窗 chunk；分享弹窗 + 二维码合计 25 kB 落到点开时 |
| 回归 | `subscriptions-panel.test.ts` 新增 3 条：首屏无 `role="dialog"`、无 `canvas`，点开分享后才出现；age 弹窗同理；源码守卫断言两个弹窗保持 `import(...)` 且 `vite.config.ts` 仍带分包分组 | 215 文件 / 2292 用例全绿 |
| 取舍 | 拖拽引擎仍随首屏加载，只拆 chunk 不懒加载——懒加载会让第一次拖拽先等一次网络往返 | 与本节「待讨论」的倾向一致，留待主 chunk 再涨时重估 |

未做且不在本批范围：CSS 仍为单个 119.34 kB（gzip 20.90 kB）文件；共享 `clipboard` chunk 38.94 kB
同时被入口与懒加载弹窗引用，属于两边都要的部分。


---

## 3. P2-C 调色板守护只拦 `text-*`，`bg-`/`border-`/`from-` 漏网

### 现状

[`scripts/check-ui-consistency.cjs`](../scripts/check-ui-consistency.cjs) 里状态色规则是：

```js
/(?:text|placeholder)-(?:amber|red|emerald|green|yellow)-\d{2,3}\b/
```

只覆盖 `text-` / `placeholder-` 前缀，于是这些能过 lint：

| 位置 | 写法 |
| --- | --- |
| `worker/ui/src/components/status-panel.tsx:78` | `bg-emerald-400` / `bg-red-400`（状态点） |
| `worker/ui/src/components/status-panel.tsx:88` | `bg-gradient-to-r from-primary-500 to-indigo-400` |
| `worker/ui/src/components/status-panel.tsx:217` / `:219` | `bg-red-400` / `from-amber-500 to-amber-400`（占比条） |
| `worker/ui/src/components/dashboard-panel.tsx:411` / `:413` | `bg-red-400` / `bg-emerald-400`（刷新指示点） |
| `worker/ui/src/components/dashboard-panel.tsx:476` | `border-amber-500/30` |

### 影响

**视觉没破**：[`packages/ui/src/styles/theme.css`](../packages/ui/src/styles/theme.css) 已经在
`[data-theme="light"]` 里重映射了这些调色板变量（`--color-red-400`、`--color-emerald-*`、`--color-amber-*`）。
问题在于**规范说禁、守护不拦**：`AGENTS.md` 写了「裸调色板状态色一律拒绝」，脚本却放行，
下一个人照着存量写，就会写出真正不随主题走的颜色。

### 方案

1. **先补规则再收存量**：把 `PaletteColorRules` 的 `text|placeholder` 扩成
   `text|placeholder|bg|border|from|via|to|ring|fill|stroke`，并在同一处登记
   `protocol-badge.tsx` 的既有例外（协议标识色，`AGENTS.md` 已认定是唯一例外——
   现在它是靠「规则漏了 `bg-`」偶然通过的，补规则后必须显式加白名单，否则会误红）。
2. 改 8 处存量为主题令牌：状态点/占比条用 `bg-success-note-fg` / `bg-danger-note-fg` /
   `bg-warning-note-*`，边框用 `border-warning-note-border`。
   `status-panel.tsx` 的渐变（`from-primary-500 to-indigo-400`）需要新增一个
   `--gradient-*` 令牌，两个主题块一起加。
3. 顺带把 `status-panel.tsx:76-79` 的问题一起解（见 P2-F）。

### 待讨论

- **协议徽标到底是例外还是应该有自己的令牌？** 现状是 12 个硬编码调色板组合。
  两个选择：显式白名单（改动小），或新增 `--badge-proto-*` 令牌族（12 个变量 × 2 主题，改动大但彻底）。
  倾向白名单，因为协议标识色本来就该跟主题解耦。

### 验收

- `npm run check:ui-consistency` 在**补规则后的存量代码上先红**（把 8 处逐条确认），再改到绿。
- 新增一条 `scripts/check-ui-consistency.test.ts`（若没有则新建）断言：
  `bg-emerald-400` 被拒、`bg-success-note-fg` 通过、`protocol-badge.tsx` 的白名单生效。
- 本地预览切浅色主题，状态页与仪表板的点/条颜色与正文一致（截图附在 PR 里）。

---

## 4. P2-D 仓库卫生：416 MB 未跟踪目录 + 游离 `package.json`

### 现状

- `v2rayN-windows-64/`：**40 个文件 / 416.4 MB**，`git status` 里是未跟踪，**没有被 `.gitignore` 覆盖**
  （`git check-ignore` 退出码 1）。
- [`scripts/check-repo-hygiene.cjs`](../scripts/check-repo-hygiene.cjs) 只遍历 `git ls-files`，
  **永远看不到未跟踪文件**，所以 `npm run lint` 全绿。
- `packages/core/src/package.json`：100 字节，`{"name":"@subboost/core","version":"0.0.0", ...}`，
  和真正的 [`packages/core/package.json`](../packages/core/package.json) 重名。
  `check:version` 只校验 `PACKAGE_FILES` 里登记的 5 个路径，这个游离文件它管不到。

### 影响

一次 `git add -A` 就能把 416 MB 第三方二进制塞进历史（不可逆，且违反仓库的脱敏红线精神）；
游离 `package.json` 若被提交，会让 `@subboost/core/*` 的模块解析在 `src/` 下多出一套映射。

### 方案

1. `.gitignore` 加 `v2rayN-*/`（以及通用的 `*-windows-*/`？倾向只加具体目录，别宽到误伤）。
   这两项都是**本机工作区产物**，不删除用户文件，只让它不再出现在 `git status` 里。
2. `check-repo-hygiene.cjs` 增加一条**未跟踪文件体积检查**：
   `git status --porcelain --untracked-files=all` → 对每个 `??` 条目 `stat`，
   单文件 >5 MB 或单目录累计 >50 MB 就报错并提示「加进 .gitignore 或移出仓库」。
   注意：在无 `.git` 的副本里要优雅跳过（`review-todo.md` 的待确认事项里正有这条）。
3. 游离 `packages/core/src/package.json` 的处理属于**用户工作区**决定：
   它不是我生成的（本审查开始时就在），所以只登记、不擅自删除。

### 验收

- `git status --short` 只剩用户真正在改的文件。
- 新检查能在临时副本里复现一次红：造一个 6 MB 的未跟踪文件 → `npm run lint` 报错 → 删掉后绿。
- 无 `.git` 环境下 `npm run check:repo-hygiene` 不崩（补一条单测）。

---

## 5. P2-E `packages/core` 的重复实现与超长函数

### 现状（逐字重复 / 逻辑同构）

| 重复 | 位置 |
| --- | --- |
| `getEnabledCustomProxyGroups` / `customTargetIsDisabled` 逐字相同 | `generator/rules.ts:112`、`:116` ↔ `generator/proxy-groups.ts:86`、`:98` |
| 协议白名单数组各一份 | `mihomo/proxy-sanitizer.ts:27` ↔ `templates/canonical-fields.ts:12` |
| `mergeUniqueErrors` | `parser/normalize.ts:19` ↔ `parser/preprocess.ts:18` |
| `safeDecodeURIComponent*` | `parser/base64.ts:5` ↔ `parser/preprocess.ts:24` |
| `toTrimmedString` | `rules/rule-model.ts:18`、`subscription/config-utils.ts:34`、`rules/custom-rule-utils.ts:22` |
| IPv4 判定 | `manual-domains.ts:23`、`node-name-template.ts:117`、`geo/ip-country.ts:39` |

超长函数（行数为估算，按当前文件计）：

- `generator/index.ts` 的 `generateClashConfig`：**约 500 行**（YAML 补丁 → 链 → 组 → 规则 → 改名全串联）。
- `generator/proxy-groups.ts` 的 `generateProxyGroups`：**约 375 行**。
- `parser/protocols/vmess.ts` 的 `buildNodeFromConfig`：**约 176 行**，20+ 分支散射赋值。

### 影响

纯逻辑层是全仓测试最厚的部分（19.7k 行源码 / 18.6k 行测试），重复实现意味着同一处行为要在
两三处同步改；超长函数则让「生成一份 YAML」这件事无法局部推理，是后续最容易出回归的地方。

### 方案（按性价比排序，建议只做前两项）

1. **合并逐字重复**（低风险，纯搬家）：`custom-rule-utils.ts` 里已经有 `customTargetIsDisabled` 的
   同名实现，把 `rules.ts` / `proxy-groups.ts` 各一份的写法统一到这里，改一处即可。
   协议白名单提到 `templates/canonical-fields.ts` 并导出，`proxy-sanitizer.ts` 改为 import。
2. **`generateClashConfig` 拆阶段函数**：`applyYamlOverrides` / `resolveChains` / `buildGroups` /
   `buildRules` / `applyRenames` 五个纯函数，主函数只负责把它们按顺序串起来。
   这是纯重构：**现有测试必须先全绿、重构后逐字对比生成结果**（`generator/index.test.ts` 已有快照式断言）。
3. **`buildNodeFromConfig` 的 20+ 分支**：改成分派表（`type → builder`），每个协议一个 builder。
   改动面大，且 `vmess` 是最容易出兼容性问题的协议，所以**单独一个版本做**（1.13.13，见下方施工记录）。

### 验收

- 纯重构：`npm run test:unit` 全绿，且 `generator` 相关测试的输出文本**逐字不变**
  （加一个对比用例：重构前把输出存成 fixture，重构后用同一输入断言相等）。
- 重复消除后 `packages/core` 的重复块数在一次 `git diff --stat` 里可核对。
  原写法是「行数净减少 ≥150 行」，**实际做不到**：六处重复本身每处只有 5–18 行，
  合并后还要新增共享定义与中文注释；结果见下方施工记录（净 **+126** 行，
  减少的是 `generator/rules.ts`、`generator/proxy-groups.ts` 等处的重复块，见分解）。

### 施工记录（1.13.11 已完成）

| 项 | 落地内容 | 验证 |
| --- | --- | --- |
| 重复合并 | `toTrimmedString` / `getEnabledCustomProxyGroups` / `customTargetIsDisabled` 统一到 `rules/custom-rule-utils.ts`（`generator/rules.ts` 与 `generator/proxy-groups.ts` 各删一份，共 −36 行）；协议白名单提到 `parser/canonical-fields.ts` 并导出 `CLIENT_FINGERPRINT_PROXY_TYPES`（`mihomo/proxy-sanitizer.ts` 改 import）；`mergeUniqueErrors` 统一到 `parser/normalize.ts`；`safeDecodeURIComponent` 统一到 `parser/protocols/url-decode.ts`；IPv4 形态判定抽成新文件 `ipv4.ts` 的 `looksLikeIpv4`（`manual-domains.ts` 与 `node-name-template.ts` 共用） | 逐条 diff 核对：搬走的函数体与原实现逐字相同；`geo/ip-country.ts` 的 `parseIpv4ToNumber` 语义不同（带 0-255 校验、且模块带 1MB 地址表），按要求**保留**并加交叉说明注释 |
| 阶段拆分 | `generateClashConfig` 拆成 `prepareGenerationContext` / `resolveChains` / `applyYamlOverrides` / `buildGroups` / `buildRules` / `applyRenames`，主函数只剩 6 行串联（原约 500 行）；导出签名 `GenerateOptions` / `BaseConfigYamlError` / `collectReservedGroupNames` / `generateClashConfig(options, collect?)` / `generateClashYaml` 全部不变 | `collect.chains` 仍带出「过滤/改名后」的真实链，黄金测试里有单独断言 |
| 黄金基线 | `generator/__fixtures__/standard-template.yaml`（77 行）与 `rich-config.yaml`（140 行）+ `golden-cases.ts`（输入定义）+ `golden-output.test.ts`（`generateClashYaml(...)` 与 fixture `toBe` 逐字比较） | 独立复核：把 `packages/core` **临时回退到重构前**再跑该用例，3 条全绿（证明 fixture 来自旧实现）；恢复重构后再跑仍全绿 |
| 行数 | `git diff --stat -- packages/core`：14 文件 **+372 / −246 = 净 +126**。分解：非 `index.ts` 的 13 个文件净 −11（重复块去掉、共享定义与注释补上），`generator/index.ts` 净 +137（阶段函数签名、阶段返回类型、串联与注释） | 目标「净减少 ≥150 行」未达成，原因见上；没有为凑数删注释或合并无关逻辑 |

`buildNodeFromConfig`（约 176 行、20+ 分支）与 `generateProxyGroups`（约 365 行）在 1.13.11 里按方案 3
**未动**、只登记，已在 **1.13.13** 单独一个版本拆完：

### 施工记录（1.13.13 已完成）

| 项 | 落地内容 | 验证 |
| --- | --- | --- |
| `generateProxyGroups` 拆分（365 → 24 行） | 闭包堆换成 `createGroupBuildContext`（一次性算出 `moduleNames`、`availableMemberNames` 与三档成员列表 `allMemberNames` / `memberNames` / `nodeOnlyNames`）+ 纯函数 `resolveModuleMemberNames` / `resolveGroupProxyNames` / `createGeneratedProxyGroup` / `buildModuleGroup` / `buildCustomGroup`；`proxy-groups.ts` 545 → 592 行（拆出的函数各自带签名与中文注释）。顺带删掉两个只声明、从未被引用的变量 `moduleBaseProxies` 与 `processedModules` | 见「逐字对拍」与单测 |
| `buildNodeFromConfig` 拆分（176 → 53 行） | 按传输层拆成 `applyVmessWsTransport` / `applyVmessH2Transport` / `applyVmessGrpcTransport` / `applyVmessHttpTransport`，由 `applyVmessTransport` 分派；`applyVmessExtraFields` 收拢包编码/填充/指纹/ALPN/证书校验/ECH；`resolveVmessTransportHints` 一次性解析 `host` / `path` / `edge` / gRPC 相关字段。`vmess.ts` 639 → 713 行 | 同上 |
| 逐字对拍 | 把 HEAD 版两个文件临时复制进树内，写一次性用例对拍：`generateProxyGroups` **70 组**（7 种启用分组 × 10 种选项组合：provider、组名覆盖、五类高级分组类型、6 种自定义组 × 3 种成员来源、链式成员收敛、`ruleMode`）+ `parseVMess` **23 条**（tcp / http 伪装 / ws / h2 / grpc / httpupgrade / DingTalk UA / ECH 有 TLS 与无 TLS / 缺字段 / 越界端口 / `quic` 不支持 / vmess1 / uri 风格） | 输出与**错误消息**逐字相同；用例跑完即删，工作区无残留；黄金基线 `golden-output.test.ts` 与 2300 条单测同时全绿 |

行数没有减少（`git diff --stat -- packages/core`：3 文件 **+503 / −382**，含一行版本号），
减少的是单个函数的长度与嵌套深度：新文件里最长的三个函数是 `createGroupBuildContext` 98 行、
`buildModuleGroup` 85 行、`buildCustomGroup` 80 行，不再有 300 行级的「一个函数管全部」。

---

## 6. P2-F 状态点只有颜色，读屏拿不到等价信息

### 现状

`worker/ui/src/components/status-panel.tsx:76-79` 的源状态点：

```tsx
<span className={cn("h-1.5 w-1.5 shrink-0 rounded-full", entry.ok ? "bg-emerald-400" : "bg-red-400")}
      aria-hidden />
```

点本身 `aria-hidden`，而同一行里没有「成功 / 失败」的文字等价物（成功的行不显示文字）。

### 影响

`npm run lint` 的 `jsx-a11y` 通过，因为 `aria-hidden` 是合法写法；但对读屏用户来说，
「哪一行失败了」这件事只剩颜色编码，等于没有信息。

### 方案

1. 状态点改为 `<span className="sr-only">{entry.ok ? "成功" : "失败"}</span>` + 视觉点保持 `aria-hidden`
   （或用 `role="img"` + `aria-label`，二选一，别两套并存）。
2. 同一个点也是 P2-C 的存量写法，两件事一次改完（`bg-emerald-400` → `bg-success-note-fg`）。

### 验收

- 组件测试断言 `getByText("失败")` 在失败行存在（语义断言，不断言类名）。
- 手动：读屏（NVDA / VoiceOver 任一）过一遍状态页，能听出失败行。

---

## 7. 附：P3 小项（不占本文篇幅，登记备查）

- **ESLint 未开 type-checked**（`review-todo.md` 的 `P3-4`，已确认本轮不做）。
- **`AGENTS.md` 的依赖清单漂移**：文档写「运行时只依赖 React / lucide-react / qrcode.react /
  `@dnd-kit/*` / `@subboost/*`」，但 `packages/core` 实际依赖 `js-yaml`、`peggy`、`safe-regex2`。
  改文档即可（一行）。
- **`log.ts` 的脱敏只匹配字面前缀**：`/sub%2F<token>` 这类编码路径不会被抹。按现有路由匹配方式
  走不到 `/sub/` 分支，且日志只记 ≥500 或 ≥5 s 的请求，**未构造出可达路径**，按低风险登记。

---

## 8. 分工与文件所有权（避免并行冲突）

| 项 | 主要文件 | 可能冲突 |
| --- | --- | --- |
| P2-A | `packages/core/src/geo/*`、`scripts/build-ip-country-data.cjs` | 与 P2-E 都在 `packages/core`，但目录不重叠 |
| P2-B | `worker/ui/src/app.tsx`、`subscription-share-dialog.tsx`、`packages/ui/src/components/ui/sortable-list.tsx` | 与 P2-C / P2-F 都在 `worker/ui`，**不要同时改 `app.tsx`** |
| P2-C | `scripts/check-ui-consistency.cjs` + `status-panel.tsx`、`dashboard-panel.tsx`、`theme.css` | 与 P2-F 冲突（同一个文件），**建议合并成一个施工单** |
| P2-D | `.gitignore`、`scripts/check-repo-hygiene.cjs` | 无 |
| P2-E | `packages/core/src/{generator,rules,parser,mihomo,templates}/` | 与 P2-A 同在 `packages/core`，目录不重叠 |
| P2-F | `status-panel.tsx` | 与 P2-C 冲突，见上 |

建议批次：**① P2-D + P2-C + P2-F（安全/卫生/无障碍，一天）→ ② P2-B（首屏）→ ③ P2-E（纯重构）→ ④ P2-A（产物，单独一个版本）**。

## 9. 完成判据

每个施工单项都要满足：

1. `npm run lint && npm run test:unit && npm run worker:typecheck && npm run worker:build` 四项全绿；
2. 行为变更要有能复现原问题的回归测试，纯重构要有「重构前后输出逐字一致」的证据；
3. 动到 `worker/ui` 或 `packages/ui` 时，按 `AGENTS.md` 重启本地预览（`http://127.0.0.1:8799`）并交回可访问信息；
4. `npm run version:set -- <新版本>`，`worker/ui/src/lib/changelog.ts` 补条目（用户可见项才写）；
5. 施工记录回写本文件与 [`docs/review-todo.md`](review-todo.md)。

---

## 10. 施工记录

### 批次① 已完成（1.13.9）

| 项 | 落地内容 | 验证 |
| --- | --- | --- |
| P2-C | `check-ui-consistency.cjs` 的状态色规则前缀从 `text|placeholder` 扩到 `text|placeholder|bg|border(-[trblxy])|from|via|to|ring|fill|stroke`；`protocol-badge.tsx` 保留在 `skipFileSuffixes` 白名单里（它此前能过纯属规则漏了 `bg-`） | 补规则后存量代码先红 **9 处**（8 个位置，其中 `status-panel.tsx:219` 一行两处），改完转绿（245 个文件）；`ui-consistency-checker.test.ts` 新增 2 条用例 |
| P2-C | `theme.css` 新增进度条填充令牌 `--bar-ok` / `--bar-ok-accent` / `--bar-warn` / `--bar-warn-accent` / `--bar-error`，深色块、浅色块、`@theme inline` 三处同时给值；存量 8 处改完（`status-panel.tsx` 点与两条进度条、`dashboard-panel.tsx` 两个状态点与警告卡边框） | `check:ui-consistency` 绿；浅色主题下目视核对 |
| P2-F | `status-panel.tsx` 的源状态点保持 `aria-hidden`，紧随其后补 `<span class="sr-only">成功/失败</span>` | `render.test.ts` 断言 `sr-only` 的「成功」「失败」两个等价物存在 |
| P2-D | `.gitignore` 加 `v2rayN-*/`（416 MB 未跟踪目录不再出现在 `git status`，**未删除**该目录） | `git check-ignore -v v2rayN-windows-64` 命中 `.gitignore:33` |
| P2-D | `check-repo-hygiene.cjs` 新增未跟踪体积检查：纯函数 `evaluateUntrackedSizes(entries, limits?)`（单文件 > 5 MB、合计 > 50 MB 报错）+ `untrackedFiles()`（`git status --porcelain --untracked-files=all -z`）+ `statFileSize()`；无 `.git` 时优雅跳过 | 仓库根造 6 MB 未跟踪文件 → `node scripts/check-repo-hygiene.cjs` 退出码 1 并指出路径与体积；删除后退出码 0；`repo-hygiene.test.ts` 新增 4 条用例 |

### 批次② 已完成（1.13.10）

P2-B 的施工细节与逐项数据见上文第 2 节「施工记录」，这里只留结论：

- 入口 chunk 931.70 kB → **473.77 kB**（gzip 302.67 → **155.27 kB**），`worker:build` 的体积警告消失；
- 分包走 rolldown 的 `output.codeSplitting.groups`（`manualChunks` 在 vite 8 已废弃）；
- 分享 / age 弹窗改为 `React.lazy` 动态 import，首次打开后常驻挂载，退场动画与焦点归位不变；
- `subscriptions-panel.test.ts` 新增 3 条回归（首屏无弹窗与 `canvas`、age 同理、源码守卫）。

### 批次③ 已完成（1.13.11）

P2-E 的施工细节见上文第 5 节「施工记录」，结论：

- 六处重复实现合并到各自唯一的归属文件（`generator/rules.ts`、`generator/proxy-groups.ts`
  各删一份，共 −36 行）；IPv4 形态判定抽成 `ipv4.ts` 的 `looksLikeIpv4`；
- `generateClashConfig` 从约 500 行拆成六个阶段函数，主函数只剩 6 行串联，导出签名不变；
- 黄金基线 `generator/__fixtures__/*.yaml` + `golden-output.test.ts` 做逐字比较；
  用**重构前**代码跑同一用例也全绿（独立复核 fixture 来源）；
- 行数目标「净减少 ≥150」未达成（实际净 +126），原因与分解已写进第 5 节；
- `buildNodeFromConfig`、`generateProxyGroups` 未拆，只登记。


### 批次④ 已完成（1.13.12）

P2-A 方案 A 的明细见上文第 1 节「施工记录」与 [`docs/p2-hardening-build.md`](p2-hardening-build.md)：

- Worker 脚本 Total Upload 2190.63 → **1582.62 KiB**，gzip 712.55 → **632.58 KiB**；
- 段表本身没动（871,884 字节），只是把 1,162,512 字节的 base64 字面量换成 **538,824 字节**的
  gzip+base64，运行时首次查询前 `DecompressionStream` 解开一次并缓存；
- 同步查表 API 未变，`await ensureIpCountryReady()` 只加在 Worker 的六个入口；
- 解码失败或运行时没有 `DecompressionStream` 时退化为「查不到」，订阅照常生成。

四个批次全部完成。**批次⑤（1.13.13）** 把 `buildNodeFromConfig` 与 `generateProxyGroups` 拆完（逐字对拍见第 5 节）。
仍未做（按性价比与风险另开版本）：P2-A 方案 B（数据挪 KV / 静态资源）、ESLint type-checked（P3-4）。

顺带登记的遗留（不在批次①~④范围）：

- `dashboard-panel.tsx:404-416` 的源状态点同样只有颜色，但那一行相邻就有「远程 / 手动 + 名称」，读屏不缺上下文，因此本批只给状态页补文字等价物；若要全仓统一，建议与 P2-E 一起做。
- `packages/core/src/package.json`（`version: 0.0.0` 的游离文件）仍在工作区未跟踪，属于本机产物，本批只登记、未删除。
