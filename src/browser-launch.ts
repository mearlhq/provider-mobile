import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { runAndroidTcpCommand } from './android-tcp.js';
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
    const shellArgs = ['shell', 'am', 'start', '-W', '-a', 'android.intent.action.MAIN',
      '-c', 'android.intent.category.LAUNCHER', '-p', 'com.android.chrome'];
    const stdout = phone.host
      ? (await runAndroidTcpCommand(phone.host, shellArgs, AbortSignal.any([signal, AbortSignal.timeout(15_000)]))).toString('utf8')
      : (await exec(executable('android'), ['-s', phone.id, ...shellArgs], { signal, timeout: 15_000, maxBuffer: 64 * 1024, windowsHide: true })).stdout;
    if (/^(?:Error:|Error type|Status: (?!ok\b))/im.test(stdout))
      throw new Error('Android rejected the Chrome launch request.');
  } catch (error) {
    signal.throwIfAborted();
    throw new Error('Could not open Chrome. Check that Chrome is installed and debugging is authorized on the phone.', { cause: error });
  }
}
