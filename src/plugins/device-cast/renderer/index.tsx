import {
  autoUpdate,
  computePosition,
  flip,
  offset,
  shift,
} from '@floating-ui/dom';
import { createSignal } from 'solid-js';
import { render } from 'solid-js/web';

import { t } from '@/i18n';
import { createAddToToastAction } from '@/plugins/utils/renderer';
import { getSongInfo } from '@/providers/song-info-front';
import { createRenderer } from '@/utils';

import {
  ActiveCastBanner,
  ConnectButton,
  DevicePopover,
  type LocalAudioSink,
} from './DevicePopover';

import type { DeviceCastConfig } from '../config';
import type { CastLogEntry } from '../engine/logger';
import type { CastDevice, CastSessionState, CastTrack } from '../engine/types';
import type { RendererContext } from '@/types/contexts';
import type { GetState, QueueItem } from '@/types/datahost-get-state';
import type { MusicPlayer } from '@/types/music-player';
import type { AppElement } from '@/types/queue';

type SinkAudioContext = AudioContext & {
  sinkId?: string | { type: string };
  setSinkId?: (sinkId: string) => Promise<void>;
};

type SinkVideoElement = HTMLVideoElement & {
  sinkId?: string;
  setSinkId?: (sinkId: string) => Promise<void>;
};

const parseDurationText = (raw: string | undefined): number => {
  if (!raw) return 0;
  const parts = raw
    .trim()
    .split(':')
    .map((part) => Number(part));
  if (parts.some((part) => !Number.isFinite(part))) return 0;
  if (parts.length === 2) {
    const minsSec = parts[0] * 60;
    return minsSec + parts[1];
  }
  if (parts.length === 3) {
    const hoursSec = parts[0] * 3600;
    const minsSec = parts[1] * 60;
    return hoursSec + minsSec + parts[2];
  }
  return 0;
};

const extractQueueSnapshot = (): {
  queue: CastTrack[];
  currentIndex: number;
  nextTrack: CastTrack | null;
} => {
  const playerBar = document.querySelector<
    HTMLElement & { getState?: () => GetState }
  >('ytmusic-player-bar');
  const queueState = playerBar?.getState?.()?.queue;
  if (!queueState || !Array.isArray(queueState.items)) {
    return { queue: [], currentIndex: -1, nextTrack: null };
  }

  const tracks: CastTrack[] = [];
  let currentIndex = -1;

  queueState.items.forEach((item: QueueItem, idx: number) => {
    const renderer =
      item.playlistPanelVideoRenderer ??
      item.playlistPanelVideoWrapperRenderer?.primaryRenderer
        ?.playlistPanelVideoRenderer;
    if (!renderer?.videoId) return;

    if (renderer.selected || idx === queueState.selectedItemIndex) {
      currentIndex = tracks.length;
    }

    const title =
      renderer.title?.runs?.map((run) => run.text).join('') || 'Unknown Title';
    const artist =
      renderer.shortBylineText?.runs?.[0]?.text ??
      renderer.longBylineText?.runs?.[0]?.text ??
      'Unknown Artist';
    const durationSec = parseDurationText(renderer.lengthText?.runs?.[0]?.text);
    const thumbnailUrl = renderer.thumbnail?.thumbnails?.at(-1)?.url;

    tracks.push({
      videoId: renderer.videoId,
      title,
      artist,
      durationSec,
      thumbnailUrl,
    });
  });

  const nextTrack =
    currentIndex >= 0 && currentIndex + 1 < tracks.length
      ? tracks[currentIndex + 1]
      : null;

  return { queue: tracks, currentIndex, nextTrack };
};

const showToast = (message: string) => {
  const appApi = document.querySelector<AppElement>('ytmusic-app');
  appApi?.handleAddToToastAction?.(createAddToToastAction(message));
};

const defaultSessionState: CastSessionState = {
  activeDevice: null,
  playbackState: 'IDLE',
  currentTrack: null,
  positionSec: 0,
  durationSec: 0,
  volume: 50,
  muted: false,
};

const INNERTUBE_PLAYER_PATH =
  '/\u0079\u006f\u0075\u0074\u0075\u0062\u0065i/v1/player';

