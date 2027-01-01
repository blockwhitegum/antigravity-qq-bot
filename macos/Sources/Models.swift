import Foundation

enum WorkspaceTab: String, CaseIterable, Identifiable {
    case qqLogin = "qqlogin"
    case overview = "overview"
    case traces = "traces"
    case memory = "memory"
    case collections = "collections"
    case persona = "persona"
    case settings = "settings"
    case simulator = "simulator"

    var id: String { rawValue }

    var title: String {
        switch self {
        case .qqLogin: return "QQ 账号与登录"
        case .overview: return "总览与实时事件"
        case .traces: return "思考过程与上下文"
        case .memory: return "四层记忆管理"
        case .collections: return "书库与表情"
        case .persona: return "人格设定工作室"
        case .settings: return "模型与系统配置"
        case .simulator: return "上下文沙盒调试"
        }
    }

    var icon: String {
        switch self {
        case .qqLogin: return "qrcode.viewfinder"
        case .overview: return "chart.bar.xaxis"
        case .traces: return "brain.head.profile"
        case .memory: return "square.stack.3d.up"
        case .collections: return "books.vertical"
        case .persona: return "sparkles"
        case .settings: return "gearshape.2"
        case .simulator: return "flask"
        }
    }
}

struct NtqqQrInfo: Codable, Equatable {
    var pngDataUrl: String?
    var qrcodeUrl: String?
    var expireAtMs: Double?
    var pollTimeInterval: Int?
}

struct QuickLoginAccount: Codable, Identifiable, Equatable {
    var uin: String
    var uid: String?
    var nickName: String?
    var faceUrl: String?
    var isQuickLogin: Bool?
    var isAutoLogin: Bool?

    var id: String { uin }
}

struct NtqqGroup: Codable, Identifiable, Equatable {
    var groupId: String
    var groupName: String?
    var memberCount: Int?
    var maxMember: Int?

    var id: String { groupId }
}

struct NtqqLogEntry: Codable, Identifiable, Equatable {
    var level: String?
    var message: String
    var tsMs: Double?

    var id: String { "\(tsMs ?? 0)-\(message.prefix(24))" }
}

struct NtqqStatus: Codable, Equatable {
    var ok: Bool?
    var available: Bool?
    var qqVersion: String?
    var appid: String?
    var running: Bool?
    var pid: Int?
    var rssMb: Double?
    var state: String?
    var stateText: String?
    var selfUin: String?
    var selfUid: String?
    var selfNick: String?
    var avatarUrl: String?
    var msfOnline: Bool?
    var kickedOffline: Bool?
    var reverseWsUrl: String?
    var reverseWsConnected: Bool?
    var qr: NtqqQrInfo?
    var quickLoginAccounts: [QuickLoginAccount]?
    var groups: [NtqqGroup]?
    var lastError: String?
    var logs: [NtqqLogEntry]?

    static let empty = NtqqStatus(
        ok: false, available: true, qqVersion: "", appid: "",
        running: false, pid: nil, rssMb: 0, state: "connecting",
        stateText: "正在连接本地原生 NTQQ 守护进程...",
        selfUin: "", selfUid: "", selfNick: "", avatarUrl: "",
        reverseWsUrl: "ws://127.0.0.1:3021/onebot/v11/ws",
        reverseWsConnected: false, qr: nil,
        quickLoginAccounts: [], groups: [], lastError: "", logs: []
    )
}

struct GatewayEventSnapshot: Codable {
    var type: String?
    var summary: String?
    var tsMs: Double?
}

struct SelfCheckItem: Codable, Identifiable {
    var id: String
    var title: String
    var status: String
    var detail: String
    var latencyMs: Int?
}

struct SelfCheckReport: Codable {
    var ok: Bool?
    var overall: String?
    var summary: String?
    var trigger: String?
    var tsMs: Double?
    var healedActions: [String]?
    var checks: [SelfCheckItem]?
}

