import Foundation

/// HTTP transport for a Yomi daemon's desktop command API (/api/v1/*).
/// One ephemeral session per backend keeps cookies/cache out of the way.
final class DaemonHTTP: @unchecked Sendable {
    let baseURL: URL
    let token: String?
    fileprivate let session: URLSession

    init(baseURL: URL, token: String?) {
        self.baseURL = baseURL
        let trimmed = token?.trimmingCharacters(in: .whitespacesAndNewlines)
        self.token = (trimmed?.isEmpty ?? true) ? nil : trimmed
        let configuration = URLSessionConfiguration.ephemeral
        configuration.timeoutIntervalForRequest = 60
        configuration.timeoutIntervalForResource = 600
        configuration.waitsForConnectivity = false
        self.session = URLSession(configuration: configuration)
    }

    func makeRequest(
        path: String,
        queryItems: [URLQueryItem] = [],
        method: String = "GET",
        body: Data? = nil,
        contentType: String? = nil,
        accept: String? = nil,
        timeout: TimeInterval? = nil
    ) throws -> URLRequest {
        guard var components = URLComponents(url: baseURL, resolvingAgainstBaseURL: false) else {
            throw YomiBackendError.unavailable("Invalid Yomi server URL.")
        }
        let basePath = components.path.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        let suffix = path.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        components.path = "/" + [basePath, suffix].filter { !$0.isEmpty }.joined(separator: "/")
        if !queryItems.isEmpty { components.queryItems = queryItems }
        guard let url = components.url else {
            throw YomiBackendError.unavailable("Invalid Yomi server URL.")
        }
        var request = URLRequest(url: url)
        request.httpMethod = method
        request.timeoutInterval = timeout ?? 60
        if let token { request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
        if let body { request.httpBody = body }
        if let contentType { request.setValue(contentType, forHTTPHeaderField: "Content-Type") }
        if let accept { request.setValue(accept, forHTTPHeaderField: "Accept") }
        return request
    }
}

/// Reaches a Yomi core over the daemon command API: commands as JSON or
/// multipart uploads, media as raw bytes, login as streamed text and live
/// updates as server-sent events. The same backend serves a local daemon and
/// a remote server; only the base URL and bearer token differ.
struct DaemonBackend: YomiBackend {
    let http: DaemonHTTP

    init(baseURL: URL, token: String?) {
        self.http = DaemonHTTP(baseURL: baseURL, token: token)
    }

    var usesRemoteSession: Bool { true }

    var events: AsyncStream<YomiBackendEvent> {
        let http = self.http
        return AsyncStream { continuation in
            let task = Task.detached(priority: .utility) {
                await DaemonEventReader.run(http: http, continuation: continuation)
            }
            continuation.onTermination = { _ in task.cancel() }
        }
    }

    private struct CommandResponse: Decodable {
        let stdout: String
        let stderr: String?
        let exitCode: Int
    }

    func run(_ command: String, _ args: [String], files: [URL], options: YomiCommandOptions) async throws -> Data {
        let encoded = command.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? command
        let body = try await Task.detached(priority: .userInitiated) {
            try Self.makeBody(args: args, files: files, options: options)
        }.value
        let request = try http.makeRequest(
            path: "api/v1/commands/\(encoded)",
            method: "POST",
            body: body.data,
            contentType: body.contentType,
            timeout: options.timeout ?? 60)
        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await http.session.data(for: request)
        } catch let error as URLError where error.code == .timedOut {
            throw YomiBackendError.commandFailed(status: 124, output: Data())
        } catch {
            throw YomiBackendError.launchFailed(error.localizedDescription)
        }
        guard let httpResponse = response as? HTTPURLResponse else {
            throw YomiBackendError.invalidResponse
        }
        guard httpResponse.statusCode == 200 else {
            throw YomiBackendError.commandFailed(status: Int32(httpResponse.statusCode), output: data)
        }
        guard let payload = try? JSONDecoder().decode(CommandResponse.self, from: data) else {
            throw YomiBackendError.invalidResponse
        }
        let output = Data(payload.stdout.utf8)
        guard payload.exitCode == 0 else {
            throw YomiBackendError.commandFailed(status: Int32(payload.exitCode), output: output)
        }
        return output
    }

