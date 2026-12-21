import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';

type Locale = 'zh' | 'en';

interface Messages {
  selectDevice: string;
  copyScreenshot: string;
  refresh: string;
  retry: string;
  back: string;
  home: string;
  navHint: string;
  screenTooltip: string;
  statusConnected: string;
  statusConnecting: string;
  statusDisconnected: string;
  statusError: string;
  statusEmpty: string;
  modeInteractive: string;
  modeNative: string;
  modeWeb: string;
  modePreview: string;
  emptyConnecting: string;
  emptyNoDevice: string;
  emptyNoDeviceSub: string;
  emptyDisconnected: string;
  emptyDisconnectedSub: string;
  emptyError: string;
  emptyErrorSub: string;
  emptySwitching: string;
  emptyHostFailed: string;
  errDisconnected: string;
  errUnavailable: string;
  errActionFailed: string;
  errMcpDisconnected: string;
  errReadFailed: string;
  toastShotCopied: string;
  toastShotDownloaded: string;
  toastShotFailed: string;
}

const MESSAGES: Record<Locale, Messages> = {
  zh: {
    selectDevice: '选择设备',
    copyScreenshot: '复制当前截图',
    refresh: '刷新画面',
    retry: '重试',
    back: '返回',
    home: '主屏幕',
    navHint: '点击 · 拖动 · 滚轮',
    screenTooltip: '点击操作手机；按住拖动或双指滚轮滑动',
    statusConnected: '已连接',
    statusConnecting: '连接中',
    statusDisconnected: '已断开',
    statusError: '异常',
    statusEmpty: '无设备',
    modeInteractive: '可交互',
    modeNative: '原生',
    modeWeb: '网页预览',
    modePreview: '预览',
    emptyConnecting: '正在获取手机画面…',
    emptyNoDevice: '暂未接入手机设备',
    emptyNoDeviceSub: '请在 Mearl 浏览器管理中接入 Android 或 iOS 设备后点击刷新。',
    emptyDisconnected: '设备已断开连接',
    emptyDisconnectedSub: '重新接入设备后点击刷新。',
    emptyError: '暂时无法获取画面',
    emptyErrorSub: '请确认设备已解锁并保持连接。',
    emptySwitching: '正在切换设备…',
    emptyHostFailed: '无法连接宿主面板',
    errDisconnected: '手机连接已断开',
    errUnavailable: '暂时无法获取画面',
    errActionFailed: '操作失败',
    errMcpDisconnected: '未连接到 MCP 服务',
    errReadFailed: '无法读取手机画面',
    toastShotCopied: '截图已复制到剪贴板',
    toastShotDownloaded: '已下载当前截图',
    toastShotFailed: '截图复制失败',
  },
  en: {
    selectDevice: 'Select device',
    copyScreenshot: 'Copy screenshot',
    refresh: 'Refresh screen',
    retry: 'Retry',
    back: 'Back',
    home: 'Home',
    navHint: 'Click · Drag · Scroll',
    screenTooltip: 'Click to tap; press and drag or scroll to swipe',
    statusConnected: 'Connected',
    statusConnecting: 'Connecting',
    statusDisconnected: 'Disconnected',
    statusError: 'Error',
    statusEmpty: 'No device',
    modeInteractive: 'Interactive',
    modeNative: 'Native',
    modeWeb: 'Web preview',
    modePreview: 'Preview',
    emptyConnecting: 'Connecting to mobile screen…',
    emptyNoDevice: 'No mobile device attached',
    emptyNoDeviceSub: 'Attach an Android or iOS device in Mearl Browser Manager, then click Refresh.',
    emptyDisconnected: 'Device disconnected',
    emptyDisconnectedSub: 'Reconnect the device and click Refresh.',
    emptyError: 'Screen unavailable',
    emptyErrorSub: 'Keep the device unlocked and connected.',
    emptySwitching: 'Switching device…',
    emptyHostFailed: 'Failed to connect to host panel',
    errDisconnected: 'Mobile device disconnected',
    errUnavailable: 'Unable to capture screen',
    errActionFailed: 'Action failed',
    errMcpDisconnected: 'Not connected to MCP server',
    errReadFailed: 'Failed to read mobile screen',
    toastShotCopied: 'Screenshot copied to clipboard',
    toastShotDownloaded: 'Screenshot downloaded',
    toastShotFailed: 'Failed to copy screenshot',
  },
};

function resolveLocale(raw?: string): Locale {
  const value = (raw || navigator.language || 'en').toLowerCase();
  return value.startsWith('zh') ? 'zh' : 'en';
}

let locale: Locale = resolveLocale();
const t = <K extends keyof Messages>(key: K): string => MESSAGES[locale][key];

