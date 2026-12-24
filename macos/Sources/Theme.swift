import SwiftUI

enum AuroraTheme {
    static let canvas = Color(red: 0.028, green: 0.042, blue: 0.082)
    static let cardFill = Color(red: 0.068, green: 0.098, blue: 0.180).opacity(0.76)
    static let innerFill = Color(red: 0.032, green: 0.048, blue: 0.102).opacity(0.86)
    static let accentCyan = Color(red: 0.22, green: 0.74, blue: 0.97)
    static let accentIndigo = Color(red: 0.48, green: 0.50, blue: 0.97)
    static let accentTeal = Color(red: 0.18, green: 0.83, blue: 0.75)
    static let accentAmber = Color(red: 0.98, green: 0.75, blue: 0.14)
    static let accentGreen = Color(red: 0.29, green: 0.87, blue: 0.50)
    static let accentRose = Color(red: 0.98, green: 0.44, blue: 0.52)
    static let textPrimary = Color(red: 0.93, green: 0.95, blue: 1.0)
    static let textMuted = Color(red: 0.58, green: 0.65, blue: 0.80)
    static let borderGradient = LinearGradient(
        colors: [Color.white.opacity(0.16), Color.white.opacity(0.05)],
        startPoint: .topLeading,
        endPoint: .bottomTrailing
    )
}

struct AuroraCanvasBackground: View {
    var body: some View {
        ZStack {
            AuroraTheme.canvas
            RadialGradient(
                colors: [Color(red: 0.38, green: 0.36, blue: 0.96).opacity(0.28), .clear],
                center: UnitPoint(x: 0.14, y: 0.12),
                startRadius: 20,
                endRadius: 520
            )
            RadialGradient(
                colors: [AuroraTheme.accentCyan.opacity(0.22), .clear],
                center: UnitPoint(x: 0.86, y: 0.16),
                startRadius: 20,
                endRadius: 480
            )
            RadialGradient(
                colors: [AuroraTheme.accentTeal.opacity(0.15), .clear],
                center: UnitPoint(x: 0.52, y: 0.92),
                startRadius: 30,
                endRadius: 460
            )
        }
        .ignoresSafeArea()
    }
}

struct GlassCard<Content: View>: View {
    var padding: CGFloat = 16
    var cornerRadius: CGFloat = 16
    @ViewBuilder var content: () -> Content

    var body: some View {
        content()
            .padding(padding)
            .background(
                RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
                    .fill(.ultraThinMaterial)
                    .overlay(
                        RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
                            .fill(AuroraTheme.cardFill)
                    )
            )
            .overlay(
                RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
                    .stroke(AuroraTheme.borderGradient, lineWidth: 1)
            )
            .shadow(color: .black.opacity(0.26), radius: 18, y: 8)
    }
}

struct StatusDotPill: View {
    let color: Color
    let text: String

    var body: some View {
        HStack(spacing: 7) {
            Circle()
                .fill(color)
                .frame(width: 7, height: 7)
                .shadow(color: color.opacity(0.7), radius: 5)
            Text(text)
                .font(.system(size: 11.5, weight: .medium))
                .foregroundStyle(AuroraTheme.textMuted)
                .lineLimit(1)
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .background(
            Capsule().fill(Color.white.opacity(0.05))
                .overlay(Capsule().stroke(Color.white.opacity(0.10), lineWidth: 0.8))
        )
    }
}

struct TagBadge: View {
    let text: String
    var color: Color = AuroraTheme.accentCyan

    var body: some View {
        Text(text)
            .font(.system(size: 10.5, weight: .semibold))
            .foregroundStyle(color)
            .padding(.horizontal, 7)
            .padding(.vertical, 2.5)
            .background(Capsule().fill(color.opacity(0.14)))
            .overlay(Capsule().stroke(color.opacity(0.32), lineWidth: 0.8))
    }
}

struct AuroraPrimaryButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.system(size: 12.5, weight: .semibold))
            .foregroundStyle(.white)
            .padding(.horizontal, 14)
            .padding(.vertical, 7)
            .background(
                RoundedRectangle(cornerRadius: 9, style: .continuous)
                    .fill(LinearGradient(
                        colors: [AuroraTheme.accentCyan, AuroraTheme.accentIndigo],
                        startPoint: .topLeading,
                        endPoint: .bottomTrailing
                    ))
            )
            .opacity(configuration.isPressed ? 0.85 : 1.0)
            .scaleEffect(configuration.isPressed ? 0.98 : 1.0)
    }
}

struct GlassSecondaryButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.system(size: 12.5, weight: .medium))
            .foregroundStyle(AuroraTheme.textPrimary)
            .padding(.horizontal, 12)
            .padding(.vertical, 7)
            .background(
                RoundedRectangle(cornerRadius: 9, style: .continuous)
                    .fill(Color.white.opacity(configuration.isPressed ? 0.12 : 0.07))
            )
            .overlay(
                RoundedRectangle(cornerRadius: 9, style: .continuous)
                    .stroke(Color.white.opacity(0.14), lineWidth: 0.9)
            )
    }
}

struct DangerButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.system(size: 12.5, weight: .semibold))
            .foregroundStyle(AuroraTheme.accentRose)
            .padding(.horizontal, 12)
            .padding(.vertical, 7)
            .background(
                RoundedRectangle(cornerRadius: 9, style: .continuous)
                    .fill(AuroraTheme.accentRose.opacity(configuration.isPressed ? 0.24 : 0.14))
            )
            .overlay(
                RoundedRectangle(cornerRadius: 9, style: .continuous)
                    .stroke(AuroraTheme.accentRose.opacity(0.40), lineWidth: 0.9)
            )
    }
}
