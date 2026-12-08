import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { executable, type Phone, type Platform } from './devices.js';
import { bootSimulator, safariBundle, simctl } from './ios/simulator.js';

const exec = promisify(execFile);
export async function launchPhoneBrowser(
  platform: Platform,
  phone: Phone,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  if (platform === 'ios') {
    await bootSimulator(phone, signal);
    await simctl(['launch', phone.id, safariBundle], signal);
    return;
  }
  try {
    const args = ['-s', phone.id, 'shell', 'am', 'start', '-W', '-a', 'android.intent.action.MAIN',
      '-c', 'android.intent.category.LAUNCHER', '-p', 'com.android.chrome'];
    const { stdout } = await exec(executable('android'), args, { signal, timeout: 15_000, maxBuffer: 64 * 1024, windowsHide: true });
    if (/^(?:Error:|Error type|Status: (?!ok\b))/im.test(stdout))
      throw new Error('Android rejected the Chrome launch request.');
  } catch (error) {
    signal.throwIfAborted();
    throw new Error('Could not open Chrome. Check that Chrome is installed and debugging is authorized on the phone.', { cause: error });
  }
}