interface ScreenCapabilities {
  tap: boolean;
  drag: boolean;
  home: boolean;
  back: boolean;
}

interface FrameData {
  seq: number;
  mimeType: 'image/png' | 'image/jpeg';
  width: number;
  height: number;
  data: string;
}

interface DeviceSummary {
  browserId: string;
  name: string;
  platform?: string;
  connection?: string;
}

interface ScreenStatePayload {
  browserId?: string | null;
  title?: string;
  platform?: 'android' | 'ios' | 'harmony';
  connection?: string;
  targetKind?: 'native' | 'web';
  interactive?: boolean;
  capabilities?: ScreenCapabilities;
  status?: 'connecting' | 'live' | 'disconnected' | 'error' | 'empty';
  busy?: boolean;
  fps?: number;
  streamActive?: boolean;
  error?: string | null;
  frameAvailable?: boolean;
  frame?: FrameData | null;
  devices?: DeviceSummary[];
}

interface ActionPayload {
  action: 'refresh' | 'copy_screenshot' | 'home' | 'back' | 'tap' | 'drag';
  x?: number;
  y?: number;
  fromX?: number;
  fromY?: number;
  toX?: number;
  toY?: number;
  durationMs?: number;
}

const appRoot = document.getElementById('app')!;
const stage = document.getElementById('stage')!;
const deviceEl = document.getElementById('device')!;
const screenEl = document.getElementById('screen')!;
const imageEl = document.getElementById('image') as HTMLImageElement;
const emptyEl = document.getElementById('empty')!;
const emptyTextEl = document.getElementById('empty-text')!;
const emptySubEl = document.getElementById('empty-sub')!;
const liveTextEl = document.getElementById('live-text')!;
const deviceTitleEl = document.getElementById('device-title')!;
const deviceSelectEl = document.getElementById('device-select') as HTMLSelectElement;
const modeBadgeEl = document.getElementById('mode-badge')!;
const errorBannerEl = document.getElementById('error-banner')!;
const errorTextEl = document.getElementById('error-text')!;
const btnRetry = document.getElementById('btn-retry') as HTMLButtonElement;
const dragOverlayEl = document.getElementById('drag-overlay') as unknown as SVGSVGElement;
const dragPathEl = document.getElementById('drag-path') as unknown as SVGPathElement;
const dragStartEl = document.getElementById('drag-start') as unknown as SVGCircleElement;
const dragEndEl = document.getElementById('drag-end') as unknown as SVGCircleElement;
const rippleEl = document.getElementById('ripple')!;
const toastEl = document.getElementById('toast')!;
const headerDividerEl = document.getElementById('header-divider')!;

const btnRefresh = document.getElementById('btn-refresh') as HTMLButtonElement;
const iconRefresh = document.getElementById('icon-refresh')!;
const btnBack = document.getElementById('btn-back') as HTMLButtonElement;
const btnHome = document.getElementById('btn-home') as HTMLButtonElement;
const btnShot = document.getElementById('btn-shot') as HTMLButtonElement;
const iconCamera = document.getElementById('icon-camera')!;
const iconCheck = document.getElementById('icon-check')!;

const params = new URLSearchParams(window.location.search);
const standaloneToken = params.get('token');
const standaloneBrowserId = params.get('browser');
const isStandalone = Boolean(standaloneToken && standaloneBrowserId && window.parent === window);

let selectedBrowserId: string | undefined = standaloneBrowserId ?? undefined;
let frameSeq = 0;
let frameSize: { width: number; height: number } | undefined;
let currentFrame: FrameData | undefined;
let mjpegAttached = false;
let currentCaps: ScreenCapabilities = { tap: false, drag: false, home: false, back: false };
let lastPayload: ScreenStatePayload | undefined;
let interactive = false;
let liveState: 'connecting' | 'live' | 'offline' | 'error' = 'connecting';
let acting = false;
let disposed = false;
let suspended = false;
let polling = false;
let pollTimer: ReturnType<typeof setTimeout> | undefined;
let toastTimer: ReturnType<typeof setTimeout> | undefined;
let shotFeedbackTimer: ReturnType<typeof setTimeout> | undefined;
let dragFadeTimer: ReturnType<typeof setTimeout> | undefined;
let failures = 0;
let idlePolls = 0;

let mcpApp: App | undefined;
let mcpConnected = false;
let requestedFullscreen = false;

