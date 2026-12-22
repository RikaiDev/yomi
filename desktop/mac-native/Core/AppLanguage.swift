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

    /// The locale used to format dates and times in this language. The
    /// system locale is kept when it already speaks this language, so the
    /// user's own region and format settings still apply. Otherwise English
    /// keeps the system region (en_GB, en_AU... differ), and Japanese and
    /// Traditional Chinese use their own home region.
    var locale: Locale { locale(system: .autoupdatingCurrent) }

    func locale(system: Locale) -> Locale {
        if system.identifier.lowercased().hasPrefix(languagePrefix) {
            return system
        }
        let region = system.region?.identifier
        switch self {
        case .en:
            return Locale(identifier: region.map { "en_\($0)" } ?? "en_US")
        case .ja:
            return Locale(identifier: "ja_JP")
        case .zhHant:
            let chineseRegion = region.flatMap { ["TW", "HK", "MO"].contains($0) ? $0 : nil } ?? "TW"
            return Locale(identifier: "zh_Hant_\(chineseRegion)")
        }
    }

    private var languagePrefix: String {
        switch self {
        case .zhHant: return "zh"
        case .en: return "en"
        case .ja: return "ja"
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
