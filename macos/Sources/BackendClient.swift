import AppKit
import Foundation
import SwiftUI

@MainActor
final class BackendClient: ObservableObject {
    let projectRoot: URL
    let gatewayBase = "http://127.0.0.1:3190"
    let ntqqBase = "http://127.0.0.1:3191"
    private(set) var controlToken: String = ""
    let collections = CollectionStore()

    @Published var selectedTab: WorkspaceTab = .qqLogin
    @Published var chatKey: String = "group:123456789"
    @Published var toastMessage: String?
    @Published var gatewayOnline: Bool = false
    @Published var ntqqDaemonOnline: Bool = false

    @Published var gatewayStatus: GatewayStatus?
    @Published var taskAccess = "owner"
    @Published var taskLimit = 24
    @Published var taskReviews: [TaskReview] = []
    @Published var taskReviewBusy = false
    private var reviewVersion = 0
    @Published var selfCheckReport: SelfCheckReport?
    @Published var isRunningSelfCheck: Bool = false
    @Published var ntqqStatus: NtqqStatus = .empty
    @Published var diagnosticsJson: String = "等待连接 Gateway (127.0.0.1:3190)..."
    @Published var liveEvents: [LiveEventItem] = []

    @Published var traces: [TurnTraceSummary] = []
    @Published var activeTrace: TurnTraceDetail?
    @Published var traceKindFilter: String = ""

    @Published var memoryOverview: MemoryOverviewResponse?
    @Published var recallResultJson: String = "输入查询词测试 CJK FTS5 混合召回..."

    @Published var personaRaw: String = ""
    @Published var personaBackups: [PersonaBackup] = []

    @Published var allowGroups: [String] = []
    @Published var allowPrivate: [String] = []
    @Published var denyUsers: [String] = []
    @Published var ownerQQ: String = ""
    @Published var botNamesText: String = ""
    @Published var chatModel: String = "gemini-helium-low"
    @Published var consolidatorModel: String = "gemini-helium-medium"
    @Published var maxEpisodeTurns: Int = 6
    @Published var allowWebSearch: Bool = true
    @Published var allowBrowser: Bool = true
    @Published var allowComputerUse: Bool = false
    @Published var computerUseAllowOwnerGroupAt: Bool = true
    @Published var keepDisplayAwake: Bool = false
    @Published var cuaStatus: CuaDiagnosticsResponse?
    @Published var transportMode: String = "reverse-ws"
    @Published var reverseWsPort: Int = 3021
    @Published var reverseWsPath: String = "/onebot/v11/ws"
    @Published var maxWakesPerHour: Int = 240
    @Published var maxSendsPerMinute: Int = 32
    @Published var activeReplyProbability: Double = 0.85
    @Published var ambientReplyProbability: Double = 0.38
    @Published var personaDrivenEngagement: Bool = true
    @Published var proactiveEnabled: Bool = true

    @Published var simulatorResult: SimulatorResponse?
    @Published var isRequestingQr: Bool = false

    private var gatewaySseTask: Task<Void, Never>?
    private var ntqqSseTask: Task<Void, Never>?
    private var didAutoSelectInitialTab = false
    private var toastClearTask: Task<Void, Never>?

    init() {
        let envRoot = ProcessInfo.processInfo.environment["QQ_BOT_ROOT"]
        let defaultRoot = FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Projects/antigravity-qq-bot")
        if let envRoot, !envRoot.isEmpty {
            self.projectRoot = URL(fileURLWithPath: envRoot)
        } else {
            self.projectRoot = defaultRoot
        }
        reloadControlToken()
        seedChatKeyFromConfig()
    }

    private var nodeBinaryPath: String {
        let brewNode = "/opt/homebrew/bin/node"
        return FileManager.default.isExecutableFile(atPath: brewNode) ? brewNode : "/usr/bin/env"
    }

    func reloadControlToken() {
        let tokenUrl = projectRoot.appendingPathComponent("data/control-token")
        if let raw = try? String(contentsOf: tokenUrl, encoding: .utf8) {
            controlToken = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        }
    }

