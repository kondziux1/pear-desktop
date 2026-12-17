import { type EventEmitter } from 'node:events';

import { app, type BrowserWindow } from 'electron';

import { getSongControls } from '@/providers/song-controls';
import {
  registerCallback,
  SongInfoEvent,
  type SongInfo,
} from '@/providers/song-info';
import { createBackend } from '@/utils';

import {
  CastSessionController,
  MediaStreamResolver,
  parseCodecFamily,
  parseContainer,
  parseUrlExpiry,
  type CastDevice,
  type CastLogEntry,
  type CastSessionState,
  type CastTrack,
  type ResolvedAudioStream,
} from '../engine';

import type { DeviceCastConfig } from '../config';
import type { BackendContext } from '@/types/contexts';

const CHUNK_QUERY_PARAMS = ['range', 'rn', 'rbuf', 'ump', 'srfvp', 'alr'];
const INNERTUBE_API_FRAGMENT =
  '/\u0079\u006f\u0075\u0074\u0075\u0062\u0065i/v1/';

const DEFAULT_SESSION_STATE: CastSessionState = {
  activeDevice: null,
  playbackState: 'IDLE',
  currentTrack: null,
  positionSec: 0,
  durationSec: 0,
  volume: 50,
  muted: false,
};

const getCookiesForWindow = async (win: BrowserWindow): Promise<string> => {
  const cookies = await win.webContents.session.cookies.get({
    url: 'https://music.\u0079\u006f\u0075\u0074\u0075\u0062\u0065.com',
  });
  return cookies.map((entry) => `${entry.name}=${entry.value}`).join('; ');
};

const songInfoToCastTrack = (song: SongInfo): CastTrack | null => {
  if (!song.videoId) return null;
  return {
    videoId: song.videoId,
    title: song.title || 'Unknown Title',
    artist: song.artist || 'Unknown Artist',
    album: song.album ?? undefined,
    durationSec: Number.isFinite(song.songDuration) ? song.songDuration : 0,
    thumbnailUrl: song.imageSrc ?? undefined,
  };
};

const sanitizeCapturedPlaybackUrl = (rawUrl: string): URL | null => {
  try {
    const parsed = new URL(rawUrl);
    for (const key of CHUNK_QUERY_PARAMS) {
      parsed.searchParams.delete(key);
    }
    return parsed;
  } catch {
    return null;
  }
};

const pickSafeHeaders = (
  headers: Record<string, string>,
): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    if (
      lower === 'user-agent' ||
      lower === 'origin' ||
      lower === 'referer' ||
      lower === 'cookie'
    ) {
      out[key] = value;
    }
  }
  return out;
};

interface ConnectRequest {
  deviceId: string;
  track: CastTrack | null;
  startSec: number;
  queue?: CastTrack[];
  currentIndex?: number;
}

interface BackendState {
  ctx: BackendContext<DeviceCastConfig> | null;
  config: DeviceCastConfig | null;
  resolver: MediaStreamResolver | null;
  controller: CastSessionController | null;
  currentSong: SongInfo | null;
  lastRequestedVideoId: string | null;
  active: boolean;
  suppressLocalFeedbackUntilMs: number;
  lastSyncedVideoId: string | null;
  localMutedForCast: boolean;
  lastPreparingTrack: boolean;
  beforeQuitHandler: (() => void) | null;
  songCallbackRegistered: boolean;
  ipcListenersRegistered: boolean;
  webCaptureRegistered: boolean;
  setWindowAudioMuted: (muted: boolean) => void;
  ensureResolver: () => MediaStreamResolver;
  ensureController: () => CastSessionController;
  setupChromiumSessionCapture: (win: BrowserWindow) => void;
  bindSessionEvents: (emitter: EventEmitter) => void;
  pushStateToRenderer: (state: CastSessionState) => void;
  pushDevicesToRenderer: (devices: CastDevice[]) => void;
}

const IPC_HANDLERS = [
  'device-cast:get-state',
  'device-cast:discover',
  'device-cast:add-manual-ip',
  'device-cast:connect',
  'device-cast:disconnect',
  'device-cast:play',
  'device-cast:pause',
  'device-cast:seek',
  'device-cast:set-volume',
  'device-cast:set-mute',
  'device-cast:next-track-hint',
  'device-cast:clear-cache',
  'device-cast:get-logs',
  'device-cast:clear-logs',
] as const;

