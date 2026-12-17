import http from 'node:http';
import https from 'node:https';

import { discoverNetworkDevices } from '../discovery';
import {
  escapeXml,
  extractXmlTag,
  fetchWithTimeout,
  formatDlnaTime,
  parseDlnaTime,
  sanitizeDeviceText,
} from '../network';

import type {
  CastDevice,
  CastDeviceAdapter,
  CastTrack,
  DeviceCapabilities,
  PlaybackState,
  PreparedMedia,
  RemotePlaybackStatus,
} from '../types';

const AV_TRANSPORT_SERVICE = 'urn:schemas-upnp-org:service:AVTransport:1';
const RENDERING_CONTROL_SERVICE =
  'urn:schemas-upnp-org:service:RenderingControl:1';
const CONNECTION_MANAGER_SERVICE =
  'urn:schemas-upnp-org:service:ConnectionManager:1';

const sleep = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

const buildSoapEnvelope = (
  serviceType: string,
  action: string,
  bodyXml: string,
): string =>
  '<?xml version="1.0" encoding="utf-8"?>' +
  '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">' +
  '<s:Body>' +
  `<u:${action} xmlns:u="${serviceType}">${bodyXml}</u:${action}>` +
  '</s:Body>' +
  '</s:Envelope>';

// Embedded UPnP/1.0 stacks (such as Intel MicroStack) have tiny single-threaded
// socket tables and can deadlock under concurrent Keep-Alive connections.
// Serialize every SOAP call per host via a lightweight FIFO promise queue and force immediate TCP close (agent: false).
const hostSoapQueues = new Map<string, Promise<void>>();

const runExclusiveForHost = async <T>(
  controlUrl: string,
  task: () => Promise<T>,
): Promise<T> => {
  let hostKey = controlUrl;
  try {
    hostKey = new URL(controlUrl).host;
  } catch {
    // Fallback to raw URL
  }
  const previous = hostSoapQueues.get(hostKey) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => current);
  hostSoapQueues.set(hostKey, tail);

  await previous;
  try {
    return await task();
  } finally {
    release();
    if (hostSoapQueues.get(hostKey) === tail) {
      hostSoapQueues.delete(hostKey);
    }
  }
};

const rawHttpPostClose = (
  controlUrl: string,
  headers: Record<string, string>,
  body: string,
  timeoutMs: number,
): Promise<{ status: number; text: string }> =>
  new Promise((resolve, reject) => {
    const parsed = new URL(controlUrl);
    const transport = parsed.protocol === 'https:' ? https : http;
    const payload = Buffer.from(body, 'utf8');
    let settled = false;

    const req = transport.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
        path: `${parsed.pathname}${parsed.search}`,
        method: 'POST',
        agent: false,
        headers: {
          ...headers,
          'Content-Length': String(payload.byteLength),
          'Connection': 'close',
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve({
            status: res.statusCode ?? 0,
            text: Buffer.concat(chunks).toString('utf8'),
          });
        });
        res.on('error', (err) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(err);
        });
      },
    );

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      req.destroy();
      const timeoutErr = new Error(
        `UPnP SOAP request timed out after ${timeoutMs}ms`,
      );
      timeoutErr.name = 'AbortError';
      reject(timeoutErr);
    }, timeoutMs);

    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });

    req.end(payload);
  });

const sendSoapAction = async (
  controlUrl: string,
  serviceType: string,
  action: string,
  bodyXml: string,
  timeoutMs = 3500,
): Promise<string> => {
  const envelope = buildSoapEnvelope(serviceType, action, bodyXml);
  return await runExclusiveForHost(controlUrl, async () => {
    const { status, text: responseText } = await rawHttpPostClose(
      controlUrl,
      {
        'Content-Type': 'text/xml; charset="utf-8"',
        'SOAPACTION': `"${serviceType}#${action}"`,
      },
      envelope,
      timeoutMs,
    );

    if (status < 200 || status >= 300) {
      const errorDesc =
        extractXmlTag(responseText, 'errorDescription') ??
        extractXmlTag(responseText, 'faultstring') ??
        `HTTP ${status}`;
      throw new Error(`UPnP ${action} failed: ${errorDesc}`);
    }
    return responseText;
  });
};

