import SwiftUI

// MARK: - Overview
struct OverviewWorkspaceView: View {
    @ObservedObject var client: BackendClient

    private var kpiItems: [(String, String)] {
        let mem = client.gatewayStatus?.memory
        let t = mem?.telemetry
        let turns = t?.turns ?? 0
        let avgTok = Int(t?.avgPromptTokensEst ?? 0)
        let totalP = t?.totalPromptTokensEst ?? 0
        let totalC = t?.totalCachedTokensEst ?? 0
        let denom = totalP + totalC
        let rawPct = t?.cacheHitRatePct ?? (denom > 0 ? (totalC / denom) * 100.0 : 0.0)
        let clampedPct = Int(min(100.0, max(0.0, rawPct)).rounded())
        let cachePct = "\(clampedPct)%"
        return [
            ("累计模型回合", "\(turns)"),
            ("平均新增输入 Token", "\(avgTok)"),
            ("前缀缓存命中率", cachePct),
            ("归档消息 / 待整理", "\(mem?.messages?.total ?? 0) / \(mem?.messages?.unconsolidated ?? 0)"),
            ("有效事实 / 历史替代", "\(mem?.memories?.valid ?? 0) / \(mem?.memories?.historical ?? 0)"),
            ("群友画像 / 已见成员", "\(mem?.members?.profiled ?? 0) / \(mem?.members?.seen ?? 0)"),
        ]
    }

    var body: some View {
        ScrollView {
            VStack(spacing: 16) {
                if let count = client.gatewayStatus?.runtime?.tasks?.pending, count > 0 {
                    Button("有 \(count) 个独立任务需主人确认，前往查看") { client.selectedTab = .settings }
                        .buttonStyle(GlassSecondaryButtonStyle())
                }
                if !client.gatewayOnline {
                    GlassCard {
                        HStack {
                            Image(systemName: "exclamationmark.triangle.fill")
                                .foregroundStyle(AuroraTheme.accentAmber)
                            Text("未检测到 Gateway (127.0.0.1:3190)，请在 Antigravity App 启用 QQ Agent 插件或点击手动启动。")
                                .font(.system(size: 13))
                                .foregroundStyle(AuroraTheme.textPrimary)
                            Spacer()
                            Button("手动启动 Gateway") {
                                Task { await client.startGatewayManually() }
                            }
                            .buttonStyle(AuroraPrimaryButtonStyle())
                        }
                    }
                }

                LazyVGrid(columns: [GridItem(.adaptive(minimum: 170), spacing: 12)], spacing: 12) {
                    ForEach(kpiItems, id: \.0) { label, value in
                        GlassCard(padding: 14, cornerRadius: 14) {
                            VStack(alignment: .leading, spacing: 4) {
                                Text(value)
                                    .font(.system(size: 22, weight: .bold, design: .rounded))
                                    .foregroundStyle(.white)
                                Text(label)
                                    .font(.system(size: 11.5))
                                    .foregroundStyle(AuroraTheme.textMuted)
                            }
                            .frame(maxWidth: .infinity, alignment: .leading)
                        }
                    }
                }

                GlassCard {
                    VStack(alignment: .leading, spacing: 10) {
                        HStack {
                            Label("全链路主动自检与自动自愈 (每 60 秒自动巡检 · 0 Token)", systemImage: "stethoscope")
                                .font(.system(size: 13.5, weight: .semibold))
                                .foregroundStyle(AuroraTheme.accentTeal)
                            if let overall = client.selfCheckReport?.overall {
                                let badgeColor: Color = overall == "healthy"
                                    ? AuroraTheme.accentGreen
                                    : (overall == "error" ? AuroraTheme.accentRose : AuroraTheme.accentAmber)
                                TagBadge(text: overall.uppercased(), color: badgeColor)
                            }
                            Spacer()
                            Button(client.isRunningSelfCheck ? "自检中..." : "立即自检并自动修复") {
                                Task { await client.runSelfCheckNow(autoHeal: true) }
                            }
                            .buttonStyle(GlassSecondaryButtonStyle())
                            .disabled(client.isRunningSelfCheck)
                        }
                        if let sc = client.selfCheckReport, let checks = sc.checks, !checks.isEmpty {
                            if let healed = sc.healedActions, !healed.isEmpty {
                                Text("自动修复: \(healed.joined(separator: "；"))")
                                    .font(.system(size: 12))
                                    .foregroundStyle(AuroraTheme.accentCyan)
                            }
                            VStack(alignment: .leading, spacing: 6) {
                                ForEach(checks) { item in
                                    let icon = item.status == "ok" ? "checkmark.circle.fill"
                                        : (item.status == "action_required" ? "key.fill"
                                        : (item.status == "warn" ? "exclamationmark.triangle.fill" : "xmark.octagon.fill"))
                                    let iconColor: Color = item.status == "ok" ? AuroraTheme.accentGreen
                                        : (item.status == "error" ? AuroraTheme.accentRose : AuroraTheme.accentAmber)
                                    HStack(alignment: .top, spacing: 8) {
                                        Image(systemName: icon)
                                            .foregroundStyle(iconColor)
                                            .frame(width: 16)
                                        Text("[\(item.title)]")
                                            .font(.system(size: 12, weight: .semibold))
                                            .foregroundStyle(AuroraTheme.textPrimary)
                                        Text(item.detail)
                                            .font(.system(size: 12, design: .monospaced))
                                            .foregroundStyle(AuroraTheme.textMuted)
                                            .textSelection(.enabled)
                                    }
                                }
                            }
                            .padding(10)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(RoundedRectangle(cornerRadius: 10).fill(AuroraTheme.innerFill))
                        } else {
                            Text("等待 60 秒自动巡检或点击「立即自检并自动修复」...")
                                .font(.system(size: 12))
                                .foregroundStyle(AuroraTheme.textMuted)
                        }
                    }
                }

                HStack(alignment: .top, spacing: 16) {
                    GlassCard {
                        VStack(alignment: .leading, spacing: 10) {
                            HStack {
                                Label("实时事件流 (SSE)", systemImage: "bolt.horizontal.circle")
                                    .font(.system(size: 13.5, weight: .semibold))
                                    .foregroundStyle(AuroraTheme.accentTeal)
                                Spacer()
                                Button("清空") { client.liveEvents.removeAll() }
                                    .buttonStyle(GlassSecondaryButtonStyle())
                            }
                            ScrollView {
                                LazyVStack(alignment: .leading, spacing: 6) {
                                    if client.liveEvents.isEmpty {
                                        Text("等待实时事件...")
                                            .font(.system(size: 12, design: .monospaced))
                                            .foregroundStyle(AuroraTheme.textMuted)
                                            .padding(8)
                                    } else {
                                        ForEach(client.liveEvents) { evt in
                                            HStack(alignment: .top, spacing: 8) {
                                                TagBadge(text: evt.type, color: AuroraTheme.accentCyan)
                                                Text(evt.summary)
                                                    .font(.system(size: 12, design: .monospaced))
                                                    .foregroundStyle(AuroraTheme.textPrimary)
                                                    .textSelection(.enabled)
                                            }
                                            .padding(.vertical, 3)
                                        }
                                    }
                                }
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .padding(8)
                            }
                            .frame(height: 310)
                            .background(RoundedRectangle(cornerRadius: 10).fill(AuroraTheme.innerFill))
                        }
                    }

                    GlassCard {
                        VStack(alignment: .leading, spacing: 10) {
                            Label("连接与运行态诊断", systemImage: "stethoscope")
                                .font(.system(size: 13.5, weight: .semibold))
                                .foregroundStyle(AuroraTheme.accentTeal)
                            ScrollView {
                                Text(client.diagnosticsJson)
                                    .font(.system(size: 11.5, design: .monospaced))
                                    .foregroundStyle(AuroraTheme.textPrimary.opacity(0.9))
                                    .textSelection(.enabled)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                    .padding(10)
                            }
                            .frame(height: 310)
                            .background(RoundedRectangle(cornerRadius: 10).fill(AuroraTheme.innerFill))
                        }
                    }
                }
            }
            .padding(20)
        }
    }
}

