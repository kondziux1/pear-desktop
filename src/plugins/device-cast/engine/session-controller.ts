import { EventEmitter } from 'node:events';

import { AirPlayAdapter } from './adapters/airplay';
import { GoogleCastAdapter } from './adapters/chromecast';
import { DlnaFsapiAdapter } from './adapters/dlna-fsapi';
import {
  discoverNetworkDevices,
  probeManualDeviceIp,
  quickCheckDeviceOnline,
} from './discovery';
import { CastLogger, type CastLogEntry } from './logger';
import { StreamPipeline } from './stream-pipeline';

import type { MediaStreamResolver } from './stream-resolver';
import type {
  CastDevice,
  CastDeviceAdapter,
  CastEngineConfig,
  CastProtocol,
  CastSessionState,
  CastTrack,
  PlaybackState,
} from './types';

export interface CastSessionControllerOptions {
  resolver: MediaStreamResolver;
  config: CastEngineConfig;
  fetchImpl?: typeof fetch;
  /**
   * When true, the controller advances its internal queue automatically on track end
   * instead of delegating next-track progression to the desktop UI.
   */
  autoAdvanceQueue?: boolean;
  debugMode?: boolean;
}

export class CastSessionController extends EventEmitter {
  private readonly adapters: Record<
    Exclude<CastProtocol, 'local'>,
    CastDeviceAdapter
  >;
  private readonly pipeline: StreamPipeline;
  private readonly autoAdvanceQueue: boolean;
  private readonly logger: CastLogger;
  private config: CastEngineConfig;

  private knownDevices = new Map<string, CastDevice>();
  private probedDeviceIds = new Set<string>();

  private state: CastSessionState = {
    activeDevice: null,
    playbackState: 'IDLE',
    currentTrack: null,
    positionSec: 0,
    durationSec: 0,
    volume: 50,
    muted: false,
  };

  private queue: CastTrack[] = [];
  private queueIndex = -1;
  private nextTrackHint: CastTrack | null = null;
  private prefetchedVideoId: string | null = null;

  private clockTimer: ReturnType<typeof setInterval> | null = null;
  private syncTimer: ReturnType<typeof setTimeout> | null = null;
  private activeLoadSeq = 0;
  private hadPlayingSinceLoad = false;
  private loadStartedAtMs = 0;
  private syncFailureCount = 0;
  private ignoreRemoteUntilMs = 0;

  constructor(options: CastSessionControllerOptions) {
    super();
    this.config = { ...options.config };
    this.autoAdvanceQueue = options.autoAdvanceQueue ?? false;
    this.logger = new CastLogger(options.debugMode ?? false);
    this.logger.onEntry((entry: CastLogEntry) => {
      this.emit('log', entry);
    });

    this.adapters = {
      dlna: new DlnaFsapiAdapter(),
      cast: new GoogleCastAdapter(),
      airplay: new AirPlayAdapter(),
    };

    this.pipeline = new StreamPipeline({
      httpPort: options.config.httpPort,
      ffmpegPath: options.config.ffmpegPath,
      cacheDir: options.config.cacheDir,
      resolver: options.resolver,
      fetchImpl: options.fetchImpl,
      logger: this.logger,
    });
  }

  public updateConfig(partial: Partial<CastEngineConfig>): void {
    this.config = { ...this.config, ...partial };
    if (partial.ffmpegPath !== undefined) {
      this.pipeline.setFfmpegPath(partial.ffmpegPath);
    }
    if (partial.fsapiPin) {
      for (const device of this.knownDevices.values()) {
        if (device.fsapi) {
          device.fsapi.pin = partial.fsapiPin;
        }
      }
    }
  }

  public getState(): CastSessionState {
    return { ...this.state };
  }

  public getDevices(): CastDevice[] {
    return Array.from(this.knownDevices.values());
  }

  public getQueueSnapshot(): { queue: CastTrack[]; currentIndex: number } {
    return {
      queue: [...this.queue],
      currentIndex: this.queueIndex,
    };
  }

  public setQueue(tracks: CastTrack[], currentIndex: number): void {
    this.queue = [...tracks];
    this.queueIndex = currentIndex;
    this.nextTrackHint = this.queue[currentIndex + 1] ?? null;
  }

