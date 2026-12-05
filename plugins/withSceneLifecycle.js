/**
 * Adopt the UIScene life cycle on iOS.
 *
 * iOS 27 kills apps at launch that haven't adopted scenes
 * (`_UIApplicationEvaluateRuntimeIssueForNoSceneLifecycleAdoption`, SIGTRAP).
 * Expo 57.0.34 ships `ExpoAppSceneDelegate` for this, but its prebuild template
 * still generates the old app-delegate-only setup, so this plugin:
 *
 * 1. Registers `EXExpoAppSceneDelegate` in Info.plist (UIApplicationSceneManifest).
 * 2. Makes AppDelegate an `ExpoReactNativeFactoryProvider` and stops it creating
 *    the window and starting React Native itself: the scene delegate does that
 *    once the scene connects.
 *
 * Remove once Expo's template adopts scenes (check the generated AppDelegate.swift).
 */
const { withAppDelegate, withInfoPlist } = require('@expo/config-plugins');

const SCENE_DELEGATE_CLASS = 'EXExpoAppSceneDelegate';

function withSceneManifest(config) {
  return withInfoPlist(config, (cfg) => {
    cfg.modResults.UIApplicationSceneManifest = {
      UIApplicationSupportsMultipleScenes: false,
      UISceneConfigurations: {
        UIWindowSceneSessionRoleApplication: [
          {
            UISceneConfigurationName: 'Default Configuration',
            UISceneDelegateClassName: SCENE_DELEGATE_CLASS,
          },
        ],
      },
    };
    return cfg;
  });
}

/** Pure, so it can be tested against the template's AppDelegate.swift. */
function adoptSceneDelegate(src) {
  if (src.includes('ExpoReactNativeFactoryProvider')) return src;

  const classLine = /class AppDelegate: ExpoAppDelegate \{/;
  if (!classLine.test(src)) {
    throw new Error('withSceneLifecycle: AppDelegate class declaration not found');
  }
  let out = src.replace(
    classLine,
    'class AppDelegate: ExpoAppDelegate, ExpoReactNativeFactoryProvider {'
  );

  // The template starts React Native into its own window here. Under the scene
  // life cycle the scene delegate creates the window and starts React Native.
  const start =
    /#if os\(iOS\) \|\| os\(tvOS\)\n\s*window = UIWindow\(frame: UIScreen\.main\.bounds\)\n\s*factory\.startReactNative\(\n\s*withModuleName: "main",\n\s*in: window,\n\s*launchOptions: launchOptions\)\n#endif\n/;
  if (!start.test(out)) {
    throw new Error('withSceneLifecycle: startReactNative block not found in AppDelegate');
  }
  out = out.replace(
    start,
    '    // React Native starts in ExpoAppSceneDelegate when the scene connects (withSceneLifecycle).\n'
  );
  return out;
}

function withSceneAppDelegate(config) {
  return withAppDelegate(config, (cfg) => {
    if (cfg.modResults.language !== 'swift') {
      throw new Error('withSceneLifecycle: expected a Swift AppDelegate');
    }
    cfg.modResults.contents = adoptSceneDelegate(cfg.modResults.contents);
    return cfg;
  });
}

module.exports = function withSceneLifecycle(config) {
  return withSceneAppDelegate(withSceneManifest(config));
};
module.exports.adoptSceneDelegate = adoptSceneDelegate;
