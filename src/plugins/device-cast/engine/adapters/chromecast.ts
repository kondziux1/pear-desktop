import tls from 'node:tls';

import type {
  CastDevice,
  CastDeviceAdapter,
  CastTrack,
  PlaybackState,
  PreparedMedia,
  RemotePlaybackStatus,
} from '../types';

const NS_CONNECTION = 'urn:x-cast:com.google.cast.tp.connection';
const NS_HEARTBEAT = 'urn:x-cast:com.google.cast.tp.heartbeat';
const NS_RECEIVER = 'urn:x-cast:com.google.cast.receiver';
const NS_MEDIA = 'urn:x-cast:com.google.cast.media';

const DEFAULT_MEDIA_RECEIVER_APP_ID = 'CC1AD845';
const SENDER_ID = 'sender-pear-cast';
const RECEIVER_ID = 'receiver-0';

interface CastMessage {
  sourceId: string;
  destinationId: string;
  namespace: string;
  payloadUtf8: string;
}

const encodeVarint = (value: number): Buffer => {
  const bytes: number[] = [];
  let v = value >>> 0;
  while (v >= 0x80) {
    bytes.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  bytes.push(v);
  return Buffer.from(bytes);
};

const encodeTagString = (fieldNumber: number, text: string): Buffer => {
  const payload = Buffer.from(text, 'utf8');
  const tag = encodeVarint((fieldNumber << 3) | 2);
  const length = encodeVarint(payload.length);
  return Buffer.concat([tag, length, payload]);
};

const encodeCastMessage = (msg: CastMessage): Buffer => {
  const parts: Buffer[] = [
    Buffer.from([0x08, 0x00]), // field 1: protocol_version = CASTV2_1_0 (0)
    encodeTagString(2, msg.sourceId),
    encodeTagString(3, msg.destinationId),
    encodeTagString(4, msg.namespace),
    Buffer.from([0x28, 0x00]), // field 5: payload_type = STRING (0)
    encodeTagString(6, msg.payloadUtf8),
  ];
  const body = Buffer.concat(parts);
  const frame = Buffer.alloc(4 + body.length);
  frame.writeUInt32BE(body.length, 0);
  body.copy(frame, 4);
  return frame;
};

const readVarint = (
  buf: Buffer,
  start: number,
): { value: number; next: number } | null => {
  let value = 0;
  let shift = 0;
  let cursor = start;
  while (cursor < buf.length && shift < 35) {
    const byte = buf[cursor++];
    value |= (byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) {
      return { value: value >>> 0, next: cursor };
    }
    shift += 7;
  }
  return null;
};

const decodeCastMessage = (buf: Buffer): CastMessage | null => {
  let cursor = 0;
  let sourceId = '';
  let destinationId = '';
  let namespace = '';
  let payloadUtf8 = '';

  while (cursor < buf.length) {
    const tag = readVarint(buf, cursor);
    if (!tag) return null;
    cursor = tag.next;
    const fieldNumber = tag.value >>> 3;
    const wireType = tag.value & 0x07;

    if (wireType === 0) {
      const val = readVarint(buf, cursor);
      if (!val) return null;
      cursor = val.next;
    } else if (wireType === 2) {
      const len = readVarint(buf, cursor);
      if (!len || len.next + len.value > buf.length) return null;
      const slice = buf.subarray(len.next, len.next + len.value);
      cursor = len.next + len.value;

      if (fieldNumber === 2) sourceId = slice.toString('utf8');
      else if (fieldNumber === 3) destinationId = slice.toString('utf8');
      else if (fieldNumber === 4) namespace = slice.toString('utf8');
      else if (fieldNumber === 6) payloadUtf8 = slice.toString('utf8');
    } else {
      return null;
    }
  }

  return { sourceId, destinationId, namespace, payloadUtf8 };
};

interface CastPayload {
  type?: string;
  requestId?: number;
  status?:
    | {
        applications?: { appId?: string; transportId?: string }[];
        volume?: { level?: number; muted?: boolean };
      }
    | {
        mediaSessionId?: number;
        playerState?: string;
        currentTime?: number;
        media?: { duration?: number; contentId?: string };
        volume?: { level?: number; muted?: boolean };
      }[];
}

class CastV2Connection {
  private socket: tls.TLSSocket | null = null;
  private readBuffer: Buffer = Buffer.alloc(0);
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private nextRequestId = 1;
  private pending = new Map<
    number,
    {
      resolve: (payload: CastPayload) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();

  public transportId: string | null = null;
  public mediaSessionId: number | null = null;
  public lastStatus: RemotePlaybackStatus = {
    state: 'IDLE',
    positionSec: 0,
    durationSec: 0,
  };
  private lastReceiverVolume = 100;
  private lastReceiverMuted = false;

  public readonly host: string;
  public readonly port: number;

  constructor(host: string, port: number) {
    this.host = host;
    this.port = port;
  }

  public isConnected(): boolean {
    return this.socket !== null && !this.socket.destroyed;
  }

  public async connect(): Promise<void> {
    if (this.isConnected()) return;

    await new Promise<void>((resolve, reject) => {
      const socket = tls.connect(
        {
          host: this.host,
          port: this.port,
          rejectUnauthorized: false,
          timeout: 4000,
        },
        () => {
          this.socket = socket;
          this.send(RECEIVER_ID, NS_CONNECTION, { type: 'CONNECT' });
          this.startHeartbeat();
          resolve();
        },
      );

      socket.on('data', (chunk: Buffer) => this.handleData(chunk));
      socket.once('error', (err) => {
        this.cleanup();
        reject(err);
      });
      socket.once('timeout', () => {
        socket.destroy();
        this.cleanup();
        reject(
          new Error(`CastV2 connection timeout (${this.host}:${this.port})`),
        );
      });
      socket.on('close', () => {
        this.cleanup();
      });
    });
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      if (!this.isConnected()) {
        this.stopHeartbeat();
        return;
      }
      this.send(RECEIVER_ID, NS_HEARTBEAT, { type: 'PING' });
    }, 5000);
    this.heartbeatTimer.unref?.();
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private handleData(chunk: Buffer): void {
    this.readBuffer =
      this.readBuffer.length === 0
        ? chunk
        : Buffer.concat([this.readBuffer, chunk]);

    while (this.readBuffer.length >= 4) {
      const frameLength = this.readBuffer.readUInt32BE(0);
      if (this.readBuffer.length < 4 + frameLength) break;

      const body = this.readBuffer.subarray(4, 4 + frameLength);
      this.readBuffer = this.readBuffer.subarray(4 + frameLength);

      const decoded = decodeCastMessage(body);
      if (!decoded || !decoded.payloadUtf8) continue;

      let payload: CastPayload;
      try {
        payload = JSON.parse(decoded.payloadUtf8) as CastPayload;
      } catch {
        continue;
      }

      if (decoded.namespace === NS_HEARTBEAT && payload.type === 'PING') {
        this.send(decoded.sourceId, NS_HEARTBEAT, { type: 'PONG' });
        continue;
      }

      this.updateCachedState(decoded.namespace, payload);

      if (typeof payload.requestId === 'number') {
        const entry = this.pending.get(payload.requestId);
        if (entry) {
          clearTimeout(entry.timer);
          this.pending.delete(payload.requestId);
          entry.resolve(payload);
        }
      }
    }
  }

  private updateCachedState(namespace: string, payload: CastPayload): void {
    if (
      namespace === NS_RECEIVER &&
      payload.type === 'RECEIVER_STATUS' &&
      payload.status &&
      !Array.isArray(payload.status)
    ) {
      const vol = payload.status.volume;
      if (typeof vol?.level === 'number') {
        this.lastReceiverVolume = Math.round(vol.level * 100);
      }
      if (typeof vol?.muted === 'boolean') {
        this.lastReceiverMuted = vol.muted;
      }

      const app = payload.status.applications?.find(
        (candidate) => candidate.appId === DEFAULT_MEDIA_RECEIVER_APP_ID,
      );
      if (app?.transportId) {
        this.transportId = app.transportId;
      }
    }

    if (
      namespace === NS_MEDIA &&
      payload.type === 'MEDIA_STATUS' &&
      Array.isArray(payload.status)
    ) {
      const mediaStatus = payload.status[0];
      if (!mediaStatus) {
        this.lastStatus = {
          state: 'IDLE',
          positionSec: 0,
          durationSec: 0,
          volume: this.lastReceiverVolume,
          muted: this.lastReceiverMuted,
        };
        return;
      }

      if (typeof mediaStatus.mediaSessionId === 'number') {
        this.mediaSessionId = mediaStatus.mediaSessionId;
      }

      let state: PlaybackState = 'STOPPED';
      switch (mediaStatus.playerState) {
        case 'PLAYING':
          state = 'PLAYING';
          break;
        case 'PAUSED':
          state = 'PAUSED';
          break;
        case 'BUFFERING':
          state = 'BUFFERING';
          break;
        case 'IDLE':
          state = 'STOPPED';
          break;
      }

      this.lastStatus = {
        state,
        positionSec: mediaStatus.currentTime ?? 0,
        durationSec: mediaStatus.media?.duration ?? 0,
        volume: this.lastReceiverVolume,
        muted: this.lastReceiverMuted,
        trackUri: mediaStatus.media?.contentId,
      };
    }
  }

  public send(
    destinationId: string,
    namespace: string,
    payload: Record<string, unknown>,
  ): void {
    if (!this.socket || this.socket.destroyed) return;
    const frame = encodeCastMessage({
      sourceId: SENDER_ID,
      destinationId,
      namespace,
      payloadUtf8: JSON.stringify(payload),
    });
    this.socket.write(frame);
  }

  public request(
    destinationId: string,
    namespace: string,
    payload: Record<string, unknown>,
    timeoutMs = 5000,
  ): Promise<CastPayload> {
    const requestId = this.nextRequestId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new Error(`CastV2 request timeout (${namespace})`));
      }, timeoutMs);

      this.pending.set(requestId, { resolve, reject, timer });
      this.send(destinationId, namespace, { ...payload, requestId });
    });
  }

  public async ensureMediaTransport(): Promise<string> {
    await this.connect();
    if (!this.transportId) {
      const res = await this.request(RECEIVER_ID, NS_RECEIVER, {
        type: 'LAUNCH',
        appId: DEFAULT_MEDIA_RECEIVER_APP_ID,
      });
      if (res.status && !Array.isArray(res.status)) {
        const app = res.status.applications?.find(
          (candidate) => candidate.appId === DEFAULT_MEDIA_RECEIVER_APP_ID,
        );
        if (app?.transportId) {
          this.transportId = app.transportId;
        }
      }
      if (!this.transportId) {
        throw new Error('Failed to launch DefaultMediaReceiver on Chromecast');
      }
      this.send(this.transportId, NS_CONNECTION, { type: 'CONNECT' });
    }
    return this.transportId;
  }

  public cleanup(): void {
    this.stopHeartbeat();
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error('CastV2 connection closed'));
    }
    this.pending.clear();
    if (this.socket && !this.socket.destroyed) {
      this.socket.destroy();
    }
    this.socket = null;
    this.transportId = null;
    this.mediaSessionId = null;
    this.readBuffer = Buffer.alloc(0);
  }
}

