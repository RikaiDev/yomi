import Foundation

/// Runs every command as a short-lived `node run.mjs <command> ...` next to the
/// app, which is how the desktop has always worked. The Node runtime and
/// run.mjs are looked up per command; when either is missing the command
/// throws `.unavailable` instead of each call site checking for Node.
struct ProcessBackend: YomiBackend {
    var events: AsyncStream<YomiBackendEvent> { AsyncStream { $0.finish() } }

    func run(_ command: String, _ args: [String], files: [URL], options: YomiCommandOptions) async throws -> Data {
        let runtime = try Self.runtime()
        let arguments = [runtime.paths.runMjs, command] + (try Self.substitute(files: files, in: args))
        return try await Self.offload {
            try DesktopBridgeRunner.execute(
                nodePath: runtime.nodePath, paths: runtime.paths, arguments: arguments, options: options)
        }
    }

    func media(chatId: String, messageId: String, original: Bool) async throws -> YomiMedia {
        var args = [chatId, messageId]
        if original { args.append("original") }
        args.append("--file-output")
        let output = try await run("media-preview", args)
        return try await Self.offload {
            guard let raw = String(data: output, encoding: .utf8),
                let start = raw.firstIndex(of: "{"),
                let json = String(raw[start...]).data(using: .utf8),
                let payload = try? JSONDecoder().decode(MediaPreviewPayload.self, from: json)
            else { throw YomiBackendError.invalidResponse }
            let data: Data?
            if let filePath = payload.filePath {
                // The CLI writes the media into a private temporary directory
                // of its own; read it and remove the whole directory.
                let fileURL = URL(fileURLWithPath: filePath)
                data = try? Data(contentsOf: fileURL)
                try? FileManager.default.removeItem(at: fileURL.deletingLastPathComponent())
            } else if let base64 = payload.data {
                data = Data(base64Encoded: base64)
            } else {
                data = nil
            }
            guard let data else { throw YomiBackendError.invalidResponse }
            return YomiMedia(data: data, mimeType: payload.mimeType, fileName: payload.fileName)
        }
    }

    func stream(_ command: String, _ args: [String], options: YomiCommandOptions) throws -> any YomiStreamingCommand {
        let runtime = try Self.runtime()
        let process = DesktopBridgeRunner.makeProcess(nodePath: runtime.nodePath, paths: runtime.paths)
        process.arguments = [runtime.paths.runMjs, command] + args
        let home = ProcessInfo.processInfo.environment["HOME"] ?? NSHomeDirectory()
        var environment = DesktopBridgeRunner.environment()
        environment["PATH"] = "\(home)/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:" + (environment["PATH"] ?? "")
        process.environment = environment
        return try ProcessStreamingCommand(process: process, input: options.input)
    }

    private static func runtime() throws -> (nodePath: String, paths: (projectDir: String, runMjs: String)) {
        guard let nodePath = YomiPathResolver.findNodePath() else {
            throw YomiBackendError.unavailable("Node.js runtime not found.")
        }
        guard let paths = YomiPathResolver.findRunMjs() else {
            throw YomiBackendError.unavailable("Yomi run.mjs not found.")
        }
        return (nodePath, paths)
    }

    /// A local process reads files in place: each `@file` argument becomes the
    /// path of the next file.
    private static func substitute(files: [URL], in args: [String]) throws -> [String] {
        var remaining = files[...]
        let substituted = args.map { argument -> String in
            guard argument == "@file", let file = remaining.popFirst() else { return argument }
            return file.path
        }
        guard remaining.isEmpty, !substituted.contains("@file") else {
            throw YomiBackendError.launchFailed("Every file needs exactly one @file argument.")
        }
        return substituted
    }

