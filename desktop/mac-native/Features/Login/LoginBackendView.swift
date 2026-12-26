import SwiftUI

/// Backend choice shared by the login screen: this Mac's core or a remote
/// Yomi server with a Keychain-stored bearer token.
struct LoginBackendPickerView: View {
    @ObservedObject var viewModel: LoginViewModel
    @ObservedObject private var i18n = I18n.shared

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(i18n.t("login_backend_label"))
                .font(.system(size: 12, weight: .medium))
                .foregroundColor(EnterpriseTheme.secondaryText)
            Picker("", selection: $viewModel.connectionMode) {
                Text(i18n.t("login_backend_local")).tag(YomiConnectionMode.local)
                Text(i18n.t("login_backend_remote")).tag(YomiConnectionMode.remote)
            }
            .labelsHidden()
            .pickerStyle(.segmented)
            if viewModel.connectionMode == .remote {
                TextField(i18n.t("login_backend_server_placeholder"), text: $viewModel.serverURL)
                    .textFieldStyle(.roundedBorder)
                    .font(.system(size: 13, design: .monospaced))
                SecureField(i18n.t("login_backend_token_placeholder"), text: $viewModel.serverToken)
                    .textFieldStyle(.roundedBorder)
                    .font(.system(size: 13, design: .monospaced))
            }
        }
    }
}