  public setNextTrackHint(track: CastTrack | null): void {
    this.nextTrackHint = track;
  }

  public registerManualDevices(devices: CastDevice[]): void {
    for (const device of devices) {
      this.knownDevices.set(device.id, device);
    }
  }

  public getLogs(): CastLogEntry[] {
    return this.logger.getEntries();
  }

  public clearLogs(): void {
    this.logger.clear();
  }

  public setDebugMode(enabled: boolean): void {
    this.logger.setDebugEnabled(enabled);
  }

  public async discoverDevices(timeoutMs = 1800): Promise<CastDevice[]> {
    const discovered = await discoverNetworkDevices(
      this.config.fsapiPin,
      timeoutMs,
      this.logger,
    );

    const freshIds = new Set<string>();
    for (const device of discovered) {
      freshIds.add(device.id);
      const prev = this.knownDevices.get(device.id);
      if (prev) {
        // Preserve probed capability flags (e.g., if AAC fallback already learned)
        device.capabilities = {
          ...device.capabilities,
          aac: prev.capabilities.aac && device.capabilities.aac,
        };
      }
      this.knownDevices.set(device.id, device);
    }

    // Quickly check previously known devices that missed multicast packets
    const staleChecks = Array.from(this.knownDevices.values())
      .filter((device) => !freshIds.has(device.id))
      .map(async (device) => {
        device.online = await quickCheckDeviceOnline(device);
      });
    await Promise.all(staleChecks);

    const result = this.getDevices();
    this.emit('devices', result);
    return result;
  }

  public async addManualDeviceByIp(ip: string): Promise<CastDevice | null> {
    const found = await probeManualDeviceIp(
      ip,
      this.config.fsapiPin,
      this.logger,
    );
    if (!found) return null;
    this.knownDevices.set(found.id, found);
    this.emit('devices', this.getDevices());
    return found;
  }

  public async connectAndPlay(
    deviceId: string,
    track: CastTrack | null,
    startSec = 0,
  ): Promise<CastSessionState> {
    const device = this.knownDevices.get(deviceId);
    if (!device || device.protocol === 'local') {
      throw new Error(`Unknown network cast device: ${deviceId}`);
    }

    // Stop previous device if switching directly between two network devices
    if (this.state.activeDevice && this.state.activeDevice.id !== device.id) {
      await this.disconnect(false);
    }

    const adapter = this.adapters[device.protocol];
    this.state = {
      ...this.state,
      activeDevice: device,
      playbackState: 'BUFFERING',
      preparingTrack: Boolean(track),
      error: undefined,
    };
    this.emitState();

    try {
      this.logger.info(
        'session',
        `Connecting to "${device.name}" (${device.protocol} @ ${device.host})`,
      );
      if (this.config.autoWakeRadio && adapter.ensureReady) {
        this.logger.debug(
          'session',
          `Ensuring device "${device.name}" is awake / ready`,
        );
        await adapter.ensureReady(device);
      }

      if (!this.probedDeviceIds.has(device.id) && adapter.probeCapabilities) {
        const probed = await adapter.probeCapabilities(device);
        device.capabilities = { ...device.capabilities, ...probed };
        this.probedDeviceIds.add(device.id);
        this.logger.info(
          'session',
          `Probed capabilities for "${device.name}"`,
          device.capabilities,
        );
      }

      const initialStatus = await adapter.getStatus(device).catch(() => null);
      if (initialStatus?.volume !== undefined) {
        this.state.volume = initialStatus.volume;
      }
      if (initialStatus?.muted !== undefined) {
        this.state.muted = initialStatus.muted;
      }

      if (track) {
        await this.loadTrack(track, startSec);
      } else {
        this.state.playbackState = 'IDLE';
        this.state.preparingTrack = false;
        this.emitState();
      }

      this.startSyncLoops();
      return this.getState();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.state = {
        ...this.state,
        activeDevice: null,
        playbackState: 'IDLE',
        preparingTrack: false,
        error: message,
      };
      this.stopSyncLoops();
      this.emitState();
      throw error;
    }
  }

