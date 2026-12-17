import { t } from '@/i18n';
import { createPlugin } from '@/utils';

import { backend } from './backend';
import { defaultDeviceCastConfig } from './config';
import { menu } from './menu';
import { renderer } from './renderer';
import style from './renderer/style.css?inline';

export default createPlugin({
  name: () => t('plugins.device-cast.name'),
  description: () => t('plugins.device-cast.description'),
  restartNeeded: false,
  config: defaultDeviceCastConfig,
  stylesheets: [style],
  menu,
  backend,
  renderer,
});
