import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { executable, iosToolEnvironment, type Phone, type Platform } from './devices.js';
import { iosPython } from './ios-python.js';

const exec = promisify(execFile);
const launchSafari = `
import asyncio, os, sys
from pymobiledevice3.lockdown import create_using_usbmux
from pymobiledevice3.services.webinspector import SAFARI, WebinspectorService

async def main():
    async with await create_using_usbmux(
        serial=sys.argv[1], connection_type=sys.argv[2], pair_timeout=3,
        usbmux_address=os.environ.get("PYMOBILEDEVICE3_USBMUX"),
    ) as lockdown:
        inspector = WebinspectorService(lockdown=lockdown)
        try:
            await inspector.connect()
            await inspector.open_app(SAFARI, timeout=8)
        finally:
            await inspector.close()

asyncio.run(main())
`;

export async function launchPhoneBrowser(
  platform: Platform,
  phone: Phone,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  const file = platform === 'android' ? executable(platform) : await iosPython();
  const args = platform === 'android'
    ? ['-s', phone.id, 'shell', 'am', 'start', '-W', '-a', 'android.intent.action.MAIN',
      '-c', 'android.intent.category.LAUNCHER', '-p', 'com.android.chrome']
    : ['-c', launchSafari, phone.id, phone.connection === 'wifi' ? 'Network' : 'USB'];
  try {
    const { stdout } = await exec(file, args, {
      signal, timeout: 15_000, maxBuffer: 64 * 1024, windowsHide: true,
      ...(platform === 'ios' ? { env: iosToolEnvironment() } : {}),
    });
    if (platform === 'android' && /^(?:Error:|Error type|Status: (?!ok\b))/im.test(stdout))
      throw new Error('Android rejected the Chrome launch request.');
  } catch (error) {
    signal.throwIfAborted();
    throw new Error(
      platform === 'android'
        ? 'Could not open Chrome. Check that Chrome is installed and debugging is authorized on the phone.'
        : 'Could not open Safari. Unlock the iPhone, trust this computer, and enable Safari Web Inspector.',
      { cause: error },
    );
  }
}
