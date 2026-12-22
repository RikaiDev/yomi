import Foundation
import SwiftUI

/// A coding tool Yomi can be added to, and the file that tool reads.
struct IdeIntegration: Identifiable {
    let id: String
    let name: String
    let icon: String
    /// Path below the home folder.
    let configPath: String

    static let all: [IdeIntegration] = [
        IdeIntegration(
            id: "claude-desktop", name: "Claude Desktop & Cowork", icon: "sparkles",
            configPath: "Library/Application Support/Claude/claude_desktop_config.json"),
        IdeIntegration(id: "claude-cli", name: "Claude Code", icon: "terminal", configPath: ".claude.json"),
        IdeIntegration(id: "codex", name: "Codex", icon: "terminal.fill", configPath: ".codex/config.toml"),
        IdeIntegration(id: "cursor", name: "Cursor", icon: "chevron.left.forwardslash.chevron.right", configPath: ".cursor/mcp.json"),
        IdeIntegration(id: "windsurf", name: "Windsurf", icon: "wind", configPath: ".codeium/windsurf/mcp_config.json"),
        IdeIntegration(
            id: "cline", name: "VS Code (Cline)", icon: "macwindow",
            configPath: "Library/Application Support/Code/User/globalStorage/saoudrizwan.claude-dev/settings/cline_mcp_settings.json"),
        IdeIntegration(
            id: "roo-code", name: "VS Code (Roo Code)", icon: "macwindow",
            configPath: "Library/Application Support/Code/User/globalStorage/rooveterinaryinc.roo-cline/settings/cline_mcp_settings.json"),
    ]

    /// True only when the tool's own file names a Yomi server.
    func isConfigured(home: URL) -> Bool {
        guard let data = try? Data(contentsOf: home.appendingPathComponent(configPath)) else { return false }
        if configPath.hasSuffix(".toml") {
            let text = String(data: data, encoding: .utf8) ?? ""
            return text.components(separatedBy: .newlines).contains {
                $0.trimmingCharacters(in: .whitespaces) == "[mcp_servers.yomi]"
            }
        }
        let root = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
        return (root?["mcpServers"] as? [String: Any])?["yomi"] != nil
    }

    static func configuredIds() -> Set<String> {
        let home = URL(fileURLWithPath: ProcessInfo.processInfo.environment["HOME"] ?? NSHomeDirectory())
        return Set(all.filter { $0.isConfigured(home: home) }.map(\.id))
    }
}

/// Lists the coding tools and adds Yomi to them. Used by the main window page
/// and by the small window opened from the menu bar.
struct IntegrationsView: View {
    @ObservedObject var state: AppState
    @State private var configured: Set<String> = []
    @State private var statusMessage = ""

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            Text(state.i18n.t("integrations_subtitle"))
                .font(.system(size: EnterpriseTheme.Typography.body))
                .foregroundColor(EnterpriseTheme.secondaryText)
                .fixedSize(horizontal: false, vertical: true)

            VStack(spacing: 0) {
                ForEach(IdeIntegration.all) { tool in
                    row(tool)
                    if tool.id != IdeIntegration.all.last?.id {
                        Rectangle().fill(EnterpriseTheme.hairline).frame(height: 1).padding(.leading, 50)
                    }
                }
            }
            .yomiGroupedRows()

            HStack(spacing: 10) {
                Text(statusMessage)
                    .font(.system(size: EnterpriseTheme.Typography.micro))
                    .foregroundColor(EnterpriseTheme.secondaryText)
                    .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 8)
                Button(state.i18n.t("integrations_copy_config")) {
                    state.copyMcpConfigSnippet()
                    statusMessage = state.i18n.t("integrations_copied")
                }
                .buttonStyle(.yomiSecondary)
                Button(state.i18n.t(state.isIntegrating ? "integrations_configuring" : "integrations_configure_all")) {
                    state.perform1ClickMcpIntegration { _, message in
                        Task { @MainActor in
                            statusMessage = message
                            configured = IdeIntegration.configuredIds()
                        }
                    }
                }
                .buttonStyle(.yomiPrimary)
                .disabled(state.isIntegrating)
            }
        }
        .onAppear { configured = IdeIntegration.configuredIds() }
    }

    private func row(_ tool: IdeIntegration) -> some View {
        let isConfigured = configured.contains(tool.id)
        return HStack(spacing: 12) {
            Image(systemName: tool.icon)
                .font(.system(size: 14, weight: .medium))
                .foregroundColor(EnterpriseTheme.secondaryText)
                .frame(width: 24)
            VStack(alignment: .leading, spacing: 2) {
                Text(tool.name)
                    .font(.system(size: EnterpriseTheme.Typography.body, weight: .semibold))
                    .foregroundColor(EnterpriseTheme.text)
                Text("~/" + tool.configPath)  // i18n-harness: allow - file path, identical in every locale
                    .font(.system(size: EnterpriseTheme.Typography.micro))
                    .foregroundColor(EnterpriseTheme.secondaryText)
                    .lineLimit(1)
                    .truncationMode(.middle)
            }
            Spacer(minLength: 12)
            Label(
                state.i18n.t(isConfigured ? "integrations_ready" : "integrations_not_ready"),
                systemImage: isConfigured ? "checkmark.circle.fill" : "circle"
            )
            .font(.system(size: EnterpriseTheme.Typography.micro, weight: .medium))
            .foregroundColor(isConfigured ? EnterpriseTheme.positive : EnterpriseTheme.secondaryText)
            .fixedSize()
        }
        .padding(.horizontal, 14)
        .frame(minHeight: 50)
        .accessibilityElement(children: .combine)
    }
}