function applyLocale(raw?: string): void {
  locale = resolveLocale(raw);
  document.documentElement.lang = locale === 'zh' ? 'zh-CN' : 'en';
  deviceSelectEl.setAttribute('aria-label', t('selectDevice'));
  btnShot.title = t('copyScreenshot');
  btnShot.setAttribute('aria-label', t('copyScreenshot'));
  btnRefresh.title = t('refresh');
  btnRefresh.setAttribute('aria-label', t('refresh'));
  btnRetry.textContent = t('retry');
  btnBack.title = t('back');
  btnBack.setAttribute('aria-label', t('back'));
  btnHome.title = t('home');
  btnHome.setAttribute('aria-label', t('home'));
  if (lastPayload) {
    applyPayload(lastPayload);
  } else {
    emptyTextEl.textContent = t('emptyConnecting');
    modeBadgeEl.textContent = t('modePreview');
    setLive(liveState);
  }
}

function isVisible(): boolean {
  return !disposed && !suspended && !document.hidden;
}

function showToast(text: string, isError = false): void {
  toastEl.textContent = text;
  toastEl.dataset.tone = isError ? 'error' : 'ok';
  toastEl.hidden = false;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastTimer = undefined;
    toastEl.hidden = true;
  }, 1800);
}

function setBannerError(message: string | null): void {
  if (message) {
    errorTextEl.textContent = message;
    errorBannerEl.hidden = false;
  } else {
    errorBannerEl.hidden = true;
  }
}

function setLive(next: 'connecting' | 'live' | 'offline' | 'error', label?: string): void {
  liveState = next;
  appRoot.dataset.live = next;
  liveTextEl.textContent = label ?? (
    next === 'live' ? t('statusConnected')
      : next === 'connecting' ? t('statusConnecting')
        : next === 'error' ? t('statusError')
          : t('statusDisconnected')
  );
  syncControls();
}

function hasImage(): boolean {
  return Boolean(currentFrame || (mjpegAttached && !imageEl.hidden && imageEl.naturalWidth > 0));
}

function syncControls(): void {
  const canAct = !acting && liveState === 'live';
  const canInteract = interactive && (currentCaps.tap || currentCaps.drag);
  btnRefresh.disabled = acting;
  iconRefresh.classList.toggle('spinning', acting);
  btnBack.hidden = !(interactive && currentCaps.back);
  btnBack.disabled = !canAct || !interactive;
  btnHome.hidden = !(interactive && currentCaps.home);
  btnHome.disabled = !canAct || !interactive;
  headerDividerEl.hidden = btnBack.hidden && btnHome.hidden;
  btnShot.disabled = !hasImage();
  appRoot.dataset.interactive = String(canInteract);
  screenEl.title = canInteract ? t('screenTooltip') : '';
}

function fitFrame(): void {
  const size = frameSize ?? { width: 390, height: 844 };
  const availW = Math.max(120, stage.clientWidth - 20);
  const availH = Math.max(160, stage.clientHeight - 20);
  const bezelPx = 5;
  const scale = Math.min((availW - bezelPx * 2) / size.width, (availH - bezelPx * 2) / size.height);
  const renderedW = Math.max(80, Math.round(size.width * scale));
  const renderedH = Math.max(80, Math.round(size.height * scale));
  const shortSide = Math.min(renderedW, renderedH);
  const radiusPx = Math.max(8, Math.min(24, Math.round(shortSide * 0.075)));
  deviceEl.style.width = `${renderedW + bezelPx * 2}px`;
  deviceEl.style.height = `${renderedH + bezelPx * 2}px`;
  deviceEl.style.setProperty('--bezel', `${bezelPx}px`);
  deviceEl.style.setProperty('--screen-radius', `${radiusPx}px`);
  deviceEl.dataset.orientation = size.width > size.height ? 'landscape' : 'portrait';
}

function renderDevices(devices?: DeviceSummary[]): void {
  if (!devices || isStandalone) {
    deviceSelectEl.hidden = true;
    deviceTitleEl.hidden = false;
    return;
  }
  if (devices.length > 1) {
    const signature = devices.map(d => `${d.browserId}:${d.name}`).join('|');
    if (deviceSelectEl.dataset.sig !== signature) {
      deviceSelectEl.dataset.sig = signature;
      deviceSelectEl.replaceChildren();
      for (const item of devices) {
        const option = document.createElement('option');
        option.value = item.browserId;
        option.textContent = item.name;
        deviceSelectEl.appendChild(option);
      }
    }
    if (selectedBrowserId && devices.some(d => d.browserId === selectedBrowserId)) {
      deviceSelectEl.value = selectedBrowserId;
    }
    deviceSelectEl.hidden = false;
    deviceTitleEl.hidden = true;
  } else {
    deviceSelectEl.hidden = true;
    deviceTitleEl.hidden = false;
    if (devices.length === 1) deviceTitleEl.textContent = devices[0].name;
  }
}

function detachMjpeg(): void {
  if (!mjpegAttached) return;
  mjpegAttached = false;
  imageEl.removeAttribute('src');
  imageEl.hidden = true;
}

