import { randomInt } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { isIPv6 } from 'node:net';
import { type ByteStream, StreamBuffer } from './usb.js';

const tcp = 6;
const udp = 17;
const ipv6Size = 40;
const tcpSize = 20;
const fin = 1, syn = 2, rst = 4, push = 8, ack = 16;
// CoreDevice USB tunnels drop outbound TCP segments larger than a standard IPv6
// frame even when the tunnel handshake and peer SYN-ACK advertise a 16 KB MTU.
const maxSendSegmentSize = 1400;
const maxSendWindow = 128 * 1024;
const retransmitWaits = [400, 800, 1600, 3200, 6400];

function seqGt(a: number, b: number) { return ((a - b) | 0) > 0; }
function seqLe(a: number, b: number) { return ((a - b) | 0) <= 0; }

function ipv6(address: string) {
  if (!isIPv6(address) || address.includes('.') || address.includes('%')) throw new Error('Invalid iOS tunnel address.');
  const [left, right] = address.split('::');
  const start = left ? left.split(':') : [];
  const end = right ? right.split(':') : [];
  const groups = right === undefined ? start : [...start, ...Array<string>(8 - start.length - end.length).fill('0'), ...end];
  const data = Buffer.alloc(16);
  groups.forEach((part, index) => data.writeUInt16BE(Number.parseInt(part, 16), 2 * index));
  return data;
}

function checksum(source: Buffer, destination: Buffer, protocol: number, packet: Buffer) {
  let sum = packet.length + protocol;
  for (const data of [source, destination, packet]) {
    for (let i = 0; i < data.length; i += 2) sum += (data[i] << 8) | (data[i + 1] ?? 0);
  }
  while (sum > 65535) sum = (sum & 65535) + (sum >>> 16);
  return (~sum) & 65535;
}

type TunnelReply = { clientParameters?: { address?: string; mtu?: number }; serverAddress?: string; serverRSDPort?: number };

export class DeviceTunnel {
  private readonly controller = new AbortController();
  private readonly peers = new Map<number, TunnelTcp>();
  private readonly udpPorts = new Map<number, StreamBuffer>();
  private readonly source: Buffer;
  private readonly destination: Buffer;
  readonly segmentSize: number;

  private constructor(private readonly wire: ByteStream, readonly local: string, readonly remote: string,
    readonly rsdPort: number, mtu: number) {
    this.source = ipv6(local);
    this.destination = ipv6(remote);
    this.segmentSize = Math.min(mtu, 16000) - ipv6Size - tcpSize;
    void this.receive().catch(error => this.close(error instanceof Error ? error : new Error(String(error))));
  }

  static async open(wire: ByteStream, signal: AbortSignal) {
    try {
      const message = Buffer.from(JSON.stringify({ type: 'clientHandshakeRequest', mtu: 16000 }));
      const length = Buffer.alloc(2);
      length.writeUInt16BE(message.length);
      await wire.write(Buffer.concat([Buffer.from('CDTunnel'), length, message]));
      const header = await wire.read(10, signal);
      if (header.toString('ascii', 0, 8) !== 'CDTunnel') throw new Error('Invalid CoreDevice tunnel response.');
      const reply = JSON.parse((await wire.read(header.readUInt16BE(8), signal)).toString()) as TunnelReply;
      const { clientParameters, serverAddress, serverRSDPort } = reply;
      if (!clientParameters?.address || typeof serverAddress !== 'string' || !Number.isInteger(serverRSDPort)
          || serverRSDPort! < 1 || serverRSDPort! > 65535 || !Number.isInteger(clientParameters.mtu)
          || clientParameters.mtu! < 1280 || clientParameters.mtu! > 65535)
        throw new Error('Invalid CoreDevice tunnel parameters.');
      return new DeviceTunnel(wire, clientParameters.address, serverAddress, serverRSDPort!, clientParameters.mtu!);
    } catch (error) {
      wire.close();
      throw error;
    }
  }

  get active() { return !this.controller.signal.aborted; }

  private port() {
    for (let attempt = 0; attempt < 100; attempt++) {
      const port = randomInt(49152, 65535);
      if (!this.peers.has(port) && !this.udpPorts.has(port)) return port;
    }
    throw new Error('Could not allocate an iOS tunnel port.');
  }