// MARK: - Traces Inspector
struct TracesWorkspaceView: View {
    @ObservedObject var client: BackendClient
    @State private var detailPane = 0

    private let sectionColors: [Color] = [
        AuroraTheme.accentCyan, AuroraTheme.accentIndigo, AuroraTheme.accentTeal,
        AuroraTheme.accentAmber, AuroraTheme.accentGreen, AuroraTheme.accentRose
    ]

    private func cacheHitPct(input: Int, cached: Int) -> Int {
        let denom = input + cached
        guard denom > 0 else { return 0 }
        return min(100, max(0, Int((Double(cached) / Double(denom) * 100.0).rounded())))
    }

    private func traceRow(_ tr: TurnTraceSummary) -> some View {
        let isSelected = client.activeTrace?.id == tr.id
        let tok = tr.actualInputTokens ?? tr.estPromptTokens ?? 0
        let cache = tr.actualCacheReadTokens ?? tr.estCachedTokens ?? 0
        let cPct = cacheHitPct(input: tok, cached: cache)
        return Button {
            Task { await client.selectTrace(tr.id) }
        } label: {
            VStack(alignment: .leading, spacing: 4) {
                HStack {
                    TagBadge(text: tr.kind ?? "reply", color: tr.kind == "consolidate" ? AuroraTheme.accentAmber : AuroraTheme.accentTeal)
                    Text("#\(tr.turnIndex ?? 1)\(tr.reusedEpisode == true ? " · DELTA" : " · NEW")")
                        .font(.system(size: 11, design: .monospaced))
                        .foregroundStyle(AuroraTheme.textMuted)
                    Spacer()
                }
                Text(tr.triggerSummary ?? tr.chatKey ?? "")
                    .font(.system(size: 12.5, weight: .semibold))
                    .foregroundStyle(.white)
                    .lineLimit(1)
                Text("\(tr.model ?? "") · in:\(tok) + cache:\(cache) (\(cPct)%) · \(tr.thinkingCount ?? 0) 思考")
                    .font(.system(size: 11))
                    .foregroundStyle(AuroraTheme.textMuted)
            }
            .padding(10)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(RoundedRectangle(cornerRadius: 10).fill(isSelected ? AuroraTheme.accentCyan.opacity(0.16) : Color.white.opacity(0.03)))
            .overlay(RoundedRectangle(cornerRadius: 10).stroke(isSelected ? AuroraTheme.accentCyan.opacity(0.48) : Color.clear, lineWidth: 1))
        }
        .buttonStyle(.plain)
    }

    private func traceStatsBar(_ tr: TurnTraceDetail) -> some View {
        let tokIn = tr.actualInputTokens ?? tr.estPromptTokens ?? 0
        let tokCache = tr.actualCacheReadTokens ?? tr.estCachedTokens ?? 0
        let detailPct = cacheHitPct(input: tokIn, cached: tokCache)
        let tokOut = tr.actualOutputTokens.map(String.init) ?? "-"
        let isReal = tr.actualInputTokens != nil
        return HStack(spacing: 10) {
            SmallStat(title: isReal ? "新增输入 Token (未缓存)" : "估算新增输入 Token", value: "\(tokIn)")
            SmallStat(title: isReal ? "前缀缓存命中" : "估算缓存前缀", value: "\(tokCache) (\(detailPct)%)")
            SmallStat(title: "输出 Token", value: tokOut)
            SmallStat(title: "会话 ID", value: String((tr.conversationId ?? "-").prefix(8)))
        }
    }

