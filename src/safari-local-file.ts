/// <reference lib="dom" />

export interface SafariLocalSelection {
  name?: string;
  size?: number;
  changed?: boolean;
  cancelled?: boolean;
}

export function isSafariPickerUrl(url: string) {
  return /^about:blank#mearl-file-[0-9a-f-]{36}$/i.test(url);
}

interface PickerState {
  input: HTMLInputElement;
  status: HTMLParagraphElement;
  file?: File;
  cancelled?: boolean;
}

export function showSafariLocalFilePicker(url: string, key: string, filename: string) {
  // Never give a website access to a file chosen from the phone.
  if (location.href !== url || self.origin !== 'null' || self.opener !== null ||
      self.top !== self || !document.body || document.body.hasChildNodes()) return false;

  const meta = document.createElement('meta');
  meta.httpEquiv = 'Content-Security-Policy';
  meta.content = "default-src 'none'; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'";
  document.head.append(meta);

  document.title = 'Mearl — Choose download';
  document.body.style.cssText = 'color-scheme: light dark; font: 18px system-ui; padding: 24px';
  const label = document.createElement('label');
  label.textContent = `Choose the downloaded file: ${filename}`;
  const input = document.createElement('input');
  input.type = 'file';
  input.style.cssText = 'display:block; margin-top:16px';
  label.append(input);
  const status = document.createElement('p');
  status.setAttribute('aria-live', 'polite');
  document.body.append(label, status);
  const state: PickerState = { input, status };
  input.addEventListener('cancel', () => { state.cancelled = true; });
  input.addEventListener('change', () => { state.cancelled = false; });
  Object.defineProperty(self, Symbol.for(key), { value: state });
  return true;
}

export function inspectSafariLocalSelection(url: string, key: string, filename: string, expectedBytes: number | null, limit: number): SafariLocalSelection {
  const page = self as typeof self & Record<symbol, PickerState | undefined>;
  const state = page[Symbol.for(key)];
  if (!state || location.href !== url || self.origin !== 'null' || self.opener !== null || self.top !== self ||
      !state.input.isConnected) return { changed: true };
  const file = state.input.files?.[0];
  if (!file) return { cancelled: state.cancelled };
  if (file.name !== filename || (expectedBytes !== null && file.size !== expectedBytes) || file.size > limit) {
    state.status.textContent = `This file does not match the download. Choose ${filename}.`;
    state.input.value = '';
    return {};
  }
  state.file = file;
  state.input.disabled = true;
  state.status.textContent = 'Returning the selected file to Mearl…';
  return { name: file.name, size: file.size };
}

export async function readSafariLocalSlice(url: string, key: string, offset: number, length: number) {
  const page = self as typeof self & Record<symbol, PickerState | undefined>;
  const state = page[Symbol.for(key)];
  if (!state?.file || state.input.files?.[0] !== state.file || !state.input.isConnected ||
      location.href !== url || self.origin !== 'null' || self.opener !== null || self.top !== self) return undefined;
  const bytes = new Uint8Array(await state.file.slice(offset, offset + length).arrayBuffer());
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += 16_384)
    parts.push(String.fromCharCode(...bytes.subarray(i, i + 16_384)));
  return btoa(parts.join(''));
}
