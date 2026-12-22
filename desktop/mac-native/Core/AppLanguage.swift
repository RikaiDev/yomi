import Foundation

enum AppLanguage: String, CaseIterable, Identifiable, Codable {
    case zhHant = "zh-TW"
    case en = "en"
    case ja = "ja"

    var id: String { rawValue }

    var displayName: String {
        switch self {
        case .zhHant: return "繁體中文"
        case .en: return "English"
        case .ja: return "日本語"
        }
    }

    /// The language to start with when the user has not picked one: the first
    /// of the system's preferred languages the app has a translation for.
    /// Japanese maps to Japanese, any Chinese to Traditional Chinese, and
    /// everything else falls back to English.
    static func systemDefault(preferred: [String] = Locale.preferredLanguages) -> AppLanguage {
        for identifier in preferred {
            let code = identifier.lowercased()
            if code.hasPrefix("ja") { return .ja }
            if code.hasPrefix("zh") { return .zhHant }
            if code.hasPrefix("en") { return .en }
        }
        return .en
    }
}