export const backend = createBackend<BackendState, DeviceCastConfig>({
  ctx: null,
  config: null,
  resolver: null,
  controller: null,
  currentSong: null,
  lastRequestedVideoId: null,
  active: false,
  suppressLocalFeedbackUntilMs: 0,
  lastSyncedVideoId: null,
  localMutedForCast: false,
  lastPreparingTrack: false,
  beforeQuitHandler: null,
  songCallbackRegistered: false,
  ipcListenersRegistered: false,
  webCaptureRegistered: false,

  setWindowAudioMuted(muted) {
    this.localMutedForCast = muted;
    if (!this.ctx || this.ctx.window.isDestroyed()) return;
    if (this.ctx.window.webContents.isAudioMuted() !== muted) {
      this.ctx.window.webContents.setAudioMuted(muted);
    }
  },

  pushStateToRenderer(state) {
    if (!this.active || !this.ctx || this.ctx.window.isDestroyed()) return;
    if (!state.activeDevice) {
      this.setWindowAudioMuted(false);
    } else if (!state.preparingTrack || this.localMutedForCast) {
      this.setWindowAudioMuted(true);
    }
    const finishedPreparing =
      this.lastPreparingTrack &&
      Boolean(state.activeDevice) &&
      !state.preparingTrack &&
      state.playbackState === 'PLAYING';
    this.lastPreparingTrack = Boolean(state.preparingTrack);
    if (finishedPreparing) {
      // Suppress local feedback once on preparingTrack true->false transition (never on 1s clock ticks)
      this.suppressLocalFeedbackUntilMs = Math.max(
        this.suppressLocalFeedbackUntilMs,
        Date.now() + 1800,
      );
    }
    this.ctx.ipc.send('device-cast:state-updated', state);
  },

  pushDevicesToRenderer(devices) {
    if (!this.active || !this.ctx || this.ctx.window.isDestroyed()) return;
    this.ctx.ipc.send('device-cast:devices-updated', devices);
  },

  bindSessionEvents(emitter) {
    emitter.on('state', (state: CastSessionState) => {
      this.pushStateToRenderer(state);
    });

    emitter.on('devices', (devices: CastDevice[]) => {
      this.pushDevicesToRenderer(devices);
    });

    emitter.on('log', (entry: CastLogEntry) => {
      if (!this.active || !this.ctx || this.ctx.window.isDestroyed()) return;
      this.ctx.ipc.send('device-cast:log-entry', entry);
    });

    emitter.on('track-ended', () => {
      if (!this.active || !this.ctx || this.ctx.window.isDestroyed()) return;
      this.suppressLocalFeedbackUntilMs = Date.now() + 2000;
      getSongControls(this.ctx.window).next();
    });

    emitter.on('remote-pause', () => {
      if (!this.active || !this.ctx || this.ctx.window.isDestroyed()) return;
      this.suppressLocalFeedbackUntilMs = Date.now() + 2000;
      getSongControls(this.ctx.window).pause();
    });

    emitter.on('remote-play', () => {
      if (!this.active || !this.ctx || this.ctx.window.isDestroyed()) return;
      this.suppressLocalFeedbackUntilMs = Date.now() + 2000;
      getSongControls(this.ctx.window).play();
    });
  },

  ensureResolver() {
    if (this.resolver) return this.resolver;
    const ctx = this.ctx!;

    this.resolver = new MediaStreamResolver({
      // Use Node's native fetch (undici) to bypass Electron net.fetch's SimpleURLLoaderWrapper
      // which throws net::ERR_FAILED on googlevideo.com ranged redirects & session blockers
      fetchImpl: globalThis.fetch,
      getCookies: () => getCookiesForWindow(ctx.window),
      onDebugLog: (message, data) => {
        const entry: CastLogEntry = {
          ts: new Date().toISOString().slice(11, 23),
          level: 'debug',
          scope: 'chromium-auth',
          message,
          details: data !== undefined ? JSON.stringify(data) : undefined,
        };
        if (this.config?.debugMode) {
          console.log(
            `[device-cast][${entry.ts}][${entry.scope}]`,
            entry.message,
            entry.details ?? '',
          );
          if (this.active && this.ctx && !this.ctx.window.isDestroyed()) {
            this.ctx.ipc.send('device-cast:log-entry', entry);
          }
        }
      },
    });

    const userAgent = ctx.window.webContents.userAgent;
    if (userAgent) {
      this.resolver.updateSessionAuth({ userAgent });
    }

    return this.resolver;
  },

  ensureController() {
    if (this.controller) return this.controller;
    const cfg = this.config!;

    this.controller = new CastSessionController({
      resolver: this.ensureResolver(),
      fetchImpl: globalThis.fetch,
      debugMode: cfg.debugMode,
      config: {
        httpPort: cfg.httpPort,
        preferredFormat: cfg.preferredFormat,
        fsapiPin: cfg.fsapiPin,
        autoWakeRadio: cfg.autoWakeRadio,
        ffmpegPath: cfg.ffmpegPath || undefined,
      },
    });

    if (cfg.manualDevices?.length) {
      this.controller.registerManualDevices(cfg.manualDevices);
    }

    this.bindSessionEvents(this.controller);
    return this.controller;
  },

  setupChromiumSessionCapture(win) {
    if (this.webCaptureRegistered) return;
    this.webCaptureRegistered = true;

    const attachWebRequest = () => {
      if (!this.active || win.isDestroyed()) return;
      const webRequest = win.webContents.session.webRequest;
      let lastLoggedPlaybackKey = '';

      // Pure passive observer registered after enhanceWebRequest (never conflicts with adblocker)
      webRequest.onSendHeaders(
        {
          urls: [
            'https://*.googlevideo.com/videoplayback*',
            `https://music.\u0079\u006f\u0075\u0074\u0075\u0062\u0065.com${INNERTUBE_API_FRAGMENT}*`,
          ],
        },
        (details) => {
          if (!this.active) return;
          if (details.webContentsId !== win.webContents.id) return;

          if (details.url.includes(INNERTUBE_API_FRAGMENT)) {
            const visitorHeader =
              details.requestHeaders['X-Goog-Visitor-Id'] ??
              details.requestHeaders['x-goog-visitor-id'];
            if (visitorHeader) {
              this.ensureResolver().updateSessionAuth({
                visitorData: visitorHeader,
              });
            }
            return;
          }

          const cleanUrl = sanitizeCapturedPlaybackUrl(details.url);
          if (!cleanUrl) return;

          const poToken = cleanUrl.searchParams.get('pot') ?? undefined;
          const headers = pickSafeHeaders(details.requestHeaders);
          const userAgent =
            headers['User-Agent'] ?? headers['user-agent'] ?? undefined;
          const mimeParam = cleanUrl.searchParams.get('mime') ?? '';
          const sabr = cleanUrl.searchParams.get('sabr') === '1';
          const itag = Number(cleanUrl.searchParams.get('itag') ?? '0');

          const logKey = `${details.method}:${itag}:${mimeParam}:${sabr}:${Boolean(poToken)}`;
          if (logKey !== lastLoggedPlaybackKey) {
            lastLoggedPlaybackKey = logKey;
            const entry: CastLogEntry = {
              ts: new Date().toISOString().slice(11, 23),
              level: 'debug',
              scope: 'chromium-net',
              message: `Observed ${details.method} googlevideo.com/videoplayback`,
              details: JSON.stringify({
                itag,
                mime: mimeParam || '(none/sabr)',
                sabr,
                hasPot: Boolean(poToken),
                wcId: details.webContentsId ?? null,
              }),
            };
            if (this.config?.debugMode && this.ctx && !win.isDestroyed()) {
              console.log(
                `[device-cast][${entry.ts}][${entry.scope}]`,
                entry.message,
                entry.details,
              );
              this.ctx.ipc.send('device-cast:log-entry', entry);
            }
          }

          if (poToken || userAgent) {
            this.ensureResolver().updateSessionAuth({ poToken, userAgent });
          }

          if (!mimeParam.toLowerCase().startsWith('audio/') || sabr) return;

          const videoId =
            this.lastRequestedVideoId ?? this.currentSong?.videoId ?? null;
          if (!videoId) return;

          const clen = Number(cleanUrl.searchParams.get('clen') ?? '0');
          const dur = Number(cleanUrl.searchParams.get('dur') ?? '0');
          const bitrate =
            clen > 0 && dur > 0 ? Math.round((clen * 8) / dur) : 128_000;

          const captured: ResolvedAudioStream = {
            videoId,
            url: cleanUrl.toString(),
            mimeType: mimeParam,
            codecFamily: parseCodecFamily(mimeParam),
            container: parseContainer(mimeParam),
            itag: Number.isFinite(itag) ? itag : 0,
            bitrate,
            contentLength: Number.isFinite(clen) && clen > 0 ? clen : undefined,
            durationSec:
              Number.isFinite(dur) && dur > 0 ? Math.round(dur) : undefined,
            expiresAtMs: parseUrlExpiry(cleanUrl.toString()),
            headers,
            source: 'chromium-capture',
          };

          this.ensureResolver().recordCapturedStream(videoId, captured);
        },
      );
    };

    // Delay until dom-ready so Pear Desktop's enhanceWebRequest(defaultSession) has already run
    if (win.webContents.getURL()) {
      attachWebRequest();
    } else {
      win.webContents.once('dom-ready', attachWebRequest);
    }
  },

  async start(ctx) {
    this.ctx = ctx;
    this.config = await ctx.getConfig();
    this.active = true;

    this.setupChromiumSessionCapture(ctx.window);

    // If dynamically enabled after page load, set up the seeked listener immediately
    if (ctx.window.webContents.getURL()) {
      ctx.ipc.send('peard:setup-seeked-listener');
    }

    if (!this.ipcListenersRegistered) {
      this.ipcListenersRegistered = true;

      ctx.ipc.on(
        'device-cast:session-auth',
        (payload: {
          poToken?: string;
          visitorData?: string;
          videoId?: string;
        }) => {
          if (!this.active) return;
          if (payload.videoId) {
            this.lastRequestedVideoId = payload.videoId;
          }
          if (payload.poToken || payload.visitorData) {
            this.ensureResolver().updateSessionAuth({
              poToken: payload.poToken,
              visitorData: payload.visitorData,
            });
          }
        },
      );

      ctx.ipc.on('peard:player-api-loaded', () => {
        if (!this.active || !this.ctx || this.ctx.window.isDestroyed()) return;
        this.ctx.ipc.send('peard:setup-seeked-listener');
      });

      ctx.ipc.on('peard:seeked', (seconds: number) => {
        if (!this.active || !this.config) return;
        if (Date.now() < this.suppressLocalFeedbackUntilMs) return;
        if (
          this.controller?.getState().activeDevice &&
          !this.controller.getState().preparingTrack
        ) {
          this.controller.seek(seconds).catch(() => {});
        }
      });
    }

    if (!this.songCallbackRegistered) {
      this.songCallbackRegistered = true;
      registerCallback((songInfo: SongInfo, event: SongInfoEvent) => {
        this.currentSong = songInfo;
        if (songInfo.videoId) {
          this.lastRequestedVideoId = songInfo.videoId;
        }
        if (!this.active || !this.config) return;

        const hasActiveCast = Boolean(this.controller?.getState().activeDevice);
        if (!hasActiveCast) return;

        if (event === SongInfoEvent.VideoSrcChanged) {
          const track = songInfoToCastTrack(songInfo);
          if (!track || track.videoId === this.lastSyncedVideoId) return;
          this.lastSyncedVideoId = track.videoId;

          this.ensureController()
            .loadTrack(track, 0)
            .catch((err) =>
              console.error('[device-cast] track sync error:', err),
            );
          return;
        }

        if (event === SongInfoEvent.PlayOrPaused) {
          if (Date.now() < this.suppressLocalFeedbackUntilMs) return;
          if (this.controller?.getState().preparingTrack) return;
          if (songInfo.isPaused) {
            this.ensureController()
              .pause()
              .catch(() => {});
          } else {
            this.ensureController()
              .play()
              .catch(() => {});
          }
        }
      });
    }

    ctx.ipc.handle('device-cast:get-state', () => {
      return this.controller?.getState() ?? { ...DEFAULT_SESSION_STATE };
    });

    ctx.ipc.handle('device-cast:discover', async () => {
      return await this.ensureController().discoverDevices();
    });

    ctx.ipc.handle('device-cast:add-manual-ip', async (ip: string) => {
      const device = await this.ensureController().addManualDeviceByIp(ip);

      if (device && this.config) {
        const nextManual = [
          ...(this.config.manualDevices ?? []).filter(
            (item) => item.id !== device.id && item.host !== device.host,
          ),
          device,
        ];
        this.config.manualDevices = nextManual;
        await ctx.setConfig({ manualDevices: nextManual });
      }
      return device;
    });

    ctx.ipc.handle('device-cast:connect', async (req: ConnectRequest) => {
      const track =
        req.track ??
        (this.currentSong ? songInfoToCastTrack(this.currentSong) : null);
      this.lastSyncedVideoId = track?.videoId ?? null;

      try {
        const controller = this.ensureController();
        if (req.queue && req.queue.length > 0) {
          controller.setQueue(req.queue, req.currentIndex ?? 0);
        }
        const nextState = await controller.connectAndPlay(
          req.deviceId,
          track,
          req.startSec ?? 0,
        );
        this.setWindowAudioMuted(Boolean(nextState.activeDevice));
        if (nextState.activeDevice && nextState.playbackState === 'PLAYING') {
          // Allow renderer to sync a paused local UI player to PLAYING without echoing Play back to radio
          this.suppressLocalFeedbackUntilMs = Date.now() + 2500;
        }
        return nextState;
      } catch (err) {
        this.setWindowAudioMuted(false);
        throw err;
      }
    });

    ctx.ipc.handle('device-cast:disconnect', async () => {
      this.lastSyncedVideoId = null;
      try {
        if (this.controller) {
          return await this.controller.disconnect(true);
        }
        return 0;
      } finally {
        this.setWindowAudioMuted(false);
      }
    });

    ctx.ipc.handle('device-cast:play', async () => {
      if (this.controller) {
        await this.controller.play();
      }
    });

    ctx.ipc.handle('device-cast:pause', async () => {
      if (this.controller) {
        await this.controller.pause();
      }
    });

    ctx.ipc.handle('device-cast:seek', async (positionSec: number) => {
      if (this.controller) {
        await this.controller.seek(positionSec);
      }
    });

    ctx.ipc.handle('device-cast:set-volume', async (volume: number) => {
      if (this.controller) {
        await this.controller.setVolume(volume);
      }
    });

    ctx.ipc.handle('device-cast:set-mute', async (muted: boolean) => {
      if (this.controller) {
        await this.controller.setMute(muted);
      }
    });

    ctx.ipc.handle('device-cast:next-track-hint', (track: CastTrack | null) => {
      this.controller?.setNextTrackHint(track);
    });

    ctx.ipc.handle('device-cast:clear-cache', async () => {
      if (this.controller) {
        await this.controller.clearCache();
      }
    });

    ctx.ipc.handle('device-cast:get-logs', () => {
      return this.ensureController().getLogs();
    });

    ctx.ipc.handle('device-cast:clear-logs', () => {
      this.controller?.clearLogs();
    });

    this.beforeQuitHandler = () => {
      this.setWindowAudioMuted(false);
      this.controller?.shutdown();
    };
    app.on('before-quit', this.beforeQuitHandler);
  },

  async stop(ctx) {
    this.active = false;
    this.lastSyncedVideoId = null;
    this.lastRequestedVideoId = null;
    this.lastPreparingTrack = false;
    this.setWindowAudioMuted(false);

    for (const channel of IPC_HANDLERS) {
      ctx.ipc.removeHandler(channel);
    }

    if (this.beforeQuitHandler) {
      app.off('before-quit', this.beforeQuitHandler);
      this.beforeQuitHandler = null;
    }

    await this.controller?.shutdown();
    this.controller = null;
    this.resolver?.dispose();
    this.resolver = null;
  },

  onConfigChange(newConfig) {
    this.config = newConfig;
    this.controller?.updateConfig({
      httpPort: newConfig.httpPort,
      preferredFormat: newConfig.preferredFormat,
      fsapiPin: newConfig.fsapiPin,
      autoWakeRadio: newConfig.autoWakeRadio,
      ffmpegPath: newConfig.ffmpegPath || undefined,
    });
    this.controller?.setDebugMode(newConfig.debugMode);
  },
});
