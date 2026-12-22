import SwiftUI

struct GuardianIntroductionView: View {
    let onFinish: () -> Void
    @ObservedObject private var i18n = I18n.shared

    var body: some View {
        VStack(spacing: 0) {
            VStack(spacing: 7) {
                Text(i18n.t("onboarding_title"))
                    .font(.system(size: 27, weight: .bold))
                Text(i18n.t("onboarding_subtitle"))
                    .font(.system(size: 14))
                    .foregroundColor(.secondary)
            }
            .padding(.top, 28)
            .padding(.bottom, 22)

            HStack(alignment: .top, spacing: 14) {
                guardianCard(
                    mode: .line,
                    name: i18n.t("onboarding_awen_name"),
                    role: i18n.t("onboarding_awen_role"),
                    introduction: i18n.t("onboarding_awen_intro")
                )
                guardianCard(
                    mode: .yomi,
                    name: i18n.t("onboarding_unxing_name"),
                    role: i18n.t("onboarding_unxing_role"),
                    introduction: i18n.t("onboarding_unxing_intro")
                )
            }
            .fixedSize(horizontal: false, vertical: true)
            .padding(.horizontal, 24)

            VStack(alignment: .leading, spacing: 9) {
                instruction(icon: "bubble.left.fill", text: i18n.t("onboarding_hint_line"))
                instruction(icon: "seal.fill", text: i18n.t("onboarding_hint_switch"))
                instruction(icon: "mic.fill", text: i18n.t("onboarding_hint_yomi"))
            }
            .padding(16)
            .background(EnterpriseTheme.controlFill)
            .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
            .padding(.horizontal, 24)
            .padding(.top, 16)

            HStack {
                Text(i18n.t("onboarding_footer"))
                    .font(.system(size: 12))
                    .foregroundColor(.secondary)
                Spacer()
                Button(i18n.t("onboarding_start"), action: onFinish)
                    .buttonStyle(.yomiPrimary)
                    .controlSize(.large)
                    .keyboardShortcut(.defaultAction)
                    .accessibilityHint(i18n.t("onboarding_start_hint"))
            }
            .padding(24)
        }
        .frame(width: 640)
        .background(EnterpriseTheme.canvas)
        .interactiveDismissDisabled()
        .accessibilityElement(children: .contain)
    }

    private func guardianCard(
        mode: YomiKomainuMode,
        name: String,
        role: String,
        introduction: String
    ) -> some View {
        HStack(alignment: .top, spacing: 14) {
            YomiGuardiansMark(mode: mode, size: 66)
                .frame(width: 70, height: 70, alignment: .center)

            VStack(alignment: .leading, spacing: 5) {
                Text(name)
                    .font(.system(size: 20, weight: .bold))
                Text(role)
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundColor(EnterpriseTheme.accentForeground)
                    .fixedSize(horizontal: false, vertical: true)
                Text(introduction)
                    .font(.system(size: 13))
                    .foregroundColor(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                    .lineSpacing(2)
            }
        }
        .padding(16)
        .frame(maxWidth: .infinity, minHeight: 126, maxHeight: .infinity, alignment: .topLeading)
        .background(EnterpriseTheme.raisedSurface)
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .stroke(EnterpriseTheme.hairline)
        )
        .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
    }

    private func instruction(icon: String, text: String) -> some View {
        HStack(spacing: 10) {
            Image(systemName: icon)
                .font(.system(size: 13, weight: .semibold))
                .foregroundColor(EnterpriseTheme.accentForeground)
                .frame(width: 20)
            Text(text)
                .font(.system(size: 13, weight: .medium))
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
        }
    }
}
