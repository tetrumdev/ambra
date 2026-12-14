// Learn more https://docs.expo.dev/guides/customizing-metro
const path = require("node:path");
const { getDefaultConfig } = require("expo/metro-config");

const config = getDefaultConfig(__dirname);

// Share desktop's utilities, original icons and fonts, excluding its Rust build output.
config.watchFolders = [
  path.resolve(__dirname, "../desktop/src/utils"),
  path.resolve(__dirname, "../desktop/src/hooks"),
  path.resolve(__dirname, "../desktop/public"),
  path.resolve(__dirname, "../desktop/src/assets/fonts"),
];

// Shared desktop assets also import React Native's asset registry. Their parent
// directories cannot see mobile/node_modules, so include it as a resolution root.
config.resolver.nodeModulesPaths = [
  path.resolve(__dirname, "node_modules"),
  ...(config.resolver.nodeModulesPaths ?? []),
];

// The web preview fills in React Native APIs react-native-web lacks (web/).
const webShim = path.resolve(__dirname, "web/react-native.js");
const resolveRequest = config.resolver.resolveRequest;
config.resolver.resolveRequest = (context, moduleName, platform) => {
  // Expo's Babel preset rewrites `react-native` imports to react-native-web's entry before they get here.
  if (platform === "web" && (moduleName === "react-native" || moduleName === "react-native-web/dist/index") && context.originModulePath !== webShim) {
    return { type: "sourceFile", filePath: webShim };
  }
  if (platform === "web" && moduleName === "expo-secure-store") {
    return { type: "sourceFile", filePath: path.resolve(__dirname, "web/secure-store.js") };
  }
  return (resolveRequest ?? context.resolveRequest)(context, moduleName, platform);
};

module.exports = config;
