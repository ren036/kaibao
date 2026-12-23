import UIKit
import UniformTypeIdentifiers

final class ShareViewController: UIViewController {
    private let label = UILabel()
    private let done = UIButton(type: .system)
    private var started = false
    private var saved = false
    private var providers: [NSItemProvider] = []

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemBackground
        preferredContentSize = CGSize(width: 360, height: 210)
        label.textAlignment = .center
        label.numberOfLines = 0
        label.font = .preferredFont(forTextStyle: .headline)
        done.setTitle("取消", for: .normal)
        done.addTarget(self, action: #selector(close), for: .touchUpInside)
        let stack = UIStackView(arrangedSubviews: [label, done])
        stack.axis = .vertical
        stack.spacing = 20
        stack.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: 24),
            stack.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -24),
            stack.centerYAnchor.constraint(equalTo: view.centerYAnchor),
            done.heightAnchor.constraint(greaterThanOrEqualToConstant: 44)
        ])
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        guard !started else { return }
        started = true
        providers = (extensionContext?.inputItems as? [NSExtensionItem] ?? []).flatMap { $0.attachments ?? [] }
        guard let root = Inbox.shared, let batch = try? Inbox(root: root) else {
            label.text = "无法访问共享目录，请检查开包的应用组签名和设备空间。"
            return
        }
        receive(batch, 0)
    }

    private var cancelled = false
    private var progress: Progress?

    @objc private func close() {
        if saved {
            extensionContext?.completeRequest(returningItems: nil, completionHandler: nil)
        } else {
            cancelled = true
            progress?.cancel()
            extensionContext?.cancelRequest(withError: CocoaError(.userCancelled))
        }
    }

    private func receive(_ batch: Inbox, _ index: Int) {
        guard !cancelled else { return }
        let failure = "未能保存，请确认文件已下载、设备空间充足，然后重新分享。"
        let needFile = "请在网盘中选择「发送文件」或「用其他应用打开」，不要只分享链接。"
        guard !providers.isEmpty else { label.text = needFile; return }
        if index == providers.count {
            do {
                try batch.publish()
                saved = true
                label.text = "已接收 \(index) 个文件\n打开开包即可在「我的文件」中查看"
                done.setTitle("完成", for: .normal)
            } catch { label.text = failure }
            return
        }

        label.text = "正在保存到开包 \(index + 1) / \(providers.count)…"
        let provider = providers[index]
        let suggested = provider.suggestedName
        let copy: (URL?) -> Void = { [weak self] url in
            do {
                guard let url = url, url.isFileURL else { throw CocoaError(.fileReadUnknown) }
                let scoped = url.startAccessingSecurityScopedResource()
                defer { if scoped { url.stopAccessingSecurityScopedResource() } }
                try batch.add(url, suggested: suggested)
                DispatchQueue.main.async { self?.receive(batch, index + 1) }
            } catch {
                DispatchQueue.main.async { self?.label.text = failure }
            }
        }
        if provider.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier) {
            provider.loadItem(forTypeIdentifier: UTType.fileURL.identifier, options: nil) { item, _ in
                copy(item as? URL)
            }
        } else if let type = provider.registeredTypeIdentifiers.first(where: {
            guard let type = UTType($0) else { return false }
            return type.conforms(to: .data) && !type.conforms(to: .url)
                && (suggested != nil || !provider.hasItemConformingToTypeIdentifier(UTType.url.identifier))
        }) {
            progress = provider.loadFileRepresentation(forTypeIdentifier: type) { url, _ in copy(url) }
        } else {
            label.text = needFile
        }
    }
}
