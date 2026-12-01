/**
 * 部署编排逻辑：与进程、文件系统、wrangler 全部解耦，依赖由调用方注入。
 * CLI 壳见 scripts/deploy-worker.cjs，测试见 test/regression/tooling/deploy-runner.test.ts。
 */
const {
  applyKvNamespaceId,
  assertKvNamespaceInjected,
  buildSecretPayload,
  findPinnedKvNamespaceId,
  parseNamespaceList,
  pickNamespaceId,
  readRequiredSecrets,
  REQUIRED_SECRETS,
} = require("./deploy-config.cjs");
/** dry-run 用的占位 id：格式合法，但不对应任何真实 namespace */
const DRY_RUN_KV_ID = "00000000000000000000000000000000";


/**
 * 确保 KV namespace 存在。
 * 优先级：环境变量显式 id → wrangler 配置里已写死的 id → 按标题复用 → 按标题新建。
 * 配置里已有真实 id 时不能跳过它去新建，否则部署会绑到一个空 namespace 上。
 * 返回 { id, created }；无法确定时抛错。
 * `allowCreate: false`（dry-run 用）时绝不新建：找不到就返回 DRY_RUN_KV_ID 交给配置校验。
 */
async function ensureKvNamespace({ deps, kvTitle, explicitId, pinnedId, log, allowCreate = true }) {
  if (explicitId) {
    log(`使用环境变量指定的 KV namespace id：${explicitId}`);
    return { id: explicitId, created: false };
  }

  if (pinnedId) {
    log(`沿用 wrangler 配置里已有的 KV namespace id：${pinnedId}`);
    return { id: pinnedId, created: false };
  }

  const listNamespaces = async () => {
    const namespaces = parseNamespaceList(await deps.listNamespaces());
    if (!namespaces) throw new Error("无法解析 KV namespace 列表输出");
    return namespaces;
  };

  const existing = pickNamespaceId(await listNamespaces(), kvTitle);
  if (existing) {
    log(`复用已存在的 KV namespace「${kvTitle}」：${existing}`);
    return { id: existing, created: false };
  }

  if (!allowCreate) {
    log(`未找到 KV namespace「${kvTitle}」，dry-run 不创建，使用占位 id 校验配置`);
    return { id: DRY_RUN_KV_ID, created: false };
  }

  log(`未找到 KV namespace「${kvTitle}」，正在创建…`);
  await deps.createNamespace(kvTitle);

  const created = pickNamespaceId(await listNamespaces(), kvTitle);
  if (!created) {
    throw new Error(`KV namespace「${kvTitle}」已创建，但列表中读不到它的 id`);
  }
  log(`已创建 KV namespace「${kvTitle}」：${created}`);
  return { id: created, created: true };
}

/**
 * 执行整套部署流程：
 * 校验密钥 → 确保 KV → 注入 id 到临时配置 → 上传 Secret → 部署。
 *
 * deps 需要提供：
 *   listNamespaces(): Promise<string>
 *   createNamespace(title): Promise<void>
 *   readConfig(): string
 *   writeConfig(text): void
 *   removeConfig(): void
 *   uploadSecrets(payload): Promise<void>
 *   deploy(configPath, options): Promise<void>
 */
async function runDeploy({ deps, env = {}, dryRun = false, kvTitle, log = () => {} }) {
  const skipSecrets = env.SUBBOOST_SKIP_SECRETS === "1" || dryRun;
  const { values: secrets, problems } = readRequiredSecrets(env);

  if (!skipSecrets && problems.length > 0) {
    throw new Error(
      `密钥校验未通过：\n  - ${problems.join("\n  - ")}\n\n` +
        "请设置 ADMIN_TOKEN / ENCRYPTION_KEY 环境变量，或改用 SUBBOOST_SKIP_SECRETS=1 跳过上传（需已在 Dashboard 配好）。"
    );
  }
  if (skipSecrets) log("已跳过 Secret 上传（dry-run 或 SUBBOOST_SKIP_SECRETS=1）");

  // 先读配置：里面若已写死真实 id（Cloudflare 一键部署会把新建 KV 的 id 写回仓库配置），
  // 必须沿用该 id，否则会跳到「按标题新建」并绑到一个空 namespace 上。
  const configText = deps.readConfig();
  const pinnedId = findPinnedKvNamespaceId(configText);

  const explicitId = env.SUBBOOST_KV_ID?.trim();
  let namespace;
  if (dryRun && !explicitId && !pinnedId) {
    // dry-run 不碰远端：没有可用 id 时既不查列表也不建 namespace，用占位 id 走通
    // 「注入 + 校验配置」这一段。旧实现在 dry-run 里会真的新建 namespace。
    log("dry-run：没有可用的 KV id，跳过查询与创建，用占位 id 校验配置");
    namespace = { id: DRY_RUN_KV_ID, created: false };
  } else {
    namespace = await ensureKvNamespace({
      deps,
      kvTitle,
      explicitId,
      pinnedId,
      allowCreate: !dryRun,
      log,
    });
  }

  const { text: appliedConfig, mode } = applyKvNamespaceId(configText, namespace.id);
  if (mode === "overridden") {
    log(`配置里的 KV id 与目标 id 不同，已按目标 id 覆盖（原值不再使用）`);
  }
  const generatedConfig = assertKvNamespaceInjected(appliedConfig, namespace.id);

  const configPath = deps.configPath;
  try {
    deps.writeConfig(generatedConfig);

    // 先部署代码、再上传 Secret：轮换密钥时新值（例如 ENCRYPTION_KEY 的多值形式）需要
    // 先有能读懂它的代码；反过来做会让旧代码在窗口期解不开已有数据。
    log("开始部署 Worker…");
    await deps.deploy(configPath, { dryRun });
    log(dryRun ? "Dry-run 完成（未实际上传）" : "部署完成");

    if (!skipSecrets) {
      log("上传 Secret（经 stdin，不落盘）…");
      try {
        await deps.uploadSecrets(buildSecretPayload(secrets));
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        throw new Error(
          `Worker 已部署，但 Secret 上传失败，线上仍在用旧密钥（未上传：${REQUIRED_SECRETS.join("、")}）。\n${reason}`
        );
      }
      log("Secret 上传完成");
    }
  } finally {
    // 生成的配置含真实 KV id，无论成功失败都删除
    try {
      deps.removeConfig();
    } catch {
      // 清理失败不影响部署结果
    }
  }

  return { namespaceId: namespace.id, created: namespace.created, secretsUploaded: !skipSecrets };
}

module.exports = { DRY_RUN_KV_ID, ensureKvNamespace, runDeploy };