    var body: some View {
        VStack(spacing: 12) {
            HStack {
                Picker("筛选", selection: $client.traceKindFilter) {
                    Text("全部回合").tag("")
                    Text("仅群聊回复").tag("reply")
                    Text("仅睡眠整理").tag("consolidate")
                }
                .pickerStyle(.segmented)
                .frame(width: 280)
                .onChange(of: client.traceKindFilter) { _, _ in
                    Task { await client.loadTraces() }
                }
                Button("刷新轨迹") { Task { await client.loadTraces() } }
                    .buttonStyle(GlassSecondaryButtonStyle())
                Spacer()
                Text("展示真实发送上下文分区、Gemini Helium 思考过程 (CoT) 与工具调用")
                    .font(.system(size: 11.5))
                    .foregroundStyle(AuroraTheme.textMuted)
            }
            .padding(.horizontal, 20)
            .padding(.top, 14)

            HStack(alignment: .top, spacing: 14) {
                GlassCard(padding: 8, cornerRadius: 14) {
                    ScrollView {
                        LazyVStack(spacing: 6) {
                            if client.traces.isEmpty {
                                Text("暂无回合记录。群聊触发回复或执行睡眠整理后会出现。")
                                    .font(.system(size: 12))
                                    .foregroundStyle(AuroraTheme.textMuted)
                                    .padding(14)
                            } else {
                                ForEach(client.traces) { tr in
                                    traceRow(tr)
                                }
                            }
                        }
                    }
                }
                .frame(width: 295)

                GlassCard {
                    if let tr = client.activeTrace {
                        ScrollView {
                            VStack(alignment: .leading, spacing: 12) {
                                HStack {
                                    Text(tr.chatKey ?? "").font(.system(size: 15, weight: .bold))
                                    TagBadge(text: tr.model ?? "", color: AuroraTheme.accentIndigo)
                                    Spacer()
                                    Text("耗时 \(tr.latencyMs ?? 0) ms").font(.system(size: 11.5)).foregroundStyle(AuroraTheme.textMuted)
                                }

                                traceStatsBar(tr)

                                Picker("", selection: $detailPane) {
                                    Text("思考过程 (\(tr.thinking?.count ?? 0))").tag(0)
                                    Text("发送上下文 (\(tr.promptSections?.count ?? 0))").tag(1)
                                    Text("工具调用 (\(tr.toolCalls?.count ?? 0))").tag(2)
                                    Text("原始 Prompt").tag(3)
                                }
                                .pickerStyle(.segmented)

                                if detailPane == 0 {
                                    let steps = tr.thinking ?? []
                                    if steps.isEmpty {
                                        Text("本轮未从 Antigravity transcript 捕获到思考块。")
                                            .font(.system(size: 12)).foregroundStyle(AuroraTheme.textMuted)
                                    } else {
                                        ForEach(Array(steps.enumerated()), id: \.offset) { idx, th in
                                            VStack(alignment: .leading, spacing: 6) {
                                                Text("思考步骤 #\(idx + 1) · in:\(th.inputTokens ?? 0) cache:\(th.cacheReadTokens ?? 0) out:\(th.outputTokens ?? 0)")
                                                    .font(.system(size: 11, design: .monospaced))
                                                    .foregroundStyle(AuroraTheme.accentIndigo)
                                                Text(th.thinking ?? "")
                                                    .font(.system(size: 12.5, design: .monospaced))
                                                    .foregroundStyle(AuroraTheme.textPrimary)
                                                    .textSelection(.enabled)
                                            }
                                            .padding(12)
                                            .frame(maxWidth: .infinity, alignment: .leading)
                                            .background(RoundedRectangle(cornerRadius: 10).fill(AuroraTheme.innerFill))
                                            .overlay(RoundedRectangle(cornerRadius: 10).stroke(AuroraTheme.accentIndigo.opacity(0.35), lineWidth: 1))
                                        }
                                    }
                                } else if detailPane == 1 {
                                    ForEach(Array((tr.promptSections ?? []).enumerated()), id: \.offset) { idx, sec in
                                        DisclosureGroup {
                                            Text(sec.content ?? "")
                                                .font(.system(size: 12, design: .monospaced))
                                                .foregroundStyle(AuroraTheme.textPrimary)
                                                .textSelection(.enabled)
                                                .frame(maxWidth: .infinity, alignment: .leading)
                                                .padding(10)
                                        } label: {
                                            HStack {
                                                Circle().fill(sectionColors[idx % sectionColors.count]).frame(width: 7, height: 7)
                                                Text("[\(sec.name)]").font(.system(size: 12.5, weight: .semibold, design: .monospaced))
                                                Spacer()
                                                Text("\(sec.chars ?? 0) 字符 · ~\(sec.tokensEst ?? 0) tok").font(.system(size: 11)).foregroundStyle(AuroraTheme.textMuted)
                                            }
                                        }
                                        .padding(10)
                                        .background(RoundedRectangle(cornerRadius: 10).fill(AuroraTheme.innerFill))
                                    }
                                } else if detailPane == 2 {
                                    ForEach(tr.toolCalls ?? []) { tc in
                                        VStack(alignment: .leading, spacing: 6) {
                                            TagBadge(text: tc.name ?? "tool", color: AuroraTheme.accentCyan)
                                            Text(tc.args?.prettyString ?? "{}")
                                                .font(.system(size: 12, design: .monospaced))
                                                .textSelection(.enabled)
                                        }
                                        .padding(10)
                                        .frame(maxWidth: .infinity, alignment: .leading)
                                        .background(RoundedRectangle(cornerRadius: 10).fill(AuroraTheme.innerFill))
                                    }
                                } else {
                                    Text(tr.promptSent ?? "")
                                        .font(.system(size: 12, design: .monospaced))
                                        .textSelection(.enabled)
                                        .frame(maxWidth: .infinity, alignment: .leading)
                                        .padding(12)
                                        .background(RoundedRectangle(cornerRadius: 10).fill(AuroraTheme.innerFill))
                                }
                            }
                        }
                    } else {
                        Text("在左侧点击任意一次回合查看思考过程与上下文。")
                            .font(.system(size: 13))
                            .foregroundStyle(AuroraTheme.textMuted)
                            .frame(maxWidth: .infinity, maxHeight: .infinity)
                    }
                }
            }
            .padding(.horizontal, 20)
            .padding(.bottom, 18)
        }
    }
}

