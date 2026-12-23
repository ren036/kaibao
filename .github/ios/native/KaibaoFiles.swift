import UIKit
import Capacitor
import WebKit

final class KaibaoViewController: CAPBridgeViewController {
    override func capacitorDidLoad() {
        bridge?.registerPluginInstance(KaibaoFiles())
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
    public let pluginMethods: [CAPPluginMethod] = ["catalog", "commit", "pending", "finish"].map {
        CAPPluginMethod(name: $0, returnType: CAPPluginReturnPromise)
    }
    private let queue = DispatchQueue(label: "com.ren036.kaibao.files")
    private let files = FileManager.default
    private let index = Inbox.library.appendingPathComponent("catalog.json")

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
