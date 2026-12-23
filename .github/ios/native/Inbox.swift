import Foundation

// The share extension and the app only exchange completed batches. A provider's
// temporary URL must be copied before its loadFileRepresentation callback returns.
final class Inbox {
    static let group = "group.com.ren036.kaibao"
    static var shared: URL? {
        FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: group)?
            .appendingPathComponent("Incoming", isDirectory: true)
    }
    static var library: URL {
        FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("Kaibao", isDirectory: true)
    }
    static var local: URL { library.appendingPathComponent("Incoming", isDirectory: true) }

    struct Attachment: Codable {
        let id: UUID
        let name: String
        let size: Int
    }

    private let files = FileManager.default
    private let staging: URL
    private let ready: URL
    private var attachments: [Attachment] = []

    init(root: URL) throws {
        let token = UUID().uuidString
        staging = root.appendingPathComponent("." + token)
        ready = root.appendingPathComponent(token)
        try files.createDirectory(at: staging, withIntermediateDirectories: true)
    }

    deinit { try? files.removeItem(at: staging) }

    func add(_ url: URL, suggested: String? = nil) throws {
        let info = try url.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey])
        guard url.isFileURL, info.isRegularFile == true, info.isSymbolicLink != true else {
            throw CocoaError(.fileReadUnsupportedScheme)
        }
        var name = url.lastPathComponent
        if let suggestion = suggested, !suggestion.isEmpty, !suggestion.contains("/"),
           suggestion != ".", suggestion != ".." {
            name = suggestion
            if !url.pathExtension.isEmpty && (name as NSString).pathExtension.isEmpty {
                let stem = url.deletingPathExtension().lastPathComponent
                name = stem.hasPrefix(name + ".") ? url.lastPathComponent : name + "." + url.pathExtension
            }
        }
        let id = UUID()
        let destination = staging.appendingPathComponent(id.uuidString)
        try files.copyItem(at: url, to: destination)
        let size = try destination.resourceValues(forKeys: [.fileSizeKey]).fileSize
        guard let size = size else { throw CocoaError(.fileReadUnknown) }
        attachments.append(Attachment(id: id, name: name.replacingOccurrences(of: "\\", with: "_"), size: size))
    }

    func publish() throws {
        guard !attachments.isEmpty else { throw CocoaError(.fileReadUnknown) }
        try JSONEncoder().encode(attachments).write(to: staging.appendingPathComponent("files.json"))
        try files.moveItem(at: staging, to: ready)
    }
}
