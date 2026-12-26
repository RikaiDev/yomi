import Darwin
import Foundation
import Security

extension Notification.Name {
    /// Posted after the shared backend changes (settings applied) or after a
    /// local daemon becomes available. UserInfo["modeChanged"] resets the UI
    /// session; an availability change only resubscribes and refreshes.
    static let yomiBackendDidChange = Notification.Name("dev.rikai.yomi.backend-did-change")
}

enum YomiConnectionMode: String, Codable, CaseIterable, Identifiable, Sendable {
    case local
    case remote

    var id: String { rawValue }
}

/// Persisted choice between this Mac's Yomi core and a remote Yomi server.
/// The remote bearer token is never stored here; it lives in the Keychain.
struct YomiConnectionSettings: Codable, Equatable, Sendable {
    var mode: YomiConnectionMode = .local
    var serverURL: String = ""

    private static let modeKey = "yomi_connection_mode"
    private static let urlKey = "yomi_connection_server_url"

    static func load() -> YomiConnectionSettings {
        let defaults = UserDefaults.standard
        let mode = defaults.string(forKey: modeKey).flatMap(YomiConnectionMode.init(rawValue:)) ?? .local
        let url = defaults.string(forKey: urlKey) ?? ""
        return YomiConnectionSettings(mode: mode, serverURL: url)
    }

    func save() {
        let defaults = UserDefaults.standard
        defaults.set(mode.rawValue, forKey: Self.modeKey)
        defaults.set(serverURL, forKey: Self.urlKey)
    }

    /// Accept only an absolute http(s) URL with a host.
    static func normalizedURL(_ raw: String) -> URL? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let url = URL(string: trimmed),
            let scheme = url.scheme?.lowercased(),
            scheme == "http" || scheme == "https",
            let host = url.host,
            !host.isEmpty
        else { return nil }
        return url
    }
}

/// Remote core bearer token. Keychain only: never UserDefaults, logs, or files.
enum YomiRemoteTokenStore {
    private static let service = "dev.rikai.yomi.remote-core"
    private static let account = "token"

    static func load() -> String? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        var item: CFTypeRef?
        guard SecItemCopyMatching(query as CFDictionary, &item) == errSecSuccess,
            let data = item as? Data,
            let token = String(data: data, encoding: .utf8),
            !token.isEmpty
        else { return nil }
        return token
    }

    static func save(_ token: String) {
        let trimmed = token.trimmingCharacters(in: .whitespacesAndNewlines)
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
        guard !trimmed.isEmpty else {
            SecItemDelete(query as CFDictionary)
            return
        }
        let attributes: [String: Any] = [kSecValueData as String: Data(trimmed.utf8)]
        let status = SecItemUpdate(query as CFDictionary, attributes as CFDictionary)
        if status == errSecItemNotFound {
            var insert = query
            insert[kSecValueData as String] = Data(trimmed.utf8)
            SecItemAdd(insert as CFDictionary, nil)
        }
    }
}

/// Backend for an incomplete remote configuration: every call reports the
/// missing setting instead of silently using this Mac's data.
struct UnavailableBackend: YomiBackend {
    let reason: String

    var events: AsyncStream<YomiBackendEvent> { AsyncStream { $0.finish() } }

    func run(_ command: String, _ args: [String], files: [URL], options: YomiCommandOptions) async throws -> Data {
        throw YomiBackendError.unavailable(reason)
    }

    func media(chatId: String, messageId: String, original: Bool) async throws -> YomiMedia {
        throw YomiBackendError.unavailable(reason)
    }

    func stream(_ command: String, _ args: [String], options: YomiCommandOptions) throws -> any YomiStreamingCommand {
        throw YomiBackendError.unavailable(reason)
    }
}

/// Local core router: talks to the single local daemon when it speaks the
/// command API, and falls back to the per-command process backend until then.
/// The daemon is reached through the one daemon CLI/launcher it already owns.
final class LocalBackendRouter: YomiBackend, @unchecked Sendable {
    private let lock = NSLock()
    private var daemon: DaemonBackend?
    private var daemonURL: URL?
    private let fallback = ProcessBackend()
    private var bootstrapped = false

    var currentDaemon: DaemonBackend? {
        lock.lock()
        defer { lock.unlock() }
        return daemon
    }

    var usesRemoteSession: Bool { currentDaemon != nil }

    var events: AsyncStream<YomiBackendEvent> {
        if let daemon = currentDaemon { return daemon.events }
        return AsyncStream { $0.finish() }
    }