interface RendererState {
  active: boolean;
  debugMode: boolean;
  playerApi: MusicPlayer | null;
  ipc: RendererContext<DeviceCastConfig>['ipc'] | null;
  fetchHookInstalled: boolean;
  audioContext: SinkAudioContext | null;
  selectedLocalSinkId: string;
  remoteCastActive: boolean;
  isConnectingRemote: boolean;
  lastLocalVideoId: string | null;
  savedLocalVolume: number | null;
  savedLocalMuted: boolean | null;
  wasPreparingTrack: boolean;
  suppressVolumeFeedbackUntilMs: number;
  lastLocalVolumeDragMs: number;
  lastSentRemoteVolume: number | null;
  lastSentRemoteMuted: boolean | null;
  volumeDebounceTimer: ReturnType<typeof setTimeout> | null;
  videoChangeHintTimer: ReturnType<typeof setTimeout> | null;
  mountObserver: MutationObserver | null;
  mountObserverTimer: ReturnType<typeof setTimeout> | null;
  boundVideoEl: HTMLVideoElement | null;
  buttonMount: HTMLDivElement | null;
  overlayMount: HTMLDivElement | null;
  disposeButton: (() => void) | null;
  disposeOverlay: (() => void) | null;
  stopFloating: (() => void) | null;
  audioCanPlayHandler: (event: CustomEvent<Compressor>) => void;
  volumeChangeHandler: () => void;
  videoPlayGuardHandler: () => void;
  outsideClickHandler: (event: MouseEvent) => void;
  escapeKeyHandler: (event: KeyboardEvent) => void;
  videoChangeHandler: () => void;
  applyLocalSink: (sinkId: string, forceRebind?: boolean) => Promise<void>;
  syncNativePlayerVolume: (volume: number, muted: boolean) => void;
  handleCastSessionTransition: (nextState: CastSessionState) => void;
  restoreLocalVolumeBeforeUnmute: () => void;
  pushNextTrackHint: () => void;
}

