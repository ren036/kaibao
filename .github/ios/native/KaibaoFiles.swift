import UIKit
import Capacitor
import WebKit

final class KaibaoViewController: CAPBridgeViewController {
    override func capacitorDidLoad() {
        bridge?.registerPluginInstance(KaibaoFiles())
    }
}

extension AppDelegate {
    func application(_ application: UIApplication, supportedInterfaceOrientationsFor window: UIWindow?) -> UIInterfaceOrientationMask {
        KBVideoOrientations(window)
    }
}

extension SceneDelegate {
    func receive(_ contexts: Set<UIOpenURLContext>) {
        let urls = contexts.map { $0.url }.filter { $0.isFileURL }
        guard !urls.isEmpty else { return }
        DispatchQueue.global(qos: .userInitiated).async {
            do {
                let batch = try Inbox(root: Inbox.local)
                for url in urls {
                    let scoped = url.startAccessingSecurityScopedResource()
                    defer { if scoped { url.stopAccessingSecurityScopedResource() } }
                    var coordinationError: NSError?
                    var copyError: Error?
                    NSFileCoordinator().coordinate(readingItemAt: url, options: .withoutChanges,
                                                   error: &coordinationError) { readable in
                        do { try batch.add(readable, suggested: url.lastPathComponent) }
                        catch { copyError = error }
                    }
                    if let error = coordinationError { throw error }
                    if let error = copyError { throw error }
                }
                try batch.publish()
                // UIKit delivers disposable copies here when opening is not in place.
                let inbox = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
                    .appendingPathComponent("Inbox").resolvingSymlinksInPath().path
                for url in urls where url.deletingLastPathComponent().resolvingSymlinksInPath().path == inbox {
                    try? FileManager.default.removeItem(at: url)
                }
            } catch {
                UserDefaults.standard.set(true, forKey: "KaibaoImportFailed")
            }
            DispatchQueue.main.async { self.signalInbox() }
        }
    }

    func sceneDidBecomeActive(_ scene: UIScene) { signalInbox() }

    private func signalInbox() {
        let root = window?.rootViewController as? CAPBridgeViewController
        root?.webView?.evaluateJavaScript("window.dispatchEvent(new Event('kaibao-inbox')); void 0",
                                          completionHandler: nil)
    }
}