export class GoogleCastAdapter implements CastDeviceAdapter {
  public readonly protocol = 'cast' as const;
  private connections = new Map<string, CastV2Connection>();

  private getConnection(device: CastDevice): CastV2Connection {
    let conn = this.connections.get(device.id);
    if (!conn || conn.host !== device.host || conn.port !== device.port) {
      conn?.cleanup();
      conn = new CastV2Connection(device.host, device.port || 8009);
      this.connections.set(device.id, conn);
    }
    return conn;
  }

  public async loadAndPlay(
    device: CastDevice,
    track: CastTrack,
    media: PreparedMedia,
    startSec: number,
  ): Promise<void> {
    const conn = this.getConnection(device);
    const transportId = await conn.ensureMediaTransport();

    await conn.request(transportId, NS_MEDIA, {
      type: 'LOAD',
      autoplay: true,
      currentTime: Math.max(0, startSec),
      media: {
        contentId: media.url,
        streamType: 'BUFFERED',
        contentType: media.mimeType,
        duration: track.durationSec > 0 ? track.durationSec : undefined,
        metadata: {
          metadataType: 3, // MusicTrackMediaMetadata
          title: track.title,
          artist: track.artist,
          albumName: track.album ?? '',
          images: track.thumbnailUrl ? [{ url: track.thumbnailUrl }] : [],
        },
      },
    });
  }

