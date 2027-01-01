import SwiftUI

struct TaskCenterView: View {
    @ObservedObject var client: BackendClient
    @State private var selection: TaskReview?

    private var status: TaskStatus? { client.gatewayStatus?.runtime?.tasks }
    private var confirmation: Binding<Bool> {
        Binding(get: { selection != nil }, set: { if !$0 { selection = nil } })
    }

    var body: some View {
        GlassCard {
            VStack(alignment: .leading, spacing: 12) {
                HStack {
                    Label("独立任务", systemImage: "rectangle.stack")
                        .font(.system(size: 14, weight: .semibold))
                        .foregroundStyle(AuroraTheme.accentTeal)
                    if let status {
                        TagBadge(text: "近一小时 \(status.budget.used) / \(status.budget.limit)", color: AuroraTheme.accentCyan)
                    }
                    Spacer()
                    Button("刷新请求") { Task { await client.loadTaskReviews() } }
                        .buttonStyle(GlassSecondaryButtonStyle())
                }
                HStack(spacing: 20) {
                    Picker("发起权限", selection: $client.taskAccess) {
                        Text("仅主人").tag("owner")
                        Text("白名单群成员和好友").tag("allowlist")
                        Text("关闭").tag("off")
                    }
                    .pickerStyle(.segmented)
                    Stepper("每小时最多 \(client.taskLimit) 次", value: $client.taskLimit, in: 1...120)
                        .fixedSize()
                }
                Text("普通聊天沿用主模型。检索和分析使用 Neon 或 Carbon 的 Low、Medium，简单统计由本机完成。")
                if client.taskAccess == "allowlist" {
                    Text("白名单群内每位成员都能发起任务。操作应用时需本人 @ 机器人并点名应用。")
                        .foregroundStyle(AuroraTheme.accentAmber)
                }
                if let status {
                    if !status.active.isEmpty {
                        Text("运行中  " + status.active.map(\.label).joined(separator: "，"))
                    } else if let last = status.last {
                        lastTask(last)
                    }
                }
                Divider()
                HStack(spacing: 8) {
                    Text("需主人确认").fontWeight(.semibold)
                    TagBadge(text: "\(client.taskReviews.count)", color: AuroraTheme.accentAmber)
                    Text("10 分钟后过期。只有明确收件人和原文的白名单 QQ 消息支持代发。付款、删改、设置由你接手。")
                        .foregroundStyle(AuroraTheme.textMuted)
                }
                ForEach(client.taskReviews) { item in
                    review(item)
                }
            }
            .font(.system(size: 12))
            .foregroundStyle(AuroraTheme.textPrimary)
            .task { await client.loadTaskReviews() }
            .alert("核对 QQ 代发", isPresented: confirmation, presenting: selection) { item in
                Button("取消", role: .cancel) {}
                Button("确认发送", role: .destructive) {
                    Task { await client.decideTask(item, "send") }
                }
            } message: { item in
                Text("收件人  \(item.draft?.target ?? "")\n\n原文\n\(item.draft?.text ?? "")")
            }
        }
    }

    private func lastTask(_ last: TaskStatus.Last) -> some View {
        let heading = TaskRoute(kind: last.kind).label
        let model = last.requestedModel.isEmpty ? "本机计算" : last.requestedModel
        return HStack {
            Text("上次  \(heading) · \(model)")
            if !last.actualModel.isEmpty {
                Text("实际 \(last.actualModel)")
                    .foregroundStyle(last.actualModel == last.requestedModel ? AuroraTheme.accentTeal : AuroraTheme.accentAmber)
            }
            Spacer()
            Text("\(last.elapsedMs / 1000, specifier: "%.1f") 秒")
            Text(last.state).foregroundStyle(AuroraTheme.textMuted)
            Text(last.delivered ? "已送达" : "送达未确认")
        }
    }

    private func review(_ item: TaskReview) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text("来源  \(item.chatKey)    发起人  \(item.userId)")
                Spacer()
                Text(Date(timeIntervalSince1970: item.expiresAtMs / 1000), style: .time)
                Text("截止")
            }
            .foregroundStyle(AuroraTheme.textMuted)
            Text(verbatim: item.request)
                .fixedSize(horizontal: false, vertical: true)
                .textSelection(.enabled)
            if let draft = item.draft {
                Text("收件人  \(draft.target)").fontWeight(.semibold).foregroundStyle(AuroraTheme.accentCyan)
                Text(verbatim: draft.text)
                    .fixedSize(horizontal: false, vertical: true)
                    .textSelection(.enabled)
            }
            HStack {
                if item.draft != nil {
                    Button("核对并发送") { selection = item }
                        .buttonStyle(AuroraPrimaryButtonStyle())
                }
                Button("我来接手") { Task { await client.decideTask(item, "takeover") } }
                    .buttonStyle(GlassSecondaryButtonStyle())
                Button("拒绝") { Task { await client.decideTask(item, "deny") } }
                    .buttonStyle(GlassSecondaryButtonStyle())
            }
            .disabled(client.taskReviewBusy)
        }
        .padding(12)
        .background(RoundedRectangle(cornerRadius: 10).fill(AuroraTheme.innerFill))
    }
}
