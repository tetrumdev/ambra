import { registerRootComponent } from 'expo';

import { ready } from './web/ready';

// registerRootComponent calls AppRegistry.registerComponent('main', () => App);
// It also ensures that whether you load the app in Expo Go or in a native build,
// the environment is set up appropriately
// Required only once ready: on the web preview, the app's modules use Skia as they load, so
// CanvasKit comes first. Native starts at once.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const start = () => registerRootComponent(require('./App').default);
if (ready) void ready.then(start);
else start();