export const buildDidlLiteMetadata = (
  track: CastTrack,
  media: PreparedMedia,
): string => {
  const durationAttr =
    track.durationSec > 0
      ? ` duration="${formatDlnaTime(track.durationSec)}"`
      : '';
  const sizeAttr =
    typeof media.contentLength === 'number' && media.contentLength > 0
      ? ` size="${media.contentLength}"`
      : '';
  const safeTitle = sanitizeDeviceText(track.title) || 'Pear Desktop';
  const safeArtist = sanitizeDeviceText(track.artist) || 'Unknown Artist';
  const albumName = sanitizeDeviceText(track.album ?? '') || 'Pear Desktop';
  const genreName = sanitizeDeviceText(track.genre ?? '') || 'Music';
  const artUrl = media.albumArtUrl || track.thumbnailUrl;

  const trackNumberXml =
    typeof track.trackNumber === 'number' && track.trackNumber > 0
      ? `<upnp:originalTrackNumber>${track.trackNumber}</upnp:originalTrackNumber>`
      : '';
  const artXml = artUrl
    ? `<upnp:albumArtURI>${escapeXml(artUrl)}</upnp:albumArtURI>`
    : '';

  const protocolInfo = `http-get:*:${media.mimeType}:${media.dlnaFeatures}`;

  return (
    '<DIDL-Lite xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/" ' +
    'xmlns:dc="http://purl.org/dc/elements/1.1/" ' +
    'xmlns:upnp="urn:schemas-upnp-org:metadata-1-0/upnp/">' +
    `<item id="${escapeXml(track.videoId)}" parentID="0" restricted="1">` +
    `<dc:title>${escapeXml(safeTitle)}</dc:title>` +
    `<dc:creator>${escapeXml(safeArtist)}</dc:creator>` +
    `<upnp:artist>${escapeXml(safeArtist)}</upnp:artist>` +
    `<upnp:album>${escapeXml(albumName)}</upnp:album>` +
    `<upnp:genre>${escapeXml(genreName)}</upnp:genre>` +
    trackNumberXml +
    artXml +
    '<upnp:class>object.item.audioItem.musicTrack</upnp:class>' +
    `<res protocolInfo="${escapeXml(protocolInfo)}"${durationAttr}${sizeAttr}>${escapeXml(media.url)}</res>` +
    '</item>' +
    '</DIDL-Lite>'
  );
};

interface FsapiSession {
  sid: string;
  volumeSteps: number;
}

export class DlnaFsapiAdapter implements CastDeviceAdapter {
  public readonly protocol = 'dlna' as const;
  private fsapiSessions = new Map<string, FsapiSession>();
  private lastStopAtMs = new Map<string, number>();

  private async fsapiCall(
    baseUrl: string,
    pin: string,
    path: string,
    sid?: string,
    timeoutMs = 2500,
  ): Promise<string> {
    const separator = path.includes('?') ? '&' : '?';
    const sidParam = sid ? `&sid=${encodeURIComponent(sid)}` : '';
    const url = `${baseUrl}/${path}${separator}pin=${encodeURIComponent(pin)}${sidParam}`;
    const res = await fetchWithTimeout(url, {}, timeoutMs);
    if (!res.ok) {
      throw new Error(`FSAPI ${path} failed with HTTP ${res.status}`);
    }
    return await res.text();
  }