  async connect(port: number, signal: AbortSignal): Promise<ByteStream> {
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid remote iOS port.');
    this.controller.signal.throwIfAborted();
    const connection = new TunnelTcp(this, this.port(), port);
    this.peers.set(connection.localPort, connection);
    try {
      await connection.open(signal);
      return connection;
    } catch (error) {
      connection.close();
      throw error;
    }
  }

  receiveUdp() {
    this.controller.signal.throwIfAborted();
    const port = this.port();
    const notification = new StreamBuffer();
    this.udpPorts.set(port, notification);
    return {
      port,
      firstPacket: async (signal: AbortSignal) => { await notification.read(1, signal); },
      close: () => { this.udpPorts.delete(port); notification.end(); },
    };
  }

  forget(connection: TunnelTcp) { this.peers.delete(connection.localPort); }

  async send(protocol: number, packet: Buffer) {
    this.controller.signal.throwIfAborted();
    const header = Buffer.alloc(ipv6Size);
    header[0] = 0x60;
    header.writeUInt16BE(packet.length, 4);
    header[6] = protocol;
    header[7] = 64;
    this.source.copy(header, 8);
    this.destination.copy(header, 24);
    packet.writeUInt16BE(checksum(this.source, this.destination, protocol, packet), protocol === tcp ? 16 : 6);
    await this.wire.write(Buffer.concat([header, packet]));
  }

  private async receive() {
    while (this.active) {
      const header = await this.wire.read(ipv6Size, this.controller.signal);
      if ((header[0] >> 4) !== 6) throw new Error('Malformed packet on the iOS tunnel.');
      const packet = await this.wire.read(header.readUInt16BE(4), this.controller.signal);
      if (!header.subarray(8, 24).equals(this.destination) || !header.subarray(24).equals(this.source)) continue;
      if (header[6] === tcp && packet.length >= tcpSize) {
        const peer = this.peers.get(packet.readUInt16BE(2));
        if (peer?.remotePort === packet.readUInt16BE()) await peer.receive(packet);
      } else if (header[6] === udp && packet.length >= 8) {
        const listener = this.udpPorts.get(packet.readUInt16BE(2));
        if (listener) {
          this.udpPorts.delete(packet.readUInt16BE(2));
          // The device needs an audio session for touch input. Discard media on arrival.
          listener.push(Buffer.from([1]));
        }
      }
    }
  }

  close(error = new Error('The iPhone tunnel closed.')) {
    if (!this.active) return;
    this.controller.abort(error);
    this.wire.close();
    for (const peer of this.peers.values()) peer.fail(error);
    this.peers.clear();
    for (const input of this.udpPorts.values()) input.end(error);
    this.udpPorts.clear();
  }
}

interface InFlightSegment {
  sequence: number;
  end: number;
  flags: number;
  payload: Buffer;
}

class TunnelTcp implements ByteStream {
  private readonly input = new StreamBuffer();
  private readonly closed = new AbortController();
  private nextSend = randomInt(0, 2 ** 32);
  private sendUnacked = this.nextSend;
  private nextReceive?: number;
  private peerSegmentSize = maxSendSegmentSize;
  private peerWindow = 65535;
  private peerWindowShift = 0;
  private unackedBytes = 0;
  private unackedSegments = 0;
  private ackTimer?: ReturnType<typeof setTimeout>;
  private confirm?: (acknowledged: number) => void;
  private readonly inFlight: InFlightSegment[] = [];
  private inFlightBytes = 0;
  private progressWake?: () => void;
  private outgoing = Promise.resolve();

  constructor(private readonly tunnel: DeviceTunnel, readonly localPort: number, readonly remotePort: number) {
    this.peerSegmentSize = Math.min(tunnel.segmentSize, maxSendSegmentSize);
  }

  async open(signal: AbortSignal) {
    await this.transmitSyn(signal);
    if (this.nextReceive === undefined) throw new Error('The iPhone service did not establish a TCP connection.');
    this.sendUnacked = this.nextSend;
  }

  private clearAckTimer() {
    if (this.ackTimer) {
      clearTimeout(this.ackTimer);
      this.ackTimer = undefined;
    }
  }

  private flushAck() {
    this.clearAckTimer();
    this.unackedBytes = 0;
    this.unackedSegments = 0;
    return this.packet(ack, Buffer.alloc(0));
  }

