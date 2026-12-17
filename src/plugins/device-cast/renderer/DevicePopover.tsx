import { createSignal, For, Show } from 'solid-js';

import { t } from '@/i18n';

import type { CastLogEntry } from '../engine/logger';
import type { CastDevice, CastSessionState } from '../engine/types';

export interface LocalAudioSink {
  deviceId: string;
  label: string;
}

export interface ConnectButtonProps {
  connected: boolean;
  label: string;
  onClick: (event: MouseEvent) => void;
  ref?: (el: HTMLElement) => void;
}

export const ConnectButton = (props: ConnectButtonProps) => (
  <button
    aria-label={props.label}
    class={`device-cast-icon-btn${props.connected ? ' is-connected' : ''}`}
    on:click={(e) => props.onClick(e)}
    ref={props.ref}
    title={props.label}
    type="button"
  >
    <Show
      fallback={
        <svg viewBox="0 0 24 24">
          <path d="M21 3H3c-1.1 0-2 .9-2 2v3h2V5h18v14h-7v2h7c1.1 0 2-.9 2-2V5c0-1.1-.9-2-2-2zM1 18v3h3c0-1.66-1.34-3-3-3zm0-4v2c2.76 0 5 2.24 5 5h2c0-3.87-3.13-7-7-7zm0-4v2c4.97 0 9 4.03 9 9h2c0-6.08-4.93-11-11-11z" />
        </svg>
      }
      when={props.connected}
    >
      <svg viewBox="0 0 24 24">
        <path d="M1 18v3h3c0-1.66-1.34-3-3-3zm0-4v2c2.76 0 5 2.24 5 5h2c0-3.87-3.13-7-7-7zm18-7H5v1.63c3.96 1.28 7.09 4.41 8.37 8.37H19V7zM1 10v2c4.97 0 9 4.03 9 9h2c0-6.08-4.93-11-11-11zm20-7H3c-1.1 0-2 .9-2 2v3h2V5h18v14h-7v2h7c1.1 0 2-.9 2-2V5c0-1.1-.9-2-2-2z" />
      </svg>
    </Show>
  </button>
);

const DEVICE_ICON_PATHS: Record<CastDevice['protocol'], string> = {
  dlna: 'M17 2H7c-1.1 0-2 .9-2 2v16c0 1.1.9 2 2 2h10c1.1 0 2-.9 2-2V4c0-1.1-.9-2-2-2zm0 18H7V4h10v16zM12 9c1.1 0 2-.9 2-2s-.9-2-2-2-2 .9-2 2 .9 2 2 2zm0 2c-2.21 0-4 1.79-4 4s1.79 4 4 4 4-1.79 4-4-1.79-4-4-4zm0 6c-1.1 0-2-.9-2-2s.9-2 2-2 2 .9 2 2-.9 2-2 2z',
  cast: 'M21 3H3c-1.1 0-2 .9-2 2v3h2V5h18v14h-7v2h7c1.1 0 2-.9 2-2V5c0-1.1-.9-2-2-2zM1 18v3h3c0-1.66-1.34-3-3-3zm0-4v2c2.76 0 5 2.24 5 5h2c0-3.87-3.13-7-7-7zm0-4v2c4.97 0 9 4.03 9 9h2c0-6.08-4.93-11-11-11z',
  airplay:
    'M6 22h12l-6-6-6 6zM21 3H3c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h4v-2H3V5h18v12h-4v2h4c1.1 0 2-.9 2-2V5c0-1.1-.9-2-2-2z',
  local:
    'M20 18c1.1 0 2-.9 2-2V6c0-1.1-.9-2-2-2H4c-1.1 0-2 .9-2 2v10c0 1.1.9 2 2 2H0v2h24v-2h-4zM4 6h16v10H4V6z',
};

const DeviceIcon = (props: { protocol: CastDevice['protocol'] }) => (
  <svg viewBox="0 0 24 24">
    <path d={DEVICE_ICON_PATHS[props.protocol]} />
  </svg>
);