  private async ensureFsapiSession(
    device: CastDevice,
  ): Promise<FsapiSession | null> {
    if (!device.fsapi) return null;
    const cached = this.fsapiSessions.get(device.id);
    if (cached) return cached;

    try {
      const xml = await this.fsapiCall(
        device.fsapi.baseUrl,
        device.fsapi.pin,
        'CREATE_SESSION',
      );
      const sid = extractXmlTag(xml, 'sessionId');
      if (!sid) return null;

      let volumeSteps = 32;
      try {
        const stepsXml = await this.fsapiCall(
          device.fsapi.baseUrl,
          device.fsapi.pin,
          'GET/netRemote.sys.caps.volumeSteps',
          sid,
        );
        const parsed = Number(extractXmlTag(stepsXml, 'u8'));
        if (Number.isFinite(parsed) && parsed > 1) {
          volumeSteps = parsed;
        }
      } catch {
        // Default 32 steps is standard across Frontier Silicon radios
      }

      const session: FsapiSession = { sid, volumeSteps };
      this.fsapiSessions.set(device.id, session);
      return session;
    } catch {
      return null;
    }
  }

  private async switchFsapiToUpnpModeIfNeeded(
    device: CastDevice,
    session: FsapiSession,
  ): Promise<void> {
    if (!device.fsapi) return;
    try {
      const modesXml = await this.fsapiCall(
        device.fsapi.baseUrl,
        device.fsapi.pin,
        'LIST_GET_NEXT/netRemote.sys.caps.validModes/-1?maxItems=20',
        session.sid,
      );
      const itemRegex = /<item\s+key="(\d+)">([\s\S]*?)<\/item>/gi;
      let mpKey: string | null = null;
      let fallbackSelectableKey: string | null = null;

      for (const match of modesXml.matchAll(itemRegex)) {
        const key = match[1];
        const body = match[2];
        const selectableMatch =
          /<field\s+name="selectable">[\s\S]*?<u8>(\d+)<\/u8>/i.exec(body);
        if (selectableMatch?.[1] === '0') continue;

        const idMatch =
          /<field\s+name="id">[\s\S]*?<c8_array>([\s\S]*?)<\/c8_array>/i.exec(
            body,
          );
        const labelMatch =
          /<field\s+name="label">[\s\S]*?<c8_array>([\s\S]*?)<\/c8_array>/i.exec(
            body,
          );
        const modeId = (idMatch?.[1] ?? '').toUpperCase();
        const modeLabel = (labelMatch?.[1] ?? '').toLowerCase();

        if (
          modeId === 'MP' ||
          modeLabel.includes('upnp') ||
          modeLabel.includes('music player') ||
          modeLabel.includes('archiwum') ||
          modeLabel.includes('odtwarzacz')
        ) {
          mpKey = key;
        } else if (!fallbackSelectableKey && modeId !== 'SPOTIFY') {
          fallbackSelectableKey = key;
        }
      }

      const targetKey = mpKey ?? fallbackSelectableKey;
      if (!targetKey) return;

      const currentModeXml = await this.fsapiCall(
        device.fsapi.baseUrl,
        device.fsapi.pin,
        'GET/netRemote.sys.mode',
        session.sid,
      );
      const currentMode = extractXmlTag(currentModeXml, 'u32');
      if (currentMode !== targetKey) {
        await this.fsapiCall(
          device.fsapi.baseUrl,
          device.fsapi.pin,
          `SET/netRemote.sys.mode?value=${targetKey}`,
          session.sid,
        );
        await sleep(700);
      }
    } catch {
      // Some Frontier firmwares auto-switch on SetAVTransportURI; ignore non-fatal FSAPI errors
    }
  }

