import AppKit
import SwiftUI

struct QQLoginView: View {
    @ObservedObject var client: BackendClient
    @State private var showLogs = true

    private var statusBadge: (String, Color) {
        switch client.ntqqStatus.state ?? "" {
        case "online": return ("已在线", AuroraTheme.accentGreen)
        case "qr_ready": return ("等待扫码", AuroraTheme.accentAmber)
        case "qr_scanned": return ("已扫码待确认", AuroraTheme.accentCyan)
        case "logging_in", "session_init": return ("登录中", AuroraTheme.accentCyan)
        case "qr_expired": return ("二维码过期", AuroraTheme.accentRose)
        case "reconnecting": return ("断线重连中", AuroraTheme.accentAmber)
        case "kicked": return ("登录已失效", AuroraTheme.accentRose)
        case "error", "unavailable": return ("异常", AuroraTheme.accentRose)
        default: return ("待启动", AuroraTheme.textMuted)
        }
    }

    private func decodeDataUrlImage(_ dataUrl: String?) -> NSImage? {
        guard let dataUrl, !dataUrl.isEmpty else { return nil }
        let b64: String
        if let idx = dataUrl.firstIndex(of: ",") {
            b64 = String(dataUrl[dataUrl.index(after: idx)...])
        } else {
            b64 = dataUrl
        }
        guard let data = Data(base64Encoded: b64, options: .ignoreUnknownCharacters) else { return nil }
        return NSImage(data: data)
    }

