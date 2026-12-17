export type CastProtocol = 'dlna' | 'cast' | 'airplay' | 'local';

export type TranscodingTier = 0 | 1 | 2;

export type PlaybackState =
  | 'IDLE'
  | 'BUFFERING'
  | 'PLAYING'
  | 'PAUSED'
  | 'STOPPED';

export interface DeviceCapabilities {
  aac: boolean;
  opus: boolean;
  mp3: boolean;
  flac: boolean;
  wav: boolean;
  fsapi: boolean;
  seek: boolean;
  volume: boolean;
}

export interface DlnaEndpoints {
  location: string;
  avTransportUrl: string;
  renderingControlUrl?: string;
  connectionManagerUrl?: string;
  udn?: string;
}

export interface FsapiEndpoints {
  baseUrl: string;
  pin: string;
}

export interface CastDevice {
  id: string;
  name: string;
  protocol: CastProtocol;
  host: string;
  port: number;
  model?: string;
  manufacturer?: string;
  online: boolean;
  standby?: boolean;
  capabilities: DeviceCapabilities;
  dlna?: DlnaEndpoints;
  fsapi?: FsapiEndpoints;
}

export interface CastTrack {
  videoId: string;
  title: string;
  artist: string;
  album?: string;
  genre?: string;
  trackNumber?: number;
  durationSec: number;
  thumbnailUrl?: string;
}

export interface RemotePlaybackStatus {
  state: PlaybackState;
  positionSec: number;
  durationSec: number;
  volume?: number;
  muted?: boolean;
  trackUri?: string;
}

export interface CastSessionState {
  activeDevice: CastDevice | null;
  playbackState: PlaybackState;
  currentTrack: CastTrack | null;
  positionSec: number;
  durationSec: number;
  volume: number;
  muted: boolean;
  transcodingTier?: TranscodingTier;
  preparingTrack?: boolean;
  error?: string;
}

export interface CastEngineConfig {
  httpPort: number;
  preferredFormat: 'auto' | 'aac' | 'mp3';
  fsapiPin: string;
  autoWakeRadio: boolean;
  ffmpegPath?: string;
  cacheDir?: string;
}

export interface PreparedMedia {
  url: string;
  mimeType: string;
  tier: TranscodingTier;
  contentLength?: number;
  bitrate?: number;
  formatExt: string;
  dlnaFeatures: string;
  albumArtUrl?: string;
}

export interface CastDeviceAdapter {
  readonly protocol: Exclude<CastProtocol, 'local'>;
  ensureReady?(device: CastDevice): Promise<void>;
  probeCapabilities?(device: CastDevice): Promise<Partial<DeviceCapabilities>>;
  loadAndPlay(
    device: CastDevice,
    track: CastTrack,
    media: PreparedMedia,
    startSec: number,
  ): Promise<void>;
  play(device: CastDevice): Promise<void>;
  pause(device: CastDevice): Promise<void>;
  stop(device: CastDevice): Promise<void>;
  seek(device: CastDevice, positionSec: number): Promise<void>;
  setVolume(device: CastDevice, volume: number): Promise<void>;
  setMute(device: CastDevice, muted: boolean): Promise<void>;
  getStatus(device: CastDevice): Promise<RemotePlaybackStatus>;
  disconnect?(device: CastDevice): Promise<void>;
}
