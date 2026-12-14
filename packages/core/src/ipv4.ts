/**
 * IPv4 形态判定（纯逻辑，不带任何数据表）。
 *
 * 判定只管"看起来是点分四段"，**不校验 0-255 范围**：`999.0.0.1` 也算命中。
 * 调用方要的是"这条手写域名/节点名该按 IP 处理吗"，宽松判定正好；真要数值就要
 * `geo/ip-country.ts` 的 `parseIpv4ToNumber`——那份逐段校验范围，但它所在模块带了
 * 1MB 地址表，只进 Worker 产物，不能被 `core` 其它模块引用。
 *
 * 逐段写开而不是 `(?:\d{1,3}\.){3}\d{1,3}`：没有嵌套量词，线性更快，也避免 CodeQL
 * 对这类输入的过度回溯告警。
 */
const IPV4_DOTTED_QUAD_PATTERN = /^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/;

export function looksLikeIpv4(value: string): boolean {
  return IPV4_DOTTED_QUAD_PATTERN.test(value);
}
