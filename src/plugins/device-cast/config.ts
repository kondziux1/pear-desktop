import type { CastDevice } from './engine/types';
import type { PluginConfig } from '@/types/plugins';

export interface DeviceCastConfig extends PluginConfig {
  httpPort: number;
  preferredFormat: 'auto' | 'aac' | 'mp3';
  fsapiPin: string;
  autoWakeRadio: boolean;
  debugMode: boolean;
  ffmpegPath: string;
  manualDevices: CastDevice[];
}

export const defaultDeviceCastConfig: DeviceCastConfig = {
  enabled: false,
  httpPort: 0,
  preferredFormat: 'auto',
  fsapiPin: '1234',
  autoWakeRadio: true,
  debugMode: false,
  ffmpegPath: '',
  manualDevices: [],
};