  public async play(device: CastDevice): Promise<void> {
    const conn = this.getConnection(device);
    if (!conn.transportId || conn.mediaSessionId === null) return;
    await conn.request(conn.transportId, NS_MEDIA, {
      type: 'PLAY',
      mediaSessionId: conn.mediaSessionId,
    });
  }

  public async pause(device: CastDevice): Promise<void> {
    const conn = this.getConnection(device);
    if (!conn.transportId || conn.mediaSessionId === null) return;
    await conn.request(conn.transportId, NS_MEDIA, {
      type: 'PAUSE',
      mediaSessionId: conn.mediaSessionId,
    });
  }

  public async stop(device: CastDevice): Promise<void> {
    const conn = this.getConnection(device);
    if (!conn.transportId || conn.mediaSessionId === null) return;
    await conn.request(conn.transportId, NS_MEDIA, {
      type: 'STOP',
      mediaSessionId: conn.mediaSessionId,
    });
  }

  public async seek(device: CastDevice, positionSec: number): Promise<void> {
    const conn = this.getConnection(device);
    if (!conn.transportId || conn.mediaSessionId === null) return;
    await conn.request(conn.transportId, NS_MEDIA, {
      type: 'SEEK',
      mediaSessionId: conn.mediaSessionId,
      currentTime: Math.max(0, positionSec),
    });
  }

  public async setVolume(device: CastDevice, volume: number): Promise<void> {
    const conn = this.getConnection(device);
    await conn.connect();
    const level = Math.max(0, Math.min(1, volume / 100));
    await conn.request(RECEIVER_ID, NS_RECEIVER, {
      type: 'SET_VOLUME',
      volume: { level },
    });
  }

  public async setMute(device: CastDevice, muted: boolean): Promise<void> {
    const conn = this.getConnection(device);
    await conn.connect();
    await conn.request(RECEIVER_ID, NS_RECEIVER, {
      type: 'SET_VOLUME',
      volume: { muted },
    });
  }

  public async getStatus(device: CastDevice): Promise<RemotePlaybackStatus> {
    const conn = this.getConnection(device);
    if (!conn.isConnected() || !conn.transportId) {
      return conn.lastStatus;
    }
    await conn
      .request(conn.transportId, NS_MEDIA, { type: 'GET_STATUS' }, 2500)
      .catch(() => {});
    return conn.lastStatus;
  }

  public disconnect(device: CastDevice): Promise<void> {
    const conn = this.connections.get(device.id);
    if (conn) {
      conn.cleanup();
      this.connections.delete(device.id);
    }
    return Promise.resolve();
  }
}