    func media(chatId: String, messageId: String, original: Bool) async throws -> YomiMedia {
        let request = try http.makeRequest(
            path: "api/v1/media",
            queryItems: [
                URLQueryItem(name: "chatId", value: chatId),
                URLQueryItem(name: "messageId", value: messageId),
                URLQueryItem(name: "original", value: original ? "1" : "0"),
            ],
            timeout: 120)
        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await http.session.data(for: request)
        } catch {
            throw YomiBackendError.launchFailed(error.localizedDescription)
        }
        guard let httpResponse = response as? HTTPURLResponse else {
            throw YomiBackendError.invalidResponse
        }
        guard httpResponse.statusCode == 200 else {
            throw YomiBackendError.commandFailed(status: Int32(httpResponse.statusCode), output: data)
        }
        let mimeType = httpResponse.value(forHTTPHeaderField: "Content-Type")?
            .split(separator: ";").first
            .map { String($0).trimmingCharacters(in: .whitespaces) }
        let fileName = httpResponse.value(forHTTPHeaderField: "X-Yomi-File-Name")
            .map { $0.removingPercentEncoding ?? $0 }
        return YomiMedia(data: data, mimeType: mimeType, fileName: fileName)
    }

    func stream(_ command: String, _ args: [String], options: YomiCommandOptions) throws -> any YomiStreamingCommand {
        guard command == "login" else {
            throw YomiBackendError.launchFailed("Streaming command \(command) is not supported by the daemon backend.")
        }
        let lines =
            String(data: options.input ?? Data(), encoding: .utf8)?
            .split(whereSeparator: \.isNewline)
            .map { String($0).trimmingCharacters(in: .whitespaces) } ?? []
        let positional = args.filter { !$0.hasPrefix("--") }
        var payload: [String: String] = [
            "identity": positional.first ?? "secondary",
            "method": positional.count > 1 ? positional[1] : "phone",
            "phone": lines.first ?? "",
        ]
        if lines.count > 1 { payload["region"] = lines[1] }
        let body: Data
        do {
            body = try JSONSerialization.data(withJSONObject: payload)
        } catch {
            throw YomiBackendError.launchFailed("Could not encode the login request.")
        }
        let request = try http.makeRequest(
            path: "api/v1/login",
            method: "POST",
            body: body,
            contentType: "application/json",
            accept: "text/plain",
            timeout: 300)
        return DaemonStreamingCommand(http: http, request: request)
    }

    func sessionStatus() async -> YomiSessionStatus? {
        guard let request = try? http.makeRequest(path: "api/v1/session", timeout: 5) else { return nil }
        guard let (data, response) = try? await http.session.data(for: request),
            let httpResponse = response as? HTTPURLResponse,
            httpResponse.statusCode == 200,
            let payload = try? JSONDecoder().decode(SessionPayload.self, from: data)
        else { return nil }
        return YomiSessionStatus(
            connected: payload.connected,
            mid: payload.mid,
            displayName: payload.displayName,
            pictureUrl: payload.pictureUrl,
            statusMessage: payload.statusMessage,
            reason: payload.reason)
    }

    private struct SessionPayload: Decodable {
        let connected: Bool
        let mid: String?
        let displayName: String?
        let pictureUrl: String?
        let statusMessage: String?
        let reason: String?
    }

    private static func makeBody(
        args: [String],
        files: [URL],
        options: YomiCommandOptions
    ) throws -> (data: Data, contentType: String) {
        if files.isEmpty {
            var payload: [String: Any] = ["args": args]
            if let input = options.input { payload["inputBase64"] = input.base64EncodedString() }
            if !options.environment.isEmpty { payload["environment"] = options.environment }
            do {
                return (try JSONSerialization.data(withJSONObject: payload), "application/json")
            } catch {
                throw YomiBackendError.launchFailed("Could not encode the command request.")
            }
        }
        let boundary = "yomi-\(UUID().uuidString)"
        var body = Data()
        func appendField(_ name: String, _ value: String) {
            body.append(Data("--\(boundary)\r\nContent-Disposition: form-data; name=\"\(name)\"\r\n\r\n".utf8))
            body.append(Data(value.utf8))
            body.append(Data("\r\n".utf8))
        }
        let argsData = (try? JSONSerialization.data(withJSONObject: args)) ?? Data("[]".utf8)
        appendField("args", String(data: argsData, encoding: .utf8) ?? "[]")
        if let input = options.input { appendField("inputBase64", input.base64EncodedString()) }
        if !options.environment.isEmpty,
            let environmentData = try? JSONSerialization.data(withJSONObject: options.environment)
        {
            appendField("environment", String(data: environmentData, encoding: .utf8) ?? "{}")
        }
        for file in files {
            let fileData: Data
            do {
                fileData = try Data(contentsOf: file)
            } catch {
                throw YomiBackendError.launchFailed(
                    "Could not read \(file.lastPathComponent): \(error.localizedDescription)")
            }
            let name = file.lastPathComponent.replacingOccurrences(of: "\"", with: "")
            body.append(
                Data(
                    "--\(boundary)\r\nContent-Disposition: form-data; name=\"files\"; filename=\"\(name)\"\r\nContent-Type: application/octet-stream\r\n\r\n"
                        .utf8))
            body.append(fileData)
            body.append(Data("\r\n".utf8))
        }
        body.append(Data("--\(boundary)--\r\n".utf8))
        return (body, "multipart/form-data; boundary=\(boundary)")
    }
}