  private packet(flags: number, payload: Buffer, sequence = this.nextSend) {
    if (flags & ack) {
      this.clearAckTimer();
      this.unackedBytes = 0;
      this.unackedSegments = 0;
    }
    const optionsSize = flags === syn ? 8 : 0;
    const packet = Buffer.alloc(tcpSize + optionsSize + payload.length);
    packet.writeUInt16BE(this.localPort);
    packet.writeUInt16BE(this.remotePort, 2);
    packet.writeUInt32BE(sequence, 4);
    packet.writeUInt32BE(this.nextReceive ?? 0, 8);
    packet[12] = ((tcpSize + optionsSize) / 4) << 4;
    packet[13] = flags;
    packet.writeUInt16BE(65535, 14);
    if (optionsSize) {
      // MSS option (4 bytes) + NOP (1 byte) + Window Scale shift=6 (4 MB window, 3 bytes).
      packet.writeUInt16BE(0x0204, 20);
      packet.writeUInt16BE(this.tunnel.segmentSize, 22);
      packet[24] = 0x01;
      packet[25] = 0x03;
      packet[26] = 0x03;
      packet[27] = 6;
    }
    payload.copy(packet, tcpSize + optionsSize);
    return this.tunnel.send(tcp, packet);
  }

  private async transmitSyn(signal: AbortSignal) {
    const deadline = AbortSignal.any([signal, this.closed.signal]);
    deadline.throwIfAborted();
    const sequence = this.nextSend;
    const after = (sequence + 1) >>> 0;
    this.nextSend = after;
    let accepted = false;
    let wake!: () => void;
    const acknowledged = new Promise<void>(resolve => { wake = resolve; });
    this.confirm = value => {
      if (value === after && this.nextReceive !== undefined) { accepted = true; wake(); }
    };
    try {
      for (const wait of [200, 400, 800, 1600, 3200]) {
        deadline.throwIfAborted();
        await this.packet(syn, Buffer.alloc(0), sequence);
        if (accepted) return;
        const timer = new AbortController();
        try {
          await Promise.race([acknowledged, delay(wait, undefined, { signal: AbortSignal.any([deadline, timer.signal]) })]);
        } finally { timer.abort(); }
        if (accepted) return;
      }
      throw new Error('The iPhone TCP service did not acknowledge its data.');
    } catch (error) {
      this.close();
      throw error;
    } finally { this.confirm = undefined; }
  }

  private waitForProgress(ms: number, signal: AbortSignal): Promise<boolean> {
    signal.throwIfAborted();
    return new Promise<boolean>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => finish(false), ms);
      const onAbort = () => finish(false, signal.reason);
      const finish = (progressed: boolean, error?: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        if (this.progressWake === wake) this.progressWake = undefined;
        if (error !== undefined) reject(error);
        else resolve(progressed);
      };
      const wake = () => finish(true);
      this.progressWake = wake;
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  private async sendData(data: Buffer) {
    const signal = this.closed.signal;
    let offset = 0;
    let retries = 0;
    let lastUnacked = this.sendUnacked;
    try {
      while (offset < data.length || this.inFlight.length > 0) {
        signal.throwIfAborted();
        const windowLimit = Math.max(this.peerSegmentSize, Math.min(this.peerWindow, maxSendWindow));
        while (offset < data.length && (this.inFlightBytes === 0 || this.inFlightBytes + Math.min(this.peerSegmentSize, data.length - offset) <= windowLimit)) {
          const chunk = data.subarray(offset, offset + this.peerSegmentSize);
          const isLast = offset + chunk.length >= data.length;
          const willFill = this.inFlightBytes + chunk.length + this.peerSegmentSize > windowLimit;
          const flags = isLast || willFill ? (ack | push) : ack;
          const sequence = this.nextSend;
          const end = (sequence + chunk.length) >>> 0;
          this.nextSend = end;
          const segment: InFlightSegment = { sequence, end, flags, payload: chunk };
          this.inFlight.push(segment);
          this.inFlightBytes += chunk.length;
          offset += chunk.length;
          await this.packet(flags, chunk, sequence);
        }
        if (this.inFlight.length === 0) continue;
        const wait = retransmitWaits[Math.min(retries, retransmitWaits.length - 1)];
        const progressed = await this.waitForProgress(wait, signal);
        if (this.sendUnacked !== lastUnacked) {
          lastUnacked = this.sendUnacked;
          retries = 0;
          continue;
        }
        if (progressed) continue;
        if (++retries > retransmitWaits.length) {
          throw new Error('The iPhone TCP service did not acknowledge its data.');
        }
        const head = this.inFlight[0];
        if (head) await this.packet(head.flags, head.payload, head.sequence);
      }
    } catch (error) {
      this.close();
      throw error;
    }
  }