function attachMjpeg(): void {
  if (!isStandalone || !selectedBrowserId || !standaloneToken || !isVisible()) return;
  if (mjpegAttached) return;
  const streamUrl = new URL('/stream', window.location.origin);
  streamUrl.searchParams.set('browser', selectedBrowserId);
  streamUrl.searchParams.set('token', standaloneToken);
  streamUrl.searchParams.set('_t', String(Date.now()));
  mjpegAttached = true;
  imageEl.src = streamUrl.toString();
}

function resetScreen(message: string, sub = ''): void {
  frameSeq = 0;
  currentFrame = undefined;
  detachMjpeg();
  imageEl.removeAttribute('src');
  imageEl.hidden = true;
  emptyEl.hidden = false;
  emptyTextEl.textContent = message;
  emptySubEl.textContent = sub;
  syncControls();
}

function applyPayload(data: ScreenStatePayload | undefined): void {
  if (!data) return;
  lastPayload = data;
  if (data.browserId && data.browserId !== selectedBrowserId && !isStandalone) {
    selectedBrowserId = data.browserId;
    frameSeq = 0;
  }
  if (data.devices) renderDevices(data.devices);
  if (data.title && deviceSelectEl.hidden) {
    deviceTitleEl.textContent = data.title;
  }
  if (typeof data.interactive === 'boolean') interactive = data.interactive;
  if (data.capabilities) currentCaps = data.capabilities;

  const platformTag = data.platform === 'ios'
    ? (data.connection === 'simulator' ? 'iOS Sim' : 'iOS')
    : data.platform === 'android'
      ? 'Android'
      : data.platform === 'harmony'
        ? 'HarmonyOS'
        : '';
  const modeTag = data.targetKind === 'native'
    ? (interactive ? t('modeInteractive') : t('modeNative'))
    : data.targetKind === 'web'
      ? t('modeWeb')
      : t('modePreview');
  modeBadgeEl.textContent = platformTag ? `${platformTag} · ${modeTag}` : modeTag;

  if (data.frame && data.frame.seq > frameSeq) {
    currentFrame = data.frame;
    frameSeq = data.frame.seq;
    const nextSize = { width: data.frame.width, height: data.frame.height };
    const sizeChanged = !frameSize || frameSize.width !== nextSize.width || frameSize.height !== nextSize.height;
    frameSize = nextSize;
    if (!isStandalone) {
      imageEl.src = `data:${data.frame.mimeType};base64,${data.frame.data}`;
      imageEl.hidden = false;
      emptyEl.hidden = true;
    }
    if (sizeChanged) fitFrame();
  }

  if (data.status === 'live') {
    setBannerError(null);
    if (isStandalone) attachMjpeg();
    setLive('live');
  } else if (data.status === 'empty') {
    setBannerError(null);
    resetScreen(t('emptyNoDevice'), t('emptyNoDeviceSub'));
    setLive('offline', t('statusEmpty'));
  } else if (data.status === 'disconnected') {
    setBannerError(data.error ?? t('errDisconnected'));
    if (!hasImage()) resetScreen(t('emptyDisconnected'), t('emptyDisconnectedSub'));
    setLive('offline', t('statusDisconnected'));
  } else if (data.status === 'error') {
    setBannerError(data.error ?? t('errUnavailable'));
    if (!hasImage()) resetScreen(t('emptyError'), data.error ?? t('emptyErrorSub'));
    setLive('error', t('statusError'));
  } else {
    setBannerError(null);
    if (isStandalone) attachMjpeg();
    if (!hasImage()) {
      emptyEl.hidden = false;
      emptyTextEl.textContent = t('emptyConnecting');
      emptySubEl.textContent = '';
    }
    setLive('connecting');
  }
  syncControls();
}

imageEl.addEventListener('load', () => {
  if (imageEl.naturalWidth > 0 && imageEl.naturalHeight > 0) {
    const nextSize = { width: imageEl.naturalWidth, height: imageEl.naturalHeight };
    const changed = !frameSize || frameSize.width !== nextSize.width || frameSize.height !== nextSize.height;
    frameSize = nextSize;
    imageEl.hidden = false;
    emptyEl.hidden = true;
    if (changed) fitFrame();
    syncControls();
  }
});

imageEl.addEventListener('error', () => {
  if (isStandalone && mjpegAttached) {
    mjpegAttached = false;
  }
});