@objc(KaibaoFiles)
public final class KaibaoFiles: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "KaibaoFiles"
    public let jsName = "KaibaoFiles"
    public let pluginMethods: [CAPPluginMethod] = ["catalog", "commit", "pending", "finish", "extract", "stopExtraction", "openWith", "playVideo"].map {
        CAPPluginMethod(name: $0, returnType: CAPPluginReturnPromise)
    }
    private let queue = DispatchQueue(label: "com.ren036.kaibao.files")
    private let files = FileManager.default
    private let index = Inbox.library.appendingPathComponent("catalog.json")
    private let extractionLock = NSLock()
    private var extraction: Extraction?
    private var openMenu: DocumentMenu?

    @objc func playVideo(_ call: CAPPluginCall) {
        guard let items = call.getArray("items") as? [[String: Any]],
              let index = call.getInt("index"), items.indices.contains(index),
              let pattern = try? NSRegularExpression(pattern: #"^[0-9]{1,10}(-[0-9]{1,10}){3}(\.(mp4|m4v|webm|mov))?\z"#) else {
            return call.reject("无效的播放列表。")
        }
        let root = Inbox.library.appendingPathComponent("objects", isDirectory: true).resolvingSymlinksInPath()
        var videos = [[String: Any]]()
        for item in items {
            guard let file = item["file"] as? String, let title = item["title"] as? String,
                  pattern.firstMatch(in: file, range: NSRange(file.startIndex..., in: file)) != nil else {
                return call.reject("无效的视频编号。")
            }
            videos.append(["url": root.appendingPathComponent(file), "title": title,
                           "start": item["start"] as? Double ?? 0])
        }
        DispatchQueue.main.async { [self] in
            guard let host = bridge?.viewController, host.view.window != nil,
                  host.presentedViewController == nil else { return call.reject("请先关闭当前窗口。") }
            let controller = KBMakeVideoController(videos, index, call.getBool("autoplay") ?? true, { [weak self] event in
                self?.notifyListeners("videoProgress", data: event)
            }, { call.resolve() })
            host.present(controller, animated: true)
        }
    }

    @objc func openWith(_ call: CAPPluginCall) {
        // Only expose one file staged in the dedicated outbound cache folder.
        guard let path = call.getString("path"),
              path.range(of: #"^kaibao-[0-9]+(-[0-9]+){3}/[^/]+$"#, options: .regularExpression) != nil,
              let cache = files.urls(for: .cachesDirectory, in: .userDomainMask).first else {
            return call.reject("无效文件。")
        }
        let url = cache.resolvingSymlinksInPath().appendingPathComponent(path)
        guard url.resolvingSymlinksInPath().path == url.path,
              (try? url.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile) == true else {
            return call.reject("找不到要打开的文件。")
        }
        DispatchQueue.main.async { [self] in
            guard openMenu == nil, let view = webView, view.window != nil else {
                return call.reject("请先关闭当前菜单再试。")
            }
            let menu = DocumentMenu(url: url) { [weak self] available in
                self?.openMenu = nil
                call.resolve(["available": available])
            }
            openMenu = menu
            menu.present(in: view)
        }
    }

    @objc func extract(_ call: CAPPluginCall) {
        guard let request = call.getString("request"), let token = call.getString("token") else {
            return call.reject("缺少解压参数。")
        }
        extractionLock.lock()
        defer { extractionLock.unlock() }
        guard extraction == nil else { return call.reject("仍有解压任务在运行。") }
        let job = Extraction(token: token, plugin: self)
        extraction = job
        // Decoder stacks can be larger than a default GCD thread stack.
        // Keep the Capacitor call queue free for cancellation and memory warnings.
        let worker = Thread { [self] in
            let result = job.run(request)
            extractionLock.lock()
            extraction = nil
            extractionLock.unlock()
            call.resolve(["data": result])
        }
        worker.stackSize = 8 * 1024 * 1024
        worker.qualityOfService = .userInitiated
        worker.start()
    }

    @objc func stopExtraction(_ call: CAPPluginCall) {
        extractionLock.lock()
        if let job = extraction, job.token == call.getString("token") { job.stop(memory: false) }
        extractionLock.unlock()
        call.resolve()
    }

    private func perform(_ call: CAPPluginCall, _ action: @escaping () throws -> [String: Any]) {
        queue.async {
            do { call.resolve(try action()) }
            catch {
                let full = (error as NSError).code == CocoaError.fileWriteOutOfSpace.rawValue
                call.reject(full ? "本机存储空间不足，请先释放空间。" : "无法访问开包文件，请检查存储空间后重试。")
            }
        }
    }

    @objc func catalog(_ call: CAPPluginCall) {
        perform(call) { [self] in
            try files.createDirectory(at: Inbox.library.appendingPathComponent("objects"), withIntermediateDirectories: true)
            do { return ["data": try String(contentsOf: index, encoding: .utf8)] }
            catch CocoaError.fileReadNoSuchFile { return [:] }
        }
    }

    @objc func commit(_ call: CAPPluginCall) {
        guard let data = call.getString("data") else { return call.reject("缺少文件目录。") }
        perform(call) { [self] in
            try Data(data.utf8).write(to: index, options: .atomic)
            return [:]
        }
    }

    @objc func pending(_ call: CAPPluginCall) {
        perform(call) { [self] in
            var batches: [[String: Any]] = []
            for root in [Inbox.local, Inbox.shared].compactMap({ $0 }) {
                if !files.fileExists(atPath: root.path) { continue }
                let urls = try files.contentsOfDirectory(at: root, includingPropertiesForKeys: nil,
                                                        options: .skipsHiddenFiles)
                for url in urls where UUID(uuidString: url.lastPathComponent) != nil {
                    let data = try Data(contentsOf: url.appendingPathComponent("files.json"))
                    let attachments = try JSONDecoder().decode([Inbox.Attachment].self, from: data)
                    let items: [[String: Any]] = attachments.map { file in
                        ["id": file.id.uuidString, "name": file.name, "size": file.size,
                         "uri": url.appendingPathComponent(file.id.uuidString).absoluteString]
                    }
                    batches.append(["token": url.lastPathComponent, "files": items])
                }
            }
            let failed = UserDefaults.standard.bool(forKey: "KaibaoImportFailed")
            UserDefaults.standard.removeObject(forKey: "KaibaoImportFailed")
            return ["batches": batches, "failed": failed]
        }
    }

    @objc func finish(_ call: CAPPluginCall) {
        guard let token = call.getString("token"), let id = UUID(uuidString: token) else {
            return call.reject("无效的导入记录。")
        }
        perform(call) { [self] in
            for root in [Inbox.local, Inbox.shared].compactMap({ $0 }) {
                let url = root.appendingPathComponent(id.uuidString)
                if files.fileExists(atPath: url.path) { try files.removeItem(at: url) }
            }
            return [:]
        }
    }
}

