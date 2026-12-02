import { randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import { connect } from 'node:net';
import { browserActionResponseError } from '@mearl/browser-core';
import { resolveActionTimeoutSec } from '@mearl/client/action-timeouts';
import { MEARL_PROVIDER_PROTOCOL_VERSION, type ProviderActionContext } from '@mearl/provider';

type HostRequest = Pick<ProviderActionContext, 'action' | 'data' | 'controlSource' | 'deadline'>;
const responseLimit = 64 * 1024 * 1024;

/** Forward the accepted payload over private IPC, preserving literal file references. */
export async function requestMobileHost(
  socketPath: string,
  request: HostRequest,
): Promise<unknown> {
  const { action, data } = request;
  const deadline = Math.min(
    Date.now() + Math.ceil(resolveActionTimeoutSec(action, data) * 1_000),
    request.deadline ?? Infinity,
  );
  if (!Number.isSafeInteger(deadline) || deadline <= Date.now())
    throw new Error('Mobile browser request deadline exceeded.');
  if (process.getuid && statSync(socketPath).uid !== process.getuid())
    throw new Error('The mobile CDP socket belongs to another user.');
  const id = randomUUID();
  const controlSource = request.controlSource === 'remote' ? 'remote' : 'local';
  return new Promise((resolve, reject) => {
    const socket = connect(socketPath).setEncoding('utf8');
    let text = '';
    let bytes = 0;
    const finish = (error?: Error, reply?: unknown) => {
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error);
      else resolve(reply);
    };
    const closed = () =>
      finish(new Error('Mobile CDP host disconnected before returning a response.'));
    const timer = setTimeout(
      () => finish(new Error('Mobile browser request deadline exceeded.')),
      deadline - Date.now(),
    );
    socket.once('connect', () => {
      if (Date.now() >= deadline)
        return finish(new Error('Mobile browser request deadline exceeded.'));
      socket.write(
        JSON.stringify({
          id,
          action,
          data,
          controlSource,
          deadline,
          protocolVersion: MEARL_PROVIDER_PROTOCOL_VERSION,
        }) + '\n',
      );
    });
    socket.on('data', (chunk: string) => {
      bytes += Buffer.byteLength(chunk);
      if (bytes > responseLimit)
        return finish(new Error('Mobile CDP response exceeded the IPC limit.'));
      text += chunk;
      const end = text.indexOf('\n');
      if (end < 0) return;
      try {
        const reply = JSON.parse(text.slice(0, end));
        if (reply.id !== id) throw new Error('Unexpected mobile CDP response ID.');
        if (reply.success) finish(undefined, reply.data);
        else finish(browserActionResponseError(reply, 'Mobile CDP action failed.'));
      } catch (error) {
        finish(error instanceof Error ? error : new Error('Invalid mobile CDP response.'));
      }
    });
    socket.once('error', finish);
    socket.once('close', closed);
  });
}