    var body: some View {
        ScrollView {
            HStack(alignment: .top, spacing: 18) {
                // LEFT: LuckyBot-style Frosted Glass QR Hero Card
                GlassCard(padding: 24, cornerRadius: 20) {
                    VStack(spacing: 16) {
                        HStack {
                            VStack(alignment: .leading, spacing: 3) {
                                Text("原生无头 QQ 登录")
                                    .font(.system(size: 16, weight: .bold))
                                    .foregroundStyle(AuroraTheme.textPrimary)
                                Text("直连 QQ.app wrapper.node · 零 Docker · 免云端签名服")
                                    .font(.system(size: 11.5))
                                    .foregroundStyle(AuroraTheme.textMuted)
                            }
                            Spacer()
                            TagBadge(text: statusBadge.0, color: statusBadge.1)
                        }

                        if client.ntqqStatus.state == "online", let uin = client.ntqqStatus.selfUin, !uin.isEmpty {
                            VStack(spacing: 12) {
                                AsyncImage(url: URL(string: client.ntqqStatus.avatarUrl ?? "")) { phase in
                                    if let img = phase.image {
                                        img.resizable().scaledToFill()
                                    } else {
                                        Image(systemName: "person.crop.circle.fill")
                                            .resizable().foregroundStyle(AuroraTheme.accentCyan)
                                    }
                                }
                                .frame(width: 108, height: 108)
                                .clipShape(Circle())
                                .overlay(Circle().stroke(AuroraTheme.accentGreen, lineWidth: 2.5))
                                .shadow(color: AuroraTheme.accentGreen.opacity(0.35), radius: 14)

                                Text(client.ntqqStatus.selfNick ?? uin)
                                    .font(.system(size: 19, weight: .bold))
                                    .foregroundStyle(.white)
                                Text("QQ \(uin)")
                                    .font(.system(size: 13, design: .monospaced))
                                    .foregroundStyle(AuroraTheme.textMuted)

                                HStack(spacing: 8) {
                                    TagBadge(
                                        text: client.ntqqStatus.reverseWsConnected == true ? "反向 WS 已连" : "反向 WS 连接中",
                                        color: client.ntqqStatus.reverseWsConnected == true ? AuroraTheme.accentGreen : AuroraTheme.accentAmber
                                    )
                                    TagBadge(text: "QQ \(client.ntqqStatus.qqVersion ?? "6.9.71")", color: AuroraTheme.accentIndigo)
                                }
                            }
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 26)
                            .background(
                                RoundedRectangle(cornerRadius: 16, style: .continuous)
                                    .fill(Color.white.opacity(0.04))
                            )
                        } else {
                            ZStack {
                                RoundedRectangle(cornerRadius: 18, style: .continuous)
                                    .fill(Color.white.opacity(0.96))
                                    .frame(width: 248, height: 248)
                                    .shadow(color: AuroraTheme.accentCyan.opacity(0.22), radius: 22, y: 6)

                                if let qrImage = decodeDataUrlImage(client.ntqqStatus.qr?.pngDataUrl) {
                                    Image(nsImage: qrImage)
                                        .interpolation(.none)
                                        .resizable()
                                        .scaledToFit()
                                        .frame(width: 218, height: 218)
                                } else if client.isRequestingQr {
                                    VStack(spacing: 10) {
                                        ProgressView()
                                            .tint(.blue)
                                        Text("正在获取腾讯登录码...")
                                            .font(.system(size: 12.5, weight: .medium))
                                            .foregroundStyle(Color(white: 0.25))
                                    }
                                } else {
                                    VStack(spacing: 10) {
                                        Image(systemName: "qrcode")
                                            .font(.system(size: 46))
                                            .foregroundStyle(Color(white: 0.35))
                                        Text("点击下方按钮生成二维码")
                                            .font(.system(size: 12.5))
                                            .foregroundStyle(Color(white: 0.32))
                                    }
                                }
                            }

                            if let expireMs = client.ntqqStatus.qr?.expireAtMs, expireMs > 0 {
                                TimelineView(.periodic(from: .now, by: 1.0)) { _ in
                                    let remain = max(0, Int((expireMs - Date().timeIntervalSince1970 * 1000) / 1000))
                                    Text(remain > 0 ? "二维码剩余有效时间 \(remain) 秒 · 手机 QQ 扫码即可直连" : "二维码已过期，请点击刷新")
                                        .font(.system(size: 12))
                                        .foregroundStyle(remain > 15 ? AuroraTheme.textMuted : AuroraTheme.accentAmber)
                                }
                            } else {
                                Text(client.ntqqStatus.stateText ?? "等待启动内核")
                                    .font(.system(size: 12))
                                    .foregroundStyle(AuroraTheme.textMuted)
                                    .multilineTextAlignment(.center)
                            }
                        }

                        if let err = client.ntqqStatus.lastError, !err.isEmpty {
                            Text(err)
                                .font(.system(size: 11.5))
                                .foregroundStyle(AuroraTheme.accentRose)
                                .padding(10)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .background(RoundedRectangle(cornerRadius: 10).fill(AuroraTheme.accentRose.opacity(0.10)))
                        }

                        HStack(spacing: 10) {
                            Button {
                                Task { await client.requestQrCode() }
                            } label: {
                                Label(client.isRequestingQr ? "获取中..." : "获取 / 刷新二维码", systemImage: "arrow.clockwise")
                            }
                            .buttonStyle(AuroraPrimaryButtonStyle())
                            .disabled(client.isRequestingQr)

                            Button {
                                Task { await client.restartNtqq() }
                            } label: {
                                Label("重启内核", systemImage: "arrow.triangle.2.circlepath")
                            }
                            .buttonStyle(GlassSecondaryButtonStyle())

                            Button {
                                Task { await client.stopNtqq() }
                            } label: {
                                Label("停止", systemImage: "stop.fill")
                            }
                            .buttonStyle(DangerButtonStyle())
                        }

                        if let accounts = client.ntqqStatus.quickLoginAccounts, !accounts.isEmpty {
                            Divider().overlay(Color.white.opacity(0.10))
                            VStack(alignment: .leading, spacing: 8) {
                                Text("快速登录（已缓存凭据）")
                                    .font(.system(size: 11.5, weight: .semibold))
                                    .foregroundStyle(AuroraTheme.textMuted)
                                ScrollView(.horizontal, showsIndicators: false) {
                                    HStack(spacing: 10) {
                                        ForEach(accounts) { acct in
                                            Button {
                                                Task { await client.quickLogin(uin: acct.uin) }
                                            } label: {
                                                HStack(spacing: 8) {
                                                    AsyncImage(url: URL(string: acct.faceUrl ?? "")) { phase in
                                                        if let img = phase.image {
                                                            img.resizable().scaledToFill()
                                                        } else {
                                                            Image(systemName: "person.fill").foregroundStyle(AuroraTheme.accentCyan)
                                                        }
                                                    }
                                                    .frame(width: 26, height: 26)
                                                    .clipShape(Circle())
                                                    VStack(alignment: .leading, spacing: 1) {
                                                        Text(acct.nickName ?? acct.uin)
                                                            .font(.system(size: 12, weight: .semibold))
                                                            .foregroundStyle(AuroraTheme.textPrimary)
                                                        Text(acct.uin)
                                                            .font(.system(size: 10.5, design: .monospaced))
                                                            .foregroundStyle(AuroraTheme.textMuted)
                                                    }
                                                }
                                                .padding(.horizontal, 10)
                                                .padding(.vertical, 6)
                                                .background(RoundedRectangle(cornerRadius: 10).fill(Color.white.opacity(0.06)))
                                                .overlay(RoundedRectangle(cornerRadius: 10).stroke(Color.white.opacity(0.12), lineWidth: 0.8))
                                            }
                                            .buttonStyle(.plain)
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
                .frame(minWidth: 380, maxWidth: 460)

                // RIGHT: Engine Status + Joined Group Whitelist + Kernel Logs
                VStack(spacing: 16) {
                    GlassCard {
                        VStack(alignment: .leading, spacing: 12) {
                            HStack {
                                Label("协议引擎运行态", systemImage: "cpu")
                                    .font(.system(size: 13.5, weight: .semibold))
                                    .foregroundStyle(AuroraTheme.accentTeal)
                                Spacer()
                                Button("刷新") { Task { await client.loadNtqqStatus() } }
                                    .buttonStyle(GlassSecondaryButtonStyle())
                            }

                            HStack(spacing: 12) {
                                MiniMetric(label: "宿主 QQ.app", value: client.ntqqStatus.qqVersion?.isEmpty == false ? client.ntqqStatus.qqVersion! : "未检测")
                                MiniMetric(label: "Worker PID", value: client.ntqqStatus.pid.map(String.init) ?? "-")
                                MiniMetric(label: "内存占用", value: String(format: "%.1f MB", client.ntqqStatus.rssMb ?? 0))
                            }

                            HStack(spacing: 8) {
                                Image(systemName: client.ntqqStatus.reverseWsConnected == true ? "checkmark.circle.fill" : "clock.fill")
                                    .foregroundStyle(client.ntqqStatus.reverseWsConnected == true ? AuroraTheme.accentGreen : AuroraTheme.accentAmber)
                                Text("OneBot 反向 WS: \(client.ntqqStatus.reverseWsUrl ?? "ws://127.0.0.1:3021/onebot/v11/ws")")
                                    .font(.system(size: 12, design: .monospaced))
                                    .foregroundStyle(AuroraTheme.textPrimary)
                                Spacer()
                                TagBadge(
                                    text: client.ntqqStatus.reverseWsConnected == true ? "已连接" : "等待上线",
                                    color: client.ntqqStatus.reverseWsConnected == true ? AuroraTheme.accentGreen : AuroraTheme.accentAmber
                                )
                            }
                            .padding(10)
                            .background(RoundedRectangle(cornerRadius: 10).fill(AuroraTheme.innerFill))
                        }
                    }

                    GlassCard {
                        VStack(alignment: .leading, spacing: 10) {
                            HStack {
                                Label("已加入 QQ 群（一键白名单）", systemImage: "person.3.fill")
                                    .font(.system(size: 13.5, weight: .semibold))
                                    .foregroundStyle(AuroraTheme.accentTeal)
                                Spacer()
                                Button("拉取群列表") { Task { await client.refreshGroups() } }
                                    .buttonStyle(GlassSecondaryButtonStyle())
                            }

                            let groups = client.ntqqStatus.groups ?? []
                            if groups.isEmpty {
                                Text("扫码登录后将自动拉取机器人已加入的群聊，可直接点击开关加入 allow.groups 白名单。")
                                    .font(.system(size: 12))
                                    .foregroundStyle(AuroraTheme.textMuted)
                                    .padding(.vertical, 10)
                            } else {
                                VStack(spacing: 8) {
                                    ForEach(groups) { g in
                                        let enabled = client.allowGroups.contains(g.groupId)
                                        HStack {
                                            VStack(alignment: .leading, spacing: 2) {
                                                Text(g.groupName?.isEmpty == false ? g.groupName! : g.groupId)
                                                    .font(.system(size: 13, weight: .semibold))
                                                    .foregroundStyle(AuroraTheme.textPrimary)
                                                Text("群号 \(g.groupId) · \(g.memberCount ?? 0) 人")
                                                    .font(.system(size: 11, design: .monospaced))
                                                    .foregroundStyle(AuroraTheme.textMuted)
                                            }
                                            Spacer()
                                            if enabled {
                                                Button("✓ 已在白名单") {
                                                    Task { await client.toggleGroupWhitelist(g.groupId) }
                                                }
                                                .buttonStyle(GlassSecondaryButtonStyle())
                                            } else {
                                                Button("+ 加入白名单") {
                                                    Task { await client.toggleGroupWhitelist(g.groupId) }
                                                }
                                                .buttonStyle(AuroraPrimaryButtonStyle())
                                            }
                                        }
                                        .padding(10)
                                        .background(RoundedRectangle(cornerRadius: 10).fill(AuroraTheme.innerFill))
                                        .overlay(RoundedRectangle(cornerRadius: 10).stroke(enabled ? AuroraTheme.accentTeal.opacity(0.45) : Color.white.opacity(0.08), lineWidth: 0.9))
                                    }
                                }
                            }
                        }
                    }

                    GlassCard {
                        DisclosureGroup(isExpanded: $showLogs) {
                            let logLines = (client.ntqqStatus.logs ?? []).suffix(45)
                            ScrollView {
                                VStack(alignment: .leading, spacing: 4) {
                                    if logLines.isEmpty {
                                        Text("等待内核日志输出...")
                                            .font(.system(size: 11.5, design: .monospaced))
                                            .foregroundStyle(AuroraTheme.textMuted)
                                    } else {
                                        ForEach(Array(logLines)) { entry in
                                            HStack(alignment: .top, spacing: 8) {
                                                Text((entry.level ?? "info").uppercased())
                                                    .font(.system(size: 10, weight: .bold, design: .monospaced))
                                                    .foregroundStyle(entry.level == "error" ? AuroraTheme.accentRose : (entry.level == "warn" ? AuroraTheme.accentAmber : AuroraTheme.accentCyan))
                                                    .frame(width: 42, alignment: .leading)
                                                Text(entry.message)
                                                    .font(.system(size: 11.5, design: .monospaced))
                                                    .foregroundStyle(AuroraTheme.textPrimary.opacity(0.9))
                                                    .textSelection(.enabled)
                                            }
                                        }
                                    }
                                }
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .padding(10)
                            }
                            .frame(height: 170)
                            .background(RoundedRectangle(cornerRadius: 10).fill(AuroraTheme.innerFill))
                            .padding(.top, 8)
                        } label: {
                            Label("NTQQ 内核实时日志", systemImage: "terminal")
                                .font(.system(size: 13.5, weight: .semibold))
                                .foregroundStyle(AuroraTheme.accentTeal)
                        }
                    }
                }
                .frame(maxWidth: .infinity)
            }
            .padding(20)
        }
    }
}

private struct MiniMetric: View {
    let label: String
    let value: String

    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            Text(value)
                .font(.system(size: 14, weight: .bold, design: .monospaced))
                .foregroundStyle(.white)
            Text(label)
                .font(.system(size: 11))
                .foregroundStyle(AuroraTheme.textMuted)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(10)
        .background(RoundedRectangle(cornerRadius: 10).fill(AuroraTheme.innerFill))
    }
}