private struct SmallStat: View {
    let title: String
    let value: String
    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(value).font(.system(size: 16, weight: .bold, design: .rounded)).foregroundStyle(.white)
            Text(title).font(.system(size: 10.5)).foregroundStyle(AuroraTheme.textMuted)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(10)
        .background(RoundedRectangle(cornerRadius: 10).fill(AuroraTheme.innerFill))
    }
}

// MARK: - 4-Tier Memory
struct MemoryWorkspaceView: View {
    @ObservedObject var client: BackendClient
    @State private var groupCoreText = ""
    @State private var workingNotesText = ""
    @State private var recallQuery = ""
    @State private var recallRaw = true
    @State private var recallHist = false
    @State private var newFactEntity = ""
    @State private var newFactKind = "fact"
    @State private var newFactContent = ""
    @State private var newFactSupersede = ""
    @State private var affUserId = ""
    @State private var affDisplayName = ""
    @State private var affRelation = ""
    @State private var affMood = ""
    @State private var affScoreText = ""
    @State private var slangTerm = ""
    @State private var slangMeaning = ""

    private var slangCard: some View {
        let entries = client.memoryOverview?.slang ?? []
        return GlassCard {
            VStack(alignment: .leading, spacing: 10) {
                HStack {
                    Text("群黑话与圈内梗词典（Group Slang）")
                        .font(.system(size: 13.5, weight: .semibold)).foregroundStyle(AuroraTheme.accentCyan)
                    Spacer()
                    Text("仅在消息文本命中时按需注入，0 常驻开销")
                        .font(.system(size: 11)).foregroundStyle(AuroraTheme.textMuted)
                }
                HStack(spacing: 8) {
                    TextField("黑话 / 简称...", text: $slangTerm).textFieldStyle(.roundedBorder).frame(width: 170)
                    TextField("释义与用法说明...", text: $slangMeaning).textFieldStyle(.roundedBorder)
                    Button("新增黑话") {
                        let t = slangTerm
                        let m = slangMeaning
                        guard !t.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                              !m.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
                        slangTerm = ""
                        slangMeaning = ""
                        Task { await client.upsertSlang(term: t, meaning: m) }
                    }
                    .buttonStyle(AuroraPrimaryButtonStyle())
                }
                if entries.isEmpty {
                    Text("暂无群黑话词条。")
                        .font(.system(size: 12)).foregroundStyle(AuroraTheme.textMuted)
                } else {
                    ForEach(entries, id: \.stableId) { item in
                        HStack(alignment: .top, spacing: 10) {
                            VStack(alignment: .leading, spacing: 3) {
                                Text(item.term)
                                    .font(.system(size: 13, weight: .semibold)).foregroundStyle(.white)
                                Text(item.meaning ?? "")
                                    .font(.system(size: 12)).foregroundStyle(AuroraTheme.textMuted)
                            }
                            Spacer()
                            Button("删除") {
                                Task { await client.deleteSlang(term: item.term) }
                            }
                            .buttonStyle(DangerButtonStyle())
                        }
                        .padding(10)
                        .background(RoundedRectangle(cornerRadius: 10).fill(AuroraTheme.innerFill))
                    }
                }
            }
        }
    }

    private func affinityStageColor(_ score: Double) -> Color {
        if score >= 85 { return AuroraTheme.accentRose }
        if score >= 68 { return AuroraTheme.accentTeal }
        if score >= 45 { return AuroraTheme.accentCyan }
        if score >= 25 { return AuroraTheme.accentAmber }
        return AuroraTheme.textMuted
    }

