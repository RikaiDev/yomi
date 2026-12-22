import Foundation

/// Formats the short time labels shown next to chats and messages in the
/// app's interface language. The server also sends a ready-made
/// `timeString`, but it is always Traditional Chinese ("yesterday" and
/// "month M day D" written in Chinese), so the label is built here from the
/// millisecond `timestamp` with the same
/// rules: the time for today, "yesterday", month and day within this year,
/// and the full date otherwise. The server string is only used when the
/// timestamp is missing.
enum LocalizedTimeLabel {
    static func string(
        timestamp: Double?,
        fallback: String,
        language: AppLanguage = I18n.shared.currentLanguage,
        now: Date = Date(),
        calendar: Calendar = .autoupdatingCurrent
    ) -> String {
        guard let timestamp, timestamp > 0 else { return fallback }
        let date = Date(timeIntervalSince1970: timestamp / 1000)
        if calendar.isDate(date, inSameDayAs: now) {
            return FormatterCache.shared.string(from: date, template: "Hm", language: language)
        }
        if let yesterday = calendar.date(byAdding: .day, value: -1, to: now),
            calendar.isDate(date, inSameDayAs: yesterday)
        {
            return I18n.translations[language]?["time_yesterday"] ?? "Yesterday"
        }
        if calendar.component(.year, from: date) == calendar.component(.year, from: now) {
            return FormatterCache.shared.string(from: date, template: "MMMd", language: language)
        }
        return FormatterCache.shared.string(from: date, template: "yMd", language: language)
    }

    /// A date and time for detail views (work items, evidence), in the
    /// interface language rather than the system one.
    static func dateTime(
        milliseconds: Double,
        dateStyle: DateFormatter.Style,
        language: AppLanguage = I18n.shared.currentLanguage
    ) -> String {
        let formatter = DateFormatter()
        formatter.locale = language.locale
        formatter.dateStyle = dateStyle
        formatter.timeStyle = .short
        return formatter.string(from: Date(timeIntervalSince1970: milliseconds / 1000))
    }

    /// DateFormatter is expensive to build and these labels are rendered for
    /// every visible row, so one formatter per language and template is kept.
    private final class FormatterCache: @unchecked Sendable {
        static let shared = FormatterCache()
        private let lock = NSLock()
        private var formatters: [String: DateFormatter] = [:]

        func string(from date: Date, template: String, language: AppLanguage) -> String {
            lock.lock()
            defer { lock.unlock() }
            let locale = language.locale
            let key = "\(locale.identifier)|\(template)"
            if let formatter = formatters[key] { return formatter.string(from: date) }
            let formatter = DateFormatter()
            formatter.locale = locale
            formatter.setLocalizedDateFormatFromTemplate(template)
            formatters[key] = formatter
            return formatter.string(from: date)
        }
    }
}

extension LineChatItem {
    /// The time label for the chat list, in the interface language.
    var displayTimeString: String {
        LocalizedTimeLabel.string(timestamp: timestamp, fallback: timeString)
    }
}

extension LineChatMessage {
    /// The time label for a message or reply, in the interface language.
    var displayTimeString: String {
        LocalizedTimeLabel.string(timestamp: timestamp, fallback: timeString)
    }
}
