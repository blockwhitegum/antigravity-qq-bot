import AppKit
import SwiftUI

final class AppDelegate: NSObject, NSApplicationDelegate {
    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.regular)
        NSApp.activate(ignoringOtherApps: true)
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        false
    }
}

@main
struct AntigravityQQAgentApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate
    @StateObject private var client = BackendClient()

    var body: some Scene {
        WindowGroup("Antigravity QQ Agent Studio", id: "main") {
            MainShellView(client: client)
                .frame(minWidth: 1020, minHeight: 680)
                .preferredColorScheme(.dark)
                .onAppear { client.start() }
        }
        .defaultSize(width: 1180, height: 780)
        .windowStyle(.hiddenTitleBar)

        MenuBarExtra("QQ Agent", systemImage: client.ntqqStatus.state == "online" ? "message.badge.waveform.fill" : "qrcode") {
            MenuBarContentView(client: client)
        }
    }
}

struct MenuBarContentView: View {
    @ObservedObject var client: BackendClient
    @Environment(\.openWindow) private var openWindow

    private var isMuted: Bool {
        client.gatewayStatus?.router?.globalMuted == true
    }

    private var cuaAxOk: Bool {
        client.cuaStatus?.helperStatus?.permissions?.accessibility == true
    }

    private var cuaScreenOk: Bool {
        client.cuaStatus?.helperStatus?.permissions?.screenRecording == true
    }

    private var screenLocked: Bool {
        client.cuaStatus?.helperStatus?.display?.screenLocked == true
    }

    private var keepAwakeActive: Bool {
        client.cuaStatus?.keepAwakeActive == true || client.gatewayStatus?.runtime?.keepAwakeActive == true
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(client.ntqqStatus.state == "online" ? "🟢 QQ 已在线: \(client.ntqqStatus.selfUin ?? "")" : "🟡 QQ: \(client.ntqqStatus.stateText ?? "未登录")")
            Text("模型: \(client.chatModel)")
            Text(isMuted ? "🔇 状态: 全局静音中" : "🔊 状态: 聊天响应正常")
            Text("CUA: \(client.allowComputerUse ? "已开启" : "已关闭") · 辅助功能 \(cuaAxOk ? "🟢" : "🔴") · 录屏 \(cuaScreenOk ? "🟢" : "🔴")")
            Text("防息屏保活: \(keepAwakeActive ? "🟢 运行中" : (client.keepDisplayAwake ? "🟡 待启动" : "⚪ 未启用"))")
            if screenLocked {
                Text("🔴 警报: macOS 已锁屏 (CUA 不可用)")
            }
            Divider()
            Button("打开主控台") {
                openWindow(id: "main")
                NSApp.activate(ignoringOtherApps: true)
            }
            Button("刷新登录二维码") {
                client.selectedTab = .qqLogin
                openWindow(id: "main")
                NSApp.activate(ignoringOtherApps: true)
                Task { await client.requestQrCode() }
            }
            Divider()
            Button(isMuted ? "立即恢复聊天响应" : "一键全局静音 30 分钟") {
                Task { await client.toggleGlobalMute(minutes: isMuted ? 0 : 30) }
            }
            Button(client.allowComputerUse ? "关闭桌面操控 (CUA)" : "开启桌面操控 (CUA)") {
                Task { await client.setComputerUseEnabled(!client.allowComputerUse) }
            }
            Button(client.keepDisplayAwake ? "关闭防息屏保活" : "开启防息屏保活") {
                Task { await client.setKeepDisplayAwake(!client.keepDisplayAwake) }
            }
            Button("一键重载配置与权限自检") {
                Task { await client.reloadAndSelfCheck() }
            }
            Divider()
            Button("退出 QQ Agent Studio") {
                client.stopStreams()
                NSApp.terminate(nil)
            }
        }
    }
}

struct MainShellView: View {
    @ObservedObject var client: BackendClient

    private var oneBotOnline: Bool {
        client.ntqqStatus.reverseWsConnected == true || client.gatewayStatus?.onebot?.reverseWsConnected == true
    }