    var body: some View {
        ScrollView {
            VStack(spacing: 16) {
                HStack(alignment: .top, spacing: 16) {
                    GlassCard {
                        VStack(alignment: .leading, spacing: 8) {
                            let gc = client.memoryOverview?.coreBlocks?.group_core
                            Text("Tier 1A · group_core (\(groupCoreText.count) / \(gc?.maxChars ?? 1200))")
                                .font(.system(size: 13.5, weight: .semibold)).foregroundStyle(AuroraTheme.accentTeal)
                            ProgressView(value: Double(min(groupCoreText.count, gc?.maxChars ?? 1200)), total: Double(max(1, gc?.maxChars ?? 1200)))
                                .tint(AuroraTheme.accentCyan)
                            TextEditor(text: $groupCoreText)
                                .font(.system(size: 12.5, design: .monospaced))
                                .scrollContentBackground(.hidden)
                                .padding(8)
                                .frame(height: 110)
                                .background(RoundedRectangle(cornerRadius: 10).fill(AuroraTheme.innerFill))
                            Button("保存 group_core") {
                                Task { await client.saveCoreBlock("group_core", content: groupCoreText) }
                            }
                            .buttonStyle(AuroraPrimaryButtonStyle())
                        }
                    }

                    GlassCard {
                        VStack(alignment: .leading, spacing: 8) {
                            let wn = client.memoryOverview?.coreBlocks?.working_notes
                            Text("Tier 1B · working_notes (\(workingNotesText.count) / \(wn?.maxChars ?? 500))")
                                .font(.system(size: 13.5, weight: .semibold)).foregroundStyle(AuroraTheme.accentTeal)
                            ProgressView(value: Double(min(workingNotesText.count, wn?.maxChars ?? 500)), total: Double(max(1, wn?.maxChars ?? 500)))
                                .tint(AuroraTheme.accentIndigo)
                            TextEditor(text: $workingNotesText)
                                .font(.system(size: 12.5, design: .monospaced))
                                .scrollContentBackground(.hidden)
                                .padding(8)
                                .frame(height: 110)
                                .background(RoundedRectangle(cornerRadius: 10).fill(AuroraTheme.innerFill))
                            Button("保存 working_notes") {
                                Task { await client.saveCoreBlock("working_notes", content: workingNotesText) }
                            }
                            .buttonStyle(AuroraPrimaryButtonStyle())
                        }
                    }
                }

                GlassCard {
                    VStack(alignment: .leading, spacing: 10) {
                        HStack {
                            Text("好感度与关系状态（Affinity · 0-100）")
                                .font(.system(size: 13.5, weight: .semibold)).foregroundStyle(AuroraTheme.accentRose)
                            Spacer()
                            Text("AI 每次互动自动微调 (±5)，也可在此手动设置关系标签与分数")
                                .font(.system(size: 11)).foregroundStyle(AuroraTheme.textMuted)
                        }

                        HStack(spacing: 8) {
                            TextField("QQ 号", text: $affUserId).textFieldStyle(.roundedBorder).frame(width: 115)
                            TextField("昵称（可选）", text: $affDisplayName).textFieldStyle(.roundedBorder).frame(width: 110)
                            TextField("关系标签（如 好友/搭档）", text: $affRelation).textFieldStyle(.roundedBorder).frame(width: 155)
                            TextField("情绪（如 开心）", text: $affMood).textFieldStyle(.roundedBorder).frame(width: 95)
                            TextField("分数 0-100", text: $affScoreText).textFieldStyle(.roundedBorder).frame(width: 85)
                            Button("保存设定") {
                                let uid = affUserId.trimmingCharacters(in: .whitespacesAndNewlines)
                                guard !uid.isEmpty else { return }
                                let parsedScore = Double(affScoreText.trimmingCharacters(in: .whitespacesAndNewlines))
                                let rel = affRelation.trimmingCharacters(in: .whitespacesAndNewlines)
                                let mood = affMood.trimmingCharacters(in: .whitespacesAndNewlines)
                                let name = affDisplayName.trimmingCharacters(in: .whitespacesAndNewlines)
                                Task {
                                    await client.updateAffinity(
                                        userId: uid,
                                        displayName: name.isEmpty ? nil : name,
                                        setScore: parsedScore,
                                        delta: 0,
                                        mood: mood.isEmpty ? nil : mood,
                                        relationLabel: rel.isEmpty ? nil : rel,
                                        reason: "面板手动设定"
                                    )
                                }
                            }
                            .buttonStyle(AuroraPrimaryButtonStyle())
                        }

                        let affinities = client.memoryOverview?.affinities ?? []
                        if affinities.isEmpty {
                            Text("暂无好感度记录，互动或上方添加后将自动显示。")
                                .font(.system(size: 12)).foregroundStyle(AuroraTheme.textMuted)
                                .padding(.vertical, 6)
                        } else {
                            ForEach(affinities) { a in
                                let score = a.score ?? 50
                                let color = affinityStageColor(score)
                                VStack(alignment: .leading, spacing: 6) {
                                    HStack(spacing: 8) {
                                        Text(a.displayName?.isEmpty == false ? "\(a.displayName!) (u\(a.userId))" : "u\(a.userId)")
                                            .font(.system(size: 13, weight: .semibold)).foregroundStyle(AuroraTheme.textPrimary)
                                        TagBadge(text: a.stage ?? "亲近", color: color)
                                        if let rel = a.relationLabel, !rel.isEmpty {
                                            TagBadge(text: rel, color: AuroraTheme.accentIndigo)
                                        }
                                        TagBadge(text: "情绪: \(a.mood ?? "平静")", color: AuroraTheme.accentAmber)
                                        Spacer()
                                        Text(String(format: "%.0f / 100", score))
                                            .font(.system(size: 12.5, weight: .bold, design: .rounded)).foregroundStyle(color)
                                        Button("-5") {
                                            Task { await client.updateAffinity(userId: a.userId, delta: -5, reason: "面板微调 -5") }
                                        }
                                        .buttonStyle(GlassSecondaryButtonStyle())
                                        Button("+5") {
                                            Task { await client.updateAffinity(userId: a.userId, delta: 5, reason: "面板微调 +5") }
                                        }
                                        .buttonStyle(GlassSecondaryButtonStyle())
                                        Button("填入编辑") {
                                            affUserId = a.userId
                                            affDisplayName = a.displayName ?? ""
                                            affRelation = a.relationLabel ?? ""
                                            affMood = a.mood ?? ""
                                            affScoreText = String(format: "%.0f", score)
                                        }
                                        .buttonStyle(GlassSecondaryButtonStyle())
                                    }
                                    ProgressView(value: min(max(score, 0), 100), total: 100)
                                        .tint(color)
                                    HStack {
                                        Text("互动 \(a.interactionCount ?? 0) 次" + ((a.lastReason?.isEmpty == false) ? " · 最近变动: \(a.lastReason!)" : ""))
                                            .font(.system(size: 11)).foregroundStyle(AuroraTheme.textMuted)
                                        Spacer()
                                    }
                                }
                                .padding(10)
                                .background(RoundedRectangle(cornerRadius: 10).fill(AuroraTheme.innerFill))
                            }
                        }
                    }
                }

                GlassCard {
                    VStack(alignment: .leading, spacing: 10) {
                        Text("混合认知召回调试 (CJK FTS5 + 语义向量 + 时间衰减)")
                            .font(.system(size: 13.5, weight: .semibold)).foregroundStyle(AuroraTheme.accentTeal)
                        HStack {
                            TextField("输入中文关键词或问题...", text: $recallQuery)
                                .textFieldStyle(.roundedBorder)
                            Toggle("含原始聊天", isOn: $recallRaw).toggleStyle(.checkbox)
                            Toggle("含历史替代", isOn: $recallHist).toggleStyle(.checkbox)
                            Button("立即召回") {
                                Task { await client.runRecall(query: recallQuery, includeRaw: recallRaw, includeHistorical: recallHist) }
                            }
                            .buttonStyle(AuroraPrimaryButtonStyle())
                        }
                        ScrollView {
                            Text(client.recallResultJson)
                                .font(.system(size: 11.5, design: .monospaced))
                                .textSelection(.enabled)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .padding(10)
                        }
                        .frame(height: 140)
                        .background(RoundedRectangle(cornerRadius: 10).fill(AuroraTheme.innerFill))
                    }
                }

                GlassCard {
                    VStack(alignment: .leading, spacing: 10) {
                        Text("Tier 2 · 双时态原子事实库")
                            .font(.system(size: 13.5, weight: .semibold)).foregroundStyle(AuroraTheme.accentTeal)
                        HStack {
                            TextField("entity_id（可选）", text: $newFactEntity).textFieldStyle(.roundedBorder).frame(width: 150)
                            Picker("", selection: $newFactKind) {
                                ForEach(["fact", "preference", "event", "impression", "relationship", "episode"], id: \.self) { k in
                                    Text(k).tag(k)
                                }
                            }.frame(width: 120)
                            TextField("事实内容...", text: $newFactContent).textFieldStyle(.roundedBorder)
                            TextField("替代旧 ID", text: $newFactSupersede).textFieldStyle(.roundedBorder).frame(width: 110)
                            Button("写入") {
                                guard !newFactContent.isEmpty else { return }
                                let c = newFactContent
                                newFactContent = ""
                                Task { await client.addFact(entityId: newFactEntity, kind: newFactKind, salience: 0.8, content: c, supersedeId: newFactSupersede) }
                            }
                            .buttonStyle(AuroraPrimaryButtonStyle())
                        }

                        ForEach(client.memoryOverview?.facts ?? []) { f in
                            HStack(alignment: .top) {
                                VStack(alignment: .leading, spacing: 4) {
                                    HStack(spacing: 6) {
                                        TagBadge(text: f.kind ?? "fact", color: AuroraTheme.accentCyan)
                                        TagBadge(text: f.entityId ?? "group", color: AuroraTheme.accentTeal)
                                        if f.validUntilMs != nil {
                                            TagBadge(text: "已替代", color: AuroraTheme.accentRose)
                                        }
                                        Text("ID: \(f.id) · 召回 \(f.accessCount ?? 0) 次")
                                            .font(.system(size: 10.5)).foregroundStyle(AuroraTheme.textMuted)
                                    }
                                    Text(f.content ?? "").font(.system(size: 12.5)).foregroundStyle(AuroraTheme.textPrimary)
                                }
                                Spacer()
                                if f.validUntilMs == nil {
                                    Button("遗忘") { Task { await client.forgetFact(f.id) } }
                                        .buttonStyle(DangerButtonStyle())
                                }
                            }
                            .padding(10)
                            .background(RoundedRectangle(cornerRadius: 10).fill(AuroraTheme.innerFill))
                            .opacity(f.validUntilMs != nil ? 0.6 : 1.0)
                        }
                    }
                }

                slangCard
            }
            .padding(20)
        }
        .onAppear {
            Task {
                await client.loadMemory()
                groupCoreText = client.memoryOverview?.coreBlocks?.group_core?.content ?? ""
                workingNotesText = client.memoryOverview?.coreBlocks?.working_notes?.content ?? ""
            }
        }
        .onChange(of: client.memoryOverview?.coreBlocks?.group_core?.content ?? "") { _, newVal in
            if groupCoreText.isEmpty { groupCoreText = newVal }
        }
        .onChange(of: client.memoryOverview?.coreBlocks?.working_notes?.content ?? "") { _, newVal in
            if workingNotesText.isEmpty { workingNotesText = newVal }
        }
    }
}