export const renderer = createRenderer<RendererState, DeviceCastConfig>({
  active: false,
  debugMode: false,
  playerApi: null,
  ipc: null,
  fetchHookInstalled: false,
  audioContext: null,
  selectedLocalSinkId: 'default',
  remoteCastActive: false,
  isConnectingRemote: false,
  lastLocalVideoId: null,
  savedLocalVolume: null,
  savedLocalMuted: null,
  wasPreparingTrack: false,
  suppressVolumeFeedbackUntilMs: 0,
  lastLocalVolumeDragMs: 0,
  lastSentRemoteVolume: null,
  lastSentRemoteMuted: null,
  volumeDebounceTimer: null,
  videoChangeHintTimer: null,
  mountObserver: null,
  mountObserverTimer: null,
  boundVideoEl: null,
  buttonMount: null,
  overlayMount: null,
  disposeButton: null,
  disposeOverlay: null,
  stopFloating: null,

  async applyLocalSink(sinkId, forceRebind = false) {
    this.selectedLocalSinkId = sinkId;
    const targetSink = sinkId === 'default' ? '' : sinkId;

    const ctx = this.audioContext;
    if (ctx?.setSinkId) {
      // Chromium treats setSinkId(currentSinkId) as a no-op even if Windows WASAPI dropped the device
      // on track change; bouncing through '' forces Chromium to re-open the selected output endpoint.
      if (forceRebind && targetSink !== '' && ctx.sinkId === targetSink) {
        await ctx.setSinkId('').catch(() => {});
      }
      await ctx.setSinkId(targetSink);
      if (ctx.state === 'suspended') {
        await ctx.resume().catch(() => {});
      }
    }

    const videoEl = document.querySelector<SinkVideoElement>('video');
    if (videoEl?.setSinkId) {
      try {
        if (forceRebind && targetSink !== '' && videoEl.sinkId === targetSink) {
          await videoEl.setSinkId('').catch(() => {});
        }
        await videoEl.setSinkId(targetSink);
      } catch {
        // Ignore if <video> is exclusively routed via MediaElementAudioSourceNode
      }
    }
  },

  syncNativePlayerVolume(volume, muted) {
    const api = this.playerApi;
    if (!api) return;
    const clamped = Math.max(0, Math.min(100, Math.round(volume)));
    this.suppressVolumeFeedbackUntilMs = Date.now() + 800;

    try {
      api.setVolume(clamped);
      if (muted && !api.isMuted()) {
        api.mute();
      } else if (!muted && api.isMuted()) {
        api.unMute();
      }
    } catch {
      // Ignore if playerApi is mid-navigation
    }

    for (const selector of [
      '#volume-slider',
      '#expand-volume-slider',
      'ytmusic-miniplayer .ytSliderShapeVerticalSlider',
    ]) {
      const slider = document.querySelector<HTMLInputElement>(selector);
      if (slider) {
        const displayVal = muted ? 0 : clamped;
        slider.value = String(displayVal);
        if (slider.classList.contains('ytSliderShapeVerticalSlider')) {
          slider.style.setProperty(
            '--yt-slider-shape-gradient-percent',
            `${displayVal}%`,
          );
        }
      }
    }
  },

  restoreLocalVolumeBeforeUnmute() {
    if (this.volumeDebounceTimer) {
      clearTimeout(this.volumeDebounceTimer);
      this.volumeDebounceTimer = null;
    }
    if (this.savedLocalVolume !== null) {
      this.syncNativePlayerVolume(
        this.savedLocalVolume,
        Boolean(this.savedLocalMuted),
      );
    }
    this.remoteCastActive = false;
    this.isConnectingRemote = false;
    this.wasPreparingTrack = false;
    this.savedLocalVolume = null;
    this.savedLocalMuted = null;
    this.lastSentRemoteVolume = null;
    this.lastSentRemoteMuted = null;
  },

  handleCastSessionTransition(nextState) {
    const isNowRemote = Boolean(nextState.activeDevice);
    const api = this.playerApi;

    if (isNowRemote && !this.remoteCastActive) {
      if (api) {
        this.savedLocalVolume = Math.round(api.getVolume());
        this.savedLocalMuted = api.isMuted();
      }
      this.remoteCastActive = true;
      this.wasPreparingTrack = Boolean(nextState.preparingTrack);
      this.lastSentRemoteVolume = nextState.volume;
      this.lastSentRemoteMuted = nextState.muted;
      this.syncNativePlayerVolume(nextState.volume, nextState.muted);
      return;
    }

    if (!isNowRemote && this.remoteCastActive) {
      this.restoreLocalVolumeBeforeUnmute();
      return;
    }

    if (isNowRemote && api) {
      // Keep local player paused while remote device is preparing/buffering a new track
      // so Pear Desktop's timeline waits cleanly and never drifts ahead of the radio.
      if (nextState.preparingTrack) {
        this.wasPreparingTrack = true;
        api.pauseVideo();
      } else if (
        this.wasPreparingTrack &&
        nextState.playbackState === 'PLAYING'
      ) {
        this.wasPreparingTrack = false;
        const localPos = api.getCurrentTime() || 0;
        if (Math.abs(localPos - nextState.positionSec) > 1.5) {
          api.seekTo(nextState.positionSec);
        }
        if (api.getPlayerState() !== 1) {
          api.playVideo();
        }
      }

      // While casting, reflect external radio knob / remote volume changes back to YouTube Music's slider
      if (Date.now() > this.lastLocalVolumeDragMs + 1500) {
        const currentSliderVol = Math.round(api.getVolume());
        const currentMuted = api.isMuted();
        if (
          nextState.volume !== currentSliderVol ||
          nextState.muted !== currentMuted
        ) {
          this.lastSentRemoteVolume = nextState.volume;
          this.lastSentRemoteMuted = nextState.muted;
          this.syncNativePlayerVolume(nextState.volume, nextState.muted);
        }
      }
    }
  },

  pushNextTrackHint() {
    if (!this.ipc) return;
    const { nextTrack } = extractQueueSnapshot();
    this.ipc.invoke('device-cast:next-track-hint', nextTrack).catch(() => {});
  },

  audioCanPlayHandler({ detail: { audioContext } }) {
    this.audioContext = audioContext;
    // Re-apply user's chosen local audio output on every new track so Chromium/WASAPI
    // cannot silently fall back to the default system output when a song ends.
    if (this.selectedLocalSinkId && this.selectedLocalSinkId !== 'default') {
      this.applyLocalSink(this.selectedLocalSinkId, true).catch(() => {});
    }
  },

  volumeChangeHandler() {},
  videoPlayGuardHandler() {
    if (
      (this.isConnectingRemote ||
        (this.remoteCastActive && this.wasPreparingTrack)) &&
      this.playerApi
    ) {
      this.playerApi.pauseVideo();
    }
  },
  outsideClickHandler() {},
  escapeKeyHandler() {},
  videoChangeHandler() {
    const newVid = this.playerApi?.getVideoData()?.video_id ?? null;
    if (
      this.remoteCastActive &&
      this.playerApi &&
      newVid &&
      newVid !== this.lastLocalVideoId
    ) {
      this.lastLocalVideoId = newVid;
      // Immediately freeze autoplay on actual track switch while the radio prepares the new track
      this.wasPreparingTrack = true;
      this.playerApi.pauseVideo();
    } else if (newVid) {
      this.lastLocalVideoId = newVid;
    }
    if (this.videoChangeHintTimer) {
      clearTimeout(this.videoChangeHintTimer);
    }
    this.videoChangeHintTimer = setTimeout(() => {
      this.videoChangeHintTimer = null;
      if (this.active) {
        this.pushNextTrackHint();
      }
    }, 600);
  },

  async start({ getConfig, ipc }) {
    this.active = true;
    this.ipc = ipc;
    try {
      const cfg = await getConfig();
      this.debugMode = Boolean(cfg.debugMode);
    } catch {
      // Keep default debugMode=false
    }
    if (this.fetchHookInstalled) return;
    this.fetchHookInstalled = true;

    const textDecoder = new TextDecoder();
    const decodeBodyText = (body: unknown): string | null => {
      if (typeof body === 'string') return body;
      if (body instanceof ArrayBuffer) {
        return textDecoder.decode(new Uint8Array(body));
      }
      if (ArrayBuffer.isView(body)) {
        return textDecoder.decode(
          new Uint8Array(body.buffer, body.byteOffset, body.byteLength),
        );
      }
      return null;
    };

    const inspectPlayerBody = (bodyText: string) => {
      if (!this.active || !this.ipc) return;
      try {
        const parsed = JSON.parse(bodyText) as {
          videoId?: string;
          serviceIntegrityDimensions?: { poToken?: string };
          context?: { client?: { visitorData?: string } };
        };
        const poToken = parsed.serviceIntegrityDimensions?.poToken;
        const visitorData = parsed.context?.client?.visitorData;
        if (poToken || visitorData || parsed.videoId) {
          this.ipc.send('device-cast:session-auth', {
            poToken,
            visitorData,
            videoId: parsed.videoId,
          });
        }
      } catch {
        // Not a JSON player payload
      }
    };

    // Push live VISITOR_DATA from window.ytcfg immediately if available
    try {
      const ytcfg = (
        window as Window & { ytcfg?: { get?: (key: string) => unknown } }
      ).ytcfg;
      const visitorData = ytcfg?.get?.('VISITOR_DATA');
      if (typeof visitorData === 'string' && visitorData.length > 0) {
        ipc.send('device-cast:session-auth', { visitorData });
      }
    } catch {
      // Ignore if ytcfg is not ready yet
    }

    const originalFetch = window.fetch.bind(window);
    window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
      if (this.active) {
        try {
          const url =
            typeof input === 'string'
              ? input
              : input instanceof URL
                ? input.toString()
                : input.url;
          if (url.includes(INNERTUBE_PLAYER_PATH)) {
            const decoded = decodeBodyText(init?.body);
            if (decoded) {
              inspectPlayerBody(decoded);
            } else if (init?.body instanceof Blob) {
              init.body
                .text()
                .then(inspectPlayerBody)
                .catch(() => {});
            } else if (input instanceof Request) {
              input
                .clone()
                .text()
                .then(inspectPlayerBody)
                .catch(() => {});
            }
          }
        } catch {
          // Never interfere with host fetch calls
        }
      }
      return originalFetch(input, init);
    };

    // oxlint-disable-next-line typescript/unbound-method
    const origOpen = XMLHttpRequest.prototype.open;
    // oxlint-disable-next-line typescript/unbound-method
    const origSend = XMLHttpRequest.prototype.send;
    const xhrUrls = new WeakMap<XMLHttpRequest, string>();
    const isPluginActive = () => this.active;

    XMLHttpRequest.prototype.open = function (
      method: string,
      url: string | URL,
      async?: boolean,
      username?: string | null,
      password?: string | null,
    ) {
      if (isPluginActive()) {
        xhrUrls.set(this, String(url));
      }
      return origOpen.call(
        this,
        method,
        url,
        async ?? true,
        username ?? null,
        password ?? null,
      );
    };

    XMLHttpRequest.prototype.send = function (
      body?: Document | XMLHttpRequestBodyInit | null,
    ) {
      if (isPluginActive()) {
        try {
          const url = xhrUrls.get(this) ?? '';
          if (url.includes(INNERTUBE_PLAYER_PATH)) {
            const decoded = decodeBodyText(body);
            if (decoded) {
              inspectPlayerBody(decoded);
            } else if (body instanceof Blob) {
              body
                .text()
                .then(inspectPlayerBody)
                .catch(() => {});
            }
          }
        } catch {
          // Never interfere with host XHR calls
        }
      }
      return origSend.call(this, body);
    };
  },

  onConfigChange(newConfig) {
    this.debugMode = Boolean(newConfig.debugMode);
  },

  onPlayerApiReady(playerApi, { ipc }) {
    this.playerApi = playerApi;
    this.ipc = ipc;

    const [open, setOpen] = createSignal(false);
    const [scanning, setScanning] = createSignal(false);
    const [devices, setDevices] = createSignal<CastDevice[]>([]);
    const [localSinks, setLocalSinks] = createSignal<LocalAudioSink[]>([
      {
        deviceId: 'default',
        label: t('plugins.device-cast.ui.this-computer'),
      },
    ]);
    const [activeSinkId, setActiveSinkId] = createSignal('default');
    const [session, setSession] =
      createSignal<CastSessionState>(defaultSessionState);
    const [errorText, setErrorText] = createSignal<string | null>(null);
    const [logs, setLogs] = createSignal<CastLogEntry[]>([]);

    let anchorEl: HTMLElement | undefined;
    let popoverEl: HTMLDivElement | undefined;
    let isPopoverOpen = false;

    const refreshLocalSinks = async () => {
      try {
        const enumerated = await navigator.mediaDevices.enumerateDevices();
        const outputs = enumerated
          .filter((entry) => entry.kind === 'audiooutput')
          .map((entry, idx) => ({
            deviceId: entry.deviceId,
            label:
              entry.label ||
              (entry.deviceId === 'default'
                ? t('plugins.device-cast.ui.this-computer')
                : `Audio Output ${idx + 1}`),
          }));
        if (outputs.length > 0) {
          setLocalSinks(outputs);
        }
      } catch {
        // Keep default computer entry if enumerateDevices is restricted
      }
    };

    const runDiscovery = async () => {
      if (scanning()) return;
      setScanning(true);
      setErrorText(null);
      try {
        await refreshLocalSinks();
        const found = (await ipc.invoke(
          'device-cast:discover',
        )) as CastDevice[];
        setDevices(found);
      } catch (err) {
        setErrorText(err instanceof Error ? err.message : String(err));
      } finally {
        setScanning(false);
      }
    };

    const updateFloatingPosition = () => {
      if (!anchorEl || !popoverEl) return;
      computePosition(anchorEl, popoverEl, {
        strategy: 'fixed',
        placement: 'top-end',
        middleware: [offset(12), flip(), shift({ padding: 12 })],
      })
        .then(({ x, y }) => {
          if (!popoverEl) return;
          popoverEl.style.right = 'auto';
          popoverEl.style.bottom = 'auto';
          popoverEl.style.left = `${Math.round(x)}px`;
          popoverEl.style.top = `${Math.round(y)}px`;
        })
        .catch(() => {});
    };

    const setPopoverOpen = (nextOpen: boolean) => {
      isPopoverOpen = nextOpen;
      setOpen(nextOpen);
      this.stopFloating?.();
      this.stopFloating = null;

      if (nextOpen) {
        requestAnimationFrame(() => {
          if (anchorEl && popoverEl) {
            this.stopFloating = autoUpdate(
              anchorEl,
              popoverEl,
              updateFloatingPosition,
            );
          }
        });
        runDiscovery();
      }
    };

    const handleConnectNetworkDevice = async (device: CastDevice) => {
      if (this.isConnectingRemote) return;
      setErrorText(null);
      const songInfo = getSongInfo();
      const currentTime = Math.floor(playerApi.getCurrentTime() || 0);
      const wasPlayingLocally = playerApi.getPlayerState() === 1;
      const videoData = playerApi.getVideoData();
      const videoId = songInfo.videoId || videoData?.video_id;
      this.lastLocalVideoId = videoId ?? null;

      // Freeze local playback & timeline immediately while connecting/buffering on the remote device
      // so the timeline never runs ahead and causes desync.
      this.isConnectingRemote = true;
      if (wasPlayingLocally) {
        playerApi.pauseVideo();
      }

      const { queue, currentIndex } = extractQueueSnapshot();

      const track: CastTrack | null = videoId
        ? {
            videoId,
            title: songInfo.title || videoData?.title || 'Unknown Title',
            artist: songInfo.artist || videoData?.author || 'Unknown Artist',
            album: songInfo.album ?? undefined,
            trackNumber: currentIndex >= 0 ? currentIndex + 1 : undefined,
            durationSec:
              songInfo.songDuration || Math.floor(playerApi.getDuration() || 0),
            thumbnailUrl: songInfo.imageSrc ?? undefined,
          }
        : null;

      try {
        const nextState = (await ipc.invoke('device-cast:connect', {
          deviceId: device.id,
          track,
          startSec: currentTime,
          queue,
          currentIndex,
        })) as CastSessionState;
        this.isConnectingRemote = false;
        setSession(nextState);
        this.handleCastSessionTransition(nextState);
        if (nextState.activeDevice && nextState.playbackState === 'PLAYING') {
          this.wasPreparingTrack = false;
          const localNow = playerApi.getCurrentTime() || 0;
          if (Math.abs(localNow - nextState.positionSec) > 1.5) {
            playerApi.seekTo(nextState.positionSec);
          }
          if (playerApi.getPlayerState() !== 1) {
            // Local webContents is already muted; start muted local player in lockstep with the radio
            playerApi.playVideo();
          }
        }
        this.pushNextTrackHint();
        showToast(
          t('plugins.device-cast.toast.connected', { device: device.name }),
        );
      } catch (err) {
        this.isConnectingRemote = false;
        this.wasPreparingTrack = false;
        if (wasPlayingLocally) {
          playerApi.playVideo();
        }
        const msg = err instanceof Error ? err.message : String(err);
        setErrorText(msg);
        showToast(
          t('plugins.device-cast.toast.connect-failed', { error: msg }),
        );
      }
    };

    const handleDisconnect = async () => {
      setErrorText(null);
      // Restore saved PC volume while webContents is still muted so unmuting never blips at radio volume
      this.restoreLocalVolumeBeforeUnmute();
      try {
        const resumePos = (await ipc.invoke(
          'device-cast:disconnect',
        )) as number;
        if (typeof resumePos === 'number' && resumePos > 1) {
          playerApi.seekTo(resumePos);
        }
        setSession(defaultSessionState);
        showToast(t('plugins.device-cast.toast.disconnected'));
      } catch (err) {
        setErrorText(err instanceof Error ? err.message : String(err));
      }
    };

    const handleSelectLocalSink = async (sinkId: string) => {
      if (session().activeDevice) {
        await handleDisconnect();
      }
      setActiveSinkId(sinkId);
      try {
        await this.applyLocalSink(sinkId, true);
      } catch (err) {
        setErrorText(err instanceof Error ? err.message : String(err));
      }
      setPopoverOpen(false);
    };

    const handleAddManualIp = async (ip: string) => {
      setErrorText(null);
      const found = (await ipc.invoke(
        'device-cast:add-manual-ip',
        ip,
      )) as CastDevice | null;
      if (!found) {
        setErrorText(t('plugins.device-cast.ui.manual-ip-not-found', { ip }));
        return;
      }
      setDevices((prev) => [
        ...prev.filter((item) => item.id !== found.id),
        found,
      ]);
      showToast(
        t('plugins.device-cast.toast.device-added', { device: found.name }),
      );
    };

    const dispatchRemoteVolume = (vol: number, muted: boolean) => {
      const clamped = Math.max(0, Math.min(100, Math.round(vol)));
      this.lastLocalVolumeDragMs = Date.now();
      setSession((prev) => ({ ...prev, volume: clamped, muted }));

      if (muted !== this.lastSentRemoteMuted) {
        this.lastSentRemoteMuted = muted;
        ipc.invoke('device-cast:set-mute', muted).catch(() => {});
      }

      if (clamped !== this.lastSentRemoteVolume) {
        if (this.volumeDebounceTimer) {
          clearTimeout(this.volumeDebounceTimer);
        }
        this.volumeDebounceTimer = setTimeout(() => {
          this.volumeDebounceTimer = null;
          if (!this.remoteCastActive) return;
          this.lastSentRemoteVolume = clamped;
          ipc.invoke('device-cast:set-volume', clamped).catch(() => {});
        }, 80);
      }
    };

    const handleNativeVolumeChange = () => {
      if (!this.remoteCastActive) return;
      if (Date.now() < this.suppressVolumeFeedbackUntilMs) return;

      const activeDevice = session().activeDevice;
      if (!activeDevice?.capabilities.volume) return;

      const vol = Math.max(0, Math.min(100, Math.round(playerApi.getVolume())));
      const muted = playerApi.isMuted();
      dispatchRemoteVolume(vol, muted);
    };

    const handlePopoverVolumeChange = (volume: number) => {
      if (!this.remoteCastActive) return;
      const clamped = Math.max(0, Math.min(100, Math.round(volume)));
      // Keep YouTube Music's main player-bar slider in sync with the popover slider
      this.syncNativePlayerVolume(clamped, false);
      dispatchRemoteVolume(clamped, false);
    };

    ipc.on('device-cast:state-updated', (nextState: CastSessionState) => {
      setSession(nextState);
      this.handleCastSessionTransition(nextState);
    });

    ipc.on('device-cast:devices-updated', (nextDevices: CastDevice[]) => {
      setDevices(nextDevices);
    });

    ipc.on('device-cast:log-entry', (entry: CastLogEntry) => {
      setLogs((prev) => {
        const next = [...prev, entry];
        return next.length > 200 ? next.slice(next.length - 200) : next;
      });
      const prefix = `[device-cast][${entry.ts}][${entry.scope}]`;
      if (entry.level === 'error') {
        console.error(prefix, entry.message, entry.details ?? '');
      } else if (entry.level === 'warn') {
        console.warn(prefix, entry.message, entry.details ?? '');
      } else if (this.debugMode) {
        console.log(prefix, entry.message, entry.details ?? '');
      }
    });

    ipc
      .invoke('device-cast:get-logs')
      .then((initialLogs: unknown) => {
        if (Array.isArray(initialLogs)) {
          setLogs(initialLogs as CastLogEntry[]);
        }
      })
      .catch(() => {});

    ipc
      .invoke('device-cast:get-state')
      .then((initial: unknown) => {
        const state = initial as CastSessionState;
        if (state?.activeDevice) {
          setSession(state);
          this.handleCastSessionTransition(state);
        }
      })
      .catch(() => {});

    const handleOutsideClick = (event: MouseEvent) => {
      if (!isPopoverOpen) return;
      const path = event.composedPath();
      if (
        (popoverEl && path.includes(popoverEl)) ||
        (anchorEl && path.includes(anchorEl))
      ) {
        return;
      }
      setPopoverOpen(false);
    };

    const handleEscapeKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && isPopoverOpen) {
        setPopoverOpen(false);
      }
    };

    this.volumeChangeHandler = handleNativeVolumeChange;
    this.outsideClickHandler = handleOutsideClick;
    this.escapeKeyHandler = handleEscapeKey;

    const videoEl = document.querySelector<HTMLVideoElement>('video');
    if (videoEl) {
      this.boundVideoEl = videoEl;
      videoEl.addEventListener('volumechange', this.volumeChangeHandler);
      videoEl.addEventListener('play', this.videoPlayGuardHandler);
      videoEl.addEventListener('playing', this.videoPlayGuardHandler);
    }

    document.addEventListener(
      'peard:audio-can-play',
      this.audioCanPlayHandler,
      {
        passive: true,
      },
    );
    playerApi.addEventListener('videodatachange', this.videoChangeHandler);
    document.addEventListener('mousedown', this.outsideClickHandler);
    document.addEventListener('keydown', this.escapeKeyHandler);

    const mountButton = () => {
      const classicRightControls = document.querySelector(
        '.right-controls-buttons',
      );
      const miniPlayerRightSection = document.querySelector(
        'ytmusic-miniplayer .ytMusicMiniPlayerRightSection',
      );
      const targetContainer = classicRightControls ?? miniPlayerRightSection;
      if (!targetContainer) return false;

      const isMiniPlayer =
        !classicRightControls && Boolean(miniPlayerRightSection);
      this.buttonMount = document.createElement('div');
      this.buttonMount.className = isMiniPlayer
        ? 'device-cast-button-host is-miniplayer'
        : 'device-cast-button-host';

      if (isMiniPlayer) {
        const menuBtn = targetContainer.querySelector(
          '.ytMusicMiniPlayerMenuButton',
        );
        if (menuBtn) {
          targetContainer.insertBefore(this.buttonMount, menuBtn);
        } else {
          targetContainer.append(this.buttonMount);
        }
      } else {
        // Insert after the volume/mute controls (never before #volume-slider) so Polymer's
        // tp-yt-paper-slider keeps its full track width, then trigger a layout pass.
        const togglePageBtn = targetContainer.querySelector(
          '.toggle-player-page-button',
        );
        if (togglePageBtn) {
          targetContainer.insertBefore(this.buttonMount, togglePageBtn);
        } else {
          targetContainer.append(this.buttonMount);
        }
      }

      this.disposeButton = render(
        () => (
          <ConnectButton
            connected={Boolean(session().activeDevice)}
            label={
              session().activeDevice
                ? t('plugins.device-cast.ui.playing-on', {
                    device: session().activeDevice!.name,
                  })
                : t('plugins.device-cast.ui.title')
            }
            onClick={(e) => {
              e.stopPropagation();
              setPopoverOpen(!open());
            }}
            ref={(el) => {
              anchorEl = el;
            }}
          />
        ),
        this.buttonMount,
      );

      if (!isMiniPlayer) {
        requestAnimationFrame(() => {
          document
            .querySelector('#volume-slider')
            ?.dispatchEvent(new CustomEvent('iron-resize', { bubbles: true }));
          window.dispatchEvent(new Event('resize'));
        });
      }
      return true;
    };

    if (!mountButton()) {
      const mountObserver = new MutationObserver(() => {
        if (this.active && mountButton()) {
          mountObserver.disconnect();
          this.mountObserver = null;
          if (this.mountObserverTimer) {
            clearTimeout(this.mountObserverTimer);
            this.mountObserverTimer = null;
          }
        }
      });
      this.mountObserver = mountObserver;
      mountObserver.observe(document.body, { childList: true, subtree: true });
      this.mountObserverTimer = setTimeout(() => {
        this.mountObserver?.disconnect();
        this.mountObserver = null;
        this.mountObserverTimer = null;
      }, 10_000);
    }

    this.overlayMount = document.createElement('div');
    document.body.appendChild(this.overlayMount);
    this.disposeOverlay = render(
      () => (
        <>
          <DevicePopover
            activeSinkId={activeSinkId()}
            devices={devices()}
            errorText={errorText()}
            localSinks={localSinks()}
            logs={logs()}
            onAddManualIp={handleAddManualIp}
            onClearLogs={() => {
              setLogs([]);
              ipc.invoke('device-cast:clear-logs').catch(() => {});
            }}
            onDisconnect={() => {
              handleDisconnect();
            }}
            onRefresh={() => {
              runDiscovery();
            }}
            onSelectLocalSink={(sinkId) => {
              handleSelectLocalSink(sinkId);
            }}
            onSelectNetworkDevice={(device) => {
              handleConnectNetworkDevice(device);
            }}
            onVolumeChange={handlePopoverVolumeChange}
            open={open()}
            ref={(el) => {
              popoverEl = el;
            }}
            scanning={scanning()}
            session={session()}
          />
          <ActiveCastBanner
            onDisconnect={() => {
              handleDisconnect();
            }}
            onOpenPicker={() => setPopoverOpen(true)}
            session={session()}
          />
        </>
      ),
      this.overlayMount,
    );
  },

  stop() {
    this.active = false;
    this.stopFloating?.();
    this.stopFloating = null;
    this.restoreLocalVolumeBeforeUnmute();

    if (this.videoChangeHintTimer) {
      clearTimeout(this.videoChangeHintTimer);
      this.videoChangeHintTimer = null;
    }
    if (this.mountObserverTimer) {
      clearTimeout(this.mountObserverTimer);
      this.mountObserverTimer = null;
    }
    this.mountObserver?.disconnect();
    this.mountObserver = null;

    this.boundVideoEl?.removeEventListener(
      'volumechange',
      this.volumeChangeHandler,
    );
    this.boundVideoEl?.removeEventListener('play', this.videoPlayGuardHandler);
    this.boundVideoEl?.removeEventListener(
      'playing',
      this.videoPlayGuardHandler,
    );
    this.boundVideoEl = null;

    document.removeEventListener(
      'peard:audio-can-play',
      this.audioCanPlayHandler,
    );
    this.playerApi?.removeEventListener(
      'videodatachange',
      this.videoChangeHandler,
    );
    document.removeEventListener('mousedown', this.outsideClickHandler);
    document.removeEventListener('keydown', this.escapeKeyHandler);

    this.ipc?.removeAllListeners('device-cast:state-updated');
    this.ipc?.removeAllListeners('device-cast:devices-updated');
    this.ipc?.removeAllListeners('device-cast:log-entry');

    this.disposeButton?.();
    this.disposeButton = null;
    this.disposeOverlay?.();
    this.disposeOverlay = null;
    this.buttonMount?.remove();
    this.buttonMount = null;
    this.overlayMount?.remove();
    this.overlayMount = null;
  },
});