    var body: some View {
        ZStack {
            AuroraCanvasBackground()

            HStack(spacing: 0) {
                // LuckyBot-style Dark Frosted Glass Sidebar
                VStack(alignment: .leading, spacing: 6) {
                    HStack(spacing: 10) {
                        ZStack {
                            RoundedRectangle(cornerRadius: 10, style: .continuous)
                                .fill(LinearGradient(
                                    colors: [AuroraTheme.accentCyan, AuroraTheme.accentIndigo],
                                    startPoint: .topLeading,
                                    endPoint: .bottomTrailing
                                ))
                                .frame(width: 34, height: 34)
                            Text("QQ")
                                .font(.system(size: 13, weight: .black))
                                .foregroundStyle(.white)
                        }
                        VStack(alignment: .leading, spacing: 1) {
                            Text("Antigravity QQ")
                                .font(.system(size: 13.5, weight: .bold))
                                .foregroundStyle(.white)
                            Text("Native macOS · Aurora")
                                .font(.system(size: 10.5))
                                .foregroundStyle(AuroraTheme.textMuted)
                        }
                    }
                    .padding(.horizontal, 8)
                    .padding(.top, 28)
                    .padding(.bottom, 14)

                    Divider().overlay(Color.white.opacity(0.08)).padding(.bottom, 4)

                    ForEach(WorkspaceTab.allCases) { tab in
                        let isActive = client.selectedTab == tab
                        Button {
                            client.selectedTab = tab
                        } label: {
                            HStack(spacing: 10) {
                                Image(systemName: tab.icon)
                                    .font(.system(size: 13.5, weight: isActive ? .semibold : .regular))
                                    .frame(width: 18)
                                Text(tab.title)
                                    .font(.system(size: 13, weight: isActive ? .semibold : .medium))
                                Spacer()
                            }
                            .foregroundStyle(isActive ? AuroraTheme.accentCyan : AuroraTheme.textMuted)
                            .padding(.horizontal, 11)
                            .padding(.vertical, 9)
                            .background(
                                RoundedRectangle(cornerRadius: 10, style: .continuous)
                                    .fill(isActive ? AuroraTheme.accentCyan.opacity(0.14) : Color.clear)
                            )
                            .overlay(
                                RoundedRectangle(cornerRadius: 10, style: .continuous)
                                    .stroke(isActive ? AuroraTheme.accentCyan.opacity(0.32) : Color.clear, lineWidth: 0.9)
                            )
                        }
                        .buttonStyle(.plain)
                    }

                    Spacer()

                    Divider().overlay(Color.white.opacity(0.08)).padding(.bottom, 4)
                    VStack(spacing: 7) {
                        StatusDotPill(
                            color: client.ntqqStatus.state == "online" ? AuroraTheme.accentGreen : AuroraTheme.accentAmber,
                            text: client.ntqqStatus.state == "online" ? "QQ \(client.ntqqStatus.selfUin ?? "")" : "QQ 待扫码登录"
                        )
                        StatusDotPill(
                            color: oneBotOnline ? AuroraTheme.accentGreen : AuroraTheme.accentAmber,
                            text: oneBotOnline ? "反向 WS 已连" : "反向 WS 等待"
                        )
                        StatusDotPill(
                            color: client.gatewayOnline ? AuroraTheme.accentTeal : AuroraTheme.accentRose,
                            text: client.gatewayStatus?.runtime?.model ?? client.chatModel
                        )
                    }
                }
                .padding(.horizontal, 12)
                .padding(.bottom, 14)
                .frame(width: 232)
                .background(Color(red: 0.036, green: 0.052, blue: 0.105).opacity(0.72))
                .overlay(alignment: .trailing) {
                    Rectangle().fill(Color.white.opacity(0.09)).frame(width: 1)
                }

                // Main Content Area
                VStack(spacing: 0) {
                    // Top Glass Bar
                    HStack(spacing: 10) {
                        Text("当前会话")
                            .font(.system(size: 12))
                            .foregroundStyle(AuroraTheme.textMuted)
                        TextField("group:123456789", text: $client.chatKey)
                            .textFieldStyle(.roundedBorder)
                            .frame(width: 195)
                        Button("刷新数据") {
                            Task {
                                await client.refreshAll()
                                await client.loadNtqqStatus()
                            }
                        }
                        .buttonStyle(GlassSecondaryButtonStyle())

                        Button {
                            Task { await client.runSelfCheckNow(autoHeal: true) }
                        } label: {
                            Label(client.isRunningSelfCheck ? "自检中..." : "一键自检", systemImage: "stethoscope")
                        }
                        .buttonStyle(GlassSecondaryButtonStyle())
                        .disabled(client.isRunningSelfCheck)

                        Spacer()

                        Button {
                            client.selectedTab = .qqLogin
                        } label: {
                            Label("扫码登录", systemImage: "qrcode")
                        }
                        .buttonStyle(GlassSecondaryButtonStyle())

                        Button {
                            Task { await client.triggerConsolidate() }
                        } label: {
                            Label("睡眠整理记忆", systemImage: "moon.stars.fill")
                        }
                        .buttonStyle(GlassSecondaryButtonStyle())

                        Button {
                            client.selectedTab = .persona
                        } label: {
                            Label("编辑人格", systemImage: "sparkles")
                        }
                        .buttonStyle(AuroraPrimaryButtonStyle())
                    }
                    .padding(.horizontal, 20)
                    .padding(.vertical, 12)
                    .background(Color(red: 0.042, green: 0.060, blue: 0.118).opacity(0.68))
                    .overlay(alignment: .bottom) {
                        Rectangle().fill(Color.white.opacity(0.08)).frame(height: 1)
                    }

                    // Active Workspace
                    Group {
                        switch client.selectedTab {
                        case .qqLogin: QQLoginView(client: client)
                        case .overview: OverviewWorkspaceView(client: client)
                        case .traces: TracesWorkspaceView(client: client)
                        case .memory: MemoryWorkspaceView(client: client)
                        case .collections: CollectionsWorkspaceView(client: client, store: client.collections)
                        case .persona: PersonaWorkspaceView(client: client)
                        case .settings: SettingsWorkspaceView(client: client)
                        case .simulator: SimulatorWorkspaceView(client: client)
                        }
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            }

            if let toast = client.toastMessage {
                VStack {
                    Spacer()
                    HStack {
                        Spacer()
                        Text(toast)
                            .font(.system(size: 13, weight: .medium))
                            .foregroundStyle(.white)
                            .padding(.horizontal, 16)
                            .padding(.vertical, 10)
                            .background(
                                RoundedRectangle(cornerRadius: 12, style: .continuous)
                                    .fill(Color(red: 0.08, green: 0.13, blue: 0.25).opacity(0.95))
                            )
                            .overlay(
                                RoundedRectangle(cornerRadius: 12, style: .continuous)
                                    .stroke(AuroraTheme.accentCyan.opacity(0.65), lineWidth: 1)
                            )
                            .shadow(color: .black.opacity(0.4), radius: 20, y: 8)
                            .padding(22)
                    }
                }
                .transition(.opacity.combined(with: .move(edge: .bottom)))
            }
        }
        .animation(.easeOut(duration: 0.18), value: client.toastMessage)
    }
}