// MARK: - Persona Studio
struct PersonaWorkspaceView: View {
    @ObservedObject var client: BackendClient

    private var effectiveCount: Int {
        let stripped = client.personaRaw.replacingOccurrences(of: "<!--[\\s\\S]*?-->", with: "", options: .regularExpression)
        return stripped.trimmingCharacters(in: .whitespacesAndNewlines).count
    }

    var body: some View {
        HStack(alignment: .top, spacing: 16) {
            GlassCard {
                VStack(alignment: .leading, spacing: 10) {
                    HStack {
                        Text("人格设定编辑器 (persona.md · 保存即热生效)")
                            .font(.system(size: 14, weight: .semibold)).foregroundStyle(AuroraTheme.accentTeal)
                        Spacer()
                        Text("\(effectiveCount) 有效字符 · ~\(Int(ceil(Double(effectiveCount) * 0.65))) tokens")
                            .font(.system(size: 11.5)).foregroundStyle(AuroraTheme.textMuted)
                    }
                    TextEditor(text: $client.personaRaw)
                        .font(.system(size: 13, design: .monospaced))
                        .scrollContentBackground(.hidden)
                        .padding(10)
                        .background(RoundedRectangle(cornerRadius: 12).fill(AuroraTheme.innerFill))
                    HStack {
                        Button("保存并热加载人格") {
                            Task { await client.savePersona() }
                        }
                        .buttonStyle(AuroraPrimaryButtonStyle())
                        Button("重新读取磁盘") {
                            Task { await client.loadPersona() }
                        }
                        .buttonStyle(GlassSecondaryButtonStyle())
                        Spacer()
                    }
                }
            }

            GlassCard {
                VStack(alignment: .leading, spacing: 10) {
                    Text("历史版本备份（一键回滚）")
                        .font(.system(size: 13.5, weight: .semibold)).foregroundStyle(AuroraTheme.accentTeal)
                    ScrollView {
                        VStack(spacing: 8) {
                            if client.personaBackups.isEmpty {
                                Text("暂无历史备份（保存修改后自动生成）。")
                                    .font(.system(size: 12)).foregroundStyle(AuroraTheme.textMuted)
                            } else {
                                ForEach(client.personaBackups) { b in
                                    VStack(alignment: .leading, spacing: 6) {
                                        Text(b.name).font(.system(size: 11.5, design: .monospaced)).lineLimit(1)
                                        HStack {
                                            Text("\(b.size ?? 0) bytes").font(.system(size: 11)).foregroundStyle(AuroraTheme.textMuted)
                                            Spacer()
                                            Button("加载") { Task { await client.restorePersonaBackup(b.name) } }
                                                .buttonStyle(GlassSecondaryButtonStyle())
                                        }
                                    }
                                    .padding(10)
                                    .background(RoundedRectangle(cornerRadius: 10).fill(AuroraTheme.innerFill))
                                }
                            }
                        }
                    }
                }
            }
            .frame(width: 270)
        }
        .padding(20)
        .onAppear { Task { await client.loadPersona() } }
    }
}

// MARK: - Settings
struct SettingsWorkspaceView: View {
    @ObservedObject var client: BackendClient
    @State private var groupsInput = ""
    @State private var privateInput = ""
    @State private var denyUsersInput = ""

