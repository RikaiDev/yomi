import Foundation

/// The one way the desktop reaches the Yomi core. Call sites name a CLI
/// command and its argv (exactly what follows `run.mjs <command>`) and get the
/// command's JSON bytes back; they never see how the command is executed.
///
/// `ProcessBackend` spawns the bundled `node run.mjs` per command (the fallback
/// when no daemon speaks the command API). `DaemonBackend` talks to a local or
/// remote daemon: `POST /api/v1/commands/<name>` with `{"args": [...]}` or
/// `multipart/form-data` when `files` is not empty (each literal `@file` in
/// `args` stands for the next uploaded file), raw bytes from `/api/v1/media`,
/// session state from `/api/v1/session`, login from `/api/v1/login`, and
/// server-sent events from `/api/v1/events`.
protocol YomiBackend: Sendable {
    /// Runs one command to completion and returns what it printed (the CLI's
    /// stdout, or an HTTP response body). Throws `YomiBackendError`;
    /// `.commandFailed` carries the output so lenient callers can still read it.
    func run(_ command: String, _ args: [String], files: [URL], options: YomiCommandOptions) async throws -> Data

    /// Fetches one message's media as bytes. The process backend asks the CLI
    /// for a temporary file, reads it and deletes it; nothing on disk leaks to
    /// the caller.
    func media(chatId: String, messageId: String, original: Bool) async throws -> YomiMedia

    /// Starts a long-lived command whose output the app reads as it arrives
    /// (login prints its PIN and progress while it waits for approval).
    /// Throws synchronously when the command cannot be started at all.
    func stream(_ command: String, _ args: [String], options: YomiCommandOptions) throws -> any YomiStreamingCommand

    /// Server-side events (new messages, read receipts, session changes).
    /// A backend without a live connection returns a stream that finishes at once.
    var events: AsyncStream<YomiBackendEvent> { get }

    /// Whether `sessionStatus()` is authoritative (a daemon or remote core)
    /// rather than the local credential file.
    var usesRemoteSession: Bool { get }

    /// Current session as the core sees it; nil when the core is unreachable.
    func sessionStatus() async -> YomiSessionStatus?
}

/// Session snapshot served by a daemon core (/api/v1/session).
struct YomiSessionStatus: Sendable, Equatable {
    let connected: Bool
    let mid: String?
    let displayName: String?
    let pictureUrl: String?
    let statusMessage: String?
    let reason: String?
}

/// Per-command extras. Every field has a neutral default, so most call sites
/// pass none of them.
struct YomiCommandOptions: Sendable {
    /// Bytes the command reads as its input (stdin for the CLI, e.g. the
    /// pending chats `attention-classify` scores).
    var input: Data?
    /// Named side-channel values the CLI reads from its environment
    /// (`YOMI_MENTIONS_JSON` for `send-message`).
    var environment: [String: String] = [:]
    /// Give up after this long; `nil` waits for the command to finish.
    var timeout: TimeInterval?

    init(input: Data? = nil, environment: [String: String] = [:], timeout: TimeInterval? = nil) {
        self.input = input
        self.environment = environment
        self.timeout = timeout
    }
}

struct YomiMedia: Sendable {
    let data: Data
    let mimeType: String?
    let fileName: String?
}

/// A running streaming command. `output` yields chunks as they arrive (not
/// split into lines) and finishes when the command ends; `cancel()` stops it.
protocol YomiStreamingCommand: AnyObject, Sendable {
    var output: AsyncStream<Data> { get }
    func cancel()
}

enum YomiBackendEvent: Sendable {
    /// A new or changed message, as JSON in the shape the desktop decodes.
    case message(chatId: String, payload: Data)
    /// Read receipt, unsend and similar, as JSON `{type, chatId?, messageId?, ...}`.
    case operation(payload: Data)
    case session(connected: Bool, reason: String?)
}

enum YomiBackendError: Error, Sendable {
    /// The backend cannot run commands at all (no Node runtime or run.mjs for
    /// the process backend; no server configured for a remote one).
    case unavailable(String)
    /// The command could not be started or the request could not be sent.
    case launchFailed(String)
    /// The command ran and failed (non-zero exit, HTTP error status, or killed
    /// by its timeout). `output` is whatever it printed.
    case commandFailed(status: Int32, output: Data)
    /// The command succeeded but its output is not what was asked for.
    case invalidResponse
}

extension YomiBackendError: LocalizedError {
    var errorDescription: String? {
        switch self {
        case .unavailable(let reason), .launchFailed(let reason): return reason
        case .commandFailed(let status, _): return "Command failed with status \(status)."
        case .invalidResponse: return "Unexpected response from the Yomi core."
        }
    }
}

extension YomiBackend {
    func stream(
        _ command: String,
        _ args: [String] = [],
        input: Data? = nil
    ) throws -> any YomiStreamingCommand {
        try stream(command, args, options: YomiCommandOptions(input: input))
    }

    var usesRemoteSession: Bool { false }

    func sessionStatus() async -> YomiSessionStatus? { nil }

    func run(
        _ command: String,
        _ args: [String] = [],
        files: [URL] = [],
        input: Data? = nil,
        environment: [String: String] = [:],
        timeout: TimeInterval? = nil
    ) async throws -> Data {
        try await run(
            command, args, files: files,
            options: YomiCommandOptions(input: input, environment: environment, timeout: timeout))
    }

    /// Like `run`, but a command that fails still returns what it printed.
    /// For callers that look for JSON in the output whatever the exit status.
    func runAllowingFailure(_ command: String, _ args: [String] = [], timeout: TimeInterval? = nil) async throws -> Data {
        do {
            return try await run(command, args, timeout: timeout)
        } catch YomiBackendError.commandFailed(_, let output) {
            return output
        }
    }
}

extension AppState {
    /// The single place that decides how the desktop reaches the Yomi core:
    /// the local daemon when it speaks the command API, otherwise the bundled
    /// per-command process; a configured remote core replaces both.
    static var backend: any YomiBackend { YomiBackendProvider.shared.current }

    var backend: any YomiBackend { Self.backend }
}