struct GatewayStatus: Codable {
    var ok: Bool?
    var onebot: OneBotStatus?
    var runtime: RuntimeStatus?
    var knownChats: [String]?
    var activeChatKey: String?
    var recentEvents: [GatewayEventSnapshot]?
    var selfCheck: SelfCheckReport?
    var memory: MemoryStats?
    var router: RouterSnapshot?

    struct OneBotStatus: Codable {
        var transport: String?
        var reverseWsConnected: Bool?
        var forwardWsConnected: Bool?
        var reverseWsListening: EndpointInfo?
        var selfInfo: SelfInfo?

        enum CodingKeys: String, CodingKey {
            case transport, reverseWsConnected, forwardWsConnected, reverseWsListening
            case selfInfo = "self"
        }
    }

    struct EndpointInfo: Codable {
        var host: String?
        var port: Int?
        var path: String?
    }

    struct SelfInfo: Codable {
        var userId: String?
        var nickname: String?
    }

    struct RuntimeStatus: Codable {
        var tasks: TaskStatus?
        var mode: String?
        var model: String?
        var consolidatorModel: String?
        var maxEpisodeTurns: Int?
        var toolSchemaTokensEst: Int?
        var keepDisplayAwake: Bool?
        var keepAwakeActive: Bool?
    }

    struct MemoryStats: Codable {
        var messages: MessageCounts?
        var memories: MemoryCounts?
        var members: MemberCounts?
        var telemetry: TelemetryStats?
    }

    struct MessageCounts: Codable {
        var total: Int?
        var unconsolidated: Int?
    }

    struct MemoryCounts: Codable {
        var valid: Int?
        var historical: Int?
    }

    struct MemberCounts: Codable {
        var profiled: Int?
        var seen: Int?
    }

    struct TelemetryStats: Codable {
        var turns: Int?
        var avgPromptTokensEst: Double?
        var totalPromptTokensEst: Double?
        var totalCachedTokensEst: Double?
        var cacheHitRatePct: Double?
    }

    struct RouterSnapshot: Codable {
        var activeChats: Int?
        var globalMuted: Bool?
        var globalMuteUntilMs: Double?
    }
}

struct LiveEventItem: Identifiable, Equatable {
    let id = UUID()
    let type: String
    let summary: String
    let tsMs: Double
}

struct TurnTraceSummary: Codable, Identifiable, Equatable {
    var id: String
    var chatKey: String?
    var kind: String?
    var model: String?
    var triggerSummary: String?
    var turnIndex: Int?
    var reusedEpisode: Bool?
    var estPromptTokens: Int?
    var estCachedTokens: Int?
    var actualInputTokens: Int?
    var actualCacheReadTokens: Int?
    var actualOutputTokens: Int?
    var thinkingCount: Int?
    var tsMs: Double?
}

struct TracesListResponse: Codable {
    var ok: Bool?
    var traces: [TurnTraceSummary]?
}

struct ThinkingStep: Codable, Identifiable {
    var stepIndex: Int?
    var thinking: String?
    var model: String?
    var inputTokens: Int?
    var cacheReadTokens: Int?
    var outputTokens: Int?

    var id: String { "\(stepIndex ?? 0)-\((thinking ?? "").prefix(16))" }
}

struct PromptSection: Codable, Identifiable {
    var name: String
    var chars: Int?
    var tokensEst: Int?
    var content: String?

    var id: String { "\(name)-\(chars ?? 0)" }
}

struct ToolCallRecord: Codable, Identifiable {
    var stepIndex: Int?
    var name: String?
    var args: AnyCodableValue?

    var id: String { "\(stepIndex ?? 0)-\(name ?? "")" }
}