    private func seedChatKeyFromConfig() {
        let cfgUrl = projectRoot.appendingPathComponent("config.json")
        guard let data = try? Data(contentsOf: cfgUrl),
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return }
        if let owner = json["ownerQQ"] as? String, !owner.isEmpty {
            ownerQQ = owner
        }
        if let deny = json["deny"] as? [String: Any],
           let users = deny["users"] as? [String] {
            denyUsers = users
        }
        if let allow = json["allow"] as? [String: Any] {
            if let priv = allow["private"] as? [String] {
                allowPrivate = priv
            }
            if let groups = allow["groups"] as? [String], !groups.isEmpty {
                allowGroups = groups
                if let first = groups.first, !first.isEmpty {
                    chatKey = "group:\(first)"
                }
            }
        }
        if allowGroups.isEmpty && !ownerQQ.isEmpty {
            chatKey = "private:\(ownerQQ)"
        }
    }

    func start() {
        Task {
            await ensureLocalServices()
            await refreshAll()
            await loadConfig()
            await loadNtqqStatus()
            await loadCuaStatus()
            startSseStreams()
            if !didAutoSelectInitialTab {
                didAutoSelectInitialTab = true
                if ntqqStatus.state == "online" || (gatewayStatus?.onebot?.reverseWsConnected == true) {
                    selectedTab = .overview
                } else {
                    selectedTab = .qqLogin
                }
            }
        }
    }

    func stopStreams() {
        gatewaySseTask?.cancel()
        ntqqSseTask?.cancel()
    }

    func showToast(_ message: String) {
        toastMessage = message
        toastClearTask?.cancel()
        toastClearTask = Task {
            try? await Task.sleep(for: .seconds(2.8))
            if !Task.isCancelled { toastMessage = nil }
        }
    }

    private func checkHealth(_ urlStr: String) async -> Bool {
        guard let url = URL(string: urlStr) else { return false }
        var req = URLRequest(url: url)
        req.timeoutInterval = 1.5
        do {
            let (_, resp) = try await URLSession.shared.data(for: req)
            return (resp as? HTTPURLResponse)?.statusCode == 200
        } catch {
            return false
        }
    }

    private func spawnDetachedNode(scriptRelativePath: String, extraArgs: [String] = []) {
        let scriptPath = projectRoot.appendingPathComponent(scriptRelativePath).path
        guard FileManager.default.fileExists(atPath: scriptPath) else { return }
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: nodeBinaryPath)
        proc.arguments = nodeBinaryPath == "/usr/bin/env" ? ["node", scriptPath] + extraArgs : [scriptPath] + extraArgs
        proc.currentDirectoryURL = projectRoot
        var env = ProcessInfo.processInfo.environment
        env["QQ_BOT_CONFIG"] = projectRoot.appendingPathComponent("config.json").path
        proc.environment = env
        proc.standardOutput = FileHandle.nullDevice
        proc.standardError = FileHandle.nullDevice
        try? proc.run()
    }

    func ensureLocalServices() async {
        ntqqDaemonOnline = await checkHealth("\(ntqqBase)/healthz")
        if !ntqqDaemonOnline {
            spawnDetachedNode(scriptRelativePath: "src/qq/native-ntqq/daemon.mjs")
            for _ in 0..<10 {
                try? await Task.sleep(for: .milliseconds(250))
                if await checkHealth("\(ntqqBase)/healthz") {
                    ntqqDaemonOnline = true
                    break
                }
            }
        }
        gatewayOnline = await checkHealth("\(gatewayBase)/healthz")
    }

    func startGatewayManually() async {
        spawnDetachedNode(scriptRelativePath: "src/gateway/cli.mjs", extraArgs: ["start"])
        for _ in 0..<12 {
            try? await Task.sleep(for: .milliseconds(250))
            if await checkHealth("\(gatewayBase)/healthz") {
                gatewayOnline = true
                showToast("Gateway 已启动 (127.0.0.1:3190)")
                await refreshAll()
                startSseStreams()
                return
            }
        }
        showToast("启动 Gateway 超时，请检查终端日志")
    }

    private func makeRequest(base: String, path: String, method: String = "GET", body: Data? = nil, timeout: TimeInterval = 15) -> URLRequest? {
        reloadControlToken()
        guard let url = URL(string: base + path) else { return nil }
        var req = URLRequest(url: url)
        req.httpMethod = method
        req.timeoutInterval = timeout
        req.setValue("application/json", forHTTPHeaderField: "content-type")
        req.setValue(controlToken, forHTTPHeaderField: "x-qq-control-token")
        if let body { req.httpBody = body }
        return req
    }

    private func fetchDecoded<T: Decodable>(_ type: T.Type, base: String, path: String, method: String = "GET", bodyObj: [String: Any]? = nil, timeout: TimeInterval = 15) async throws -> T {
        let bodyData = bodyObj.flatMap { try? JSONSerialization.data(withJSONObject: $0) }
        guard let req = makeRequest(base: base, path: path, method: method, body: bodyData, timeout: timeout) else {
            throw URLError(.badURL)
        }
        let (data, resp) = try await URLSession.shared.data(for: req)
        if let http = resp as? HTTPURLResponse, http.statusCode >= 400 {
            throw NSError(domain: "QQAgent", code: http.statusCode, userInfo: [NSLocalizedDescriptionKey: "HTTP \(http.statusCode)"])
        }
        return try JSONDecoder().decode(T.self, from: data)
    }

    func collectionRequest(_ endpoint: String, body: [String: Any]? = nil, file: URL? = nil) async throws -> Data {
        let payload = try body.map { try JSONSerialization.data(withJSONObject: $0) }
        guard var request = makeRequest(base: gatewayBase, path: "/api/collections/" + endpoint,
                                        method: body == nil && file == nil ? "GET" : "POST",
                                        body: payload, timeout: file == nil ? 60 : 180) else { throw URLError(.badURL) }
        request.cachePolicy = .reloadIgnoringLocalCacheData
        let result: (Data, URLResponse)
        if let file {
            let info = try file.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey])
            guard file.isFileURL, info.isRegularFile == true, let size = info.fileSize, size > 0, size <= 64 * 1024 * 1024 else {
                throw CollectionError("请选择非空文件，每本最多 64 MB")
            }
            let encoded = file.lastPathComponent.addingPercentEncoding(withAllowedCharacters:
                CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._-"))
            request.setValue(encoded, forHTTPHeaderField: "x-book-name")
            request.setValue("application/octet-stream", forHTTPHeaderField: "content-type")
            request.setValue(String(size), forHTTPHeaderField: "content-length")
            result = try await URLSession.shared.upload(for: request, fromFile: file)
        } else {
            result = try await URLSession.shared.data(for: request)
        }
        guard let response = result.1 as? HTTPURLResponse else { throw URLError(.badServerResponse) }
        if response.mimeType?.hasPrefix("image/") == true && response.statusCode == 200 { return result.0 }
        let receipt = try JSONDecoder().decode(CollectionReceipt.self, from: result.0)
        guard receipt.ok, response.statusCode == 200 else {
            throw CollectionError(receipt.error ?? "操作失败，请刷新后重试")
        }
        return result.0
    }

    // MARK: - Live SSE Streams

    func startSseStreams() {
        gatewaySseTask?.cancel()
        gatewaySseTask = Task { [weak self] in
            while let self, !Task.isCancelled {
                await self.consumeGatewaySse()
                try? await Task.sleep(for: .seconds(2))
            }
        }

        ntqqSseTask?.cancel()
        ntqqSseTask = Task { [weak self] in
            while let self, !Task.isCancelled {
                await self.consumeNtqqSse()
                try? await Task.sleep(for: .seconds(2))
            }
        }
    }

    private func consumeGatewaySse() async {
        reloadControlToken()
        let encoded = controlToken.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? controlToken
        guard let url = URL(string: "\(gatewayBase)/api/events?token=\(encoded)") else { return }
        var req = URLRequest(url: url)
        req.timeoutInterval = 3600
        do {
            let (bytes, resp) = try await URLSession.shared.bytes(for: req)
            guard (resp as? HTTPURLResponse)?.statusCode == 200 else { return }
            gatewayOnline = true
            for try await line in bytes.lines {
                if Task.isCancelled { break }
                guard line.hasPrefix("data:") else { continue }
                let payload = line.dropFirst(5).trimmingCharacters(in: .whitespaces)
                guard let data = payload.data(using: .utf8),
                      let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { continue }
                let type = (obj["type"] as? String) ?? "event"
                let summary = (obj["summary"] as? String) ?? ""
                let ts = (obj["tsMs"] as? Double) ?? (Date().timeIntervalSince1970 * 1000)
                liveEvents.insert(LiveEventItem(type: type, summary: summary, tsMs: ts), at: 0)
                if liveEvents.count > 100 { liveEvents.removeLast(liveEvents.count - 100) }
                if ["turn_done", "turn_error", "task_start", "task_review", "message_in", "onebot_connected", "onebot_disconnected"].contains(type) {
                    await refreshAll()
                }
            }
        } catch {
            gatewayOnline = false
        }
    }

    private func consumeNtqqSse() async {
        reloadControlToken()
        let encoded = controlToken.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? controlToken
        guard let url = URL(string: "\(ntqqBase)/api/ntqq/events?token=\(encoded)") else { return }
        var req = URLRequest(url: url)
        req.timeoutInterval = 3600
        do {
            let (bytes, resp) = try await URLSession.shared.bytes(for: req)
            guard (resp as? HTTPURLResponse)?.statusCode == 200 else { return }
            ntqqDaemonOnline = true
            var currentEvent = ""
            for try await line in bytes.lines {
                if Task.isCancelled { break }
                if line.hasPrefix("event:") {
                    currentEvent = line.dropFirst(6).trimmingCharacters(in: .whitespaces)
                } else if line.hasPrefix("data:") {
                    let payload = line.dropFirst(5).trimmingCharacters(in: .whitespaces)
                    guard let data = payload.data(using: .utf8) else { continue }
                    if currentEvent == "status", let st = try? JSONDecoder().decode(NtqqStatus.self, from: data) {
                        ntqqStatus = st
                        if st.state == "online" {
                            await refreshAll()
                        }
                    } else if currentEvent == "log", let entry = try? JSONDecoder().decode(NtqqLogEntry.self, from: data) {
                        var logs = ntqqStatus.logs ?? []
                        logs.append(entry)
                        if logs.count > 150 { logs.removeFirst(logs.count - 150) }
                        ntqqStatus.logs = logs
                    }
                }
            }
        } catch {
            ntqqDaemonOnline = false
        }
    }

    // MARK: - Native NTQQ Engine Actions

    func loadNtqqStatus() async {
        do {
            let st = try await fetchDecoded(NtqqStatus.self, base: ntqqBase, path: "/api/ntqq/status")
            ntqqStatus = st
            ntqqDaemonOnline = true
        } catch {
            ntqqDaemonOnline = false
        }
    }

    func requestQrCode() async {
        isRequestingQr = true
        defer { isRequestingQr = false }
        await ensureLocalServices()
        do {
            let st = try await fetchDecoded(NtqqStatus.self, base: ntqqBase, path: "/api/ntqq/qrcode", method: "POST", timeout: 20)
            ntqqStatus = st
            showToast(st.qr?.pngDataUrl != nil ? "二维码已刷新，请用手机 QQ 扫码" : (st.stateText ?? "正在等待二维码"))
        } catch {
            showToast("获取二维码失败: \(error.localizedDescription)")
        }
    }

    func quickLogin(uin: String) async {
        await ensureLocalServices()
        do {
            let st = try await fetchDecoded(NtqqStatus.self, base: ntqqBase, path: "/api/ntqq/quick-login", method: "POST", bodyObj: ["uin": uin])
            ntqqStatus = st
            showToast("正在尝试快速登录 \(uin)...")
        } catch {
            showToast("快速登录失败: \(error.localizedDescription)")
        }
    }

    func restartNtqq() async {
        isRequestingQr = true
        defer { isRequestingQr = false }
        do {
            let st = try await fetchDecoded(NtqqStatus.self, base: ntqqBase, path: "/api/ntqq/restart", method: "POST", timeout: 22)
            ntqqStatus = st
            showToast("原生 NTQQ 内核已重启")
        } catch {
            showToast("重启失败: \(error.localizedDescription)")
        }
    }

    func stopNtqq() async {
        do {
            let st = try await fetchDecoded(NtqqStatus.self, base: ntqqBase, path: "/api/ntqq/stop", method: "POST")
            ntqqStatus = st
            showToast("原生 NTQQ 内核已停止")
        } catch {
            showToast("停止失败: \(error.localizedDescription)")
        }
    }

    func refreshGroups() async {
        do {
            let st = try await fetchDecoded(NtqqStatus.self, base: ntqqBase, path: "/api/ntqq/refresh-groups", method: "POST")
            ntqqStatus = st
        } catch {}
    }

    func toggleGroupWhitelist(_ groupId: String) async {
        if allowGroups.isEmpty && gatewayOnline {
            await loadConfig()
        }
        var next = allowGroups
        if next.contains(groupId) {
            next.removeAll { $0 == groupId }
        } else {
            next.append(groupId)
            chatKey = "group:\(groupId)"
        }
        allowGroups = next
        await saveConfig(patch: ["allow": ["groups": next, "private": allowPrivate]])
        showToast(next.contains(groupId) ? "已加入群白名单: \(groupId)" : "已移出群白名单: \(groupId)")
    }

    // MARK: - Gateway APIs

    func refreshAll() async {
        let encodedChat = chatKey.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? chatKey
        do {
            let req = makeRequest(base: gatewayBase, path: "/api/status?chatKey=\(encodedChat)")
            guard let req else { return }
            let (data, resp) = try await URLSession.shared.data(for: req)
            guard (resp as? HTTPURLResponse)?.statusCode == 200 else { return }
            gatewayOnline = true
            let st = try JSONDecoder().decode(GatewayStatus.self, from: data)
            gatewayStatus = st
            if selectedTab == .settings, let count = st.runtime?.tasks?.pending, count != taskReviews.count {
                await loadTaskReviews()
            }
            if let sc = st.selfCheck {
                selfCheckReport = sc
            }
            if chatKey == "group:123456789" {
                let candidate = (st.activeChatKey?.isEmpty == false ? st.activeChatKey : nil)
                    ?? st.knownChats?.first(where: { !$0.isEmpty && $0 != "group:123456789" })
                if let candidate, candidate != "group:123456789" {
                    chatKey = candidate
                }
            }
            if liveEvents.isEmpty, let recent = st.recentEvents, !recent.isEmpty {
                liveEvents = recent.reversed().map { ev in
                    LiveEventItem(
                        type: ev.type ?? "event",
                        summary: ev.summary ?? "",
                        tsMs: ev.tsMs ?? (Date().timeIntervalSince1970 * 1000)
                    )
                }
            }
            if let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
               let pretty = try? JSONSerialization.data(withJSONObject: [
                   "onebot": obj["onebot"] ?? NSNull(),
                   "runtime": obj["runtime"] ?? NSNull(),
                   "router": obj["router"] ?? NSNull(),
               ], options: [.prettyPrinted, .sortedKeys]),
               let str = String(data: pretty, encoding: .utf8) {
                diagnosticsJson = str
            }
        } catch {
            gatewayOnline = false
        }
        if selectedTab == .traces { await loadTraces() }
        if selectedTab == .memory { await loadMemory() }
    }

    func loadTraces() async {
        var comps: [String] = ["limit=50"]
        if !chatKey.isEmpty, let c = chatKey.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) {
            comps.append("chatKey=\(c)")
        }
        if !traceKindFilter.isEmpty { comps.append("kind=\(traceKindFilter)") }
        do {
            let resp = try await fetchDecoded(TracesListResponse.self, base: gatewayBase, path: "/api/traces?\(comps.joined(separator: "&"))")
            traces = resp.traces ?? []
            if activeTrace == nil, let first = traces.first {
                await selectTrace(first.id)
            }
        } catch {}
    }

    func selectTrace(_ id: String) async {
        let enc = id.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? id
        do {
            let resp = try await fetchDecoded(TraceDetailResponse.self, base: gatewayBase, path: "/api/traces/\(enc)")
            activeTrace = resp.trace
        } catch {}
    }

    func loadMemory(includeHistorical: Bool = true) async {
        let enc = chatKey.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? chatKey
        do {
            let resp = try await fetchDecoded(
                MemoryOverviewResponse.self,
                base: gatewayBase,
                path: "/api/memory/overview?chatKey=\(enc)&includeHistorical=\(includeHistorical ? "1" : "0")"
            )
            memoryOverview = resp
        } catch {}
    }

    func saveCoreBlock(_ blockName: String, content: String) async {
        do {
            let _ = try await fetchDecoded(AnyCodableValue.self, base: gatewayBase, path: "/api/memory/mutate", method: "POST", bodyObj: [
                "chat_key": chatKey,
                "action": "set_core_block",
                "block_name": blockName,
                "mode": "replace",
                "content": content,
            ])
            showToast("已保存 \(blockName)")
            await loadMemory()
        } catch {
            showToast("保存失败: \(error.localizedDescription)")
        }
    }

    func runRecall(query: String, includeRaw: Bool, includeHistorical: Bool) async {
        guard let req = makeRequest(
            base: gatewayBase,
            path: "/api/memory/recall",
            method: "POST",
            body: try? JSONSerialization.data(withJSONObject: [
                "chat_key": chatKey,
                "query": query,
                "include_raw_messages": includeRaw,
                "include_historical": includeHistorical,
                "limit": 8,
            ])
        ) else { return }
        do {
            let (data, _) = try await URLSession.shared.data(for: req)
            if let str = String(data: data, encoding: .utf8) {
                recallResultJson = str
            }
        } catch {
            recallResultJson = "召回失败: \(error.localizedDescription)"
        }
    }

    func addFact(entityId: String, kind: String, salience: Double, content: String, supersedeId: String) async {
        var payload: [String: Any] = [
            "chat_key": chatKey,
            "action": "upsert_fact",
            "entity_id": entityId.isEmpty ? chatKey : entityId,
            "kind": kind,
            "salience": salience,
            "content": content,
        ]
        if !supersedeId.isEmpty { payload["supersede_id"] = supersedeId }
        do {
            let _ = try await fetchDecoded(AnyCodableValue.self, base: gatewayBase, path: "/api/memory/mutate", method: "POST", bodyObj: payload)
            showToast("已写入长期事实")
            await loadMemory()
        } catch {
            showToast("写入失败: \(error.localizedDescription)")
        }
    }

    func forgetFact(_ id: String) async {
        do {
            let _ = try await fetchDecoded(AnyCodableValue.self, base: gatewayBase, path: "/api/memory/mutate", method: "POST", bodyObj: [
                "chat_key": chatKey,
                "action": "forget_fact",
                "memory_id": id,
            ])
            showToast("已标记为历史失效")
            await loadMemory()
        } catch {}
    }

    func saveMemberCard(userId: String, displayName: String, content: String) async {
        do {
            let _ = try await fetchDecoded(AnyCodableValue.self, base: gatewayBase, path: "/api/memory/mutate", method: "POST", bodyObj: [
                "chat_key": chatKey,
                "action": "set_speaker_card",
                "user_id": userId,
                "display_name": displayName,
                "content": content,
            ])
            showToast("已保存群友画像")
            await loadMemory()
        } catch {}
    }

    func updateAffinity(
        userId: String,
        displayName: String? = nil,
        setScore: Double? = nil,
        delta: Double = 0,
        mood: String? = nil,
        relationLabel: String? = nil,
        reason: String = "面板手动调整"
    ) async {
        var payload: [String: Any] = [
            "chat_key": chatKey,
            "action": "set_affinity",
            "user_id": userId,
            "delta": delta,
            "reason": reason,
        ]
        if let displayName, !displayName.isEmpty { payload["display_name"] = displayName }
        if let setScore { payload["set_score"] = setScore }
        if let mood, !mood.isEmpty { payload["mood"] = mood }
        if let relationLabel { payload["relation_label"] = relationLabel }
        do {
            let _ = try await fetchDecoded(AnyCodableValue.self, base: gatewayBase, path: "/api/memory/mutate", method: "POST", bodyObj: payload)
            showToast("已更新好感度 (u\(userId))")
            await loadMemory()
        } catch {
            showToast("更新好感度失败: \(error.localizedDescription)")
        }
    }

    func upsertSlang(term: String, meaning: String) async {
        let cleanTerm = term.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanMeaning = meaning.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanTerm.isEmpty, !cleanMeaning.isEmpty else { return }
        do {
            let _ = try await fetchDecoded(AnyCodableValue.self, base: gatewayBase, path: "/api/memory/mutate", method: "POST", bodyObj: [
                "chat_key": chatKey,
                "action": "upsert_slang",
                "term": cleanTerm,
                "meaning": cleanMeaning,
            ])
            showToast("已保存群黑话: \(cleanTerm)")
            await loadMemory()
        } catch {
            showToast("保存黑话失败: \(error.localizedDescription)")
        }
    }

    func deleteSlang(term: String) async {
        let cleanTerm = term.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanTerm.isEmpty else { return }
        do {
            let _ = try await fetchDecoded(AnyCodableValue.self, base: gatewayBase, path: "/api/memory/mutate", method: "POST", bodyObj: [
                "chat_key": chatKey,
                "action": "delete_slang",
                "term": cleanTerm,
            ])
            showToast("已删除群黑话: \(cleanTerm)")
            await loadMemory()
        } catch {
            showToast("删除黑话失败: \(error.localizedDescription)")
        }
    }

    func loadCuaStatus(force: Bool = false) async {
        do {
            let path = force ? "/api/cua/status?force=1" : "/api/cua/status"
            let resp = try await fetchDecoded(CuaDiagnosticsResponse.self, base: gatewayBase, path: path, timeout: 8)
            cuaStatus = resp
            if let ka = resp.keepDisplayAwake {
                keepDisplayAwake = ka
            }
        } catch {}
    }

    func toggleGlobalMute(minutes: Int) async {
        do {
            let _ = try await fetchDecoded(AnyCodableValue.self, base: gatewayBase, path: "/api/router/global-mute", method: "POST", bodyObj: [
                "muteMinutes": minutes,
            ])
            await refreshAll()
            showToast(minutes > 0 ? "已开启全局静音 \(minutes) 分钟" : "已恢复全局聊天响应")
        } catch {
            showToast("静音切换失败: \(error.localizedDescription)")
        }
    }

    func setComputerUseEnabled(_ enabled: Bool) async {
        allowComputerUse = enabled
        await saveConfig(patch: ["runtime": ["allowComputerUse": enabled]])
        await loadCuaStatus(force: true)
        showToast(enabled ? "已开启桌面操控 (Computer Use)" : "已关闭桌面操控 (Computer Use)")
    }

    func setKeepDisplayAwake(_ enabled: Bool) async {
        keepDisplayAwake = enabled
        do {
            let resp = try await fetchDecoded(CuaDiagnosticsResponse.self, base: gatewayBase, path: "/api/cua/keep-awake", method: "POST", bodyObj: [
                "enabled": enabled,
            ], timeout: 8)
            cuaStatus = resp
            await refreshAll()
            showToast(enabled ? "已开启防息屏保活 (caffeinate)" : "已关闭防息屏保活")
        } catch {
            showToast("切换防息屏保活失败: \(error.localizedDescription)")
        }
    }

    func runSelfCheckNow(autoHeal: Bool = true) async {
        isRunningSelfCheck = true
        defer { isRunningSelfCheck = false }
        do {
            let report = try await fetchDecoded(
                SelfCheckReport.self,
                base: gatewayBase,
                path: "/api/selfcheck",
                method: "POST",
                bodyObj: ["autoHeal": autoHeal],
                timeout: 18
            )
            selfCheckReport = report
            await refreshAll()
            await loadNtqqStatus()
            if report.overall == "healthy" {
                showToast("全链路 5 项自检全部通过")
            } else {
                showToast("自检结果: \(report.summary ?? report.overall ?? "异常")")
            }
        } catch {
            showToast("自检失败: \(error.localizedDescription)")
        }
    }

    func reloadAndSelfCheck() async {
        await refreshAll()
        await loadConfig()
        await loadNtqqStatus()
        await loadCuaStatus(force: true)
        if gatewayOnline {
            await runSelfCheckNow(autoHeal: true)
        } else {
            showToast("已完成配置重载与权限自检")
        }
    }

    func triggerConsolidate() async {
        do {
            let _ = try await fetchDecoded(AnyCodableValue.self, base: gatewayBase, path: "/api/memory/consolidate", method: "POST", bodyObj: ["chatKey": chatKey])
            showToast("已完成睡眠记忆整理")
            await refreshAll()
        } catch {
            showToast("睡眠整理失败: \(error.localizedDescription)")
        }
    }

    func loadPersona() async {
        do {
            let resp = try await fetchDecoded(PersonaResponse.self, base: gatewayBase, path: "/api/persona")
            personaRaw = resp.rawContent ?? resp.content ?? ""
            personaBackups = resp.backups ?? []
        } catch {}
    }

    func savePersona() async {
        do {
            let _ = try await fetchDecoded(AnyCodableValue.self, base: gatewayBase, path: "/api/persona", method: "POST", bodyObj: ["content": personaRaw])
            showToast("人格已保存并自动热加载生效")
            await loadPersona()
        } catch {
            showToast("保存人格失败: \(error.localizedDescription)")
        }
    }

    func restorePersonaBackup(_ name: String) async {
        let enc = name.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? name
        do {
            let resp = try await fetchDecoded(PersonaBackupReadResponse.self, base: gatewayBase, path: "/api/persona/backup?name=\(enc)")
            if let c = resp.content {
                personaRaw = c
                showToast("已加载历史版本，点击保存热生效")
            }
        } catch {}
    }

    func loadConfig() async {
        do {
            let resp = try await fetchDecoded(ConfigResponse.self, base: gatewayBase, path: "/api/config")
            guard let c = resp.config else { return }
            allowGroups = c.allow?.groups ?? []
            allowPrivate = c.allow?.privateList ?? []
            denyUsers = c.deny?.users ?? []
            ownerQQ = c.ownerQQ ?? ""
            botNamesText = (c.botNames ?? []).joined(separator: ", ")
            chatModel = c.runtime?.model ?? "gemini-helium-low"
            taskAccess = c.runtime?.tasks?.access ?? "owner"
            taskLimit = min(120, max(1, c.runtime?.tasks?.maxPerHour ?? 24))
            consolidatorModel = c.runtime?.consolidatorModel ?? "gemini-helium-medium"
            maxEpisodeTurns = c.runtime?.maxEpisodeTurns ?? 6
            allowWebSearch = c.runtime?.allowWebSearch ?? true
            allowBrowser = c.runtime?.allowBrowser ?? true
            allowComputerUse = c.runtime?.allowComputerUse ?? false
            computerUseAllowOwnerGroupAt = c.runtime?.computerUseAllowOwnerGroupAt ?? true
            keepDisplayAwake = c.runtime?.keepDisplayAwake ?? false
            transportMode = c.onebot?.transport ?? "reverse-ws"
            reverseWsPort = c.onebot?.reverseWs?.port ?? 3021
            reverseWsPath = c.onebot?.reverseWs?.path ?? "/onebot/v11/ws"
            maxWakesPerHour = c.social?.rateLimit?.maxWakesPerHour ?? 240
            maxSendsPerMinute = c.social?.rateLimit?.maxSendsPerMinute ?? 32
            activeReplyProbability = c.social?.activeReplyProbability ?? 0.85
            ambientReplyProbability = c.social?.ambientReplyProbability ?? 0.38
            personaDrivenEngagement = c.social?.personaDrivenEngagement ?? true
            proactiveEnabled = c.social?.proactiveEnabled ?? true
        } catch {}
    }

    @discardableResult func saveConfig(patch: [String: Any]) async -> Bool {
        do {
            let _ = try await fetchDecoded(AnyCodableValue.self, base: gatewayBase, path: "/api/config", method: "POST", bodyObj: patch)
            await refreshAll()
            return true
        } catch {
            showToast("保存配置失败: \(error.localizedDescription)")
            return false
        }
    }

    func loadTaskReviews() async {
        reviewVersion += 1
        let stamp = reviewVersion
        do {
            let result = try await fetchDecoded(TaskReviewResult.self, base: gatewayBase, path: "/api/tasks/reviews")
            guard stamp == reviewVersion else { return }
            taskReviews = result.pending ?? []
        } catch {
            if stamp == reviewVersion {
                taskReviews = []
                showToast("无法读取待确认的请求")
            }
        }
    }

    func decideTask(_ item: TaskReview, _ decision: String) async {
        guard !taskReviewBusy else { return }
        taskReviewBusy = true
        defer { taskReviewBusy = false }
        var args = ["id": item.id, "decision": decision]
        if decision == "send" {
            guard let draft = item.draft else { return }
            args["target"] = draft.target
            args["text"] = draft.text
        }
        do {
            let result = try await fetchDecoded(TaskReviewResult.self, base: gatewayBase,
                path: "/api/tasks/reviews", method: "POST", bodyObj: args, timeout: 25)
            showToast(result.ok ? (decision == "send" ? "已确认送达" : "已处理，未发送") : (result.error ?? "处理失败"))
        } catch {
            showToast("状态未确认，请先核对 QQ 记录")
        }
        await loadTaskReviews()
        await refreshAll()
    }

    func saveAllSettings() async {
        let botNames = botNamesText.split { $0 == "," || $0 == " " || $0 == ";" }.map(String.init).filter { !$0.isEmpty }
        let patch: [String: Any] = [
            "ownerQQ": ownerQQ.trimmingCharacters(in: .whitespaces),
            "botNames": botNames,
            "allow": [
                "groups": allowGroups,
                "private": allowPrivate,
            ],
            "deny": [
                "users": denyUsers,
            ],
            "onebot": [
                "transport": transportMode,
                "reverseWs": [
                    "port": reverseWsPort,
                    "path": reverseWsPath,
                ],
            ],
            "runtime": [
                "model": chatModel,
                "tasks": ["access": taskAccess, "maxPerHour": taskLimit],
                "consolidatorModel": consolidatorModel,
                "maxEpisodeTurns": maxEpisodeTurns,
                "allowWebSearch": allowWebSearch,
                "allowBrowser": allowBrowser,
                "allowComputerUse": allowComputerUse,
                "computerUseAllowOwnerGroupAt": computerUseAllowOwnerGroupAt,
                "keepDisplayAwake": keepDisplayAwake,
            ],
            "social": [
                "personaDrivenEngagement": personaDrivenEngagement,
                "proactiveEnabled": proactiveEnabled,
                "activeReplyProbability": activeReplyProbability,
                "ambientReplyProbability": ambientReplyProbability,
                "rateLimit": [
                    "maxWakesPerHour": maxWakesPerHour,
                    "maxSendsPerMinute": maxSendsPerMinute,
                ],
            ],
        ]
        if await saveConfig(patch: patch) { showToast("配置已保存并热生效") }
    }

    func runSimulator(userId: String, senderName: String, content: String, atSelf: Bool, persist: Bool) async {
        do {
            let resp = try await fetchDecoded(SimulatorResponse.self, base: gatewayBase, path: "/api/simulator/preview", method: "POST", bodyObj: [
                "chatKey": chatKey,
                "userId": userId,
                "senderName": senderName,
                "atSelf": atSelf,
                "content": content,
                "persist": persist,
            ])
            simulatorResult = resp
            if persist { await refreshAll() }
        } catch {
            showToast("模拟预览失败: \(error.localizedDescription)")
        }
    }
}