  public async loadTrack(track: CastTrack, startSec = 0): Promise<void> {
    const device = this.state.activeDevice;
    if (!device || device.protocol === 'local') return;

    const seq = ++this.activeLoadSeq;
    const adapter = this.adapters[device.protocol];
    const wasActivePlayback =
      this.hadPlayingSinceLoad ||
      this.state.playbackState === 'PLAYING' ||
      this.state.playbackState === 'PAUSED';

    // Cancel any stale ffmpeg/prefetch jobs immediately on rapid track skipping
    this.pipeline.cancelAllJobs();
    this.prefetchedVideoId = null;
    this.hadPlayingSinceLoad = false;
    this.loadStartedAtMs = Date.now();
    this.ignoreRemoteUntilMs = Date.now() + 3000;

    this.state = {
      ...this.state,
      currentTrack: track,
      playbackState: 'BUFFERING',
      positionSec: Math.max(0, Math.floor(startSec)),
      durationSec: track.durationSec,
      preparingTrack: true,
      error: undefined,
    };
    this.emitState();

    // Stop currently playing stream on the radio RIGHT AWAY while preparing the new track:
    // 1) Gives Frontier Silicon NSPlayer full 1-3s to cleanly tear down its old HTTP socket & DSP
    //    before SetAVTransportURI arrives (prevents mid-stream track-change crashes).
    // 2) Debounces rapid Next/Prev skipping by 250ms so we don't hammer the radio.
    if (wasActivePlayback) {
      await adapter.stop(device).catch(() => {});
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 250);
      });
      if (seq !== this.activeLoadSeq) return;
    }

    let media = await this.pipeline.prepareMedia(
      track.videoId,
      device,
      this.config.preferredFormat,
      undefined,
      track,
    );

    if (seq !== this.activeLoadSeq) return;

    try {
      this.logger.info('session', `Sending media to "${device.name}"`, {
        url: media.url,
        mimeType: media.mimeType,
        tier: media.tier,
        startSec,
      });
      await adapter.loadAndPlay(device, track, media, startSec);
    } catch (firstErr) {
      this.logger.warn(
        'session',
        `Tier ${media.tier} playback failed on "${device.name}"`,
        firstErr,
      );
      // Automatic fallback from Tier 1 (M4A remux) -> Tier 2 (MP3 192k) for strict DLNA renderers
      if (device.protocol === 'dlna' && media.tier === 1) {
        this.logger.info('session', 'Retrying with Tier 2 MP3 192k fallback');
        device.capabilities.aac = false;
        media = await this.pipeline.prepareMedia(
          track.videoId,
          device,
          'mp3',
          2,
          track,
        );
        if (seq !== this.activeLoadSeq) return;
        await adapter.loadAndPlay(device, track, media, startSec);
      } else {
        throw firstErr;
      }
    }

    if (seq !== this.activeLoadSeq) return;

    this.state = {
      ...this.state,
      playbackState: 'PLAYING',
      positionSec: Math.max(0, Math.floor(startSec)),
      durationSec: track.durationSec,
      transcodingTier: media.tier,
      preparingTrack: false,
      error: undefined,
    };
    this.hadPlayingSinceLoad = true;
    this.loadStartedAtMs = Date.now();
    this.ignoreRemoteUntilMs = Date.now() + 2000;
    this.emitState();
  }

  public async play(): Promise<void> {
    const device = this.state.activeDevice;
    if (!device || device.protocol === 'local') return;
    this.ignoreRemoteUntilMs = Date.now() + 1800;
    await this.adapters[device.protocol].play(device);
    this.state.playbackState = 'PLAYING';
    this.emitState();
  }

  public async pause(): Promise<void> {
    const device = this.state.activeDevice;
    if (!device || device.protocol === 'local') return;
    this.ignoreRemoteUntilMs = Date.now() + 1800;
    await this.adapters[device.protocol].pause(device);
    this.state.playbackState = 'PAUSED';
    this.emitState();
  }

  public async seek(positionSec: number): Promise<void> {
    const device = this.state.activeDevice;
    if (!device || device.protocol === 'local') return;
    const clamped = Math.max(0, Math.floor(positionSec));
    this.ignoreRemoteUntilMs = Date.now() + 2000;
    await this.adapters[device.protocol].seek(device, clamped);
    this.state.positionSec = clamped;
    this.emitState();
  }

  public async setVolume(volume: number): Promise<void> {
    const device = this.state.activeDevice;
    if (!device || device.protocol === 'local') return;
    const clamped = Math.max(0, Math.min(100, Math.round(volume)));
    this.ignoreRemoteUntilMs = Date.now() + 1500;
    await this.adapters[device.protocol].setVolume(device, clamped);
    this.state.volume = clamped;
    this.emitState();
  }

  public async setMute(muted: boolean): Promise<void> {
    const device = this.state.activeDevice;
    if (!device || device.protocol === 'local') return;
    this.ignoreRemoteUntilMs = Date.now() + 1500;
    await this.adapters[device.protocol].setMute(device, muted);
    this.state.muted = muted;
    this.emitState();
  }

  public async nextInQueue(): Promise<boolean> {
    if (this.queueIndex + 1 >= this.queue.length) return false;
    this.queueIndex++;
    const nextTrack = this.queue[this.queueIndex];
    this.nextTrackHint = this.queue[this.queueIndex + 1] ?? null;
    await this.loadTrack(nextTrack, 0);
    return true;
  }

  public async previousInQueue(): Promise<boolean> {
    if (this.queueIndex - 1 < 0) return false;
    this.queueIndex--;
    const prevTrack = this.queue[this.queueIndex];
    this.nextTrackHint = this.queue[this.queueIndex + 1] ?? null;
    await this.loadTrack(prevTrack, 0);
    return true;
  }

  public async disconnect(stopHttpServer = true): Promise<number> {
    const lastPosition = this.state.positionSec;
    const device = this.state.activeDevice;

    this.activeLoadSeq++;
    this.stopSyncLoops();
    this.pipeline.cancelAllJobs();

    if (device && device.protocol !== 'local') {
      const adapter = this.adapters[device.protocol];
      await adapter.stop(device).catch(() => {});
      await adapter.disconnect?.(device).catch(() => {});
    }

    if (stopHttpServer) {
      await this.pipeline.stopServer();
    } else {
      await this.pipeline.clearDiskCache();
    }

    this.state = {
      activeDevice: null,
      playbackState: 'IDLE',
      currentTrack: null,
      positionSec: 0,
      durationSec: 0,
      volume: this.state.volume,
      muted: false,
      preparingTrack: false,
      error: undefined,
    };
    this.prefetchedVideoId = null;
    this.emitState();
    return lastPosition;
  }

  public async shutdown(): Promise<void> {
    await this.disconnect(true);
    this.knownDevices.clear();
    this.probedDeviceIds.clear();
  }

  public async clearCache(): Promise<void> {
    await this.pipeline.clearDiskCache();
  }

  private startSyncLoops(): void {
    this.stopSyncLoops();
    this.syncFailureCount = 0;

    // Lightweight 1s local clock interpolation (0 network traffic)
    this.clockTimer = setInterval(() => {
      if (
        !this.state.activeDevice ||
        this.state.playbackState !== 'PLAYING' ||
        this.state.preparingTrack
      ) {
        return;
      }

      if (
        this.state.durationSec <= 0 ||
        this.state.positionSec < this.state.durationSec
      ) {
        this.state.positionSec += 1;
        this.emitState();
      }

      this.maybePrefetchNextTrack();
    }, 1000);
    this.clockTimer.unref?.();

    this.scheduleNextRemoteSync(2500);
  }

  private stopSyncLoops(): void {
    if (this.clockTimer) {
      clearInterval(this.clockTimer);
      this.clockTimer = null;
    }
    if (this.syncTimer) {
      clearTimeout(this.syncTimer);
      this.syncTimer = null;
    }
  }

  private scheduleNextRemoteSync(delayMs: number): void {
    if (this.syncTimer) {
      clearTimeout(this.syncTimer);
      this.syncTimer = null;
    }
    if (!this.state.activeDevice) return;

    this.syncTimer = setTimeout(() => {
      this.performRemoteSync();
    }, delayMs);
    this.syncTimer.unref?.();
  }

  private async performRemoteSync(): Promise<void> {
    const device = this.state.activeDevice;
    if (!device || device.protocol === 'local') return;

    if (this.state.preparingTrack) {
      this.scheduleNextRemoteSync(1500);
      return;
    }

    try {
      const remote = await this.adapters[device.protocol].getStatus(device);
      this.syncFailureCount = 0;

      const prevState: PlaybackState = this.state.playbackState;
      const inGraceWindow = Date.now() < this.ignoreRemoteUntilMs;

      if (remote.state === 'PLAYING') {
        this.hadPlayingSinceLoad = true;
      }

      if (remote.durationSec > 0) {
        this.state.durationSec = remote.durationSec;
      }

      if (!inGraceWindow) {
        if (remote.positionSec > 0 || remote.state !== 'PLAYING') {
          this.state.positionSec = Math.floor(remote.positionSec);
        }

        if (
          remote.volume !== undefined &&
          remote.volume !== this.state.volume
        ) {
          this.state.volume = remote.volume;
          this.emit('remote-volume', remote.volume);
        }

        if (remote.muted !== undefined) {
          this.state.muted = remote.muted;
        }

        // Detect pause/resume initiated via physical remote control
        if (remote.state === 'PAUSED' && prevState === 'PLAYING') {
          this.state.playbackState = 'PAUSED';
          this.emit('remote-pause');
        } else if (remote.state === 'PLAYING' && prevState === 'PAUSED') {
          this.state.playbackState = 'PLAYING';
          this.emit('remote-play');
        } else if (remote.state === 'STOPPED' || remote.state === 'IDLE') {
          const track = this.state.currentTrack;
          const elapsedSinceLoadMs = Date.now() - this.loadStartedAtMs;
          const remaining =
            this.state.durationSec > 0
              ? this.state.durationSec - this.state.positionSec
              : 999;

          // If a DLNA device stopped right after Tier 1 M4A load with 0s progress, auto-retry with Tier 2 MP3
          if (
            device.protocol === 'dlna' &&
            this.state.transcodingTier === 1 &&
            track &&
            elapsedSinceLoadMs > 2500 &&
            elapsedSinceLoadMs < 9000 &&
            remote.positionSec < 2
          ) {
            device.capabilities.aac = false;
            await this.loadTrack(track, 0).catch(() => {});
            this.scheduleNextRemoteSync(2500);
            return;
          }

          if (
            this.hadPlayingSinceLoad &&
            elapsedSinceLoadMs > 4000 &&
            (remaining <= 10 || remote.positionSec === 0)
          ) {
            this.hadPlayingSinceLoad = false;
            this.state.playbackState = 'STOPPED';
            this.emitState();

            if (this.autoAdvanceQueue) {
              const advanced = await this.nextInQueue().catch(() => false);
              if (!advanced) {
                this.emit('track-ended');
              }
            } else {
              this.emit('track-ended');
            }
          } else {
            this.state.playbackState = remote.state;
          }
        } else {
          this.state.playbackState = remote.state;
        }

        this.emitState();
      }

      // Poll every 1s only in the final 12s of a track, otherwise keep network quiet (3s)
      const remainingSec =
        this.state.durationSec > 0
          ? this.state.durationSec - this.state.positionSec
          : 60;
      const nextInterval =
        this.state.playbackState === 'PLAYING' && remainingSec <= 12
          ? 1000
          : 3000;
      this.scheduleNextRemoteSync(nextInterval);
    } catch {
      this.syncFailureCount++;
      // Exponential backoff up to 12s if the radio temporarily drops Wi-Fi
      const factor = Math.pow(2, this.syncFailureCount - 1);
      const backoffMs = Math.min(12_000, 3000 * factor);
      this.scheduleNextRemoteSync(backoffMs);
    }
  }

  private maybePrefetchNextTrack(): void {
    const device = this.state.activeDevice;
    const nextTrack = this.nextTrackHint;
    if (!device || device.protocol === 'local' || !nextTrack) return;
    if (this.prefetchedVideoId === nextTrack.videoId) return;
    if (this.state.durationSec <= 0) return;

    const remaining = this.state.durationSec - this.state.positionSec;
    if (remaining > 30 || remaining < 2) return;

    this.prefetchedVideoId = nextTrack.videoId;
    this.pipeline
      .prepareMedia(
        nextTrack.videoId,
        device,
        this.config.preferredFormat,
        undefined,
        nextTrack,
      )
      .catch(() => {
        // Non-fatal; track will be prepared on demand when transition happens
      });
  }

  private emitState(): void {
    this.emit('state', this.getState());
  }
}
