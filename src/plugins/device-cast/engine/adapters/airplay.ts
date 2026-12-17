import { fetchWithTimeout } from '../network';

import type {
  CastDevice,
  CastDeviceAdapter,
  CastTrack,
  PlaybackState,
  PreparedMedia,
  RemotePlaybackStatus,
} from '../types';

const extractPlistReal = (xml: string, key: string): number | null => {
  const regex = new RegExp(
    `<key>${key}<\\/key>\\s*<(?:real|integer)>([^<]+)<\\/(?:real|integer)>`,
    'i',
  );
  const match = regex.exec(xml);
  if (!match) return null;
  const num = Number(match[1].trim());
  return Number.isFinite(num) ? num : null;
};

/**
 * Lightweight AirPlay HTTP media playback adapter.
 * Works with Apple TV and AirPlay media receivers exposing HTTP /play, /rate, /scrub, /stop.
 */
export class AirPlayAdapter implements CastDeviceAdapter {
  public readonly protocol = 'airplay' as const;

  private baseUrl(device: CastDevice): string {
    return `http://${device.host}:${device.port || 7000}`;
  }

  private assertAirPlayOk(res: Response, action: string): void {
    if (res.status === 403 || res.status === 470) {
      throw new Error(
        `AirPlay ${action} rejected (HTTP ${res.status}): receiver requires HomeKit/PIN pairing.`,
      );
    }
    if (!res.ok) {
      throw new Error(`AirPlay ${action} failed with HTTP ${res.status}`);
    }
  }

  public async loadAndPlay(
    device: CastDevice,
    track: CastTrack,
    media: PreparedMedia,
    startSec: number,
  ): Promise<void> {
    const startFraction =
      track.durationSec > 0 && startSec > 1
        ? Math.max(0, Math.min(0.99, startSec / track.durationSec))
        : 0;

    const body =
      `Content-Location: ${media.url}\n` +
      `Start-Position: ${startFraction.toFixed(6)}\n`;

    const res = await fetchWithTimeout(
      `${this.baseUrl(device)}/play`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'text/parameters',
          'User-Agent': 'MediaControl/1.0',
        },
        body,
      },
      4000,
    );
    this.assertAirPlayOk(res, 'play');
  }

  public async play(device: CastDevice): Promise<void> {
    const res = await fetchWithTimeout(
      `${this.baseUrl(device)}/rate?value=1.000000`,
      { method: 'POST' },
      2500,
    );
    this.assertAirPlayOk(res, 'resume');
  }

  public async pause(device: CastDevice): Promise<void> {
    const res = await fetchWithTimeout(
      `${this.baseUrl(device)}/rate?value=0.000000`,
      { method: 'POST' },
      2500,
    );
    this.assertAirPlayOk(res, 'pause');
  }

  public async stop(device: CastDevice): Promise<void> {
    await fetchWithTimeout(
      `${this.baseUrl(device)}/stop`,
      { method: 'POST' },
      2000,
    ).catch(() => {});
  }

  public async seek(device: CastDevice, positionSec: number): Promise<void> {
    const target = Math.max(0, positionSec).toFixed(3);
    const res = await fetchWithTimeout(
      `${this.baseUrl(device)}/scrub?position=${target}`,
      { method: 'POST' },
      2500,
    );
    this.assertAirPlayOk(res, 'seek');
  }

  public setVolume(): Promise<void> {
    // AirPlay HTTP media control does not expose device volume over plain HTTP
    return Promise.resolve();
  }

  public setMute(): Promise<void> {
    return Promise.resolve();
  }

  public async getStatus(device: CastDevice): Promise<RemotePlaybackStatus> {
    const res = await fetchWithTimeout(
      `${this.baseUrl(device)}/playback-info`,
      { method: 'GET' },
      2000,
    );
    if (!res.ok) {
      return { state: 'STOPPED', positionSec: 0, durationSec: 0 };
    }
    const xml = await res.text();
    const durationSec = extractPlistReal(xml, 'duration') ?? 0;
    const positionSec = extractPlistReal(xml, 'position') ?? 0;
    const rate = extractPlistReal(xml, 'rate');
    const readyToPlay = /<key>readyToPlay<\/key>\s*<true\s*\/>/i.test(xml);

    let state: PlaybackState = 'STOPPED';
    if (rate !== null && rate > 0) state = 'PLAYING';
    else if (readyToPlay && durationSec > 0) state = 'PAUSED';

    return { state, positionSec, durationSec };
  }
}
