# 产物体积记录（施工单）

`docs/p2-hardening-plan.md` 里各批次的验收都要求「记下实测体积」。所有数字都在本机
Windows + `wrangler deploy --dry-run --outdir <tmp>` 测得，命令写在每节末尾，方便复现。

## P2-A 方案 A：内置 IP 库构建期 gzip（1.13.12）

| 指标 | 改前（1.13.11） | 改后（1.13.12） | 变化 |
| --- | --- | --- | --- |
| Worker 脚本 Total Upload | 2190.63 KiB | **1582.62 KiB** | −608.01 KiB（−27.8%） |
| Worker 脚本 gzip | 712.55 KiB | **632.58 KiB** | −79.97 KiB（−11.2%） |
| `IP_COUNTRY_RUNS*` 字面量 | 1,162,512 字节（未压缩 base64） | **538,824 字节**（gzip + base64） | −53.7% |
| 段表本身（gzip 前） | 871,884 字节 | 871,884 字节 | 不变（数据没动） |
| 管理端 `worker/dist/assets/*.js` | 不含 IP 库 | 不含 IP 库 | 保持不变 |

- 「gzip 后几乎不变」这个预期只对了一半：字面量本身已经是 base64（熵高），再整体
  压缩几乎压不动，所以真正的收益在 **原始体积与冷启动要解析的字符串**，gzip 上传体积
  只顺带降了约 11%。
- 收益兑现方式：`ip-country-data.ts` 里换成 `IP_COUNTRY_RUNS_GZIP`，
  `ip-country.ts` 首次查询前用 `DecompressionStream("gzip")` 解开一次并缓存；
  Worker 在 `generateSubscription` / `loadSubscriptionNodes` / `previewConfig` 与
  `/api/nodes/parse`、`/api/monitor/servers`、`/api/sources/:id/nodes` 入口先 await 一次。
- 退化路径：运行时没有 `DecompressionStream` 或字面量损坏时，查表一律返回空串
  （`{flag}` / `{region}` 回到「查不到」），订阅照常生成，不抛异常。

复现：

```powershell
npx wrangler deploy --dry-run --outdir "$env:PI_SCRATCH_DIR\dryrun-after"
# 关注最后一行：Total Upload: <raw> KiB / gzip: <gzip> KiB
```

## P2-B 管理端首屏拆包（1.13.10）

| 指标 | 改前（1.13.9） | 改后（1.13.10） |
| --- | --- | --- |
| 入口 chunk `index-*.js` | 931.70 kB | **473.77 kB**（gzip 302.67 → **155.27 kB**） |
| CSS | 119.34 kB（gzip 20.90） | 不变 |
| 首屏 `modulepreload` | 单个入口 | 入口 + `react` / `radix` / `icons` / `clipboard` / `dnd-kit` / runtime |
| 打开分享弹窗才下载 | — | `subscription-share-dialog`(9.01) + sections(6.78) + `qrcode`(16.16) |

复现：`npm run worker:build`，看 `dist/assets` 各文件体积与 `dist/index.html` 的 preload 列表。
