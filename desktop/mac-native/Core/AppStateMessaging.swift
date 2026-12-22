import Foundation

private final class SendMessageCallbackBox: @unchecked Sendable {
    let call: (Bool, String?) -> Void
    init(_ call: @escaping (Bool, String?) -> Void) { self.call = call }
}

extension AppState {
    func loadOwnedStickers() {
        guard !isLoadingStickers else { return }
        isLoadingStickers = true
        stickerLoadError = nil
        let language = i18n.currentLanguage.rawValue
        Task.detached(priority: .userInitiated) {
            do {
                let data = try await self.backend.run("list-stickers", [language])
                guard let text = String(data: data, encoding: .utf8),
                    let start = text.firstIndex(of: "["),
                    let json = String(text[start...]).data(using: .utf8),
                    let packages = try? JSONDecoder().decode([StickerPackageItem].self, from: json)
                else { throw NSError(domain: "Yomi", code: 1) }
                DispatchQueue.main.async {
                    self.stickerPackages = packages
                    self.isLoadingStickers = false
                    if let first = packages.first { self.loadStickerPreviews(packageId: first.packageId) }
                }
            } catch YomiBackendError.unavailable {
                DispatchQueue.main.async {
                    self.isLoadingStickers = false
                    self.stickerLoadError = self.i18n.t("runtime_missing")
                }
            } catch {
                DispatchQueue.main.async {
                    self.isLoadingStickers = false
                    self.stickerLoadError = self.i18n.t("sticker_load_failed")
                }
            }
        }
    }

    func loadStickerPreviews(packageId: String) {
        guard !packageId.isEmpty else { return }
        isLoadingStickers = true
        stickerLoadError = nil
        let language = i18n.currentLanguage.rawValue
        Task.detached(priority: .userInitiated) {
            do {
                let data = try await self.backend.run("sticker-previews", [packageId, "12", language])
                guard let text = String(data: data, encoding: .utf8),
                    let start = text.firstIndex(of: "["),
                    let json = String(text[start...]).data(using: .utf8),
                    let previews = try? JSONDecoder().decode([StickerPreviewItem].self, from: json)
                else { throw NSError(domain: "Yomi", code: 2) }
                DispatchQueue.main.async {
                    self.stickerPreviews = previews
                    self.isLoadingStickers = false
                }
            } catch YomiBackendError.unavailable {
                DispatchQueue.main.async { self.isLoadingStickers = false }
            } catch {
                DispatchQueue.main.async {
                    self.isLoadingStickers = false
                    self.stickerLoadError = self.i18n.t("sticker_preview_load_failed")
                }
            }
        }
    }

    private func sendLineCommand(
        chatId: String,
        command: String,
        arguments: [String],
        files: [URL] = [],
        environment: [String: String] = [:],
        securityScopedURL: URL? = nil,
        failureMessage: String,
        recordReply: Bool = false,
        completion: @escaping (Bool, String?) -> Void
    ) {
        guard !chatId.isEmpty, !isSendingReply else {
            completion(false, nil)
            return
        }
        isSendingReply = true
        replyFeedback = nil
        replyFeedbackIsError = false
        let callback = SendMessageCallbackBox(completion)
        let scoped = securityScopedURL?.startAccessingSecurityScopedResource() ?? false
        Task.detached(priority: .userInitiated) {
            defer { if scoped { securityScopedURL?.stopAccessingSecurityScopedResource() } }
            var succeeded = false
            var messageID: String?
            do {
                let data = try await self.backend.run(command, arguments, files: files, environment: environment)
                if let response = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                    response["sent"] as? Bool == true
                {
                    succeeded = true
                    messageID = response["messageId"] as? String
                }
            } catch YomiBackendError.unavailable {
                DispatchQueue.main.async {
                    self.isSendingReply = false
                    callback.call(false, nil)
                }
                return
            } catch {}
            let result = succeeded
            let deliveredMessageID = messageID
            DispatchQueue.main.async {
                self.isSendingReply = false
                self.replyFeedbackIsError = !result
                self.replyFeedback = result ? nil : failureMessage
                if result, recordReply { YomiAttentionLearningStore.recordReply(chatId) }
                callback.call(result, deliveredMessageID)
            }
        }
    }

    func sendLineSticker(
        chatId: String,
        sticker: StickerPreviewItem,
        completion: @escaping (Bool, String?) -> Void = { _, _ in }
    ) {
        guard let package = stickerPackages.first(where: { $0.packageId == sticker.packageId }) else {
            completion(false, nil)
            return
        }
        sendLineCommand(
            chatId: chatId,
            command: "send-sticker",
            arguments: [chatId, sticker.stickerId, sticker.packageId, package.version],
            failureMessage: i18n.t("sticker_send_failed"),
            completion: completion)
    }

    func sendLineReply(
        chatId: String,
        text: String,
        mentions: [LineMentionTarget] = [],
        completion: @escaping (Bool, String?) -> Void = { _, _ in }
    ) {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            completion(false, nil)
            return
        }
        var environment: [String: String] = [:]
        if let data = try? JSONEncoder().encode(mentions) {
            environment["YOMI_MENTIONS_JSON"] = String(decoding: data, as: UTF8.self)
        }
        sendLineCommand(
            chatId: chatId,
            command: "send-message",
            arguments: [chatId, trimmed],
            environment: environment,
            failureMessage: i18n.t("message_send_failed_retry"),
            recordReply: true,
            completion: completion)
    }

    func sendLineImage(
        chatId: String,
        fileURL: URL,
        completion: @escaping (Bool, String?) -> Void = { _, _ in }
    ) {
        sendLineCommand(
            chatId: chatId,
            command: "send-image",
            arguments: [chatId, "@file"],
            files: [fileURL],
            failureMessage: i18n.t("image_send_failed"),
            completion: completion)
    }

    func sendLineFile(
        chatId: String,
        fileURL: URL,
        completion: @escaping (Bool, String?) -> Void = { _, _ in }
    ) {
        sendLineCommand(
            chatId: chatId,
            command: "send-file",
            arguments: [chatId, "@file"],
            files: [fileURL],
            securityScopedURL: fileURL,
            failureMessage: i18n.t("file_send_failed"),
            completion: completion)
    }
}