  read(size: number, signal?: AbortSignal) { return this.input.read(size, signal); }

  write(data: Buffer): Promise<void> {
    if (!data.length) return Promise.resolve();
    const output = this.outgoing.then(() => this.sendData(data));
    this.outgoing = output.catch(() => {});
    return output;
  }

  private parsePeerOptions(packet: Buffer, headerEnd: number) {
    for (let offset = tcpSize; offset < headerEnd;) {
      const kind = packet[offset];
      if (kind === 0) break;
      if (kind === 1) { offset += 1; continue; }
      if (offset + 1 >= headerEnd) break;
      const len = packet[offset + 1];
      if (len < 2 || offset + len > headerEnd) break;
      if (kind === 2 && len === 4) {
        const mss = packet.readUInt16BE(offset + 2);
        if (mss >= 536) this.peerSegmentSize = Math.min(mss, this.tunnel.segmentSize, maxSendSegmentSize);
      } else if (kind === 3 && len === 3) {
        this.peerWindowShift = Math.min(14, packet[offset + 2]);
      }
      offset += len;
    }
  }

  async receive(packet: Buffer) {
    const start = (packet[12] >> 4) * 4;
    if (start < tcpSize || start > packet.length) return;
    const flags = packet[13];
    if (flags & rst) { this.fail(new Error('The iPhone reset its TCP service.')); return; }
    const sequence = packet.readUInt32BE(4);
    const response = packet.readUInt32BE(8);
    if (flags & syn) {
      this.parsePeerOptions(packet, start);
      this.peerWindow = packet.readUInt16BE(14) << this.peerWindowShift;
      if (this.nextReceive === undefined && flags & ack && response === this.nextSend) this.nextReceive = (sequence + 1) >>> 0;
      if (this.nextReceive !== undefined) await this.flushAck();
      if (flags & ack) this.confirm?.(response);
      return;
    }
    if (this.nextReceive === undefined) return;
    const advertised = packet.readUInt16BE(14) << this.peerWindowShift;
    const windowGrew = advertised > this.peerWindow;
    this.peerWindow = advertised;
    if (flags & ack) {
      this.confirm?.(response);
      let advanced = false;
      if (seqGt(response, this.sendUnacked) && seqLe(response, this.nextSend)) {
        this.sendUnacked = response;
        while (this.inFlight.length > 0 && seqLe(this.inFlight[0].end, response)) {
          const done = this.inFlight.shift()!;
          this.inFlightBytes -= done.payload.length;
        }
        advanced = true;
      }
      if (advanced || windowGrew) this.progressWake?.();
    }
    const payload = packet.subarray(start);
    if (payload.length || flags & fin) {
      const inOrder = sequence === this.nextReceive;
      if (inOrder) {
        this.nextReceive = (sequence + payload.length + Number(Boolean(flags & fin))) >>> 0;
        this.input.push(payload);
        this.unackedBytes += payload.length;
        this.unackedSegments++;
        if (flags & (push | fin) || this.unackedSegments >= 4 || this.unackedBytes >= 65_536) {
          await this.flushAck();
        } else if (!this.ackTimer) {
          this.ackTimer = setTimeout(() => {
            this.ackTimer = undefined;
            if (!this.closed.signal.aborted && this.tunnel.active && (this.unackedSegments > 0 || this.unackedBytes > 0)) {
              void this.flushAck().catch(() => {});
            }
          }, 4);
        }
      } else {
        await this.flushAck();
      }
      if (inOrder && flags & fin) this.fail(new Error('The iPhone closed its TCP service.'));
    }
  }

  fail(error: Error) {
    this.clearAckTimer();
    this.closed.abort(error);
    this.input.end(error);
    this.tunnel.forget(this);
  }

  close() {
    if (this.closed.signal.aborted) return;
    if (this.nextReceive !== undefined && this.tunnel.active) void this.packet(rst | ack, Buffer.alloc(0)).catch(() => {});
    this.fail(new Error('The iPhone TCP service closed.'));
  }
}
