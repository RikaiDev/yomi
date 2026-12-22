import SwiftUI

/// Header shared by every page that has a title and a way back. The page owns
/// what goes below it; this view owns height, type, spacing and the bottom line.
struct YomiPageHeader: View {
    let title: String
    let backLabel: String
    let onBack: () -> Void

    var body: some View {
        HStack(spacing: 8) {
            Button(action: onBack) {
                Image(systemName: "chevron.left")
                    .font(.system(size: 15, weight: .semibold))
                    .foregroundColor(EnterpriseTheme.text)
                    .frame(width: 36, height: 36)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .help(backLabel)
            .accessibilityLabel(backLabel)

            Text(title)
                .font(.system(size: EnterpriseTheme.Typography.pageTitle, weight: .bold))
                .foregroundColor(EnterpriseTheme.text)
                .lineLimit(1)
                .accessibilityAddTraits(.isHeader)

            Spacer(minLength: 0)
        }
        .padding(.horizontal, EnterpriseTheme.contentPadding)
        .yomiHeaderBar()
    }
}

/// A page beside the chat list: the header stays at the top and the content
/// takes the rest of the pane, however short that content is.
struct YomiPane<Content: View>: View {
    let title: String
    let backLabel: String
    let onBack: () -> Void
    @ViewBuilder let content: () -> Content

    var body: some View {
        VStack(spacing: 0) {
            YomiPageHeader(title: title, backLabel: backLabel, onBack: onBack)
            content()
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        }
        .background(EnterpriseTheme.canvas)
        .onExitCommand(perform: onBack)
    }
}

extension View {
    /// Keeps content clear of the window buttons and the toolbar, which float
    /// over the page because the window uses a transparent titlebar.
    func yomiBelowTitlebar() -> some View {
        padding(.top, EnterpriseTheme.Layout.titlebarSafeInset)
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
            .background(EnterpriseTheme.canvas)
    }

    /// Height and bottom line of a header, so neighbouring panes line up.
    func yomiHeaderBar() -> some View {
        frame(height: EnterpriseTheme.Layout.headerHeight)
            .frame(maxWidth: .infinity)
            .background(EnterpriseTheme.canvas)
            .overlay(alignment: .bottom) {
                Rectangle().fill(EnterpriseTheme.hairline).frame(height: 1)
            }
    }

    /// The outline around a group of rows.
    func yomiGroupedRows() -> some View {
        background(EnterpriseTheme.raisedSurface)
            .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).stroke(EnterpriseTheme.hairline))
    }

    /// Applied once at the root of every window. Native switches, menus, links
    /// and text cursors take the brand accent instead of the system blue.
    func yomiThemed() -> some View {
        tint(EnterpriseTheme.accent)
    }

    /// A menu shows a value to read, so its label takes the text colour. The
    /// accent is a fill colour and is too dark to read on dark surfaces.
    func yomiMenuPicker() -> some View {
        pickerStyle(.menu).tint(EnterpriseTheme.text)
    }
}

/// The one main action of a view. It paints its own fill, so it keeps the brand
/// colour whatever accent the person chose in System Settings.
struct YomiPrimaryButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        YomiButtonBody(configuration: configuration, isPrimary: true)
    }
}

/// Any other action that sits next to a primary one.
struct YomiSecondaryButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        YomiButtonBody(configuration: configuration, isPrimary: false)
    }
}

private struct YomiButtonBody: View {
    let configuration: ButtonStyleConfiguration
    let isPrimary: Bool
    @Environment(\.isEnabled) private var isEnabled
    @State private var isHovered = false

    var body: some View {
        configuration.label
            .font(.system(size: EnterpriseTheme.Typography.control, weight: isPrimary ? .semibold : .medium))
            .foregroundColor(isPrimary ? EnterpriseTheme.onAccent : EnterpriseTheme.text)
            .lineLimit(1)
            .padding(.horizontal, 14)
            .frame(minHeight: EnterpriseTheme.Layout.controlHeight)
            .background(background)
            .overlay(
                RoundedRectangle(cornerRadius: EnterpriseTheme.cornerRadius, style: .continuous)
                    .stroke(isPrimary ? Color.clear : EnterpriseTheme.hairline)
            )
            .clipShape(RoundedRectangle(cornerRadius: EnterpriseTheme.cornerRadius, style: .continuous))
            .contentShape(Rectangle())
            .opacity(isEnabled ? (configuration.isPressed ? 0.8 : 1) : 0.45)
            .onHover { isHovered = $0 }
    }

    private var background: some View {
        ZStack {
            if isPrimary {
                EnterpriseTheme.accent
                if isHovered && isEnabled { Color.black.opacity(0.1) }
            } else {
                isHovered && isEnabled ? EnterpriseTheme.quietFillHover : EnterpriseTheme.quietFill
            }
        }
    }
}

extension ButtonStyle where Self == YomiPrimaryButtonStyle {
    static var yomiPrimary: YomiPrimaryButtonStyle { YomiPrimaryButtonStyle() }
}

extension ButtonStyle where Self == YomiSecondaryButtonStyle {
    static var yomiSecondary: YomiSecondaryButtonStyle { YomiSecondaryButtonStyle() }
}