/// Streams a long-lived text response (login) chunk by chunk to the UI.
private final class DaemonStreamingCommand: YomiStreamingCommand, @unchecked Sendable {
    let output: AsyncStream<Data>
    private let task: Task<Void, Never>

    init(http: DaemonHTTP, request: URLRequest) {
        var captured: AsyncStream<Data>.Continuation?
        let stream = AsyncStream<Data> { captured = $0 }
        let continuation = captured!
        self.output = stream
        let task = Task.detached(priority: .userInitiated) {
            do {
                let (bytes, response) = try await http.session.bytes(for: request)
                guard let httpResponse = response as? HTTPURLResponse, httpResponse.statusCode == 200 else {
                    let status = (response as? HTTPURLResponse)?.statusCode ?? 0
                    continuation.yield(Data("[Yomi] Login failed: server returned \(status).\n".utf8))
                    continuation.finish()
                    return
                }
                var buffer = Data()
                for try await byte in bytes {
                    buffer.append(byte)
                    if byte == 0x0A || buffer.count >= 4096 {
                        continuation.yield(buffer)
                        buffer.removeAll(keepingCapacity: true)
                    }
                }
                if !buffer.isEmpty { continuation.yield(buffer) }
            } catch is CancellationError {
                // The UI cancelled the login; nothing to surface.
            } catch {
                continuation.yield(Data("[Yomi] Login failed: \(error.localizedDescription)\n".utf8))
            }
            continuation.finish()
        }
        self.task = task
        continuation.onTermination = { _ in task.cancel() }
    }

    func cancel() {
        task.cancel()
    }
}

/// Reads the daemon's server-sent event stream and reconnects with bounded
/// backoff when the daemon restarts or the network drops.
enum DaemonEventReader {
    static func run(
        http: DaemonHTTP,
        continuation: AsyncStream<YomiBackendEvent>.Continuation
    ) async {
        var delay: UInt64 = 1_000_000_000
        while !Task.isCancelled {
            do {
                let request = try http.makeRequest(
                    path: "api/v1/events",
                    accept: "text/event-stream",
                    timeout: 3600)
                let (bytes, response) = try await http.session.bytes(for: request)
                guard let httpResponse = response as? HTTPURLResponse, httpResponse.statusCode == 200 else {
                    throw URLError(.badServerResponse)
                }
                delay = 1_000_000_000
                var eventName = ""
                var dataLines: [String] = []
                for try await line in bytes.lines {
                    if Task.isCancelled { break }
                    if line.isEmpty {
                        if !dataLines.isEmpty,
                            let event = parse(event: eventName, payload: dataLines.joined(separator: "\n"))
                        {
                            continuation.yield(event)
                        }
                        eventName = ""
                        dataLines = []
                    } else if line.hasPrefix("event:") {
                        eventName = String(line.dropFirst(6)).trimmingCharacters(in: .whitespaces)
                    } else if line.hasPrefix("data:") {
                        dataLines.append(String(line.dropFirst(5)).trimmingCharacters(in: .whitespaces))
                    }
                }
            } catch is CancellationError {
                break
            } catch {
                // Keep retrying below; polling still covers the gap.
            }
            if Task.isCancelled { break }
            try? await Task.sleep(nanoseconds: delay)
            delay = min(delay * 2, 10_000_000_000)
        }
        continuation.finish()
    }

    static func parse(event: String, payload: String) -> YomiBackendEvent? {
        guard let data = payload.data(using: .utf8) else { return nil }
        switch event {
        case "message":
            guard let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                let chatId = object["chatId"] as? String,
                let message = object["message"],
                JSONSerialization.isValidJSONObject(message),
                let messageData = try? JSONSerialization.data(withJSONObject: message)
            else { return nil }
            return .message(chatId: chatId, payload: messageData)
        case "operation":
            return .operation(payload: data)
        case "session":
            struct SessionEvent: Decodable {
                let connected: Bool
                let reason: String?
            }
            guard let decoded = try? JSONDecoder().decode(SessionEvent.self, from: data) else { return nil }
            return .session(connected: decoded.connected, reason: decoded.reason)
        default:
            return nil
        }
    }
}
