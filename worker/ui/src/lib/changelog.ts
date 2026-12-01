import { REPOSITORY_URL } from "./docs-links";

/**
 * 更新日志（changelog）数据。
 *
 * 内容是**随构建打包的静态数据**，不从 GitHub 拉取：
 * 1. 管理端要能在离线、演示构建（`worker/ui/src/demo`）与 GitHub 不可达时照常打开这一页；
 * 2. 发布说明是中文 Markdown，浏览器侧没有 Markdown 渲染依赖，也不需要为它引入一个；
 * 3. 结构化的分区（新增/修复/变更/升级注意）能直接用主题令牌排版，字体与留白跟其它页面一致。
 *
 * 代价是发版时要在这里补一条。`changelog.test.ts` 会断言当前 `package.json` 的版本
 * 一定有条目，漏写会在 `npm run test:unit` 里红，而不是让页面停在旧版本上。
 *
 * 条目只写「用户可见」的变化：内部重构、依赖升级、纯测试调整一律不写。
 */

/** 分区标题，顺序即渲染顺序 */
export const CHANGELOG_SECTION_LABELS = ["新增", "修复", "变更", "升级注意"] as const;

export type ChangelogSectionLabel = (typeof CHANGELOG_SECTION_LABELS)[number];

export type ChangelogSection = {
  label: ChangelogSectionLabel;
  items: string[];
};

export type ChangelogEntry = {
  /** 不带 `v` 前缀的版本号，与 `package.json` 一致 */
  version: string;
  /** 发布日，格式 `YYYY-MM-DD` */
  date: string;
  /** 一句话主题，与 GitHub Release 标题破折号后半段一致 */
  title: string;
  sections: ChangelogSection[];
};

