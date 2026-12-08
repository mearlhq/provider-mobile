import { PageActionDispatchUncertainError, PageActionPreconditionError } from '@mearl/browser-core';
import type { ProtocolObject } from './web-inspector.js';

export const safariDownloadLimit = 4 * 1024 * 1024;

export interface SafariAttachment {
  url: string;
  disposition: string;
  expectedBytes?: number;
}

export class SafariDownloadUnobserved extends PageActionDispatchUncertainError {
  action?: unknown;
}

export class SafariDownloadHandoff extends PageActionDispatchUncertainError {
  action?: unknown;
  constructor(message: string, readonly attachment: SafariAttachment) { super(message); }
}

export function safariAttachmentName(disposition: string) {
  const encoded = /(?:^|;)\s*filename\*=UTF-8''([^;]+)/i.exec(disposition)?.[1];
  if (encoded) {
    try { return decodeURIComponent(encoded.trim()); } catch { /* Use the regular filename. */ }
  }
  return /(?:^|;)\s*filename=(?:"([^"]+)"|([^;]+))/i.exec(disposition)?.slice(1).find(Boolean)?.trim();
}
export interface SafariDownloadBody { url: string; disposition: string; bytes: Buffer }
export type SafariCaptureDownload = (
  targetId: string, url: string | undefined, deadline: number, trigger: () => Promise<unknown>,
) => Promise<{ file: SafariDownloadBody; action: unknown }>;

function header(headers: unknown, name: string) {
  if (!headers || typeof headers !== 'object') return '';
  const entry = Object.entries(headers).find(([key]) => key.toLowerCase() === name);
  return typeof entry?.[1] === 'string' ? entry[1] : '';
}

/** Only receives events from the selected, already attached Web Inspector session. */
export class SafariDownloadCapture {
  private match?: SafariAttachment & { requestId: string };
  private readonly startedRequests = new Set<string>();
  private accepting = false;
  private reading = false;
  private settled = false;
  private timer: ReturnType<typeof setTimeout>;
  private resolve!: (file: SafariDownloadBody) => void;
  private reject!: (error: Error) => void;
  readonly result = new Promise<SafariDownloadBody>((resolve, reject) => {
    this.resolve = resolve;
    this.reject = reject;
  });

  constructor(private readonly expectedUrl: string | undefined, deadline: number,
    private readonly body: (requestId: string) => Promise<ProtocolObject>) {
    this.timer = setTimeout(() => this.handoff('Safari did not expose a completed download for this page. Check Downloads on the device.'),
      Math.max(1, deadline - Date.now()));
    void this.result.catch(() => {});
  }

  start() { if (!this.settled) this.accepting = true; }

  stop(message: string | Error) {
    if (this.settled) return;
    this.settled = true;
    clearTimeout(this.timer);
    this.reject(typeof message === 'string' ? new PageActionDispatchUncertainError(message) : message);
  }

  private handoff(message: string) {
    const match = this.match;
    this.stop(match ? new SafariDownloadHandoff(message, {
      url: match.url, disposition: match.disposition, expectedBytes: match.expectedBytes,
    }) : new SafariDownloadUnobserved(message));
  }

  observe(method: string, event: ProtocolObject) {
    if (!this.accepting || this.settled || typeof event.requestId !== 'string') return;
    const id = event.requestId;
    if (method === 'Network.requestWillBeSent') {
      if (this.startedRequests.size >= 4096) {
        this.stop('Safari reported too many requests to identify the download.');
        return;
      }
      this.startedRequests.add(id);
      return;
    }
    if (!this.startedRequests.has(id)) return;
    if (method === 'Network.responseReceived') {
      const response = event.response as ProtocolObject | undefined;
      const url = response?.url;
      const disposition = header(response?.headers, 'content-disposition');
      if (typeof url !== 'string' || !URL.canParse(url) || !['http:', 'https:'].includes(new URL(url).protocol) ||
          typeof response?.status !== 'number' || response.status < 200 || response.status >= 300 ||
          (this.expectedUrl !== undefined && url !== this.expectedUrl) ||
          !/^attachment(?:\s*;|\s*$)/i.test(disposition)) return;
      if (this.match && this.match.requestId !== id) {
        this.stop('Multiple Safari attachments matched this action. Supply the exact download URL.');
        return;
      }
      const length = header(response.headers, 'content-length');
      const expectedBytes = /^\d+$/.test(length) && Number.isSafeInteger(Number(length)) &&
        !header(response.headers, 'content-encoding') ? Number(length) : undefined;
      this.match = { requestId: id, url, disposition, expectedBytes };
      if (expectedBytes !== undefined && expectedBytes > safariDownloadLimit)
        this.handoff('The Safari attachment exceeds the 4 MiB Web Inspector limit.');
      return;
    }
    if (!this.match || this.match.requestId !== id) return;
    if (method === 'Network.loadingFailed') {
      this.handoff('The Safari attachment left Web Inspector before the file was available. Check Downloads on the device.');
      return;
    }
    if (method === 'Network.loadingFinished' && !this.reading) {
      if (Number(event.encodedDataLength) > safariDownloadLimit) {
        this.handoff('The Safari attachment exceeds the 4 MiB Web Inspector limit.');
        return;
      }
      this.reading = true;
      void this.read(this.match);
    }
  }

  private async read(match: NonNullable<SafariDownloadCapture['match']>) {
    try {
      const body = await this.body(match.requestId);
      const base64 = body.base64Encoded === true;
      if (typeof body.body !== 'string' || (base64 && body.body.length > Math.ceil(safariDownloadLimit / 3) * 4))
        throw new Error('Invalid response body');
      const bytes = Buffer.from(body.body, base64 ? 'base64' : 'utf8');
      if (bytes.length > safariDownloadLimit) { this.handoff('The Safari attachment exceeds the 4 MiB Web Inspector limit.'); return; }
      if (this.settled) return;
      this.settled = true;
      clearTimeout(this.timer);
      this.resolve({ url: match.url, disposition: match.disposition, bytes });
    } catch {
      this.handoff('Web Inspector could not read the completed Safari attachment. Check Downloads on the device.');
    }
  }
}

export function checkSafariDownloadTrigger(result: unknown) {
  if (result && typeof result === 'object' && 'action' in result &&
      result.action && typeof result.action === 'object' && 'success' in result.action && result.action.success === false) {
    if ('stage' in result.action && result.action.stage === 'dispatch-uncertain')
      throw new PageActionDispatchUncertainError('Safari did not confirm the download click. Check downloads before retrying.');
    throw new PageActionPreconditionError('Safari could not execute the download click.');
  }
}