  public async ensureReady(device: CastDevice): Promise<void> {
    if (!device.fsapi) return;

    const session = await this.ensureFsapiSession(device);
    if (!session) return;

    try {
      const powerXml = await this.fsapiCall(
        device.fsapi.baseUrl,
        device.fsapi.pin,
        'GET/netRemote.sys.power',
        session.sid,
      );
      const isPoweredOn = extractXmlTag(powerXml, 'u8') === '1';

      if (!isPoweredOn) {
        await this.fsapiCall(
          device.fsapi.baseUrl,
          device.fsapi.pin,
          'SET/netRemote.sys.power?value=1',
          session.sid,
        );
        device.standby = false;

        // Wait up to 4s for Frontier Silicon module to wake its UPnP AVTransport stack
        for (let attempt = 0; attempt < 8; attempt++) {
          await sleep(500);
          const checkXml = await this.fsapiCall(
            device.fsapi.baseUrl,
            device.fsapi.pin,
            'GET/netRemote.sys.power',
            session.sid,
          ).catch(() => '');
          if (extractXmlTag(checkXml, 'u8') === '1') {
            await sleep(700);
            break;
          }
        }
      }
    } catch {
      this.fsapiSessions.delete(device.id);
    }

    // If the radio was discovered in standby without its UPnP descriptor, re-discover its AVTransport URL now
    if (!device.dlna?.avTransportUrl) {
      const refreshed = await discoverNetworkDevices(device.fsapi.pin, 2000);
      const match = refreshed.find(
        (candidate) =>
          candidate.protocol === 'dlna' &&
          candidate.host === device.host &&
          candidate.dlna?.avTransportUrl,
      );
      if (match?.dlna) {
        device.dlna = match.dlna;
        device.capabilities.seek = true;
      }
    }
  }

  public async probeCapabilities(
    device: CastDevice,
  ): Promise<Partial<DeviceCapabilities>> {
    const cmUrl = device.dlna?.connectionManagerUrl;
    if (!cmUrl) return {};

    try {
      const xml = await sendSoapAction(
        cmUrl,
        CONNECTION_MANAGER_SERVICE,
        'GetProtocolInfo',
        '',
        2000,
      );
      const sink = (extractXmlTag(xml, 'Sink') ?? '').toLowerCase();
      if (!sink) return {};

      return {
        mp3: sink.includes('audio/mpeg') || sink.includes('audio/mp3'),
        aac:
          sink.includes('audio/mp4') ||
          sink.includes('audio/aac') ||
          sink.includes('audio/m4a'),
        flac: sink.includes('audio/flac') || sink.includes('audio/x-flac'),
        wav: sink.includes('audio/wav') || sink.includes('audio/l16'),
        opus: sink.includes('audio/opus') || sink.includes('audio/webm'),
      };
    } catch {
      return {};
    }
  }

  private getAvTransportUrl(device: CastDevice): string {
    const url = device.dlna?.avTransportUrl;
    if (!url) {
      throw new Error(
        `Device "${device.name}" has no UPnP AVTransport endpoint available.`,
      );
    }
    return url;
  }

  public async loadAndPlay(
    device: CastDevice,
    track: CastTrack,
    media: PreparedMedia,
    startSec: number,
  ): Promise<void> {
    const avUrl = this.getAvTransportUrl(device);
    const didl = buildDidlLiteMetadata(track, media);

    const pushStream = async () => {
      // Ensure Frontier Silicon's NSPlayer has had >= 600ms since Stop to tear down
      // its previous HTTP socket and audio DSP pipeline before receiving SetAVTransportURI.
      const lastStop = this.lastStopAtMs.get(device.id) ?? 0;
      const elapsedSinceStop = Date.now() - lastStop;
      if (elapsedSinceStop > 3000) {
        await sendSoapAction(
          avUrl,
          AV_TRANSPORT_SERVICE,
          'Stop',
          '<InstanceID>0</InstanceID>',
          2500,
        ).catch(() => {});
        this.lastStopAtMs.set(device.id, Date.now());
        await sleep(600);
      } else if (elapsedSinceStop < 600) {
        await sleep(600 - elapsedSinceStop);
      }

      await sendSoapAction(
        avUrl,
        AV_TRANSPORT_SERVICE,
        'SetAVTransportURI',
        '<InstanceID>0</InstanceID>' +
          `<CurrentURI>${escapeXml(media.url)}</CurrentURI>` +
          `<CurrentURIMetaData>${escapeXml(didl)}</CurrentURIMetaData>`,
        8000,
      );

      // Give embedded UPnP renderers a brief breather to parse DIDL-Lite & probe headers before Play
      await sleep(250);

      await sendSoapAction(
        avUrl,
        AV_TRANSPORT_SERVICE,
        'Play',
        '<InstanceID>0</InstanceID><Speed>1</Speed>',
        8000,
      );
    };

    try {
      await pushStream();
    } catch (firstError) {
      // On some Frontier Silicon radios, switching explicitly to DMR/UPnP mode resolves rejected SetAVTransportURI
      if (device.fsapi) {
        const session = await this.ensureFsapiSession(device);
        if (session) {
          await this.switchFsapiToUpnpModeIfNeeded(device, session);
          await pushStream();
        } else {
          throw firstError;
        }
      } else {
        throw firstError;
      }
    }

    if (startSec > 2) {
      // Wait briefly until renderer enters PLAYING before issuing REL_TIME Seek
      for (let i = 0; i < 6; i++) {
        await sleep(350);
        const status = await this.getStatus(device).catch(() => null);
        if (status?.state === 'PLAYING') {
          await this.seek(device, startSec).catch(() => {});
          break;
        }
      }
    }
  }