async function fetchFrameOnce(): Promise<ScreenStatePayload | undefined> {
  if (isStandalone) {
    const url = new URL('/frame', window.location.origin);
    url.searchParams.set('browser', selectedBrowserId!);
    url.searchParams.set('token', standaloneToken!);
    url.searchParams.set('afterSeq', String(frameSeq));
    url.searchParams.set('waitMs', mjpegAttached ? '2000' : '1500');
    if (mjpegAttached) url.searchParams.set('metaOnly', '1');
    const response = await fetch(url.toString(), { cache: 'no-store' });
    if (!response.ok) {
      const body = await response.json().catch(() => ({})) as { error?: string };
      throw new Error(body.error ?? `HTTP ${response.status}`);
    }
    return await response.json() as ScreenStatePayload;
  }
  if (!mcpApp || !mcpConnected) return undefined;
  const waitMs = idlePolls >= 2 ? 2000 : 1200;
  const result = await mcpApp.callServerTool({
    name: 'mobile_screen_frame',
    arguments: {
      ...(selectedBrowserId ? { browserId: selectedBrowserId } : {}),
      afterSeq: frameSeq,
      waitMs,
    },
  });
  if (result.isError) {
    const text = result.content?.find(item => item.type === 'text');
    throw new Error(text && 'text' in text ? text.text : t('errReadFailed'));
  }
  return result.structuredContent as ScreenStatePayload | undefined;
}

