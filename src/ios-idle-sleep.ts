import { spawn } from 'node:child_process';
import { iosToolEnvironment, type Phone } from './devices.js';
import { iosPython } from './ios-python.js';

const holdAssertion = `
import asyncio
import os
import sys
import threading

from pymobiledevice3.exceptions import ConnectionTerminatedError
from pymobiledevice3.lockdown import create_using_usbmux
from pymobiledevice3.services.power_assertion import PowerAssertionService

async def renew_assertion():
    async with await create_using_usbmux(
        serial=sys.argv[1], connection_type=sys.argv[2], autopair=False,
        usbmux_address=os.environ.get("PYMOBILEDEVICE3_USBMUX"),
    ) as lockdown:
        while True:
            # The assertion agent can close its socket after replying. Open a fresh service each time.
            async with PowerAssertionService(lockdown) as power:
                reply = await asyncio.wait_for(power.service.send_recv_plist({
                    "CommandKey": "CommandCreateAssertion",
                    "AssertionTypeKey": "PreventUserIdleSystemSleep",
                    "AssertionNameKey": "Mearl Web Inspector",
                    "AssertionTimeoutKey": 30,
                }), timeout=5)
                if reply.get("Error"):
                    return
                await asyncio.sleep(15)

async def main():
    loop = asyncio.get_running_loop()
    task = asyncio.current_task()

    def watch_parent():
        os.read(0, 1)
        try:
            loop.call_soon_threadsafe(task.cancel)
        except RuntimeError:
            pass

    threading.Thread(target=watch_parent, daemon=True).start()
    try:
        while True:
            try:
                await renew_assertion()
                return
            except (ConnectionTerminatedError, OSError, asyncio.TimeoutError):
                await asyncio.sleep(5)
    except asyncio.CancelledError:
        pass

asyncio.run(main())
`;

export async function startIosIdleSleepAssertion(phone: Phone, signal: AbortSignal) {
  const python = await iosPython();
  signal.throwIfAborted();
  // Keep stdin open while debugging. EOF also stops renewal if the Provider exits unexpectedly.
  const worker = spawn(python, ['-c', holdAssertion, phone.id, phone.connection === 'wifi' ? 'Network' : 'USB'], {
    env: iosToolEnvironment(),
    stdio: ['pipe', 'ignore', 'ignore'],
    windowsHide: true,
  });
  worker.on('error', () => {});
  worker.stdin.on('error', () => {});
  return worker;
}