// Hold the document and its temporary copy until UIKit finishes handing it
// off. Dismissing the picker while sending must not delete the source early.
private final class DocumentMenu: NSObject, UIDocumentInteractionControllerDelegate {
    private let controller: UIDocumentInteractionController
    private var completion: ((Bool) -> Void)?
    private var sending = false

    init(url: URL, completion: @escaping (Bool) -> Void) {
        self.controller = UIDocumentInteractionController(url: url)
        self.completion = completion
        super.init()
        controller.delegate = self
    }

    func present(in view: UIView) {
        let anchor = CGRect(x: view.bounds.midX, y: view.bounds.midY, width: 1, height: 1)
        if !controller.presentOpenInMenu(from: anchor, in: view, animated: true) { finish(false) }
    }

    private func finish(_ available: Bool) {
        let callback = completion
        completion = nil
        controller.delegate = nil
        callback?(available)
    }

    func documentInteractionController(_ controller: UIDocumentInteractionController,
                                       willBeginSendingToApplication application: String?) {
        sending = true
    }

    func documentInteractionController(_ controller: UIDocumentInteractionController,
                                       didEndSendingToApplication application: String?) {
        finish(true)
    }

    func documentInteractionControllerDidDismissOpenInMenu(_ controller: UIDocumentInteractionController) {
        DispatchQueue.main.async { [weak self] in
            if let self = self, !self.sending { self.finish(true) }
        }
    }
}

// Only progress and the final metadata cross the Capacitor bridge.
private final class Extraction {
    let token: String
    private weak var plugin: KaibaoFiles?
    private let lock = NSLock()
    private var reason: Int64 = 0
    private let root = Inbox.library.appendingPathComponent("objects").path

    init(token: String, plugin: KaibaoFiles) {
        self.token = token
        self.plugin = plugin
    }

    func stop(memory: Bool) {
        lock.lock()
        if reason == 0 || memory { reason = memory ? -2 : -1 }
        lock.unlock()
    }

    private func tick(_ done: UInt64, _ total: UInt64) -> Int64 {
        lock.lock()
        let stopped = reason
        lock.unlock()
        if stopped != 0 { return stopped }
        if kb_low_memory() != 0 { return -2 }
        DispatchQueue.main.async { [self] in
            plugin?.notifyListeners("extractionProgress", data: ["token": token, "done": done, "total": total])
        }
        return autoreleasepool {
            guard let info = try? FileManager.default.attributesOfFileSystem(forPath: root),
                  let free = info[.systemFreeSize] as? NSNumber else { return Int64(-3) }
            return free.int64Value
        }
    }

    func run(_ request: String) -> String {
        let center = NotificationCenter.default
        let warning = center.addObserver(forName: UIApplication.didReceiveMemoryWarningNotification,
                                         object: nil, queue: nil) { [weak self] _ in self?.stop(memory: true) }
        defer { center.removeObserver(warning) }
        let result = kaibao_extract(root, request, Unmanaged.passUnretained(self).toOpaque()) { ctx, done, total in
            Unmanaged<Extraction>.fromOpaque(ctx).takeUnretainedValue().tick(done, total)
        }
        defer { kaibao_free(result) }
        return String(cString: result)
    }
}