async function dispatchAction(payload: ActionPayload): Promise<ScreenStatePayload | undefined> {
  if (isStandalone) {
    const url = new URL('/action', window.location.origin);
    url.searchParams.set('browser', selectedBrowserId!);
    url.searchParams.set('token', standaloneToken!);
    const response = await fetch(url.toString(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const body = await response.json().catch(() => ({})) as ScreenStatePayload & { ok?: boolean; error?: string };
    if (!response.ok || body.ok === false) {
      throw new Error(body.error ?? `${t('errActionFailed')} (${response.status})`);
    }
    return body;
  }
  if (!mcpApp || !mcpConnected) throw new Error(t('errMcpDisconnected'));
  const result = await mcpApp.callServerTool({
    name: 'mobile_screen_action',
    arguments: {
      ...(selectedBrowserId ? { browserId: selectedBrowserId } : {}),
      ...payload,
    },
  });
  const structured = result.structuredContent as (ScreenStatePayload & { ok?: boolean; error?: string }) | undefined;
  if (result.isError || structured?.ok === false) {
    const text = result.content?.find(item => item.type === 'text');
    throw new Error(structured?.error ?? (text && 'text' in text ? text.text : t('errActionFailed')));
  }
  return structured;
}

function schedulePoll(ms: number): void {
  if (pollTimer) clearTimeout(pollTimer);
  pollTimer = undefined;
  if (!isVisible()) return;
  pollTimer = setTimeout(() => {
    pollTimer = undefined;
    void pollLoop();
  }, ms);
}

async function pollLoop(): Promise<void> {
  if (polling || !isVisible()) return;
  polling = true;
  let nextDelay = isStandalone ? (mjpegAttached ? 2000 : 120) : 60;
  try {
    const prevSeq = frameSeq;
    const data = await fetchFrameOnce();
    if (!isVisible()) return;
    if (data) {
      applyPayload(data);
      failures = 0;
      const gotNewFrame = frameSeq > prevSeq;
      if (data.status === 'empty' || data.status === 'disconnected') {
        idlePolls = 0;
        nextDelay = 1500;
      } else if (data.status === 'error') {
        idlePolls = 0;
        nextDelay = 1000;
      } else if (!isStandalone) {
        if (gotNewFrame) {
          idlePolls = 0;
          nextDelay = 20;
        } else {
          idlePolls = Math.min(3, idlePolls + 1);
          nextDelay = idlePolls === 1 ? 40 : idlePolls === 2 ? 80 : 120;
        }
      }
    } else {
      nextDelay = 500;
    }
  } catch (error) {
    failures++;
    idlePolls = 0;
    const message = error instanceof Error ? error.message : String(error);
    if (failures >= 2) {
      setLive('offline');
      setBannerError(message);
      if (!hasImage()) resetScreen(t('emptyDisconnected'), message);
    }
    nextDelay = Math.min(2500, 500 * failures);
  } finally {
    polling = false;
    schedulePoll(nextDelay);
  }
}

async function runAction(payload: ActionPayload, successToast?: string): Promise<void> {
  if (acting || disposed) return;
  acting = true;
  if (payload.action !== 'copy_screenshot') idlePolls = 0;
  syncControls();
  try {
    const data = await dispatchAction(payload);
    if (data && payload.action !== 'copy_screenshot') applyPayload(data);
    if (payload.action === 'refresh' && isStandalone) {
      detachMjpeg();
      attachMjpeg();
    }
    if (successToast) showToast(successToast);
    if (payload.action !== 'copy_screenshot') schedulePoll(0);
  } catch (error) {
    showToast(error instanceof Error ? error.message : t('errActionFailed'), true);
  } finally {
    acting = false;
    syncControls();
  }
}

function showRipple(clientX: number, clientY: number): void {
  const rect = screenEl.getBoundingClientRect();
  rippleEl.style.left = `${clientX - rect.left}px`;
  rippleEl.style.top = `${clientY - rect.top}px`;
  rippleEl.hidden = false;
  rippleEl.style.animation = 'none';
  void rippleEl.offsetWidth;
  rippleEl.style.animation = '';
}

function normalizedPoint(event: MouseEvent): { x: number; y: number } | undefined {
  if (!frameSize) return undefined;
  const rect = screenEl.getBoundingClientRect();
  const scale = Math.min(rect.width / frameSize.width, rect.height / frameSize.height);
  const renderedW = frameSize.width * scale;
  const renderedH = frameSize.height * scale;
  const offsetX = (rect.width - renderedW) / 2;
  const offsetY = (rect.height - renderedH) / 2;
  const x = (event.clientX - rect.left - offsetX) / renderedW;
  const y = (event.clientY - rect.top - offsetY) / renderedH;
  if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x > 1 || y < 0 || y > 1) return undefined;
  return { x, y };
}

interface ScreenTrailPoint {
  x: number;
  y: number;
}

let pointerStart: {
  id: number;
  point: { x: number; y: number };
  clientX: number;
  clientY: number;
  trail: ScreenTrailPoint[];
  at: number;
  moved: boolean;
} | undefined;

function renderDragTrail(points: ScreenTrailPoint[]): void {
  if (points.length < 2) return;
  if (dragFadeTimer) {
    clearTimeout(dragFadeTimer);
    dragFadeTimer = undefined;
  }
  const first = points[0];
  const last = points[points.length - 1];
  const path = points.map((pt, idx) => `${idx === 0 ? 'M' : 'L'} ${pt.x.toFixed(1)} ${pt.y.toFixed(1)}`).join(' ');
  dragPathEl.setAttribute('d', path);
  dragStartEl.setAttribute('cx', first.x.toFixed(1));
  dragStartEl.setAttribute('cy', first.y.toFixed(1));
  dragEndEl.setAttribute('cx', last.x.toFixed(1));
  dragEndEl.setAttribute('cy', last.y.toFixed(1));
  dragOverlayEl.classList.remove('fading');
  dragOverlayEl.hidden = false;
}

function fadeOutDragTrail(): void {
  if (dragOverlayEl.hidden) return;
  dragOverlayEl.classList.add('fading');
  if (dragFadeTimer) clearTimeout(dragFadeTimer);
  dragFadeTimer = setTimeout(() => {
    dragFadeTimer = undefined;
    dragOverlayEl.hidden = true;
    dragOverlayEl.classList.remove('fading');
  }, 240);
}

function hideDragTrailImmediate(): void {
  if (dragFadeTimer) {
    clearTimeout(dragFadeTimer);
    dragFadeTimer = undefined;
  }
  dragOverlayEl.hidden = true;
  dragOverlayEl.classList.remove('fading');
}

function localScreenPoint(clientX: number, clientY: number): ScreenTrailPoint {
  const rect = screenEl.getBoundingClientRect();
  return {
    x: Math.max(0, Math.min(rect.width, clientX - rect.left)),
    y: Math.max(0, Math.min(rect.height, clientY - rect.top)),
  };
}

screenEl.addEventListener('pointerdown', event => {
  if (!event.isPrimary || event.button !== 0 || !interactive || !currentCaps.tap || acting || liveState !== 'live') return;
  const point = normalizedPoint(event);
  if (!point) return;
  event.preventDefault();
  const startLocal = localScreenPoint(event.clientX, event.clientY);
  pointerStart = {
    id: event.pointerId,
    point,
    clientX: event.clientX,
    clientY: event.clientY,
    trail: [startLocal],
    at: performance.now(),
    moved: false,
  };
  screenEl.setPointerCapture(event.pointerId);
});

screenEl.addEventListener('pointermove', event => {
  if (!pointerStart || pointerStart.id !== event.pointerId) return;
  const local = localScreenPoint(event.clientX, event.clientY);
  const last = pointerStart.trail[pointerStart.trail.length - 1];
  if (Math.hypot(local.x - last.x, local.y - last.y) >= 4) {
    pointerStart.trail.push(local);
    if (pointerStart.trail.length > 60) pointerStart.trail.splice(1, 1);
  }
  if (Math.hypot(event.clientX - pointerStart.clientX, event.clientY - pointerStart.clientY) > 5) {
    pointerStart.moved = true;
    appRoot.dataset.dragging = 'true';
    if (currentCaps.drag) renderDragTrail(pointerStart.trail);
  }
});

function clearPointer(fadeTrail = false): void {
  appRoot.dataset.dragging = 'false';
  if (fadeTrail) fadeOutDragTrail();
  else hideDragTrailImmediate();
  if (pointerStart && screenEl.hasPointerCapture(pointerStart.id)) {
    screenEl.releasePointerCapture(pointerStart.id);
  }
  pointerStart = undefined;
}

screenEl.addEventListener('pointerup', event => {
  const start = pointerStart;
  if (!start || start.id !== event.pointerId) return;
  const end = normalizedPoint(event) ?? start.point;
  const wasDrag = start.moved;
  if (wasDrag) {
    start.trail.push(localScreenPoint(event.clientX, event.clientY));
    renderDragTrail(start.trail);
  }
  clearPointer(wasDrag);
  if (!interactive || acting || liveState !== 'live') return;
  if (!wasDrag) showRipple(event.clientX, event.clientY);
  if (wasDrag && currentCaps.drag && Math.hypot(end.x - start.point.x, end.y - start.point.y) >= 0.015) {
    const durationMs = Math.round(Math.max(100, Math.min(1200, performance.now() - start.at)));
    void runAction({
      action: 'drag',
      fromX: start.point.x,
      fromY: start.point.y,
      toX: end.x,
      toY: end.y,
      durationMs,
    });
  } else if (!wasDrag && currentCaps.tap) {
    void runAction({ action: 'tap', x: start.point.x, y: start.point.y });
  }
});

screenEl.addEventListener('pointercancel', () => clearPointer(false));
screenEl.addEventListener('lostpointercapture', () => clearPointer(false));

let wheelAt = -Infinity;
let wheelX = 0;
let wheelY = 0;
let wheelConsumed = false;

screenEl.addEventListener('wheel', event => {
  if (!interactive || !currentCaps.drag || acting || liveState !== 'live') return;
  if (event.ctrlKey || event.metaKey) return;
  const now = performance.now();
  if (now - wheelAt > 180) {
    wheelX = 0;
    wheelY = 0;
    wheelConsumed = false;
  }
  wheelAt = now;
  event.preventDefault();
  if (wheelConsumed || pointerStart) return;
  wheelX += event.deltaX;
  wheelY += event.deltaY;
  if (Math.max(Math.abs(wheelX), Math.abs(wheelY)) < 28) return;
  wheelConsumed = true;
  const horizontal = Math.abs(wheelX) > Math.abs(wheelY);
  const dx = horizontal ? -Math.sign(wheelX) * 0.55 : 0;
  const dy = horizontal ? 0 : -Math.sign(wheelY) * 0.4;
  const fromX = 0.5 - dx / 2;
  const fromY = 0.5 - dy / 2;
  const toX = 0.5 + dx / 2;
  const toY = 0.5 + dy / 2;
  const rect = screenEl.getBoundingClientRect();
  renderDragTrail([
    { x: fromX * rect.width, y: fromY * rect.height },
    { x: toX * rect.width, y: toY * rect.height },
  ]);
  fadeOutDragTrail();
  void runAction({ action: 'drag', fromX, fromY, toX, toY, durationMs: 220 });
}, { passive: false });

function showShotSuccess(): void {
  iconCamera.hidden = true;
  iconCheck.hidden = false;
  iconCheck.classList.remove('animate-check-pop');
  void iconCheck.getBoundingClientRect();
  iconCheck.classList.add('animate-check-pop');
  if (shotFeedbackTimer) clearTimeout(shotFeedbackTimer);
  shotFeedbackTimer = setTimeout(() => {
    shotFeedbackTimer = undefined;
    iconCheck.hidden = true;
    iconCamera.hidden = false;
  }, 1400);
}

async function encodeCurrentPngBlob(): Promise<Blob> {
  if (currentFrame && currentFrame.mimeType === 'image/png' && !isStandalone) {
    const binary = atob(currentFrame.data);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return new Blob([bytes], { type: 'image/png' });
  }
  const w = imageEl.naturalWidth || currentFrame?.width || 0;
  const h = imageEl.naturalHeight || currentFrame?.height || 0;
  if (!w || !h) throw new Error('No frame');
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas unavailable');
  ctx.drawImage(imageEl, 0, 0, w, h);
  return await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(blob => (blob ? resolve(blob) : reject(new Error('PNG encode failed'))), 'image/png');
  });
}

