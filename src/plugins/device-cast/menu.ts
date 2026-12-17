import prompt from 'custom-electron-prompt';

import { t } from '@/i18n';
import promptOptions from '@/providers/prompt-options';

import type { DeviceCastConfig } from './config';
import type { MenuTemplate } from '@/menu';
import type { MenuContext } from '@/types/contexts';

export const menu = async ({
  getConfig,
  setConfig,
  window,
}: MenuContext<DeviceCastConfig>): Promise<MenuTemplate> => {
  const config = await getConfig();

  return [
    {
      label: t('plugins.device-cast.menu.format.label'),
      submenu: [
        {
          label: t('plugins.device-cast.menu.format.auto'),
          type: 'radio',
          checked: config.preferredFormat === 'auto',
          click() {
            setConfig({ preferredFormat: 'auto' });
          },
        },
        {
          label: t('plugins.device-cast.menu.format.aac'),
          type: 'radio',
          checked: config.preferredFormat === 'aac',
          click() {
            setConfig({ preferredFormat: 'aac' });
          },
        },
        {
          label: t('plugins.device-cast.menu.format.mp3'),
          type: 'radio',
          checked: config.preferredFormat === 'mp3',
          click() {
            setConfig({ preferredFormat: 'mp3' });
          },
        },
      ],
    },
    {
      label: t('plugins.device-cast.menu.auto-wake'),
      type: 'checkbox',
      checked: config.autoWakeRadio,
      click(item) {
        setConfig({ autoWakeRadio: item.checked });
      },
    },
    {
      label: t('plugins.device-cast.menu.debug-mode'),
      type: 'checkbox',
      checked: config.debugMode,
      click(item) {
        setConfig({ debugMode: item.checked });
      },
    },
    { type: 'separator' },
    {
      label: t('plugins.device-cast.menu.fsapi-pin'),
      async click() {
        const current = await getConfig();
        const result = await prompt(
          {
            title: t('plugins.device-cast.prompt.fsapi-pin.title'),
            label: t('plugins.device-cast.prompt.fsapi-pin.label'),
            value: current.fsapiPin || '1234',
            type: 'input',
            ...promptOptions(),
          },
          window,
        ).catch(() => null);

        if (typeof result === 'string' && result.trim()) {
          await setConfig({ fsapiPin: result.trim() });
        }
      },
    },
    {
      label: t('plugins.device-cast.menu.http-port'),
      async click() {
        const current = await getConfig();
        const result = await prompt(
          {
            title: t('plugins.device-cast.prompt.http-port.title'),
            label: t('plugins.device-cast.prompt.http-port.label'),
            value: String(current.httpPort ?? 0),
            type: 'input',
            ...promptOptions(),
          },
          window,
        ).catch(() => null);

        if (typeof result === 'string') {
          const port = Number(result.trim());
          if (Number.isInteger(port) && port >= 0 && port <= 65535) {
            await setConfig({ httpPort: port });
          }
        }
      },
    },
  ];
};