    private let chatModels = [
        "gemini-helium-low", "gemini-helium-medium", "gemini-helium-high",
        "gemini-helium-xhigh", "gemini-4-carbon-high", "gemini-4-neon-high", "flash"
    ]
    private let consModels = [
        "gemini-helium-medium", "gemini-helium-high", "gemini-helium-low", "flash_lite"
    ]

    private var cuaDiagnosticsBanner: some View {
        let hs = client.cuaStatus?.helperStatus
        let axOk = hs?.permissions?.accessibility == true
        let scrOk = hs?.permissions?.screenRecording == true
        let locked = hs?.display?.screenLocked == true
        let asleep = hs?.display?.asleep == true
        let kaActive = client.cuaStatus?.keepAwakeActive == true
        return HStack(spacing: 8) {
            TagBadge(text: "辅助功能: \(axOk ? "已授权" : "未授权")", color: axOk ? AuroraTheme.accentTeal : AuroraTheme.accentRose)
            TagBadge(text: "录屏: \(scrOk ? "已授权" : "未授权")", color: scrOk ? AuroraTheme.accentTeal : AuroraTheme.accentRose)
            TagBadge(text: "保活: \(kaActive ? "运行中" : "未启用")", color: kaActive ? AuroraTheme.accentTeal : AuroraTheme.accentAmber)
            TagBadge(text: locked ? "已锁屏" : (asleep ? "显示休眠" : "桌面已解锁"), color: locked ? AuroraTheme.accentRose : (asleep ? AuroraTheme.accentAmber : AuroraTheme.accentTeal))
            Spacer()
            Button("重新自检") {
                Task { await client.loadCuaStatus(force: true) }
            }
            .buttonStyle(GlassSecondaryButtonStyle())
        }
        .padding(8)
        .background(RoundedRectangle(cornerRadius: 10).fill(AuroraTheme.innerFill))
    }

    var body: some View {
        ScrollView {
            VStack(spacing: 16) {
                TaskCenterView(client: client)
                HStack(alignment: .top, spacing: 16) {
                    GlassCard {
                        VStack(alignment: .leading, spacing: 12) {
                            Text("QQ 白名单、称呼与安全限流")
                                .font(.system(size: 13.5, weight: .semibold)).foregroundStyle(AuroraTheme.accentTeal)
                            LabeledField("允许群白名单（逗号分隔）") {
                                TextField("如 123456789", text: $groupsInput).textFieldStyle(.roundedBorder)
                            }
                            LabeledField("允许私聊白名单（留空仅管理员可私聊）") {
                                TextField("留空仅允许管理员私聊", text: $privateInput).textFieldStyle(.roundedBorder)
                            }
                            LabeledField("群友黑名单（不理会指定 QQ，逗号分隔）") {
                                TextField("如 111111111", text: $denyUsersInput).textFieldStyle(.roundedBorder)
                            }
                            HStack(spacing: 12) {
                                LabeledField("管理员 QQ (ownerQQ)") {
                                    TextField("", text: $client.ownerQQ).textFieldStyle(.roundedBorder)
                                }
                                LabeledField("称呼关键词") {
                                    TextField("逗号分隔", text: $client.botNamesText).textFieldStyle(.roundedBorder)
                                }
                            }
                            HStack(spacing: 12) {
                                LabeledField("每小时最大唤醒") {
                                    TextField("", value: $client.maxWakesPerHour, format: .number).textFieldStyle(.roundedBorder)
                                }
                                LabeledField("每分钟最大发送") {
                                    TextField("", value: $client.maxSendsPerMinute, format: .number).textFieldStyle(.roundedBorder)
                                }
                                LabeledField("活跃跟聊概率") {
                                    TextField("", value: $client.activeReplyProbability, format: .number).textFieldStyle(.roundedBorder)
                                }
                                LabeledField("闲聊插话概率") {
                                    TextField("", value: $client.ambientReplyProbability, format: .number).textFieldStyle(.roundedBorder)
                                }
                            }
                            HStack(spacing: 16) {
                                Toggle("按人格自动调节活跃度", isOn: $client.personaDrivenEngagement)
                                    .toggleStyle(.checkbox)
                                Toggle("允许安静时主动搭话", isOn: $client.proactiveEnabled)
                                    .toggleStyle(.checkbox)
                            }
                            .font(.system(size: 12))
                            .padding(.top, 2)
                        }
                    }

                    GlassCard {
                        VStack(alignment: .leading, spacing: 12) {
                            Text("模型与传输配置")
                                .font(.system(size: 13.5, weight: .semibold)).foregroundStyle(AuroraTheme.accentTeal)
                            LabeledField("聊天主模型") {
                                Picker("", selection: $client.chatModel) {
                                    ForEach(chatModels, id: \.self) { m in Text(m).tag(m) }
                                }
                            }
                            LabeledField("睡眠记忆整理模型") {
                                Picker("", selection: $client.consolidatorModel) {
                                    ForEach(consModels, id: \.self) { m in Text(m).tag(m) }
                                }
                            }
                            HStack(spacing: 12) {
                                LabeledField("OneBot 传输模式") {
                                    Picker("", selection: $client.transportMode) {
                                        Text("reverse-ws").tag("reverse-ws")
                                        Text("auto").tag("auto")
                                        Text("forward-ws").tag("forward-ws")
                                        Text("both").tag("both")
                                    }
                                }
                                LabeledField("反向 WS 端口") {
                                    TextField("", value: $client.reverseWsPort, format: .number).textFieldStyle(.roundedBorder)
                                }
                                LabeledField("单 Episode 轮数") {
                                    TextField("", value: $client.maxEpisodeTurns, format: .number).textFieldStyle(.roundedBorder)
                                }
                            }
                            LabeledField("反向 WS 路径") {
                                TextField("/onebot/v11/ws", text: $client.reverseWsPath).textFieldStyle(.roundedBorder)
                            }
                            HStack(spacing: 16) {
                                Toggle("允许联网搜索 (search_web)", isOn: $client.allowWebSearch)
                                    .toggleStyle(.checkbox)
                                Toggle("允许浏览器访问 (browser)", isOn: $client.allowBrowser)
                                    .toggleStyle(.checkbox)
                            }
                            .font(.system(size: 12))
                            .padding(.top, 4)
                            HStack(spacing: 16) {
                                Toggle("允许桌面无障碍操控 (Computer Use)", isOn: $client.allowComputerUse)
                                    .toggleStyle(.checkbox)
                                Toggle("允许管理员群内 @机器人 触发", isOn: $client.computerUseAllowOwnerGroupAt)
                                    .toggleStyle(.checkbox)
                            }
                            .font(.system(size: 12))
                            .padding(.top, 2)
                            Toggle("防息屏保活（物理屏幕 0 亮度常黑时不进入休眠/自动锁屏）", isOn: $client.keepDisplayAwake)
                                .toggleStyle(.checkbox)
                                .font(.system(size: 12))
                            cuaDiagnosticsBanner
                            Text("完整桌面操控仍限主人私聊与获准的主人群内 @。独立任务只执行点名应用的指定操作。")
                                .font(.system(size: 10.5))
                                .foregroundStyle(AuroraTheme.textMuted)
                        }
                    }
                }

                HStack {
                    Button("保存配置并热生效") {
                        client.allowGroups = groupsInput.split { $0 == "," || $0 == " " || $0 == ";" }.map(String.init).filter { !$0.isEmpty }
                        client.allowPrivate = privateInput.split { $0 == "," || $0 == " " || $0 == ";" }.map(String.init).filter { !$0.isEmpty }
                        client.denyUsers = denyUsersInput.split { $0 == "," || $0 == " " || $0 == ";" }.map(String.init).filter { !$0.isEmpty }
                        Task { await client.saveAllSettings() }
                    }
                    .buttonStyle(AuroraPrimaryButtonStyle())
                    Text("白名单、管理员 QQ、模型与限流保存后立即热生效。")
                        .font(.system(size: 12)).foregroundStyle(AuroraTheme.textMuted)
                    Spacer()
                }
            }
            .padding(20)
        }
        .onAppear {
            Task {
                await client.loadConfig()
                await client.loadCuaStatus(force: true)
                groupsInput = client.allowGroups.joined(separator: ", ")
                privateInput = client.allowPrivate.joined(separator: ", ")
                denyUsersInput = client.denyUsers.joined(separator: ", ")
            }
        }
    }
}