const deviceSubtitle = (device: CastDevice): string => {
  const parts: string[] = [device.host];
  if (device.protocol === 'dlna' && device.capabilities.fsapi) {
    parts.push('DLNA / FSAPI');
  } else if (device.protocol === 'dlna') {
    parts.push('UPnP / DLNA');
  } else if (device.protocol === 'cast') {
    parts.push('Chromecast');
  } else if (device.protocol === 'airplay') {
    parts.push('AirPlay');
  }
  if (device.standby) {
    parts.push(t('plugins.device-cast.ui.standby'));
  }
  return parts.join(' • ');
};

export interface DevicePopoverProps {
  open: boolean;
  scanning: boolean;
  devices: CastDevice[];
  localSinks: LocalAudioSink[];
  activeSinkId: string;
  session: CastSessionState;
  errorText: string | null;
  logs: CastLogEntry[];
  onRefresh: () => void;
  onSelectNetworkDevice: (device: CastDevice) => void;
  onSelectLocalSink: (sinkId: string) => void;
  onDisconnect: () => void;
  onVolumeChange: (volume: number) => void;
  onAddManualIp: (ip: string) => Promise<void>;
  onClearLogs: () => void;
  ref?: (el: HTMLDivElement) => void;
}

export const DevicePopover = (props: DevicePopoverProps) => {
  const [manualOpen, setManualOpen] = createSignal(false);
  const [manualIp, setManualIp] = createSignal('');
  const [probingManual, setProbingManual] = createSignal(false);
  const [devOpen, setDevOpen] = createSignal(false);
  const [copiedLogs, setCopiedLogs] = createSignal(false);

  const handleManualSubmit = async (e: Event) => {
    e.preventDefault();
    const ip = manualIp().trim();
    if (!ip || probingManual()) return;
    setProbingManual(true);
    try {
      await props.onAddManualIp(ip);
      setManualIp('');
      setManualOpen(false);
    } finally {
      setProbingManual(false);
    }
  };

  const handleCopyLogs = () => {
    const text = props.logs
      .map(
        (entry) =>
          `[${entry.ts}][${entry.level.toUpperCase()}][${entry.scope}] ${entry.message}${entry.details ? ` | ${entry.details}` : ''}`,
      )
      .join('\n');
    navigator.clipboard
      .writeText(text)
      .then(() => {
        setCopiedLogs(true);
        setTimeout(() => setCopiedLogs(false), 1500);
      })
      .catch(() => {});
  };

  return (
    <Show when={props.open}>
      <div class="device-cast-popup" ref={props.ref}>
        <div
          class="style-scope ytmusic-menu-popup-renderer device-cast-popup-container"
          role="listbox"
        >
          <div class="device-cast-header">
            <h3 class="device-cast-title">
              {t('plugins.device-cast.ui.title')}
            </h3>
            <div class="device-cast-header-actions">
              <button
                class={`device-cast-mini-btn${props.scanning ? ' is-spinning' : ''}`}
                disabled={props.scanning}
                on:click={() => props.onRefresh()}
                title={t('plugins.device-cast.ui.refresh')}
                type="button"
              >
                <svg viewBox="0 0 24 24">
                  <path d="M17.65 6.35A7.958 7.958 0 0 0 12 4c-4.42 0-7.99 3.58-7.99 8s3.57 8 7.99 8c3.73 0 6.84-2.55 7.73-6h-2.08A5.99 5.99 0 0 1 12 18c-3.31 0-6-2.69-6-6s2.69-6 6-6c1.66 0 3.14.69 4.22 1.78L13 11h7V4l-2.35 2.35z" />
                </svg>
              </button>
              <button
                class={`device-cast-mini-btn${devOpen() ? ' is-active' : ''}`}
                on:click={() => setDevOpen(!devOpen())}
                title={t('plugins.device-cast.ui.dev-logs')}
                type="button"
              >
                <svg viewBox="0 0 24 24">
                  <path d="M9.4 16.6 4.8 12l4.6-4.6L8 6l-6 6 6 6 1.4-1.4zm5.2 0 4.6-4.6-4.6-4.6L16 6l6 6-6 6-1.4-1.4z" />
                </svg>
              </button>
            </div>
          </div>

          <div class="device-cast-divider" />

          <div class="device-cast-scroll">
            <Show when={props.errorText || props.session.error}>
              <div class="device-cast-error">
                {props.errorText ?? props.session.error}
              </div>
            </Show>

            <Show when={props.session.activeDevice}>
              {(activeDevice) => (
                <>
                  <div class="device-cast-volume-row">
                    <svg viewBox="0 0 24 24">
                      <path d="M3 9v6h4l5 5V4L7 9H3zm13.5 3A4.5 4.5 0 0 0 14 7.97v8.05c1.48-.73 2.5-2.25 2.5-4.02zM14 3.23v2.06c2.89.86 5 3.54 5 6.71s-2.11 5.85-5 6.71v2.06c4.01-.91 7-4.49 7-8.77s-2.99-7.86-7-8.77z" />
                    </svg>
                    <input
                      class="device-cast-volume-slider"
                      disabled={!activeDevice().capabilities.volume}
                      max={100}
                      min={0}
                      on:input={(e) =>
                        props.onVolumeChange(Number(e.currentTarget.value))
                      }
                      type="range"
                      value={props.session.muted ? 0 : props.session.volume}
                    />
                    <span class="device-cast-volume-value">
                      {props.session.muted ? 0 : props.session.volume}%
                    </span>
                  </div>
                  <button
                    class="device-cast-row"
                    on:click={() => props.onDisconnect()}
                    type="button"
                  >
                    <span class="device-cast-row-icon">
                      <svg viewBox="0 0 24 24">
                        <path d="M19 6.41 17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z" />
                      </svg>
                    </span>
                    <span class="device-cast-row-text">
                      <span class="device-cast-row-title">
                        {t('plugins.device-cast.ui.disconnect')}
                      </span>
                    </span>
                  </button>
                  <div class="device-cast-divider" />
                </>
              )}
            </Show>

            <div class="device-cast-section-label">
              {t('plugins.device-cast.ui.network-devices')}
            </div>

            <Show
              fallback={
                <div class="device-cast-empty">
                  {props.scanning
                    ? t('plugins.device-cast.ui.searching-network')
                    : t('plugins.device-cast.ui.no-network-devices')}
                </div>
              }
              when={props.devices.length > 0}
            >
              <For each={props.devices}>
                {(device) => {
                  const isActive = () =>
                    props.session.activeDevice?.id === device.id;
                  return (
                    <button
                      class={`device-cast-row${isActive() ? ' is-active' : ''}`}
                      on:click={() => props.onSelectNetworkDevice(device)}
                      type="button"
                    >
                      <span class="device-cast-row-icon">
                        <DeviceIcon protocol={device.protocol} />
                      </span>
                      <span class="device-cast-row-text">
                        <span class="device-cast-row-title">{device.name}</span>
                        <span class="device-cast-row-sub">
                          {deviceSubtitle(device)}
                        </span>
                      </span>
                      <Show when={isActive()}>
                        <span class="device-cast-row-check">
                          <svg viewBox="0 0 24 24">
                            <path d="M9 16.17 4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z" />
                          </svg>
                        </span>
                      </Show>
                    </button>
                  );
                }}
              </For>
            </Show>

            <div class="device-cast-divider" />

            <div class="device-cast-section-label">
              {t('plugins.device-cast.ui.local-devices')}
            </div>

            <For each={props.localSinks}>
              {(sink) => {
                const isActive = () =>
                  !props.session.activeDevice &&
                  props.activeSinkId === sink.deviceId;
                return (
                  <button
                    class={`device-cast-row${isActive() ? ' is-active' : ''}`}
                    on:click={() => props.onSelectLocalSink(sink.deviceId)}
                    type="button"
                  >
                    <span class="device-cast-row-icon">
                      <DeviceIcon protocol="local" />
                    </span>
                    <span class="device-cast-row-text">
                      <span class="device-cast-row-title">
                        {sink.label ||
                          t('plugins.device-cast.ui.this-computer')}
                      </span>
                    </span>
                    <Show when={isActive()}>
                      <span class="device-cast-row-check">
                        <svg viewBox="0 0 24 24">
                          <path d="M9 16.17 4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z" />
                        </svg>
                      </span>
                    </Show>
                  </button>
                );
              }}
            </For>

            <div class="device-cast-divider" />

            <Show
              fallback={
                <button
                  class="device-cast-row"
                  on:click={() => setManualOpen(true)}
                  type="button"
                >
                  <span class="device-cast-row-icon">
                    <svg viewBox="0 0 24 24">
                      <path d="M19 13h-6v6h-2v-6H5v-2h6V5h2v6h6v2z" />
                    </svg>
                  </span>
                  <span class="device-cast-row-text">
                    <span class="device-cast-row-title">
                      {t('plugins.device-cast.ui.add-manual-ip-row')}
                    </span>
                  </span>
                </button>
              }
              when={manualOpen()}
            >
              <form
                class="device-cast-manual-form"
                on:submit={(e) => {
                  handleManualSubmit(e);
                }}
              >
                <input
                  class="device-cast-manual-input"
                  on:input={(e) => setManualIp(e.currentTarget.value)}
                  placeholder={t(
                    'plugins.device-cast.ui.manual-ip-placeholder',
                  )}
                  type="text"
                  value={manualIp()}
                />
                <button
                  class="device-cast-manual-submit"
                  disabled={probingManual() || !manualIp().trim()}
                  type="submit"
                >
                  {t('plugins.device-cast.ui.add-ip')}
                </button>
              </form>
            </Show>
          </div>

          <Show when={devOpen()}>
            <div class="device-cast-dev-panel">
              <div class="device-cast-dev-toolbar">
                <span>
                  {t('plugins.device-cast.ui.dev-logs')} ({props.logs.length})
                </span>
                <div class="device-cast-dev-actions">
                  <button
                    class="device-cast-dev-link"
                    on:click={() => handleCopyLogs()}
                    type="button"
                  >
                    {copiedLogs()
                      ? t('plugins.device-cast.ui.copied')
                      : t('plugins.device-cast.ui.copy-logs')}
                  </button>
                  <button
                    class="device-cast-dev-link"
                    on:click={() => props.onClearLogs()}
                    type="button"
                  >
                    {t('plugins.device-cast.ui.clear-logs')}
                  </button>
                </div>
              </div>
              <div class="device-cast-dev-logs">
                <Show
                  fallback={<div>{t('plugins.device-cast.ui.no-logs')}</div>}
                  when={props.logs.length > 0}
                >
                  <For each={props.logs}>
                    {(entry) => (
                      <div class={`device-cast-log-line is-${entry.level}`}>
                        [{entry.ts}] [{entry.scope}] {entry.message}
                        {entry.details ? ` — ${entry.details}` : ''}
                      </div>
                    )}
                  </For>
                </Show>
              </div>
            </div>
          </Show>
        </div>
      </div>
    </Show>
  );
};

