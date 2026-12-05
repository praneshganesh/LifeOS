import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { describe, it } from 'node:test';

const require = createRequire(import.meta.url);
const { adoptSceneDelegate } = require('../../plugins/withSceneLifecycle.js');

// Expo 57's template AppDelegate.swift (the part the plugin changes).
const TEMPLATE = `@main
class AppDelegate: ExpoAppDelegate {
  var window: UIWindow?

  var reactNativeDelegate: ExpoReactNativeFactoryDelegate?
  var reactNativeFactory: RCTReactNativeFactory?

  public override func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
  ) -> Bool {
    let delegate = ReactNativeDelegate()
    let factory = ExpoReactNativeFactory(delegate: delegate)
    delegate.dependencyProvider = RCTAppDependencyProvider()

    reactNativeDelegate = delegate
    reactNativeFactory = factory

#if os(iOS) || os(tvOS)
    window = UIWindow(frame: UIScreen.main.bounds)
    factory.startReactNative(
      withModuleName: "main",
      in: window,
      launchOptions: launchOptions)
#endif

    return super.application(application, didFinishLaunchingWithOptions: launchOptions)
  }
}
`;

describe('withSceneLifecycle (iOS 27 scene adoption)', () => {
  it('hands window creation and React Native start-up to the scene delegate', () => {
    const out = adoptSceneDelegate(TEMPLATE);
    assert.match(out, /class AppDelegate: ExpoAppDelegate, ExpoReactNativeFactoryProvider \{/);
    assert.doesNotMatch(out, /startReactNative/);
    assert.doesNotMatch(out, /UIWindow\(frame:/);
    assert.match(out, /reactNativeFactory = factory/);
    assert.match(out, /return super\.application/);
  });

  it('is idempotent', () => {
    const once = adoptSceneDelegate(TEMPLATE);
    assert.equal(adoptSceneDelegate(once), once);
  });

  it('fails the build loudly if the template changes shape', () => {
    assert.throws(() => adoptSceneDelegate('class AppDelegate: Something {}'), /not found/);
    assert.throws(
      () => adoptSceneDelegate(TEMPLATE.replace('window = UIWindow(frame: UIScreen.main.bounds)', '')),
      /startReactNative block not found/
    );
  });
});