private struct LabeledField<Content: View>: View {
    let label: String
    @ViewBuilder let content: () -> Content
    init(_ label: String, @ViewBuilder content: @escaping () -> Content) {
        self.label = label
        self.content = content
    }
    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            Text(label).font(.system(size: 11.5)).foregroundStyle(AuroraTheme.textMuted)
            content()
        }
    }
}

// MARK: - 0-Token Context Simulator
struct SimulatorWorkspaceView: View {
    @ObservedObject var client: BackendClient
    @State private var userId = "10001"
    @State private var atSelf = true
    @State private var senderName = "测试群友"
    @State private var text = "@你 你觉得电子工程和音乐有什么共同点？"

    var body: some View {
        ScrollView {
            VStack(spacing: 16) {
                GlassCard {
                    VStack(alignment: .leading, spacing: 12) {
                        Text("上下文装配预览 & 记忆沙盒（0 Token 预览真实 Prompt）")
                            .font(.system(size: 13.5, weight: .semibold)).foregroundStyle(AuroraTheme.accentTeal)
                        HStack {
                            TextField("模拟 QQ", text: $userId).textFieldStyle(.roundedBorder).frame(width: 110)
                            TextField("昵称", text: $senderName).textFieldStyle(.roundedBorder).frame(width: 130)
                            TextField("模拟消息...", text: $text).textFieldStyle(.roundedBorder)
                            Toggle("@ 机器人", isOn: $atSelf).toggleStyle(.checkbox)
                            Button("仅预览 (0 Token)") {
                                Task { await client.runSimulator(userId: userId, senderName: senderName, content: text, atSelf: atSelf, persist: false) }
                            }
                            .buttonStyle(GlassSecondaryButtonStyle())
                            Button("写入并预览") {
                                Task { await client.runSimulator(userId: userId, senderName: senderName, content: text, atSelf: atSelf, persist: true) }
                            }
                            .buttonStyle(AuroraPrimaryButtonStyle())
                        }
                    }
                }

                if let res = client.simulatorResult {
                    GlassCard {
                        VStack(alignment: .leading, spacing: 10) {
                            if let route = res.task {
                                Text("将使用  \(route.label)").fontWeight(.semibold)
                                Text("预览不执行任务。下方为普通聊天的上下文对照。").foregroundStyle(AuroraTheme.textMuted)
                            }
                            Text("总估算 Token: \(res.frame?.tokensEst ?? 0) (+ ~\(res.toolSchemaTokensEst ?? 0) 工具 Schema) · 自动预召回: \(res.autoRecalls?.count ?? 0) 条")
                                .font(.system(size: 12.5, weight: .semibold)).foregroundStyle(AuroraTheme.accentCyan)
                            ForEach(res.sections ?? []) { sec in
                                DisclosureGroup {
                                    Text(sec.content ?? "")
                                        .font(.system(size: 12, design: .monospaced))
                                        .textSelection(.enabled)
                                        .frame(maxWidth: .infinity, alignment: .leading)
                                        .padding(10)
                                } label: {
                                    HStack {
                                        Text("[\(sec.name)]").font(.system(size: 12.5, weight: .semibold, design: .monospaced))
                                        Spacer()
                                        Text("\(sec.chars ?? 0) 字符 · ~\(sec.tokensEst ?? 0) tok").font(.system(size: 11)).foregroundStyle(AuroraTheme.textMuted)
                                    }
                                }
                                .padding(10)
                                .background(RoundedRectangle(cornerRadius: 10).fill(AuroraTheme.innerFill))
                            }
                        }
                    }
                }
            }
            .padding(20)
        }
    }
}