    func setDaemon(_ backend: DaemonBackend?) {
        let nextURL = backend?.http.baseURL
        lock.lock()
        let previousURL = daemonURL
        let previousAvailable = daemon != nil
        daemon = backend
        daemonURL = nextURL
        lock.unlock()
        let nextAvailable = backend != nil
        guard previousAvailable != nextAvailable || previousURL != nextURL else { return }
        DispatchQueue.main.async {
            NotificationCenter.default.post(
                name: .yomiBackendDidChange, object: nil, userInfo: ["modeChanged": false])
        }
    }

    func bootstrap() {
        lock.lock()
        let already = bootstrapped
        bootstrapped = true
        lock.unlock()
        if already { return }
        Task.detached(priority: .utility) { [weak self] in
            await LocalDaemonLauncher.ensureDaemonAttached(router: self)
        }
    }

    private func backendForCall() -> any YomiBackend {
        currentDaemon ?? fallback
    }

    func run(_ command: String, _ args: [String], files: [URL], options: YomiCommandOptions) async throws -> Data {
        try await backendForCall().run(command, args, files: files, options: options)
    }

    func media(chatId: String, messageId: String, original: Bool) async throws -> YomiMedia {
        try await backendForCall().media(chatId: chatId, messageId: messageId, original: original)
    }

    func stream(_ command: String, _ args: [String], options: YomiCommandOptions) throws -> any YomiStreamingCommand {
        try backendForCall().stream(command, args, options: options)
    }

    func sessionStatus() async -> YomiSessionStatus? {
        guard let daemon = currentDaemon else { return nil }
        return await daemon.sessionStatus()
    }
}

/// Finds (or starts) the local daemon the desktop talks to.
enum LocalDaemonLauncher {
    struct Health: Decodable {
        let ok: Bool?
        let commands: Bool?
    }

    static func daemonInfoURL() -> URL {
        let environment = ProcessInfo.processInfo.environment
        if let override = environment["YOMI_DATA_DIR"], !override.isEmpty {
            return URL(fileURLWithPath: override).appendingPathComponent("daemon.json")
        }
        let home = environment["HOME"] ?? NSHomeDirectory()
        return URL(fileURLWithPath: home).appendingPathComponent("Library/Application Support/yomi/daemon.json")
    }

    static func localBaseURL() -> URL {
        let fallback = URL(string: "http://127.0.0.1:3333")!
        guard let data = try? Data(contentsOf: daemonInfoURL()),
            let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
            let port = object["port"] as? Int, port > 0
        else { return fallback }
        if let pid = object["pid"] as? Int, pid > 0, kill(pid_t(pid), 0) != 0 {
            return fallback
        }
        var host = (object["host"] as? String) ?? "127.0.0.1"
        if host == "0.0.0.0" || host == "::" || host == "[::]" || host.isEmpty {
            host = "127.0.0.1"
        }
        if host.contains(":") && !host.hasPrefix("[") { host = "[\(host)]" }
        return URL(string: "http://\(host):\(port)") ?? fallback
    }

    static func health(baseURL: URL) async -> Health? {
        let base = baseURL.absoluteString.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        guard let url = URL(string: base + "/health") else { return nil }
        var request = URLRequest(url: url)
        request.timeoutInterval = 1.5
        request.httpMethod = "GET"
        guard let (data, response) = try? await URLSession.shared.data(for: request),
            let http = response as? HTTPURLResponse, http.statusCode == 200,
            let health = try? JSONDecoder().decode(Health.self, from: data)
        else { return nil }
        return health
    }

    /// Attach to a running daemon that already speaks the command API, or
    /// start/restart the local daemon through the bundled core CLI and wait
    /// for the capability marker.
    static func ensureDaemonAttached(router: LocalBackendRouter?) async {
        let baseURL = localBaseURL()
        if let health = await health(baseURL: baseURL), health.ok == true, health.commands == true {
            router?.setDaemon(DaemonBackend(baseURL: baseURL, token: nil))
            return
        }
        let olderDaemonRunning = (await health(baseURL: baseURL))?.ok == true
        guard spawnDaemon(restart: olderDaemonRunning) else { return }
        for _ in 0..<24 {
            try? await Task.sleep(nanoseconds: 500_000_000)
            if Task.isCancelled { return }
            if let health = await health(baseURL: baseURL), health.ok == true, health.commands == true {
                router?.setDaemon(DaemonBackend(baseURL: baseURL, token: nil))
                return
            }
        }
    }