    /// Blocking pipe and file work runs on a dispatch queue of the caller's
    /// priority, never on the main thread or a Swift concurrency thread.
    private static func offload<T: Sendable>(_ work: @escaping @Sendable () throws -> T) async throws -> T {
        let qos: DispatchQoS.QoSClass
        switch Task.currentPriority {
        case .high, .userInitiated: qos = .userInitiated
        case .low, .utility: qos = .utility
        case .background: qos = .background
        default: qos = .default
        }
        return try await withCheckedThrowingContinuation { continuation in
            DispatchQueue.global(qos: qos).async { continuation.resume(with: Result { try work() }) }
        }
    }
}

/// Owns the short-lived Node bridge lifecycle for `ProcessBackend`.
enum DesktopBridgeRunner {
    static func environment() -> [String: String] {
        // The native desktop owns one user-only credential file. Child Node
        // bridges must share it directly instead of invoking macOS' `security`
        // CLI, which would make every short-lived bridge a new Keychain client
        // and repeatedly prompt for the login password.
        var environment = ProcessInfo.processInfo.environment
        environment["YOMI_NO_KEYCHAIN"] = "1"
        return environment
    }

    static func makeProcess(nodePath: String, paths: (projectDir: String, runMjs: String)) -> Process {
        let process = Process()
        process.launchPath = nodePath
        process.currentDirectoryPath = paths.projectDir
        process.environment = environment()
        return process
    }

    /// Runs one command to its end: stdout is the result, stderr is dropped.
    static func execute(
        nodePath: String,
        paths: (projectDir: String, runMjs: String),
        arguments: [String],
        options: YomiCommandOptions
    ) throws -> Data {
        let process = makeProcess(nodePath: nodePath, paths: paths)
        process.arguments = arguments
        if !options.environment.isEmpty {
            process.environment = environment().merging(options.environment) { _, extra in extra }
        }
        let output = Pipe()
        process.standardOutput = output
        process.standardError = FileHandle.nullDevice
        let input = options.input.map { _ in Pipe() }
        if let input { process.standardInput = input }
        do {
            try process.run()
        } catch {
            throw YomiBackendError.launchFailed(error.localizedDescription)
        }
        if let input, let payload = options.input {
            input.fileHandleForWriting.write(payload)
            try? input.fileHandleForWriting.close()
        }
        if let timeout = options.timeout {
            // A stuck bridge must never hold its caller forever.
            DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + timeout) {
                if process.isRunning { process.terminate() }
            }
        }
        let data = output.fileHandleForReading.readDataToEndOfFile()
        process.waitUntilExit()
        guard process.terminationStatus == 0 else {
            throw YomiBackendError.commandFailed(status: process.terminationStatus, output: data)
        }
        return data
    }
}

/// A long-lived command whose stdout and stderr arrive as one stream of chunks.
private final class ProcessStreamingCommand: YomiStreamingCommand, @unchecked Sendable {
    let output: AsyncStream<Data>
    private let process: Process
    private let inputPipe: Pipe?

    init(process: Process, input: Data?) throws {
        self.process = process
        var captured: AsyncStream<Data>.Continuation?
        output = AsyncStream { captured = $0 }
        guard let continuation = captured else { throw YomiBackendError.launchFailed("No output stream.") }

        let pipe = Pipe()
        process.standardOutput = pipe
        process.standardError = pipe
        if input != nil {
            let stdin = Pipe()
            process.standardInput = stdin
            self.inputPipe = stdin
        } else {
            self.inputPipe = nil
        }
        pipe.fileHandleForReading.readabilityHandler = { handle in
            let data = handle.availableData
            if data.isEmpty {
                handle.readabilityHandler = nil
                continuation.finish()
            } else {
                continuation.yield(data)
            }
        }
        do {
            try process.run()
        } catch {
            pipe.fileHandleForReading.readabilityHandler = nil
            continuation.finish()
            throw YomiBackendError.launchFailed(error.localizedDescription)
        }
        if let inputPipe, let input {
            inputPipe.fileHandleForWriting.write(input)
            try? inputPipe.fileHandleForWriting.close()
        }
    }

    func cancel() {
        if process.isRunning { process.terminate() }
    }
}
