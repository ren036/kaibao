import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import plist from 'plist';
import xcode from 'xcode';

const base = join(import.meta.dirname, 'ios/App');
const path = file => join(base, file);
const bundle = 'com.ren036.kaibao';
const file = path('App.xcodeproj/project.pbxproj');
const project = xcode.project(file).parseSync();
const objects = project.hash.project.objects;
const app = project.getFirstTarget();
const group = project.getFirstProject().firstProject.mainGroup;
const native = 'KaibaoNative';
mkdirSync(path(native), { recursive: true });
for (const name of ['Inbox.swift', 'KaibaoFiles.swift', 'ShareViewController.swift', 'Stream.h', 'KBVideo.h', 'KBVideo.m']) {
  copyFileSync(join(import.meta.dirname, 'native', name), path(native + '/' + name));
}

const appInfo = plist.parse(readFileSync(path('App/Info.plist'), 'utf8'));
appInfo.CFBundleDocumentTypes = [{
  CFBundleTypeName: '文件', CFBundleTypeRole: 'Viewer', LSHandlerRank: 'Alternate',
  LSItemContentTypes: ['public.data', 'public.archive', 'public.zip-archive']
}];
appInfo.LSSupportsOpeningDocumentsInPlace = false;
writeFileSync(path('App/Info.plist'), plist.build(appInfo));
writeFileSync(path(native + '/Files.entitlements'), plist.build({
  'com.apple.security.application-groups': ['group.' + bundle]
}));
const privacy = native + '/PrivacyInfo.xcprivacy';
writeFileSync(path(privacy), plist.build({
  NSPrivacyAccessedAPITypes: [
    { NSPrivacyAccessedAPIType: 'NSPrivacyAccessedAPICategoryDiskSpace', NSPrivacyAccessedAPITypeReasons: ['E174.1'] },
    { NSPrivacyAccessedAPIType: 'NSPrivacyAccessedAPICategoryFileTimestamp', NSPrivacyAccessedAPITypeReasons: ['C617.1', '3B52.1'] },
    { NSPrivacyAccessedAPIType: 'NSPrivacyAccessedAPICategoryUserDefaults', NSPrivacyAccessedAPITypeReasons: ['CA92.1'] }
  ]
}));
if (!project.hasFile(privacy)) project.addResourceFile(privacy, { target: app.uuid }, group);
writeFileSync(path(native + '/Share-Info.plist'), plist.build({
  CFBundleDevelopmentRegion: 'zh_CN',
  CFBundleDisplayName: '开包',
  CFBundleExecutable: '$(EXECUTABLE_NAME)',
  CFBundleIdentifier: '$(PRODUCT_BUNDLE_IDENTIFIER)',
  CFBundleInfoDictionaryVersion: '6.0',
  CFBundleName: '$(PRODUCT_NAME)',
  CFBundlePackageType: 'XPC!',
  CFBundleShortVersionString: '$(MARKETING_VERSION)',
  CFBundleVersion: '$(CURRENT_PROJECT_VERSION)',
  NSExtension: {
    NSExtensionPointIdentifier: 'com.apple.share-services',
    NSExtensionPrincipalClass: '$(PRODUCT_MODULE_NAME).ShareViewController',
    NSExtensionAttributes: {
      NSExtensionActivationRule: {
        NSExtensionActivationSupportsFileWithMaxCount: 100,
        NSExtensionActivationSupportsImageWithMaxCount: 100,
        NSExtensionActivationSupportsMovieWithMaxCount: 100
      }
    }
  }
}));

const delegate = path('App/SceneDelegate.swift');
let source = readFileSync(delegate, 'utf8');
if (!source.includes('KaibaoViewController()')) {
  source = source.replace('CAPBridgeViewController()', 'KaibaoViewController()')
    .replace('SceneDelegateProxy.shared.scene(scene, willConnectTo:', 'receive(connectionOptions.urlContexts)\n        SceneDelegateProxy.shared.scene(scene, willConnectTo:')
    .replace('SceneDelegateProxy.shared.scene(scene, openURLContexts:', 'receive(URLContexts)\n        SceneDelegateProxy.shared.scene(scene, openURLContexts:');
}
for (const hook of ['KaibaoViewController()', 'receive(connectionOptions.urlContexts)', 'receive(URLContexts)']) {
  if (!source.includes(hook)) throw new Error('Missing SceneDelegate hook ' + hook);
}
writeFileSync(delegate, source);

function configure(target, settings) {
  const list = objects.XCConfigurationList[objects.PBXNativeTarget[target].buildConfigurationList];
  for (const { value } of list.buildConfigurations) {
    Object.assign(objects.XCBuildConfiguration[value].buildSettings, {
      CODE_SIGN_ENTITLEMENTS: native + '/Files.entitlements', ...settings
    });
  }
}

if (!project.hasFile(native + '/KaibaoFiles.swift')) {
  // node-xcode needs both sections to create a target dependency in a fresh project.
  objects.PBXTargetDependency ??= {};
  objects.PBXContainerItemProxy ??= {};
  const share = project.addTarget('KaibaoShare', 'app_extension', native, bundle + '.share');
  const { buildPhase } = project.addBuildPhase([], 'PBXSourcesBuildPhase', 'Sources', share.uuid);
  project.addSourceFile(native + '/KaibaoFiles.swift', { target: app.uuid }, group);
  project.addSourceFile(native + '/ShareViewController.swift', { target: share.uuid }, group);
  const shared = project.addSourceFile(native + '/Inbox.swift', { target: app.uuid }, group);
  const ref = project.generateUuid();
  objects.PBXBuildFile[ref] = { isa: 'PBXBuildFile', fileRef: shared.fileRef };
  buildPhase.files.push({ value: ref, comment: 'Inbox.swift in Sources' });
  configure(share.uuid, {
    INFOPLIST_FILE: native + '/Share-Info.plist', SWIFT_VERSION: '5.0', TARGETED_DEVICE_FAMILY: '"1,2"',
    APPLICATION_EXTENSION_API_ONLY: 'YES', MARKETING_VERSION: '1.0', CURRENT_PROJECT_VERSION: '1'
  });
}
if (!project.hasFile(native + '/KBVideo.m')) {
  project.addSourceFile(native + '/KBVideo.m', { target: app.uuid }, group);
}
configure(app.uuid, {
  ENABLE_USER_SCRIPT_SANDBOXING: 'NO',
  SWIFT_OBJC_BRIDGING_HEADER: native + '/Stream.h',
  LIBRARY_SEARCH_PATHS: '"$(inherited) $(PROJECT_DIR)/KaibaoNative"',
  OTHER_LDFLAGS: '"$(inherited) -ObjC -lkaibao_stream -framework Security"'
});
writeFileSync(file, project.writeSync({ omitEmptyValues: true }));

const check = xcode.project(file).parseSync();
const targets = Object.values(check.pbxNativeTargetSection()).filter(t => t.isa);
const extension = targets.find(t => t.name.includes('KaibaoShare'));
const phases = check.hash.project.objects;
const embedded = Object.values(phases.PBXCopyFilesBuildPhase ?? {}).some(phase =>
  +phase.dstSubfolderSpec === 13 && phase.files.some(entry =>
    phases.PBXBuildFile[entry.value].fileRef === extension.productReference));
if (!extension || !embedded || !check.getFirstTarget().firstTarget.dependencies.length) {
  throw new Error('Share extension is not embedded');
}