    /// Detached `yomi daemon start|restart`; the CLI owns locking, takeover
    /// and upgrade, the desktop never starts a second daemon of its own.
    @discardableResult
    static func spawnDaemon(restart: Bool) -> Bool {
        guard let nodePath = YomiPathResolver.findNodePath(),
            let paths = YomiPathResolver.findRunMjs()
        else { return false }
        let process = Process()
        process.launchPath = nodePath
        process.currentDirectoryPath = paths.projectDir
        process.arguments = [paths.runMjs, "daemon", restart ? "restart" : "start"]
        var environment = DesktopBridgeRunner.environment()
        let home = ProcessInfo.processInfo.environment["HOME"] ?? NSHomeDirectory()
        environment["PATH"] =
            "\(home)/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:" + (environment["PATH"] ?? "")
        process.environment = environment
        process.standardInput = FileHandle.nullDevice
        process.standardOutput = FileHandle.nullDevice
        process.standardError = FileHandle.nullDevice
        do {
            try process.run()
        } catch {
            return false
        }
        DispatchQueue.global(qos: .utility).async {
            process.waitUntilExit()
        }
        return true
    }
}

/// Process-wide backend selection. One lock guards reads because call sites
/// resolve `AppState.backend` from background tasks.
final class YomiBackendProvider: @unchecked Sendable {
    static let shared = YomiBackendProvider()

    private let lock = NSLock()
    private var backend: any YomiBackend
    private var settings: YomiConnectionSettings
    private var remoteToken: String?
    let localRouter = LocalBackendRouter()

    init() {
        let loaded = YomiConnectionSettings.load()
        let token = YomiRemoteTokenStore.load()
        self.settings = loaded
        self.remoteToken = token
        if loaded.mode == .remote {
            if let url = YomiConnectionSettings.normalizedURL(loaded.serverURL),
                let token, !token.isEmpty
            {
                self.backend = DaemonBackend(baseURL: url, token: token)
            } else {
                self.backend = UnavailableBackend(reason: "Incomplete Yomi server settings.")
            }
        } else {
            self.backend = localRouter
            localRouter.bootstrap()
        }
    }

    var current: any YomiBackend {
        lock.lock()
        defer { lock.unlock() }
        return backend
    }

    var isLocalMode: Bool {
        lock.lock()
        defer { lock.unlock() }
        return settings.mode == .local
    }

    var connectionMode: YomiConnectionMode {
        lock.lock()
        defer { lock.unlock() }
        return settings.mode
    }

    var token: String? {
        lock.lock()
        defer { lock.unlock() }
        return remoteToken
    }

    /// Whether launch should open the inbox immediately: local credentials
    /// exist, or a remote core is configured. The core answers the real
    /// session state through the inbox refresh.
    var hasConfiguredSession: Bool {
        lock.lock()
        let mode = settings.mode
        let token = remoteToken
        let url = settings.serverURL
        lock.unlock()
        if mode == .remote {
            return YomiConnectionSettings.normalizedURL(url) != nil && (token?.isEmpty == false)
        }
        return CredentialManager.loadCredentials()?.lineAuthToken?.isEmpty == false
    }

    /// Persist a connection choice and switch the shared backend.
    func configure(mode: YomiConnectionMode, serverURL: String, token: String?) {
        let trimmedURL = serverURL.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedToken = token?.trimmingCharacters(in: .whitespacesAndNewlines)
        let next = YomiConnectionSettings(mode: mode, serverURL: mode == .remote ? trimmedURL : "")
        next.save()
        if mode == .remote { YomiRemoteTokenStore.save(trimmedToken ?? "") }

        let nextBackend: any YomiBackend
        if mode == .remote {
            if let url = YomiConnectionSettings.normalizedURL(trimmedURL),
                let trimmedToken, !trimmedToken.isEmpty
            {
                nextBackend = DaemonBackend(baseURL: url, token: trimmedToken)
            } else {
                nextBackend = UnavailableBackend(reason: "Incomplete Yomi server settings.")
            }
        } else {
            nextBackend = localRouter
        }

        lock.lock()
        let changed: Bool
        if mode == .remote {
            changed = settings.mode != .remote || settings.serverURL != trimmedURL || remoteToken != trimmedToken
        } else {
            changed = settings.mode != .local || !settings.serverURL.isEmpty
        }
        settings = next
        if mode == .remote { remoteToken = trimmedToken }
        backend = nextBackend
        lock.unlock()

        if mode == .local { localRouter.bootstrap() }
        DispatchQueue.main.async {
            NotificationCenter.default.post(
                name: .yomiBackendDidChange, object: nil, userInfo: ["modeChanged": changed])
        }
    }
}