/** 新的在前。维护规则：发版时在最前面插一条，不要改历史条目。 */
export const CHANGELOG: ChangelogEntry[] = [
  {
    version: "1.9.6",
    date: "2026-12-01",
    title: "分享链接订阅补回被静默丢掉的 SOCKS5 与 HTTP 代理节点",
    sections: [
      {
        label: "修复",
        items: [
          "`?format=b64` 与 `?format=v2rayn` 输出里不再丢 SOCKS5 节点：此前分享链接导出没有 SOCKS 分支，这类节点被当成「无法表达」静默跳过（YAML 订阅不受影响，mihomo 本身支持 SOCKS）。链接形态与 v2rayN 一致：scheme 后用「用户名:密码@地址:端口」的 Base64，再接 `#名称`。",
          "`socks4` 与 `socks5+TLS` 节点仍然不会出现在分享链接订阅里：v2rayN 的 SOCKS 类型没有这两种语义，写出去会「导入成功但连不上」。",
          "`http` / `https` 代理节点同样回到了分享链接订阅里：输出标准 URL 形态（`http(s)://用户名:密码@地址:端口`），`sni`、跳过证书校验与 `headers` 通过查询串带走。注意 v2rayN 自己不解析 `http://` 分享链接（它的 HTTP 类型只吃内部格式），这类节点在 v2rayN 里仍需用 YAML 订阅。",
        ],
      },
      {
        label: "变更",
        items: [
          "管理端「分享」弹窗新增说明：客户端里的节点顺序由客户端决定（v2rayN 先导入标准分享链接、再导入内部格式节点，更新订阅也不会重排已有条目），可能与「节点排序」画布不一致；YAML 订阅仍严格按画布顺序输出。",
        ],
      },
    ],
  },
  {
    version: "1.9.5",
    date: "2026-12-01",
    title: "订阅支持 v2rayN 内部格式，端口跳跃间隔与上下行带宽不再丢",
    sections: [
      {
        label: "新增",
        items: [
          "订阅新增 `?format=v2rayn` 输出：Hysteria2 节点写成 v2rayN 内部分享链接（`v2rayn://`），端口跳跃、端口跳跃间隔、上下行带宽、证书指纹、obfs 密码一起带过去；其它协议仍用标准分享链接，两种形态可混排（v2rayN 与较新版本 v2rayNG 都支持）。",
          "管理端「分享」弹窗新增「v2rayN 内部格式订阅链接」复制入口，并排在最上面；v2rayN 的导入步骤说明（「订阅分组 → 更新全部订阅」）也放在这一行。",
        ],
      },
      {
        label: "变更",
        items: [
          "「Base64 订阅链接」不再标注「V2rayN 使用」，改为说明它面向只认标准分享链接的客户端（v2rayNG / Shadowrocket 等）；`?format=b64` 输出本身没变。",
          "端口跳跃间隔与上下行带宽在 `hysteria2://` 标准链接里无处可写，需要它们的 v2rayN 用户请用 `?format=v2rayn`。",
        ],
      },
    ],
  },
  {
    version: "1.9.3",
    date: "2026-12-01",
    title: "中转 Hysteria2 节点不再丢内联证书",
    sections: [
      {
        label: "修复",
        items: [
          "v2rayN 内部分享链接（`v2rayn://`）里的 `Cert` 字段（完整 PEM 证书）此前被丢弃，中转后客户端只剩裸 TLS，必须勾「允许不安全」才连得上；现在会折算成叶子证书的 SHA-256 指纹写入 `pinSHA256`，与 v2rayN 自己导出链接的行为一致。",
          "显式给了 `CertSha` 时仍然以它为准；`Cert` 内容无法解析时不写指纹，不会写出一个错的 pin 让客户端连不上。",
          "v2rayN 把 `HopInterval` 存成带单位的字符串（如 `30s`）时，端口跳跃间隔不再被丢弃（mihomo 的 `hop-interval` 只认秒数）。",
        ],
      },
    ],
  },
  {
    version: "1.9.2",
    date: "2026-12-01",
    title: "Base64 订阅补齐 Hysteria2 的端口跳跃与证书指纹",
    sections: [
      {
        label: "修复",
        items: [
          "`?format=b64` 输出的 Hysteria2 分享链接改用客户端真正会读的参数名：端口跳跃写 `mport`（v2rayN / v2rayNG 读的是它，之前写的 `ports` 导入后端口跳跃是空的）。",
          "Hysteria2 分享链接补上证书指纹 `pinSHA256`；链接里同时带 `fp`（uTLS 客户端指纹）与证书指纹时，不再让 `fp` 顶掉证书指纹。",
        ],
      },
      {
        label: "变更",
        items: [
          "上下行带宽与 `hop-interval` 仍会写进 Hysteria2 分享链接，但 v2rayN 一类客户端只认自己的内部分享格式，导入后这两项不会显示；需要带宽控制请用 Clash / mihomo 的 YAML 输出。",
        ],
      },
    ],
  },
  {
    version: "1.9.1",
    date: "2026-12-01",
    title: "订阅解析支持 v2rayN 内部分享链接（v2rayn://）",
    sections: [
      {
        label: "修复",
        items: [
          "v2rayN 导出的 Hysteria2 节点（`v2rayn://hysteria2/…`）不再被当成「不支持的协议」丢弃：现在能解析出服务器、端口、密码、SNI、跳过证书校验、ALPN、证书指纹、salamander 混淆、端口跳跃与上下行带宽。",
        ],
      },
      {
        label: "变更",
        items: [
          "其他类型的 v2rayN 内部链接（如 `v2rayn://vless/…`）仍不解析，但错误提示会点明具体协议，不再只报一个 `v2rayn`；这类链接的原始载荷在错误信息里会被遮蔽。",
        ],
      },
    ],
  },
  {
    version: "1.9.0",
    date: "2026-12-01",
    title: "规则页按内核兼容性重写：通用规则 / Clash 专用双模式",
    sections: [
      {
        label: "新增",
        items: [
          "生成配置 → 规则 新增「规则模式」卡片，用「通用规则 / Clash 专用」分段控件切换整页输出，两个模式互斥。",
          "页面按内核兼容性重新分区：通用规则区放域名覆写、Steam 路由与自定义规则，Clash 专用区放防 DNS 泄露、进程规则与规则集。",
          "规则预览会说明当前模式下有多少条 Clash 专用规则未生成，以及切回专用模式即可恢复。",
          "订阅新增 `?format=b64` 输出：把节点写成 `ss://` / `vmess://` / `vless://` / `trojan://` / `hysteria2://` / `tuic://` 分享链接，一行一个再整体 Base64，供 v2rayN、v2rayNG、Shadowrocket 等只认分享链接的客户端导入；没有分享链接形态的节点（wireguard / snell / mieru 等）会被跳过。",
          "分享弹窗新增「Base64 订阅链接（V2rayN使用）」入口，一键复制 Base64 订阅链接，短链同样支持。",
        ],
      },
      {
        label: "修复",
        items: [
          "修复「一键导入」里 v2rayNG 导入成功但节点列表为空的问题：深链现在指向 `?format=b64` 输出，客户端拿到的是一行一个的分享链接，而不是它不认识的 Clash YAML。",
        ],
      },
      {
        label: "变更",
        items: [
          "默认改为通用规则：订阅里只输出 DOMAIN / IP-CIDR / MATCH，不再包含 `PROCESS-*`、`GEOSITE`、`GEOIP`、`RULE-SET`、`rule-providers`、`dns` 段，也不输出 `find-process-mode` 与 `geodata-*` / `geox-url` 这些 mihomo 扩展字段，sing-box、Clash Premium、Stash、v2rayNG 等内核都能直接导入。",
          "切到 Clash 专用后恢复原来的完整输出：进程规则、GEO 规则集、广告 RULE-SET 与内置 fake-ip + DoH 防泄露 DNS。",
          "两个模式下这些配置都原样保留，切换只是决定生不生成，不会删除已填写的条目。",
          "「高级 JSON」里把 `dnsYaml` 写成非空时，仍由你接管整段基础配置，规则模式里的 DNS 部分不生效。",
        ],
      },
      {
        label: "升级注意",
        items: [
          "此前依赖内置 fake-ip 与 DoH 分流防污染的用户，升级后订阅里会缺少 `dns` 段，需要把「生成配置 → 规则」的模式切到「Clash 专用」，或写入自定义 `dnsYaml`。",
          "配置里的 `dnsMode` 字段已被 `ruleMode` 取代；旧值仍会被读取，但下次在页面上切换模式时会改写成 `ruleMode`。",
        ],
      },
    ],
  },
  {
    version: "1.8.1",
    date: "2026-11-30",
    title: "修复一键部署在已绑定 KV 时构建失败",
    sections: [
      {
        label: "修复",
        items: [
          "修复用 Cloudflare 一键部署按钮创建的实例再次构建时失败的问题：报错「配置文件里没有找到 KV id 占位符」。",
          "这类实例的 KV id 已被写进 `wrangler.jsonc`，部署脚本现在会直接沿用该 id，既不再报错，也不会另建一个空 namespace 把订阅数据切走。",
        ],
      },
    ],
  },
  {
    version: "1.8.0",
    date: "2026-11-29",
    title: "页头新增更新日志入口",
    sections: [
      {
        label: "新增",
        items: [
          "页头「刷新」右侧新增更新日志入口，点开是弹窗，即时查看各版本的用户可见改动。",
          "弹窗里标出当前运行的版本，每个版本都留有直达 GitHub 发布页的链接。",
          "弹窗只在需要时打开，不占导航位，也不会打断正在编辑的表单。",
        ],
      },
    ],
  },
  {
    version: "1.7.0",
    date: "2026-11-28",
    title: "命名模板按 IP 判地区，管理端加拓扑流动背景",
    sections: [
      {
        label: "新增",
        items: [
          "节点命名模板新增 `{region}` 变量，按 IP 归属输出中文地区名（香港 / 日本 / 美国…），可与 `{flag}` 搭配使用。",
          "管理端新增拓扑流动背景，深色与浅色主题各一套，页头一键开关，选择记在本机浏览器里。",
        ],
      },
      {
        label: "变更",
        items: [
          "`{flag}` 改为先查随 Worker 打包的离线 IPv4 地区库，查不到（域名节点、IPv6、保留地址）再回退到节点名里的国旗或两位地区码，全程不联网。",
          "内置分流组更名：`自动选择` → `节点选择`，`手动选择` → `默认分流`，生成配置里的组名与规则引用同步更新。",
          "浅色主题压深页面底色、加强卡片阴影，卡片与页面、描边的层次更分明。",
        ],
      },
      {
        label: "升级注意",
        items: [
          "组名变了：客户端里按组名记住的手动选择，更新订阅后要重新指定为 `节点选择`、`默认分流`；自定义规则与链式代理里写死旧组名的也要同步改。",
          "命名模板含 `{flag}` 的订阅，升级后首次拉取会拿到重新命名的节点，客户端里已保存的节点级选择可能需要重新点一次。",
        ],
      },
    ],
  },
  {
    version: "1.6.0",
    date: "2026-11-27",
    title: "删源后订阅自动生效，不再需要逐条重存",
    sections: [
      {
        label: "新增",
        items: [
          "订阅新增「源绑定方式」：「聚合全部启用源」与「只聚合指定源」两种模式。",
          "绑定的源被删光时，配置里会输出一个「当前订阅暂无绑定源」提示节点，在客户端节点列表里直接看到原因。",
        ],
      },
      {
        label: "修复",
        items: [
          "删除源后不再需要逐条重存订阅：保存源时自动清掉订阅里指向已删除源的绑定，订阅链接刷新后即按现存的源生成。",
          "订阅因为源被删而没有任何可用节点时，链接不再返回 503，而是返回可见的提示节点。",
          "编辑订阅时不再可能因为一个界面上看不见的源 id 而被后端拒绝。",
        ],
      },
      {
        label: "变更",
        items: [
          "「一个源都不勾」不再等同于「聚合全部启用源」，避免订阅范围被悄悄放大到用户没选过的源。",
        ],
      },
    ],
  },
  {
    version: "1.4.0",
    date: "2026-11-19",
    title: "版本更新提示与 Logo 直达仓库",
    sections: [
      {
        label: "新增",
        items: [
          "页头版本徽章比对仓库主干上的版本号，有新版本时点红点；点开可「前往 GitHub」或「忽略此版本」。",
          "点页头 Logo 在新标签打开 GitHub 仓库（真正的链接，中键 / 右键 / 读屏都能识别）。",
        ],
      },
      {
        label: "变更",
        items: [
          "新版本检测在 Worker 侧完成并按 6 小时缓存，不依赖浏览器直连 GitHub；上游不可达时一律静默不提示。",
        ],
      },
    ],
  },
  {
    version: "0.25.0",
    date: "2026-11-19",
    title: "仪表板卡片聚光灯",
    sections: [
      {
        label: "新增",
        items: [
          "仪表板三张卡片与提醒卡接入鼠标跟随聚光灯，与概览卡、指标卡同一套质感。",
          "提醒卡用琥珀色光斑，与整卡的告警语义一致。",
        ],
      },
    ],
  },
  {
    version: "0.24.0",
    date: "2026-11-19",
    title: "节点命名模板",
    sections: [
      {
        label: "新增",
        items: [
          "源管理新增节点命名模板：`{protocol}` `{name}` `{server}` `{ip}` `{port}` `{sourceName}` `{flag}` 七个变量批量改名，带内联预览与未知变量提示。",
        ],
      },
      {
        label: "修复",
        items: ["带 `target` 的分享链接在浏览器中不再白屏，改为可点击的导入页。"],
      },
    ],
  },
];

/** 某个版本的 GitHub 发布页；列表以外的更早版本在发布页里翻 */
export function changelogReleaseUrl(version: string): string {
  return `${REPOSITORY_URL}/releases/tag/v${version}`;
}