struct TurnTraceDetail: Codable {
    var id: String
    var chatKey: String?
    var conversationId: String?
    var model: String?
    var triggerSummary: String?
    var turnIndex: Int?
    var reusedEpisode: Bool?
    var latencyMs: Int?
    var estPromptTokens: Int?
    var estCachedTokens: Int?
    var actualInputTokens: Int?
    var actualCacheReadTokens: Int?
    var actualOutputTokens: Int?
    var promptSent: String?
    var promptSections: [PromptSection]?
    var thinking: [ThinkingStep]?
    var toolCalls: [ToolCallRecord]?
    var tsMs: Double?
}

struct TraceDetailResponse: Codable {
    var ok: Bool?
    var trace: TurnTraceDetail?
}

struct CoreBlock: Codable {
    var content: String?
    var chars: Int?
    var maxChars: Int?
}

struct CoreBlocks: Codable {
    var group_core: CoreBlock?
    var working_notes: CoreBlock?
}

struct MemoryFact: Codable, Identifiable {
    var id: String
    var kind: String?
    var entityId: String?
    var content: String?
    var salience: Double?
    var accessCount: Int?
    var validUntilMs: Double?
    var supersededBy: String?
}

struct MemberCard: Codable, Identifiable {
    var userId: String
    var displayName: String?
    var cardText: String?
    var msgCount: Int?

    var id: String { userId }
}

struct UserAffinity: Codable, Identifiable, Equatable {
    var userId: String
    var displayName: String?
    var score: Double?
    var stage: String?
    var mood: String?
    var relationLabel: String?
    var lastReason: String?
    var interactionCount: Int?
    var updatedMs: Double?

    var id: String { userId }
}

struct SlangEntry: Codable, Identifiable, Equatable {
    var id: String?
    var term: String
    var meaning: String?
    var usage_hint: String?
    var confidence: Double?
    var updated_ms: Double?

    var stableId: String { id ?? term }
}

struct MemoryOverviewResponse: Codable {
    var ok: Bool?
    var chatKey: String?
    var coreBlocks: CoreBlocks?
    var facts: [MemoryFact]?
    var members: [MemberCard]?
    var slang: [SlangEntry]?
    var affinities: [UserAffinity]?
}

struct CuaDiagnosticsResponse: Codable {
    var ok: Bool?
    var allowComputerUse: Bool?
    var computerUseAllowOwnerGroupAt: Bool?
    var keepDisplayAwake: Bool?
    var keepAwakeActive: Bool?
    var keepAwakePid: Int?
    var helperInstalled: Bool?
    var helperStatus: HelperStatus?

    struct HelperStatus: Codable {
        var ok: Bool?
        var error: String?
        var permissions: Permissions?
        var display: DisplayInfo?
    }

    struct Permissions: Codable {
        var accessibility: Bool?
        var screenRecording: Bool?
        var secureInputActive: Bool?
    }

    struct DisplayInfo: Codable {
        var count: Int?
        var asleep: Bool?
        var screenLocked: Bool?
    }
}

struct PersonaBackup: Codable, Identifiable {
    var name: String
    var size: Int?
    var mtimeMs: Double?

    var id: String { name }
}

struct PersonaResponse: Codable {
    var ok: Bool?
    var path: String?
    var content: String?
    var rawContent: String?
    var backups: [PersonaBackup]?
}

struct PersonaBackupReadResponse: Codable {
    var ok: Bool?
    var name: String?
    var content: String?
}

struct AppConfigPayload: Codable {
    var ownerQQ: String?
    var botNames: [String]?
    var allow: AllowBlock?
    var deny: DenyBlock?
    var onebot: OneBotBlock?
    var runtime: RuntimeBlock?
    var social: SocialBlock?

    struct AllowBlock: Codable {
        var groups: [String]?
        var privateList: [String]?

        enum CodingKeys: String, CodingKey {
            case groups
            case privateList = "private"
        }
    }

    struct DenyBlock: Codable {
        var users: [String]?
    }

    struct OneBotBlock: Codable {
        var transport: String?
        var reverseWs: ReverseWsBlock?
    }

