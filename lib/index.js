import { HatchRestBluetoothPlatform, platformName, pluginName } from './platform.js';

export default function (api) {
  api.registerPlatform(pluginName, platformName, HatchRestBluetoothPlatform);
}
