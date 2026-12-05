import { parseFault } from './xml';

/**
 * UPnP SOAP 客户端。
 *
 * UPnP 的控制面就是「HTTP POST + SOAP 信封 + SOAPACTION 头」，没有别的东西。但设备之间
 * 的实现差异极大，所以这里做三件事：
 *
 * 1. **超时**：局域网设备偶尔卡死（尤其电视休眠时），不设超时会把调用挂住；
 * 2. **Fault 解析**：错误藏在 HTTP 500 的信封里，必须挖出 errorCode；
 * 3. **不信 Content-Type**：`text/xml` / `application/xml` / 带 charset 的都有，一律按文本读。
 */

export interface SoapResult {
  ok: boolean;
  /** 原始响应体，交给调用方用 pickTag 取值。 */
  xml: string;
  status: number;
  /** UPnP Fault 的 errorCode；非 Fault 时为 undefined。 */
  faultCode?: number;
  faultDescription?: string;
  /** 网络层失败（连不上 / 超时）的原因。 */
  error?: string;
}

const DEFAULT_TIMEOUT_MS = 8000;

function buildEnvelope(service: string, action: string, argsXml: string): string {
  return (
    '<?xml version="1.0" encoding="utf-8"?>' +
    '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" ' +
    's:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">' +
    `<s:Body><u:${action} xmlns:u="${service}">${argsXml}</u:${action}></s:Body>` +
    '</s:Envelope>'
  );
}

/**
 * 发一个 SOAP 动作。
 *
 * `service` 必须是完整 serviceType（`urn:schemas-upnp-org:service:AVTransport:1`）：
 * SOAPACTION 头的格式是 `"<serviceType>#<action>"`，少一个字设备就回 500。
 */
export async function soap(
  controlUrl: string,
  service: string,
  action: string,
  argsXml = '',
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<SoapResult> {
  let response: Response;
  try {
    response = await fetch(controlUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'text/xml; charset="utf-8"',
        SOAPACTION: `"${service}#${action}"`,
      },
      body: buildEnvelope(service, action, argsXml),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    return {
      ok: false,
      xml: '',
      status: 0,
      error: error instanceof Error ? error.message : String(error),
    };
  }

  let xml = '';
  try {
    xml = await response.text();
  } catch {
    // 读响应体失败：当作空体，交给下面的 Fault 判断。
  }

  if (response.status >= 400) {
    const fault = parseFault(xml);
    return {
      ok: false,
      xml,
      status: response.status,
      faultCode: fault?.code,
      faultDescription: fault?.description,
      error: fault ? undefined : `HTTP ${response.status}`,
    };
  }

  return { ok: true, xml, status: response.status };
}

/** 拼 `<InstanceID>` 参数；绝大多数设备只用 0。 */
export function instanceArg(instanceId = 0): string {
  return `<InstanceID>${instanceId}</InstanceID>`;
}