async function copyScreenshot(): Promise<void> {
  if (!hasImage()) return;
  iconCamera.classList.remove('animate-shutter');
  void iconCamera.getBoundingClientRect();
  iconCamera.classList.add('animate-shutter');

  // 1. Try browser Clipboard API first (works directly in standalone browser tabs).
  let pngBlob: Blob | undefined;
  try {
    pngBlob = await encodeCurrentPngBlob();
    if (navigator.clipboard?.write && typeof ClipboardItem !== 'undefined') {
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': pngBlob })]);
      showShotSuccess();
      showToast(t('toastShotCopied'));
      return;
    }
  } catch {
    // Sandboxed MCP App iframes often block clipboard-write; fall through to host clipboard.
  }

  // 2. Ask the local Mearl Mobile server to copy the full-resolution PNG to the system clipboard.
  try {
    await dispatchAction({ action: 'copy_screenshot' });
    showShotSuccess();
    showToast(t('toastShotCopied'));
    return;
  } catch {
    // Non-macOS or unsupported clipboard; fall through to download.
  }

  // 3. Final fallback: download the PNG file.
  try {
    const blob = pngBlob ?? await encodeCurrentPngBlob();
    const blobUrl = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = blobUrl;
    link.download = `mearl-mobile-${Date.now()}.png`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(blobUrl), 2000);
    showShotSuccess();
    showToast(t('toastShotDownloaded'));
  } catch {
    showToast(t('toastShotFailed'), true);
  }
}