export interface ActiveCastBannerProps {
  session: CastSessionState;
  onOpenPicker: () => void;
  onDisconnect: () => void;
}

export const ActiveCastBanner = (props: ActiveCastBannerProps) => (
  <Show when={props.session.activeDevice}>
    {(device) => (
      <div class="device-cast-status-chip">
        <svg class="device-cast-status-chip-icon" viewBox="0 0 24 24">
          <path d="M1 18v3h3c0-1.66-1.34-3-3-3zm0-4v2c2.76 0 5 2.24 5 5h2c0-3.87-3.13-7-7-7zm18-7H5v1.63c3.96 1.28 7.09 4.41 8.37 8.37H19V7zM1 10v2c4.97 0 9 4.03 9 9h2c0-6.08-4.93-11-11-11zm20-7H3c-1.1 0-2 .9-2 2v3h2V5h18v14h-7v2h7c1.1 0 2-.9 2-2V5c0-1.1-.9-2-2-2z" />
        </svg>
        <span>
          {props.session.preparingTrack
            ? t('plugins.device-cast.ui.connecting-to', {
                device: device().name,
              })
            : t('plugins.device-cast.ui.playing-on', {
                device: device().name,
              })}
        </span>
        <button
          class="device-cast-status-chip-btn"
          on:click={() => props.onOpenPicker()}
          type="button"
        >
          {t('plugins.device-cast.ui.switch')}
        </button>
        <button
          class="device-cast-status-chip-btn"
          on:click={() => props.onDisconnect()}
          type="button"
        >
          {t('plugins.device-cast.ui.disconnect-short')}
        </button>
      </div>
    )}
  </Show>
);