    struct ReverseWsBlock: Codable {
        var port: Int?
        var path: String?
    }

    struct RuntimeBlock: Codable {
        var tasks: TaskOptions?
        var model: String?
        var consolidatorModel: String?
        var maxEpisodeTurns: Int?
        var allowWebSearch: Bool?
        var allowBrowser: Bool?
        var allowComputerUse: Bool?
        var computerUseAllowOwnerGroupAt: Bool?
        var keepDisplayAwake: Bool?
    }

    struct SocialBlock: Codable {
        var personaDrivenEngagement: Bool?
        var proactiveEnabled: Bool?
        var activeReplyProbability: Double?
        var ambientReplyProbability: Double?
        var rateLimit: RateLimitBlock?
    }

    struct RateLimitBlock: Codable {
        var maxWakesPerHour: Int?
        var maxSendsPerMinute: Int?
    }
}

struct ConfigResponse: Codable {
    var ok: Bool?
    var config: AppConfigPayload?
}

struct SimulatorResponse: Codable {
    var task: TaskRoute?
    var ok: Bool?
    var error: String?
    var toolSchemaTokensEst: Int?
    var frame: FrameInfo?
    var sections: [PromptSection]?
    var autoRecalls: [AnyCodableValue]?

    struct FrameInfo: Codable {
        var tokensEst: Int?
        var text: String?
    }
}

struct TaskOptions: Codable {
    var access: String?
    var maxPerHour: Int?
}

struct TaskRoute: Codable {
    var kind: String
    var model: String?
    var reason: String?
    var app: String?

    var label: String {
        let title = ["chat": "普通聊天", "summary": "聊天摘要", "numbers": "数字统计", "analysis": "分析", "document": "指定资料",
                     "url": "阅读链接", "search": "联网检索", "stats": "消息统计",
                     "approval": "主人确认", "clarify": "需要补充或权限不足", "desktop": "指定应用"]
        return [title[kind] ?? kind, app ?? "", model ?? ""].filter { !$0.isEmpty }.joined(separator: " · ")
    }
}

struct TaskStatus: Codable {
    var access: String
    var pending: Int
    var active: [TaskRoute]
    var budget: Budget
    var last: Last?

    struct Budget: Codable {
        var limit: Int
        var used: Int
    }

    struct Last: Codable {
        var kind: String
        var requestedModel: String
        var actualModel: String
        var elapsedMs: Double
        var state: String
        var delivered: Bool
        var archived: Bool?
    }
}

struct TaskReview: Decodable, Identifiable {
    let id: String
    let chatKey: String
    let userId: String
    let request: String
    let expiresAtMs: Double
    let draft: Draft?

    struct Draft: Decodable {
        let target: String
        let text: String
    }
}

struct TaskReviewResult: Decodable {
    let ok: Bool
    let pending: [TaskReview]?
    let error: String?
}

struct AnyCodableValue: Codable {
    let value: Any

    init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if let v = try? container.decode(Bool.self) { value = v }
        else if let v = try? container.decode(Int.self) { value = v }
        else if let v = try? container.decode(Double.self) { value = v }
        else if let v = try? container.decode(String.self) { value = v }
        else if let v = try? container.decode([AnyCodableValue].self) { value = v.map(\.value) }
        else if let v = try? container.decode([String: AnyCodableValue].self) { value = v.mapValues(\.value) }
        else { value = NSNull() }
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        switch value {
        case let v as Bool: try container.encode(v)
        case let v as Int: try container.encode(v)
        case let v as Double: try container.encode(v)
        case let v as String: try container.encode(v)
        default: try container.encodeNil()
        }
    }

    var prettyString: String {
        if JSONSerialization.isValidJSONObject(value),
           let data = try? JSONSerialization.data(withJSONObject: value, options: [.prettyPrinted, .sortedKeys]),
           let str = String(data: data, encoding: .utf8) {
            return str
        }
        return String(describing: value)
    }
}