btnRefresh.addEventListener('click', () => {
  frameSeq = 0;
  void runAction({ action: 'refresh' });
});
btnRetry.addEventListener('click', () => {
  frameSeq = 0;
  void runAction({ action: 'refresh' });
});
btnBack.addEventListener('click', () => void runAction({ action: 'back' }));
btnHome.addEventListener('click', () => void runAction({ action: 'home' }));
btnShot.addEventListener('click', () => void copyScreenshot());

deviceSelectEl.addEventListener('change', () => {
  selectedBrowserId = deviceSelectEl.value || undefined;
  idlePolls = 0;
  resetScreen(t('emptySwitching'));
  setLive('connecting');
  schedulePoll(0);
});

new ResizeObserver(fitFrame).observe(stage);

function handleVisibility(): void {
  clearPointer(false);
  if (!isVisible()) {
    if (pollTimer) clearTimeout(pollTimer);
    pollTimer = undefined;
    if (isStandalone) detachMjpeg();
  } else {
    idlePolls = 0;
    if (isStandalone) attachMjpeg();
    schedulePoll(0);
  }
}

document.addEventListener('visibilitychange', () => {
  if (!document.hidden) suspended = false;
  handleVisibility();
});
window.addEventListener('pagehide', () => {
  suspended = true;
  handleVisibility();
});
window.addEventListener('pageshow', () => {
  suspended = false;
  handleVisibility();
});
window.addEventListener('focus', () => {
  if (!document.hidden) {
    suspended = false;
    handleVisibility();
  }
});

async function startMcpMode(): Promise<void> {
  const app = new App(
    { name: 'Mearl Mobile Screen', version: '0.6.1' },
    { availableDisplayModes: ['fullscreen'] },
    { autoResize: false },
  );
  mcpApp = app;

  app.ontoolinput = ({ arguments: args }) => {
    const browser = typeof args?.browser === 'string' && args.browser.trim() ? args.browser.trim() : undefined;
    if (browser) selectedBrowserId = browser;
  };

  app.ontoolresult = result => {
    if (!result.isError && result.structuredContent) {
      applyPayload(result.structuredContent as ScreenStatePayload);
    }
    schedulePoll(0);
  };

  app.onhostcontextchanged = ctx => {
    if (ctx.theme) applyDocumentTheme(ctx.theme);
    if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
    if (ctx.locale) applyLocale(ctx.locale);
  };

  app.onteardown = async () => {
    disposed = true;
    if (pollTimer) clearTimeout(pollTimer);
    return {};
  };

  app.onclose = () => {
    mcpConnected = false;
    setLive('offline');
  };

  await app.connect();
  mcpConnected = true;
  const ctx = app.getHostContext();
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  if (ctx?.locale) applyLocale(ctx.locale);
  if (!requestedFullscreen && ctx?.displayMode !== 'fullscreen'
      && ctx?.availableDisplayModes?.includes('fullscreen')) {
    requestedFullscreen = true;
    try {
      await app.requestDisplayMode({ mode: 'fullscreen' });
    } catch {
      // Keep host default surface (e.g. Antigravity aux_pane).
    }
  }
  schedulePoll(0);
}

applyLocale();
fitFrame();
syncControls();

if (isStandalone) {
  attachMjpeg();
  schedulePoll(0);
} else {
  void startMcpMode().catch(error => {
    setLive('error');
    setBannerError(error instanceof Error ? error.message : String(error));
    resetScreen(t('emptyHostFailed'), error instanceof Error ? error.message : String(error));
  });
}
