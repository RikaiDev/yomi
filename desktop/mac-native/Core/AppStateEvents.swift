import Foundation

extension AppState {
    /// Subscribe to the active backend's live events (empty for the process
    /// backend). A finished stream simply leaves polling in charge.
    func subscribeBackendEvents() {
        backendEventTask?.cancel()
        let stream = backend.events
        backendEventTask = Task.detached(priority: .utility) { [weak self] in
            var active = false
            for await event in stream {
                guard let self else { return }
                if !active {
                    active = true
                    DispatchQueue.main.async { self.backendEventsActive = true }
                }
                DispatchQueue.main.async { self.applyBackendEvent(event) }
            }
            DispatchQueue.main.async { [weak self] in self?.backendEventsActive = false }
        }
    }

    /// Re-read the backend after settings changed (reset) or a local daemon
    /// became available (resubscribe and refresh silently).
    func reloadBackend(modeChanged: Bool) {
        let settings = YomiConnectionSettings.load()
        connectionMode = settings.mode
        connectionServerURL = settings.serverURL
        connectionServerToken = YomiRemoteTokenStore.load() ?? ""
        if modeChanged {
            resetSessionForBackendChange()
        }
        subscribeBackendEvents()
        refreshState()
        if modeChanged {
            refreshInbox(.startup)
        } else if isConnected || YomiBackendProvider.shared.hasConfiguredSession {
            refreshInbox(.periodic)
        }
    }

    private func resetSessionForBackendChange() {
        chats = []
        currentChatMessages = []
        messageCache.removeAll()
        messageEmptyRetryChats.removeAll()
        pendingEventChatIds.removeAll()
        selectedChatId = nil
        hasLoadedChatsOnce = false
        isConnected = false
        mid = ""
        displayName = ""
        pictureUrl = ""
        statusMessage = ""
        unreadCount = 0
        hasUnreadAttention = false
        chatLoadError = nil
        syncError = nil
        lastSyncTimeString = ""
        pendingReadCursors.removeAll()
        onUnreadStatusChanged?(false)
    }

    func applyBackendEvent(_ event: YomiBackendEvent) {
        switch event {
        case .message(let chatId, let payload):
            applyLiveMessage(chatId: chatId, payload: payload)
            scheduleEventRefresh(chatId: chatId)
        case .operation(let payload):
            let object = (try? JSONSerialization.jsonObject(with: payload)) as? [String: Any]
            scheduleEventRefresh(chatId: object?["chatId"] as? String)
        case .session(let connected, let reason):
            if connected {
                refreshState()
                refreshInbox(.startup)
            } else if isConnected || !chats.isEmpty {
                handleLineSessionEnded(reason: reason)
            } else {
                onSessionEnded?()
            }
        }
    }

    private func applyLiveMessage(chatId: String, payload: Data) {
        guard let message = try? JSONDecoder().decode(LineChatMessage.self, from: payload) else { return }
        var safe = message
        safe.text = sanitizeDesktopMessagePreview(message.text)
        let existing = messageCache[chatId] ?? []
        let merged = DesktopMessageSnapshotStore.merge(existing: existing, incoming: [safe])
        messageCache[chatId] = merged
        DesktopMessageSnapshotStore.save(merged, accountId: mid, chatId: chatId)
        if selectedChatId == chatId {
            currentChatMessages = merged
            messageLoadError = nil
            isLoadingMessages = false
            if visibleConversationId == chatId { markChatRead(chatId: chatId) }
        }
        if let index = chats.firstIndex(where: { $0.id == chatId }),
            let latest = merged.last,
            (latest.timestamp ?? 0) >= chats[index].timestampValue
        {
            chats[index].lastMessage = latest.text
            chats[index].timeString = latest.timeString
            chats[index].timestamp = latest.timestamp
            DesktopChatSnapshotStore.save(chats)
        }
    }

    /// Coalesce a burst of live events into one inbox refresh and at most one
    /// forced reload of the open conversation.
    private func scheduleEventRefresh(chatId: String?) {
        pendingEventChatIds.insert(chatId ?? "")
        guard !eventRefreshScheduled else { return }
        eventRefreshScheduled = true
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.35) { [weak self] in
            guard let self else { return }
            self.eventRefreshScheduled = false
            let ids = self.pendingEventChatIds
            self.pendingEventChatIds.removeAll()
            self.refreshInbox(.periodic)
            if let selected = self.selectedChatId, ids.contains(selected) || ids.contains("") {
                self.loadChatMessages(
                    chatId: selected, showLoading: false, markReadOnSuccess: false, force: true)
            }
        }
    }

    /// Daemon-backed session status read; throttled by the in-flight guard so
    /// the 2s state timer cannot pile up network requests.
    func refreshRemoteSession(using backend: any YomiBackend) {
        if sessionStatusInFlight { return }
        sessionStatusInFlight = true
        Task.detached(priority: .utility) {
            let status = await backend.sessionStatus()
            DispatchQueue.main.async {
                self.sessionStatusInFlight = false
                guard let status else { return }
                self.applySessionStatus(status)
            }
        }
    }

    func applySessionStatus(_ status: YomiSessionStatus) {
        if status.connected {
            let justConnected = !isConnected
            isConnected = true
            if let mid = status.mid, self.mid != mid { self.mid = mid }
            if let displayName = status.displayName, self.displayName != displayName {
                self.displayName = displayName
            }
            let picture = status.pictureUrl ?? ""
            if pictureUrl != picture { pictureUrl = picture }
            let message = status.statusMessage ?? ""
            if statusMessage != message { statusMessage = message }
            if justConnected { refreshInbox(.startup) }
        } else if isConnected {
            isConnected = false
            mid = ""
            displayName = ""
            pictureUrl = ""
            statusMessage = ""
            onUnreadStatusChanged?(false)
        }
    }

    /// Validate and apply the settings-form connection choice.
    func applyConnectionSettings() {
        if connectionMode == .remote {
            let trimmedURL = connectionServerURL.trimmingCharacters(in: .whitespacesAndNewlines)
            guard YomiConnectionSettings.normalizedURL(trimmedURL) != nil else {
                connectionFeedback = i18n.t("connection_invalid_url")
                return
            }
            let token = connectionServerToken.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !token.isEmpty else {
                connectionFeedback = i18n.t("connection_token_required")
                return
            }
            YomiBackendProvider.shared.configure(mode: .remote, serverURL: trimmedURL, token: token)
        } else {
            YomiBackendProvider.shared.configure(mode: .local, serverURL: "", token: nil)
        }
        connectionFeedback = i18n.t("connection_saved")
    }
}