  public async play(device: CastDevice): Promise<void> {
    await sendSoapAction(
      this.getAvTransportUrl(device),
      AV_TRANSPORT_SERVICE,
      'Play',
      '<InstanceID>0</InstanceID><Speed>1</Speed>',
    );
  }

  public async pause(device: CastDevice): Promise<void> {
    await sendSoapAction(
      this.getAvTransportUrl(device),
      AV_TRANSPORT_SERVICE,
      'Pause',
      '<InstanceID>0</InstanceID>',
    );
  }

  public async stop(device: CastDevice): Promise<void> {
    await sendSoapAction(
      this.getAvTransportUrl(device),
      AV_TRANSPORT_SERVICE,
      'Stop',
      '<InstanceID>0</InstanceID>',
      2500,
    );
    this.lastStopAtMs.set(device.id, Date.now());
  }

  public async seek(device: CastDevice, positionSec: number): Promise<void> {
    await sendSoapAction(
      this.getAvTransportUrl(device),
      AV_TRANSPORT_SERVICE,
      'Seek',
      `<InstanceID>0</InstanceID><Unit>REL_TIME</Unit><Target>${formatDlnaTime(positionSec)}</Target>`,
    );
  }

  public async setVolume(device: CastDevice, volume: number): Promise<void> {
    const clamped = Math.max(0, Math.min(100, Math.round(volume)));

    // Prefer FSAPI (port 80) on Frontier Silicon devices so volume dragging never contends with UPnP port 8080
    if (device.fsapi) {
      const session = await this.ensureFsapiSession(device);
      if (session) {
        try {
          const step = Math.round((clamped / 100) * (session.volumeSteps - 1));
          await this.fsapiCall(
            device.fsapi.baseUrl,
            device.fsapi.pin,
            `SET/netRemote.sys.audio.volume?value=${step}`,
            session.sid,
          );
          return;
        } catch {
          // Fall through to UPnP RenderingControl
        }
      }
    }

    if (device.dlna?.renderingControlUrl) {
      await sendSoapAction(
        device.dlna.renderingControlUrl,
        RENDERING_CONTROL_SERVICE,
        'SetVolume',
        `<InstanceID>0</InstanceID><Channel>Master</Channel><DesiredVolume>${clamped}</DesiredVolume>`,
        2500,
      );
    }
  }

  public async setMute(device: CastDevice, muted: boolean): Promise<void> {
    if (device.fsapi) {
      const session = await this.ensureFsapiSession(device);
      if (session) {
        try {
          await this.fsapiCall(
            device.fsapi.baseUrl,
            device.fsapi.pin,
            `SET/netRemote.sys.audio.mute?value=${muted ? 1 : 0}`,
            session.sid,
          );
          return;
        } catch {
          // Fall through to UPnP RenderingControl
        }
      }
    }

    if (device.dlna?.renderingControlUrl) {
      await sendSoapAction(
        device.dlna.renderingControlUrl,
        RENDERING_CONTROL_SERVICE,
        'SetMute',
        `<InstanceID>0</InstanceID><Channel>Master</Channel><DesiredMute>${muted ? 1 : 0}</DesiredMute>`,
        2500,
      );
    }
  }

