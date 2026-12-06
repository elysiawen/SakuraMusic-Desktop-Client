/**
 * DLNA / UPnP 用到的 XML 处理。
 *
 * 注意这是两件不同的事，别混用：
 * 1. **转义 / 反转义** —— 拼 SOAP 请求、解析 SOAP 响应时用，只处理实体，不碰结构；
 * 2. **取值** —— 从响应里抠标签内容。UPnP 响应结构极浅（Envelope > Body > Action > 平铺参数），
 *    用正则比引入 DOM 解析器划算，也不会因为命名空间前缀不同而崩——设备之间的前缀
 *    （`u:` / `m:` / 无前缀）根本不统一。
 */

/** XML 文本转义。单引号必须处理：属性值可能用单引号包裹。 */
export function escapeXml(value: string): string {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/** 反转义。`&amp;` 必须最后处理，否则 `&amp;lt;` 会被二次还原成 `<`。 */
export function unescapeXml(value: string): string {
  /*
   * 数字实体要做范围检查。
   *
   * `String.fromCodePoint(1114112)` 抛 `RangeError: Invalid code point`，
   * 而异常会从 `pickTag` 冒出到调用方：
   *
   *   - `describeRenderer` 里让 `ingest` 返回 null → 设备从列表消失；
   *   - `getTransportInfo` / `getMediaInfo` 里让 `readNowPlaying`
   *     整体失败 → 轮询累加到阈值 → 设备被移出投放。
   *
   * 一个畸形实体不该让整台设备消失。超范围时按空串处理。
   */
  const codePoint = (raw: string, radix: number): string => {
    const cp = Number.parseInt(raw, radix);
    if (!Number.isFinite(cp) || cp < 0 || cp > 0x10ffff) return '';
    return String.fromCodePoint(cp);
  };

  return String(value)
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, code: string) => codePoint(code, 10))
    .replace(/&#x([0-9a-f]+);/gi, (_, code: string) => codePoint(code, 16))
    .replace(/&amp;/g, '&');
}

/**
 * 取第一个同名标签的内容（忽略命名空间前缀）。
 *
 * 传本地名即可：`pickTag(xml, 'CurrentVolume')` 同时命中 `<u:CurrentVolume>` 与 `<CurrentVolume>`。
 */
export function pickTag(xml: string, tag: string): string | null {
  const pattern = new RegExp(
    `<([\\w.-]+:)?${tag}(\\s[^>]*)?>([\\s\\S]*?)</([\\w.-]+:)?${tag}>`,
    'i',
  );
  const match = pattern.exec(xml);
  return match?.[3] === undefined ? null : unescapeXml(match[3]);
}

/** 同 pickTag，但去空白；空串与「没有这个标签」都归成 null。 */
export function pickTagTrimmed(xml: string, tag: string): string | null {
  const value = pickTag(xml, tag);
  if (value === null) return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

/**
 * 判断 SOAP 响应是不是 UPnP Fault，并取出错误码。
 *
 * 设备报错时返回 **HTTP 500 + 一个 `s:Fault` 信封**，真正的原因在 `errorCode` 里
 * （714 = 非法 InstanceID、701 = 过渡中不可用、402 = 参数错误……）。
 * 只看 HTTP 状态码会把这些全混成「服务端错误」，排查时毫无信息。
 */
export function parseFault(xml: string): { code: number; description: string } | null {
  if (!/<([\w.-]+:)?Fault(\s[^>]*)?>/i.test(xml)) return null;
  const codeText = pickTagTrimmed(xml, 'errorCode');
  const description = pickTagTrimmed(xml, 'errorDescription') ?? '';
  const code = codeText === null ? 0 : Number(codeText);
  return { code: Number.isFinite(code) ? code : 0, description };
}

/**
 * 取某个标签的全部出现（用于 device description 里的多个 `<service>`）。
 * 返回原始内部 XML，交给调用方再逐个取字段。
 */
export function pickTagAll(xml: string, tag: string): string[] {
  const pattern = new RegExp(
    `<([\\w.-]+:)?${tag}(\\s[^>]*)?>([\\s\\S]*?)</([\\w.-]+:)?${tag}>`,
    'gi',
  );
  const out: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(xml)) !== null) {
    if (match[3] !== undefined) out.push(match[3]);
  }
  return out;
}