  public async getStatus(device: CastDevice): Promise<RemotePlaybackStatus> {
    const avUrl = this.getAvTransportUrl(device);

    // Run UPnP SOAP queries strictly sequentially (never Promise.all) to protect Intel MicroStack
    const transportXml = await sendSoapAction(
      avUrl,
      AV_TRANSPORT_SERVICE,
      'GetTransportInfo',
      '<InstanceID>0</InstanceID>',
      2500,
    );
    const positionXml = await sendSoapAction(
      avUrl,
      AV_TRANSPORT_SERVICE,
      'GetPositionInfo',
      '<InstanceID>0</InstanceID>',
      2500,
    );
    const volumeResult = await this.getVolumeSafe(device);

    const rawState = (
      extractXmlTag(transportXml, 'CurrentTransportState') ?? 'STOPPED'
    ).toUpperCase();

    let state: PlaybackState = 'STOPPED';
    if (rawState === 'PLAYING') state = 'PLAYING';
    else if (rawState === 'PAUSED_PLAYBACK') state = 'PAUSED';
    else if (rawState === 'TRANSITIONING') state = 'BUFFERING';
    else if (rawState === 'NO_MEDIA_PRESENT') state = 'IDLE';

    const positionSec = parseDlnaTime(extractXmlTag(positionXml, 'RelTime'));
    const durationSec = parseDlnaTime(
      extractXmlTag(positionXml, 'TrackDuration'),
    );
    const trackUri = extractXmlTag(positionXml, 'TrackURI') ?? undefined;

    return {
      state,
      positionSec,
      durationSec,
      volume: volumeResult?.volume,
      muted: volumeResult?.muted,
      trackUri,
    };
  }

  private async getVolumeSafe(
    device: CastDevice,
  ): Promise<{ volume: number; muted: boolean } | null> {
    // Prefer FSAPI (port 80) on Frontier Silicon devices so volume polling never hits UPnP port 8080
    if (device.fsapi) {
      const session = await this.ensureFsapiSession(device);
      if (session) {
        try {
          const volXml = await this.fsapiCall(
            device.fsapi.baseUrl,
            device.fsapi.pin,
            'GET/netRemote.sys.audio.volume',
            session.sid,
            1500,
          );
          const muteXml = await this.fsapiCall(
            device.fsapi.baseUrl,
            device.fsapi.pin,
            'GET/netRemote.sys.audio.mute',
            session.sid,
            1500,
          ).catch(() => '');
          const step = Number(extractXmlTag(volXml, 'u8'));
          const muteVal = extractXmlTag(muteXml, 'u8');
          if (Number.isFinite(step)) {
            return {
              volume: Math.round((step / (session.volumeSteps - 1)) * 100),
              muted: muteVal === '1',
            };
          }
        } catch {
          // Fall through to UPnP RenderingControl
        }
      }
    }

    if (device.dlna?.renderingControlUrl) {
      try {
        const volXml = await sendSoapAction(
          device.dlna.renderingControlUrl,
          RENDERING_CONTROL_SERVICE,
          'GetVolume',
          '<InstanceID>0</InstanceID><Channel>Master</Channel>',
          1500,
        );
        const muteXml = await sendSoapAction(
          device.dlna.renderingControlUrl,
          RENDERING_CONTROL_SERVICE,
          'GetMute',
          '<InstanceID>0</InstanceID><Channel>Master</Channel>',
          1500,
        ).catch(() => '');
        const volume = Number(extractXmlTag(volXml, 'CurrentVolume'));
        const muteRaw = extractXmlTag(muteXml, 'CurrentMute');
        if (Number.isFinite(volume)) {
          return {
            volume: Math.max(0, Math.min(100, volume)),
            muted: muteRaw === '1' || muteRaw?.toLowerCase() === 'true',
          };
        }
      } catch {
        return null;
      }
    }

    return null;
  }

  public disconnect(device: CastDevice): Promise<void> {
    this.fsapiSessions.delete(device.id);
    return Promise.resolve();
  }
}
