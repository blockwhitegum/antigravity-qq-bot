// Self-contained management UI with no build step.
import { taskPanel, installTaskCenter } from './tasks-ui.mjs';
import { collectionPanel, collectionStyles, installCollections } from './collections-ui.mjs';

export function renderManagementWebUi(defaultChatKey = 'group:123456789') {
  const safeDefault = String(defaultChatKey || '').replace(/[<>"'&]/g, '');
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Antigravity QQ Agent Studio</title>
<style>
  :root {
    --bg: #060911; --panel: rgba(15, 22, 41, 0.72); --panel2: rgba(20, 29, 53, 0.78); --border: rgba(148, 163, 210, 0.16);
    --text: #eef3ff; --muted: #93a4cc; --accent: #38bdf8; --teal: #2dd4bf;
    --indigo: #818cf8; --amber: #fbbf24; --rose: #fb7185; --green: #4ade80;
  }
  * { box-sizing: border-box; }
  html, body { height: 100%; margin: 0; color: var(--text); font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", sans-serif; font-size: 13.5px;
    background:
      radial-gradient(640px 420px at 14% 12%, rgba(99, 102, 241, 0.24), transparent 70%),
      radial-gradient(580px 380px at 84% 18%, rgba(56, 189, 248, 0.20), transparent 70%),
      radial-gradient(520px 420px at 52% 92%, rgba(45, 212, 191, 0.14), transparent 72%),
      var(--bg);
  }
  .shell { display: grid; grid-template-columns: 240px 1fr; height: 100vh; overflow: hidden; }
  .sidebar { background: rgba(9, 13, 26, 0.72); backdrop-filter: blur(22px); -webkit-backdrop-filter: blur(22px); border-right: 1px solid var(--border); display: flex; flex-direction: column; padding: 16px 12px; gap: 6px; }
  .brand { display: flex; align-items: center; gap: 10px; padding: 6px 8px 14px; border-bottom: 1px solid var(--border); margin-bottom: 6px; }
  .logo { width: 32px; height: 32px; border-radius: 9px; background: linear-gradient(135deg, var(--accent), var(--indigo)); display: grid; place-items: center; font-weight: 800; color: #fff; font-size: 14px; }
  .brand-title { font-weight: 700; font-size: 14px; line-height: 1.2; }
  .brand-sub { font-size: 11px; color: var(--muted); }
  .nav-btn { display: flex; align-items: center; gap: 9px; width: 100%; background: transparent; color: var(--muted); border: 1px solid transparent; border-radius: 9px; padding: 9px 11px; cursor: pointer; text-align: left; font-size: 13px; font-weight: 500; transition: all .15s; }
  .nav-btn:hover { background: var(--panel); color: var(--text); }
  .nav-btn.active { background: rgba(56,189,248,.12); color: var(--accent); border-color: rgba(56,189,248,.32); font-weight: 600; }
  .side-footer { margin-top: auto; padding-top: 12px; border-top: 1px solid var(--border); display: flex; flex-direction: column; gap: 8px; }
  .pill { display: inline-flex; align-items: center; gap: 6px; font-size: 11.5px; padding: 4px 9px; border-radius: 999px; background: var(--panel2); border: 1px solid var(--border); color: var(--muted); }
  .dot { width: 7px; height: 7px; border-radius: 50%; background: var(--amber); }
  .dot.ok { background: var(--green); box-shadow: 0 0 8px rgba(74,222,128,.6); }
  .dot.err { background: var(--rose); }

  .main { display: flex; flex-direction: column; overflow: hidden; }
  .topbar { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 12px 20px; border-bottom: 1px solid var(--border); background: rgba(11,16,32,.85); backdrop-filter: blur(8px); }
  .topbar-left { display: flex; align-items: center; gap: 10px; }
  .content { flex: 1; overflow-y: auto; padding: 18px 20px 32px; }
  .tab { display: none; }
  .tab.active { display: block; }

  .grid2 { display: grid; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); gap: 16px; }
  .kpi-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(165px, 1fr)); gap: 12px; margin-bottom: 16px; }
  .kpi { background: var(--panel); backdrop-filter: blur(18px); -webkit-backdrop-filter: blur(18px); border: 1px solid var(--border); box-shadow: inset 0 1px 0 rgba(255,255,255,.06); border-radius: 13px; padding: 13px 14px; }
  .kpi .v { font-size: 22px; font-weight: 700; color: #fff; font-variant-numeric: tabular-nums; }
  .kpi .l { font-size: 11.5px; color: var(--muted); margin-top: 3px; }
  .card { background: var(--panel); backdrop-filter: blur(20px); -webkit-backdrop-filter: blur(20px); border: 1px solid var(--border); box-shadow: inset 0 1px 0 rgba(255,255,255,.07), 0 10px 32px rgba(0,0,0,.22); border-radius: 14px; padding: 16px; margin-bottom: 16px; }
  .card h3 { margin: 0 0 11px; font-size: 13.5px; color: var(--teal); letter-spacing: .03em; display: flex; align-items: center; justify-content: space-between; gap: 8px; }

  input, textarea, select { width: 100%; background: rgba(7, 11, 24, 0.85); color: var(--text); border: 1px solid var(--border); border-radius: 9px; padding: 8px 10px; font-family: inherit; font-size: 13px; outline: none; }
  input:focus, textarea:focus, select:focus { border-color: var(--accent); box-shadow: 0 0 0 3px rgba(56,189,248,.14); }
  textarea { font-family: ui-monospace, "SF Mono", Consolas, monospace; line-height: 1.5; resize: vertical; }
  .btn, button.btn, a.btn { display: inline-flex; align-items: center; justify-content: center; gap: 5px; background: linear-gradient(135deg, #0ea5e9, #6366f1); color: #fff; border: 0; border-radius: 9px; padding: 7px 14px; cursor: pointer; font-weight: 600; font-size: 12.5px; white-space: nowrap; text-decoration: none; }
  .btn:hover, button.btn:hover, a.btn:hover { filter: brightness(1.08); }
  .btn.sec, button.btn.sec, a.btn.sec { background: var(--panel2); border: 1px solid var(--border); color: var(--text); }
  .btn.danger, button.btn.danger { background: rgba(251,113,133,.16); border: 1px solid rgba(251,113,133,.4); color: var(--rose); }
  .qr-frame { width: 224px; height: 224px; margin: 12px auto; border-radius: 16px; background: rgba(255,255,255,.96); padding: 12px; display: grid; place-items: center; box-shadow: 0 12px 36px rgba(56,189,248,.18); }
  .qr-frame img { width: 100%; height: 100%; object-fit: contain; border-radius: 6px; }
  .acct-pill { display: inline-flex; align-items: center; gap: 8px; padding: 6px 10px; border-radius: 10px; background: rgba(255,255,255,.04); border: 1px solid var(--border); color: var(--text); cursor: pointer; font-size: 12px; }
  .acct-pill:hover { border-color: var(--accent); background: rgba(56,189,248,.1); }
  .acct-avatar { width: 26px; height: 26px; border-radius: 50%; object-fit: cover; background: #1e293b; }
  .grp-row { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 9px 12px; border-radius: 10px; background: rgba(8,13,26,.65); border: 1px solid var(--border); margin-bottom: 8px; }
  .row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
  .mt8 { margin-top: 8px; }
  .mt12 { margin-top: 12px; }
  .muted { color: var(--muted); font-size: 12px; }
  .bar { height: 7px; background: #172038; border-radius: 99px; overflow: hidden; margin: 5px 0 10px; }
  .bar > div { height: 100%; background: linear-gradient(90deg, var(--teal), var(--accent)); transition: width .2s; }

  /* Trace Inspector Layout */
  .trace-layout { display: grid; grid-template-columns: 320px 1fr; gap: 14px; min-height: calc(100vh - 130px); }
  .trace-list { background: var(--panel); border: 1px solid var(--border); border-radius: 12px; overflow-y: auto; max-height: calc(100vh - 130px); }
  .trace-item { padding: 11px 13px; border-bottom: 1px solid rgba(35,48,82,.7); cursor: pointer; transition: background .12s; }
  .trace-item:hover { background: var(--panel2); }
  .trace-item.active { background: rgba(56,189,248,.13); border-left: 3px solid var(--accent); }
  .trace-meta { display: flex; justify-content: space-between; font-size: 11px; color: var(--muted); gap: 6px; }
  .trace-title { margin-top: 4px; font-weight: 600; font-size: 12.5px; color: #fff; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .tag { display: inline-block; font-size: 10.5px; padding: 1px 6px; border-radius: 5px; background: #1a2542; color: var(--accent); border: 1px solid rgba(56,189,248,.25); }
  .tag.teal { color: var(--teal); border-color: rgba(45,212,191,.3); }
  .tag.amber { color: var(--amber); border-color: rgba(251,191,36,.3); }
  .tag.rose { color: var(--rose); border-color: rgba(251,113,133,.3); }

  .thought-box { background: #0c1224; border: 1px solid rgba(129,140,248,.35); border-left: 3px solid var(--indigo); border-radius: 9px; padding: 12px 14px; margin-bottom: 10px; white-space: pre-wrap; font-family: ui-monospace, "SF Mono", Consolas, monospace; font-size: 12.5px; line-height: 1.55; color: #dbe5ff; }
  .ctx-section { background: #090e1d; border: 1px solid var(--border); border-radius: 9px; margin-bottom: 8px; overflow: hidden; }
  .ctx-head { padding: 8px 12px; background: #10182f; display: flex; justify-content: space-between; align-items: center; cursor: pointer; font-weight: 600; font-size: 12px; }
  .ctx-body { padding: 10px 12px; white-space: pre-wrap; font-family: ui-monospace, "SF Mono", Consolas, monospace; font-size: 12px; line-height: 1.5; color: #cbd5e1; max-height: 320px; overflow: auto; }
  .tok-strip { display: flex; height: 10px; border-radius: 99px; overflow: hidden; gap: 2px; margin: 8px 0 12px; background: #111930; }
  pre.code { background: #080d1a; border: 1px solid var(--border); border-radius: 8px; padding: 10px 12px; overflow: auto; max-height: 280px; font-size: 12px; line-height: 1.45; white-space: pre-wrap; color: #cbd5e1; margin: 0; }

  .subtabs { display: flex; gap: 6px; margin-bottom: 12px; border-bottom: 1px solid var(--border); padding-bottom: 8px; }
  .subtab { background: transparent; border: 1px solid transparent; color: var(--muted); padding: 5px 11px; border-radius: 7px; cursor: pointer; font-size: 12.5px; }
  .subtab.active { background: var(--panel2); color: #fff; border-color: var(--border); font-weight: 600; }

  .fact-row { padding: 10px 12px; border: 1px solid var(--border); border-radius: 9px; background: #0a1020; margin-bottom: 8px; }
  .fact-row.hist { opacity: .62; border-style: dashed; }
  .member-card { padding: 12px; border: 1px solid var(--border); border-radius: 10px; background: #0a1020; }
  .feed-item { font-family: ui-monospace, "SF Mono", Consolas, monospace; font-size: 12px; padding: 6px 9px; border-bottom: 1px solid rgba(35,48,82,.55); display: flex; gap: 8px; }
  .toast { position: fixed; right: 20px; bottom: 20px; background: #14223d; border: 1px solid var(--accent); color: #fff; padding: 10px 16px; border-radius: 9px; font-size: 13px; box-shadow: 0 10px 30px rgba(0,0,0,.45); opacity: 0; pointer-events: none; transition: opacity .2s; z-index: 99; }
  .toast.show { opacity: 1; }
  @media (max-width: 960px) {
    .shell { grid-template-columns: 1fr; grid-template-rows: auto 1fr; height: 100vh; }
    .sidebar { flex-direction: row; flex-wrap: wrap; align-items: center; gap: 6px; padding: 10px 12px; border-right: 0; border-bottom: 1px solid var(--border); overflow-x: auto; }
    .brand { padding: 0 8px 0 0; border-bottom: 0; margin-bottom: 0; }
    .brand-sub { display: none; }
    .nav-btn { width: auto; padding: 6px 10px; font-size: 12px; white-space: nowrap; }
    .side-footer { margin-top: 0; padding-top: 0; border-top: 0; flex-direction: row; flex-wrap: wrap; margin-left: auto; gap: 6px; }
    .topbar { flex-wrap: wrap; padding: 10px 14px; }
    .trace-layout { grid-template-columns: 1fr; }
    #tab-persona .grid2 { grid-template-columns: 1fr !important; }
  }
  ${collectionStyles}
</style>
</head>
<body>
<div class="shell">
  <aside class="sidebar">
    <div class="brand">
      <div class="logo">QQ</div>
      <div>
        <div class="brand-title">Antigravity QQ Agent</div>
        <div class="brand-sub">Memory-First · Helium Studio</div>
      </div>
    </div>
    <button class="nav-btn active" data-tab="overview" onclick="switchTab('overview')">📊 总览与实时事件</button>
    <button class="nav-btn" data-tab="qqlogin" onclick="switchTab('qqlogin')">🐧 QQ 账号与登录</button>
    <button class="nav-btn" data-tab="traces" onclick="switchTab('traces')">🧠 思考过程与上下文</button>
    <button class="nav-btn" data-tab="memory" onclick="switchTab('memory')">🗂️ 四层记忆管理</button>
    <button class="nav-btn" data-tab="collections" onclick="switchTab('collections')">📚 书库与表情</button>
    <button class="nav-btn" data-tab="persona" onclick="switchTab('persona')">✨ 人格设定工作室</button>
    <button class="nav-btn" data-tab="settings" onclick="switchTab('settings')">⚙️ QQ 与系统配置<span id="taskCount"></span></button>
    <button class="nav-btn" data-tab="simulator" onclick="switchTab('simulator')">🧪 上下文沙盒调试</button>

    <div class="side-footer">
      <div class="pill"><span class="dot" id="dotOneBot"></span><span id="lblOneBot">OneBot 检查中...</span></div>
      <div class="pill"><span class="dot ok"></span><span id="lblModel">gemini-helium-high</span></div>
      <div class="pill"><span class="dot ok"></span><span id="lblTransport">transport: auto</span></div>
    </div>
  </aside>

  <main class="main">
    <header class="topbar">
      <div class="topbar-left">
        <span class="muted">当前会话：</span>
        <input id="chatKey" list="knownChats" value="${safeDefault}" style="width:210px" onchange="refreshAll()" />
        <datalist id="knownChats"></datalist>
        <button class="btn sec" onclick="refreshAll()">刷新数据</button>
        <button class="btn sec" onclick="runSelfCheckNow()">🩺 一键自检</button>
      </div>
      <div class="row">
        <button class="btn sec" onclick="switchTab('qqlogin')">🐧 扫码登录</button>
        <button class="btn sec" onclick="switchTab('settings')">⚙️ QQ 与配置</button>
        <button class="btn sec" onclick="runConsolidate()">🌙 立即睡眠整理记忆</button>
        <button class="btn" onclick="switchTab('persona')">✏️ 编辑人格</button>
      </div>
    </header>

    <div class="content">
      <!-- TAB 1: OVERVIEW -->
      <section class="tab active" id="tab-overview">
        <div class="kpi-grid">
          <div class="kpi"><div class="v" id="kTurns">-</div><div class="l">累计模型回合</div></div>
          <div class="kpi"><div class="v" id="kAvgTok">-</div><div class="l">平均新增输入 Token</div></div>
          <div class="kpi"><div class="v" id="kCachePct">-</div><div class="l">前缀缓存命中率</div></div>
          <div class="kpi"><div class="v" id="kMsgs">-</div><div class="l">归档消息 / 待整理</div></div>
          <div class="kpi"><div class="v" id="kFacts">-</div><div class="l">有效事实 / 历史替代</div></div>
          <div class="kpi"><div class="v" id="kMembers">-</div><div class="l">群友画像 / 已见成员</div></div>
        </div>

        <div class="card" style="margin-bottom:14px">
          <h3>
            <span>🩺 全链路主动自检与自动自愈 (每 60 秒自动巡检 · 0 Token)</span>
            <button class="btn sec" onclick="runSelfCheckNow()">立即自检并自动修复</button>
          </h3>
          <pre class="code" id="selfCheckBox" style="max-height:190px">正在执行首次全链路巡检...</pre>
        </div>

        <div class="grid2">
          <div class="card">
            <h3>实时事件流 (SSE Live Feed) <button class="btn sec" onclick="clearFeed()">清空</button></h3>
            <div id="liveFeed" style="max-height:330px; overflow:auto; background:#080d1a; border:1px solid var(--border); border-radius:8px;">
              <div class="feed-item"><span class="muted">等待实时事件...</span></div>
            </div>
          </div>
          <div class="card">
            <h3>连接与运行态诊断</h3>
            <pre class="code" id="statusJson" style="max-height:330px">加载中...</pre>
          </div>
        </div>
      </section>

      <!-- TAB 1B: NATIVE MACOS HEADLESS NTQQ LOGIN -->
      <section class="tab" id="tab-qqlogin">
        <div class="grid2">
          <div class="card" style="text-align:center">
            <h3>
              <span>🐧 原生 macOS 无头 QQ 扫码登录</span>
              <span class="tag teal" id="ntqqStateTag">检测中...</span>
            </h3>
            <div class="muted" id="ntqqStateText">零 Docker · 免云端签名服 · 免审核直连腾讯 MSF</div>
            <div class="qr-frame" id="ntqqQrFrame">
              <div class="muted" style="color:#475569; padding:12px">点击下方「获取 / 刷新二维码」即可生成登录码</div>
            </div>
            <div class="muted" id="ntqqQrMeta" style="min-height:18px"></div>
            <div class="row" style="justify-content:center; margin-top:10px">
              <button class="btn" onclick="ntqqGetQr()">🔄 获取 / 刷新二维码</button>
              <button class="btn sec" onclick="ntqqAction('/api/ntqq/restart')">🔁 重启内核</button>
              <button class="btn danger" onclick="ntqqAction('/api/ntqq/stop')">⏹ 停止内核</button>
            </div>
            <div id="ntqqQuickList" class="row" style="justify-content:center; margin-top:14px"></div>
          </div>

          <div class="card">
            <h3>
              <span>📡 运行态 &amp; 已加入群一键白名单</span>
              <button class="btn sec" onclick="ntqqRefresh()">刷新状态</button>
            </h3>
            <div id="ntqqProfileBox" class="muted" style="margin-bottom:10px">尚未登录</div>
            <div id="ntqqGroupsBox" style="max-height:220px; overflow:auto; margin-bottom:12px">
              <div class="muted">扫码上线后自动拉取已加入 QQ 群列表，可一键加入白名单。</div>
            </div>
            <h3 style="margin-top:12px"><span>🪵 NTQQ 内核日志</span></h3>
            <pre class="code" id="ntqqLogsBox" style="max-height:180px">等待日志...</pre>
          </div>
        </div>
      </section>

      <!-- TAB 2: THINKING & CONTEXT TRACES -->
      <section class="tab" id="tab-traces">
        <div class="row" style="margin-bottom:12px">
          <select id="traceKindFilter" style="width:170px" onchange="loadTraces()">
            <option value="">全部回合 (聊天+整理)</option>
            <option value="reply">仅群聊回复回合</option>
            <option value="consolidate">仅睡眠记忆整理</option>
          </select>
          <button class="btn sec" onclick="loadTraces()">刷新轨迹</button>
          <span class="muted">提示：展示每轮真实发送给模型的完整上下文分区、Antigravity transcript 中的思考过程 (CoT) 与工具调用链。</span>
        </div>
        <div class="trace-layout">
          <div class="trace-list" id="traceList">
            <div class="trace-item muted">暂无回合记录</div>
          </div>
          <div class="card" style="margin:0; overflow:auto; max-height:calc(100vh - 130px)" id="traceDetail">
            <div class="muted">在左侧点击任意一次回合，即可查看完整「思考过程」、「发送上下文」和「Token 构成」。</div>
          </div>
        </div>
      </section>

      <!-- TAB 3: 4-TIER MEMORY MANAGER -->
      <section class="tab" id="tab-memory">
        <div class="grid2">
          <div class="card">
            <h3>Tier 1A · group_core (群核心记忆 · Hermes 硬上限)</h3>
            <div class="muted" id="groupCoreCap">0 / 1200 chars</div>
            <div class="bar"><div id="groupCoreBar" style="width:0%"></div></div>
            <textarea id="groupCoreInput" style="min-height:110px"></textarea>
            <div class="row mt8">
              <button class="btn" onclick="saveCore('group_core')">保存 group_core</button>
            </div>
          </div>
          <div class="card">
            <h3>Tier 1B · working_notes (短期工作备忘)</h3>
            <div class="muted" id="notesCap">0 / 500 chars</div>
            <div class="bar"><div id="notesBar" style="width:0%"></div></div>
            <textarea id="notesInput" style="min-height:110px"></textarea>
            <div class="row mt8">
              <button class="btn" onclick="saveCore('working_notes')">保存 working_notes</button>
            </div>
          </div>
        </div>

        <div class="card">
          <h3>混合认知召回调试 (CJK FTS5 + 语义向量 + 时间衰减)</h3>
          <div class="row">
            <input id="recallQ" placeholder="输入中文关键词或问题（如：火锅、电子工程、猫、某位群友）" style="flex:1" />
            <label class="row muted" style="gap:4px"><input type="checkbox" id="recallRaw" checked style="width:auto" />含原始聊天</label>
            <label class="row muted" style="gap:4px"><input type="checkbox" id="recallHist" style="width:auto" />含历史替代</label>
            <button class="btn" onclick="doRecall()">立即召回</button>
          </div>
          <pre class="code mt8" id="recallResult" style="max-height:220px">输入查询词测试混合召回...</pre>
        </div>

        <div class="card">
          <h3>
            <span>Tier 2 · 双时态原子事实库 (Mem0 + Graphiti)</span>
            <div class="row">
              <label class="row muted" style="gap:4px"><input type="checkbox" id="showHistFacts" checked onchange="loadMemoryTab()" style="width:auto" />显示已替代历史</label>
              <button class="btn sec" onclick="toggleAddFact()">+ 手动新增事实</button>
            </div>
          </h3>
          <div id="addFactBox" style="display:none; padding:12px; border:1px solid var(--border); border-radius:9px; margin-bottom:12px; background:#090e1d;">
            <div class="row">
              <input id="newFactEntity" placeholder="entity_id (如 user:12345 或 group:123456789)" style="flex:1" />
              <select id="newFactKind" style="width:140px">
                <option value="fact">fact</option>
                <option value="preference">preference</option>
                <option value="event">event</option>
                <option value="impression">impression</option>
                <option value="relationship">relationship</option>
                <option value="episode">episode</option>
              </select>
              <input id="newFactSalience" type="number" step="0.1" min="0.1" max="1" value="0.8" style="width:90px" />
              <input id="newFactSupersede" placeholder="可选: 替代旧事实 ID" style="width:170px" />
            </div>
            <div class="row mt8">
              <input id="newFactContent" placeholder="输入高密度原子事实内容..." style="flex:1" />
              <button class="btn" onclick="submitNewFact()">写入事实</button>
            </div>
          </div>
          <div id="factsContainer" style="max-height:360px; overflow:auto;"></div>
        </div>

        <div class="card">
          <h3>
            <span>💖 好感度与关系状态 (Affinity · 0-100)</span>
            <span class="muted">AI 对话时自动小幅更新 (±5)，支持手动调整关系标签与分值</span>
          </h3>
          <div class="row" style="margin-bottom:10px">
            <input id="affUserId" placeholder="QQ号" style="width:120px" />
            <input id="affDisplayName" placeholder="昵称(可选)" style="width:120px" />
            <input id="affRelation" placeholder="关系标签(如好友/搭档)" style="width:170px" />
            <input id="affMood" placeholder="当前情绪(如开心)" style="width:120px" />
            <input id="affScore" type="number" min="0" max="100" placeholder="分数" style="width:90px" />
            <button class="btn" onclick="saveAffinityForm()">保存设定</button>
          </div>
          <div id="affinityGrid" class="grid2"></div>
        </div>

        <div class="card">
          <h3>
            <span>🗣️ 群黑话与圈内梗词典 (Group Slang)</span>
            <span class="muted">按文本命中自动按需注入，不占用常驻 Token</span>
          </h3>
          <div class="row" style="margin-bottom:10px">
            <input id="slangTerm" placeholder="黑话 / 简称（如：开黑、约饭）" style="width:200px" />
            <input id="slangMeaning" placeholder="释义与用法说明..." style="flex:1" />
            <button class="btn" onclick="submitSlang()">+ 新增黑话</button>
          </div>
          <div id="slangContainer" class="grid2"></div>
        </div>

        <div class="card">
          <h3>群友画像卡 (仅对当前活跃发言者按需注入，节省 Token)</h3>
          <div id="membersGrid" class="grid2"></div>
        </div>
      </section>

      <!-- TAB 4: PERSONA STUDIO -->
      <section class="tab" id="tab-persona">
        <div class="grid2" style="grid-template-columns: 2fr 1fr;">
          <div class="card">
            <h3>
              <span>人格设定编辑器 (persona.md · 保存即热生效)</span>
              <span class="muted" id="personaMetrics">0 字符 · ~0 tokens</span>
            </h3>
            <textarea id="personaEditor" style="min-height:460px" oninput="updatePersonaMetrics()"></textarea>
            <div class="row mt12">
              <button class="btn" onclick="savePersona()">💾 保存并热加载人格</button>
              <button class="btn sec" onclick="loadPersonaTab()">重新读取磁盘</button>
              <span class="muted">每次保存都会自动备份历史版本，支持随时一键回滚；注释块不会消耗 Token。</span>
            </div>
          </div>
          <div class="card">
            <h3>历史版本备份 (一键回滚)</h3>
            <div id="personaHistoryList" style="max-height:480px; overflow:auto;"></div>
          </div>
        </div>
      </section>

      <!-- TAB 5: SETTINGS & MODEL -->
      <section class="tab" id="tab-settings">
        ${taskPanel}
        <div class="card">
          <h3>
            <span>🐧 原生 NTQQ 协议引擎 &amp; 桌面操控 (Computer Use) 实时自检</span>
            <div class="row">
              <button class="btn sec" onclick="refreshCuaHealth()">🔄 重新自检</button>
            </div>
          </h3>
          <div class="grid2">
            <div>
              <div class="row">
                <div style="flex:1">
                  <label class="muted">OneBot 传输模式</label>
                  <select id="cfgTransport" class="mt8">
                    <option value="reverse-ws">reverse-ws（推荐 · 内置原生无头 NTQQ 引擎）</option>
                    <option value="auto">auto（macOS 自动反向 WS，Win 自动 SnowLuma）</option>
                    <option value="forward-ws">forward-ws（Windows SnowLuma 正向 WS+HTTP）</option>
                    <option value="both">both（同时启用）</option>
                  </select>
                </div>
                <div style="width:120px">
                  <label class="muted">反向 WS 端口</label>
                  <input id="cfgReverseWsPort" type="number" min="1024" max="65535" class="mt8" />
                </div>
              </div>
              <div class="row mt12">
                <div style="flex:1">
                  <label class="muted">反向 WS 路径</label>
                  <input id="cfgReverseWsPath" class="mt8" placeholder="/onebot/v11/ws" />
                </div>
              </div>
              <div class="row mt12">
                <button class="btn sec" onclick="switchTab('qqlogin')">🐧 前往「QQ 扫码登录」面板</button>
                <button class="btn sec" onclick="ntqqAction('/api/ntqq/restart')">🔁 重启 NTQQ 内核</button>
              </div>
            </div>
            <div>
              <div class="muted" style="margin-bottom:8px">桌面无障碍操控权限 &amp; 息屏防休眠状态</div>
              <div class="row" style="flex-wrap:wrap; gap:8px">
                <span class="tag" id="tagCuaAx">辅助功能: 检测中...</span>
                <span class="tag" id="tagCuaScreen">录屏权限: 检测中...</span>
                <span class="tag" id="tagKeepAwake">防息屏保活: 未启用</span>
                <span class="tag" id="tagScreenLock">锁屏状态: 未知</span>
              </div>
              <div class="muted mt12" id="cuaHealthHint" style="line-height:1.65">
                内置原生 NTQQ 引擎直连本机反向 WS，无需第三方签名服或 Docker。开启防息屏保活后，将物理屏幕亮度调至 0 也可保持窗口服务器活跃以执行桌面操控。
              </div>
            </div>
          </div>
        </div>

        <div class="grid2">
          <div class="card">
            <h3>🛡️ QQ 白名单、称呼与安全限流</h3>
            <label class="muted">允许群白名单（英文逗号分隔，留空拒绝所有群）</label>
            <input id="cfgAllowGroups" class="mt8" placeholder="例如: 123456789, 987654321" />
            <label class="muted mt12" style="display:block">允许私聊白名单（英文逗号分隔）</label>
            <input id="cfgAllowPrivate" class="mt8" placeholder="留空则仅允许管理员私聊" />
            <label class="muted mt12" style="display:block">群友黑名单（不回复指定 QQ 号消息，即使群内 @ 也不理会，逗号分隔）</label>
            <input id="cfgDenyUsers" class="mt8" placeholder="例如: 111111111, 222222222" />
            <div class="row mt12">
              <div style="flex:1">
                <label class="muted">管理员 QQ (ownerQQ)</label>
                <input id="cfgOwnerQQ" class="mt8" placeholder="你的管理员 QQ 号" />
              </div>
              <div style="flex:1">
                <label class="muted">机器人称呼关键词（逗号分隔）</label>
                <input id="cfgBotNames" class="mt8" placeholder="被叫名字时触发回复" />
              </div>
            </div>
            <div class="row mt12">
              <div style="flex:1">
                <label class="muted">每小时最大唤醒次数</label>
                <input id="cfgMaxWakesHr" type="number" min="1" max="1000" class="mt8" />
              </div>
              <div style="flex:1">
                <label class="muted">每分钟最大发送条数</label>
                <input id="cfgMaxSendsMin" type="number" min="1" max="120" class="mt8" />
              </div>
              <div style="flex:1">
                <label class="muted">活跃跟聊概率 (0~1)</label>
                <input id="cfgActiveProb" type="number" step="0.05" min="0" max="1" class="mt8" />
              </div>
              <div style="flex:1">
                <label class="muted">闲聊插话概率 (0~1)</label>
                <input id="cfgAmbientProb" type="number" step="0.05" min="0" max="1" class="mt8" />
              </div>
            </div>
            <div class="row mt12">
              <label style="display:flex;align-items:center;gap:6px;font-size:12.5px"><input id="cfgPersonaDriven" type="checkbox" style="width:auto" /> 按人格自动调节活跃度</label>
              <label style="display:flex;align-items:center;gap:6px;font-size:12.5px"><input id="cfgProactive" type="checkbox" style="width:auto" /> 允许安静时主动搭话</label>
            </div>
          </div>

          <div class="card">
            <h3>🧠 模型与思考强度</h3>
            <label class="muted">聊天主模型 (推荐 gemini-helium-low：极速回复 · 也可按需调高思考强度)</label>
            <select id="cfgChatModel" class="mt8">
              <option value="gemini-helium-low">gemini-helium-low（推荐 · 极速低思考）</option>
              <option value="gemini-helium-medium">gemini-helium-medium（均衡 · 中等思考）</option>
              <option value="gemini-helium-high">gemini-helium-high（深度 · 高思考低幻觉）</option>
              <option value="gemini-helium-xhigh">gemini-helium-xhigh（极限推理 · 耗时与Token更高）</option>
              <option value="gemini-4-carbon-high">gemini-4-carbon-high</option>
              <option value="gemini-4-neon-high">gemini-4-neon-high</option>
              <option value="flash">flash（别名）</option>
            </select>

            <label class="muted mt12" style="display:block">睡眠记忆整理模型 (推荐 gemini-helium-medium：提炼精准且省配额)</label>
            <select id="cfgConsModel" class="mt8">
              <option value="gemini-helium-medium">gemini-helium-medium（推荐 · 精准低幻觉）</option>
              <option value="gemini-helium-high">gemini-helium-high（最高准确度）</option>
              <option value="gemini-helium-low">gemini-helium-low（轻量省配额）</option>
              <option value="flash_lite">flash_lite（超低成本）</option>
            </select>

            <div class="row mt12">
              <div style="flex:1">
                <label class="muted">单 Episode 最大复用轮数</label>
                <input id="cfgMaxEpTurns" type="number" min="1" max="20" class="mt8" />
              </div>
            </div>
            <div class="row mt12">
              <label style="display:flex;align-items:center;gap:6px;font-size:12.5px"><input id="cfgAllowWebSearch" type="checkbox" style="width:auto" /> 允许联网搜索 (search_web)</label>
              <label style="display:flex;align-items:center;gap:6px;font-size:12.5px"><input id="cfgAllowBrowser" type="checkbox" style="width:auto" /> 允许浏览器访问 (browser)</label>
            </div>
            <div class="row mt8">
              <label style="display:flex;align-items:center;gap:6px;font-size:12.5px"><input id="cfgAllowComputerUse" type="checkbox" style="width:auto" /> 允许桌面无障碍操控 (Computer Use)</label>
              <label style="display:flex;align-items:center;gap:6px;font-size:12.5px"><input id="cfgCuaOwnerGroupAt" type="checkbox" style="width:auto" /> 允许管理员群内 @机器人 触发</label>
            </div>
            <div class="row mt8">
              <label style="display:flex;align-items:center;gap:6px;font-size:12.5px"><input id="cfgKeepDisplayAwake" type="checkbox" style="width:auto" /> 防息屏保活（物理屏幕 0 亮度常黑时不进入系统休眠/自动锁屏）</label>
            </div>
            <div class="muted mt8">完整桌面操控仍限主人私聊和已开启的主人群内 @。独立任务只可操作点名应用，受上方任务权限和桌面总开关限制。</div>
          </div>
        </div>
        <div class="row">
          <button class="btn" onclick="saveSettings()">💾 保存配置并热生效</button>
          <span class="muted">修改白名单、管理员 QQ、模型、称呼、限流与防息屏保活立即热生效；修改反向 WS 端口或路径后重启网关与 NTQQ 内核生效。</span>
        </div>
      </section>

      ${collectionPanel}

      <!-- DRY-RUN CONTEXT SIMULATOR -->
      <section class="tab" id="tab-simulator">
        <div class="card">
          <h3>上下文装配预览 &amp; 记忆沙盒（0 Token 预览真实发给模型的 Prompt）</h3>
          <div class="row">
            <input id="simUserId" value="10001" placeholder="模拟发言者 QQ" style="width:140px" />
            <input id="simSender" value="测试群友" placeholder="发言者昵称" style="width:150px" />
            <input id="simText" placeholder="输入一句模拟群消息，例如：@你 你觉得电子工程和音乐有什么共同点？" style="flex:1" />
            <label><input id="simAt" type="checkbox" style="width:auto" checked /> @ 机器人</label>
            <button class="btn sec" onclick="simPreview(false)">👁️ 仅预览上下文 (0 Token)</button>
            <button class="btn" onclick="simPreview(true)">📥 写入归档并预览</button>
          </div>
          <div id="simOut" class="mt12"></div>
        </div>
      </section>
    </div>
  </main>
</div>
<div class="toast" id="toast"></div>

<script>
const token = new URLSearchParams(location.search).get('token') || '';
let activeTraceId = null;

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function toast(msg) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.classList.add('show');
  setTimeout(() => el.classList.remove('show'), 2600);
}
async function api(path, opts = {}) {
  const res = await fetch(path, {
    ...opts,
    headers: { 'content-type': 'application/json', 'x-qq-control-token': token, ...(opts.headers || {}) }
  });
  return res.json();
}
function getChatKey() { return document.getElementById('chatKey').value.trim(); }
function fmtTime(ms) {
  if (!ms) return '-';
  const d = new Date(ms);
  return d.toLocaleString('zh-CN', { hour12: false });
}

function switchTab(name) {
  document.querySelectorAll('.nav-btn').forEach((b) => b.classList.toggle('active', b.dataset.tab === name));
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.id === 'tab-' + name));
  if (name === 'qqlogin') ntqqRefresh();
  if (name === 'traces') loadTraces();
  if (name === 'memory') loadMemoryTab();
  if (name === 'collections') loadCollections();
  if (name === 'persona') loadPersonaTab();
  if (name === 'settings') loadSettingsTab();
}

const taskCenter = (${installTaskCenter.toString()})(api, toast, refreshAll);
const loadCollections = (${installCollections.toString()})(api, esc, token);

const NTQQ_DIRECT = 'http://127.0.0.1:3191';
let ntqqAllowGroups = [];
async function ntqqApi(path, opts = {}) {
  try {
    const res = await fetch(path, {
      ...opts,
      headers: { 'content-type': 'application/json', 'x-qq-control-token': token, ...(opts.headers || {}) }
    });
    if (res.status !== 404) return await res.json();
  } catch {}
  const res2 = await fetch(NTQQ_DIRECT + path, {
    ...opts,
    headers: { 'content-type': 'application/json', 'x-qq-control-token': token, ...(opts.headers || {}) }
  });
  return res2.json();
}
function renderNtqq(st) {
  if (!st || typeof st !== 'object') return;
  const tag = document.getElementById('ntqqStateTag');
  if (!tag) return;
  const map = {
    online: ['teal', '已在线'],
    qr_ready: ['amber', '待扫码'],
    qr_scanned: ['amber', '已扫码待确认'],
    qr_expired: ['amber', '二维码过期'],
    reconnecting: ['amber', '断线重连中'],
    kicked: ['rose', '登录已失效'],
    logging_in: ['amber', '登录中'],
    session_init: ['amber', '初始化会话'],
    error: ['rose', '异常'],
    unavailable: ['rose', '未找到 QQ.app']
  };
  const pair = map[st.state] || ['', st.state || '未知'];
  tag.className = 'tag ' + pair[0];
  tag.textContent = pair[1];
  document.getElementById('ntqqStateText').textContent = st.stateText || '';

  const frame = document.getElementById('ntqqQrFrame');
  const meta = document.getElementById('ntqqQrMeta');
  if (st.state === 'online' && st.selfUin) {
    frame.innerHTML = '<div style="color:#0f172a;text-align:center"><img src="' + esc(st.avatarUrl || '') + '" style="width:92px;height:92px;border-radius:50%;margin-bottom:8px" /><div style="font-weight:700;font-size:15px">' + esc(st.selfNick || st.selfUin) + '</div><div style="font-size:12px;color:#475569">QQ ' + esc(st.selfUin) + '</div></div>';
    meta.textContent = st.reverseWsConnected ? '🟢 OneBot 反向 WS 已连接 ' + (st.reverseWsUrl || '') : '⏳ 正在连接反向 WS ' + (st.reverseWsUrl || '');
  } else if (st.qr && st.qr.pngDataUrl) {
    frame.innerHTML = '<img src="' + esc(st.qr.pngDataUrl) + '" alt="QQ Login QR" />';
    const left = Math.max(0, Math.round(((st.qr.expireAtMs || 0) - Date.now()) / 1000));
    meta.textContent = '二维码有效剩余约 ' + left + ' 秒 · 扫码后自动连接 ' + (st.reverseWsUrl || '');
  } else {
    frame.innerHTML = '<div class="muted" style="color:#475569;padding:12px">' + esc(st.stateText || '点击下方按钮生成二维码') + '</div>';
    meta.textContent = st.lastError || '';
  }

  const qBox = document.getElementById('ntqqQuickList');
  const accts = st.quickLoginAccounts || [];
  qBox.innerHTML = accts.length === 0 ? '' : '<span class="muted">快速登录：</span>' + accts.map((a) =>
    '<button class="acct-pill" onclick="ntqqQuickLogin(\\'' + esc(a.uin) + '\\')"><img class="acct-avatar" src="' + esc(a.faceUrl || '') + '" /><span>' + esc(a.nickName || a.uin) + ' (' + esc(a.uin) + ')</span></button>'
  ).join('');

  document.getElementById('ntqqProfileBox').textContent = 'QQ.app ' + (st.qqVersion || '-') + ' · PID ' + (st.pid || '-') + ' · RSS ' + (st.rssMb || 0) + ' MB · 反向WS: ' + (st.reverseWsConnected ? '已连' : '未连');
  const gBox = document.getElementById('ntqqGroupsBox');
  const groups = st.groups || [];
  gBox.innerHTML = groups.length === 0
    ? '<div class="muted">扫码上线后自动拉取已加入 QQ 群列表，可一键加入白名单。</div>'
    : groups.map((g) => {
        const enabled = ntqqAllowGroups.includes(String(g.groupId));
        return '<div class="grp-row"><div><strong>' + esc(g.groupName || g.groupId) + '</strong> <span class="muted">(' + esc(g.groupId) + ' · ' + (g.memberCount || 0) + '人)</span></div><button class="btn ' + (enabled ? 'sec' : '') + '" onclick="ntqqToggleGroup(\\'' + esc(g.groupId) + '\\')">' + (enabled ? '✓ 已在白名单' : '+ 加入白名单') + '</button></div>';
      }).join('');

  const logs = st.logs || [];
  document.getElementById('ntqqLogsBox').textContent = logs.slice(-40).map((l) => '[' + new Date(l.tsMs || Date.now()).toLocaleTimeString('zh-CN', { hour12: false }) + '] ' + (l.level || 'info').toUpperCase() + ': ' + l.message).join('\\n') || '等待日志...';
}
async function ntqqRefresh() {
  try {
    const cfgRes = await api('/api/config');
    if (cfgRes?.ok) ntqqAllowGroups = (cfgRes.config?.allow?.groups || []).map(String);
    const st = await ntqqApi('/api/ntqq/status');
    renderNtqq(st);
  } catch (e) {
    document.getElementById('ntqqStateText').textContent = '无法连接 127.0.0.1:3191 原生 NTQQ 守护进程';
  }
}
async function ntqqGetQr() {
  toast('正在请求腾讯登录二维码...');
  const st = await ntqqApi('/api/ntqq/qrcode', { method: 'POST' });
  renderNtqq(st);
}
async function ntqqAction(path) {
  const st = await ntqqApi(path, { method: 'POST' });
  renderNtqq(st);
  toast(st.stateText || '操作已完成');
}
async function ntqqQuickLogin(uin) {
  const st = await ntqqApi('/api/ntqq/quick-login', { method: 'POST', body: JSON.stringify({ uin }) });
  renderNtqq(st);
  toast('正在快速登录 ' + uin);
}
async function ntqqToggleGroup(groupId) {
  const id = String(groupId);
  const next = ntqqAllowGroups.includes(id)
    ? ntqqAllowGroups.filter((x) => x !== id)
    : [...ntqqAllowGroups, id];
  const r = await api('/api/config', { method: 'POST', body: JSON.stringify({ allow: { groups: next } }) });
  if (r?.ok) {
    ntqqAllowGroups = next;
    toast(next.includes(id) ? '已加入群白名单: ' + id : '已移出群白名单: ' + id);
    ntqqRefresh();
    refreshAll();
  }
}

async function refreshAll() {
  const ck = getChatKey();
  const st = await api('/api/status?chatKey=' + encodeURIComponent(ck));
  taskCenter.render(st.runtime?.tasks);
  const ob = st.onebot || {};
  const online = Boolean(ob.reverseWsConnected || ob.forwardWsConnected);
  const dot = document.getElementById('dotOneBot');
  dot.className = 'dot ' + (online ? 'ok' : '');
  document.getElementById('lblOneBot').textContent = ob.reverseWsConnected
    ? 'OneBot 反向WS 已连'
    : (ob.forwardWsConnected ? 'OneBot 正向WS 已连' : 'OneBot 等待连接');
  document.getElementById('lblModel').textContent = st.runtime?.model || 'gemini-helium-high';
  document.getElementById('lblTransport').textContent = 'mode: ' + (ob.transport || 'auto');

  const knownList = st.knownChats || [];
  const dl = document.getElementById('knownChats');
  dl.innerHTML = knownList.map((c) => '<option value="' + esc(c) + '"></option>').join('');
  const ckInput = document.getElementById('chatKey');
  if (ckInput && ckInput.value === 'group:123456789' && knownList.length > 0 && !knownList.includes('group:123456789')) {
    ckInput.value = st.activeChatKey || knownList[0];
  }

  if (Array.isArray(st.recentEvents) && st.recentEvents.length > 0) {
    const feedEl = document.getElementById('liveFeed');
    if (feedEl && feedEl.textContent.includes('等待实时事件')) {
      feedEl.innerHTML = st.recentEvents.slice().reverse().map((ev) =>
        '<div class="feed-item"><span class="muted">' + esc(fmtTime(ev.tsMs)) + '</span><span class="tag">' + esc(ev.type) + '</span><span>' + esc(ev.summary) + '</span></div>'
      ).join('');
    }
  }

  const mem = st.memory || {};
  const t = mem.telemetry || {};
  document.getElementById('kTurns').textContent = t.turns ?? 0;
  document.getElementById('kAvgTok').textContent = t.avgPromptTokensEst ?? 0;
  const uncachedTot = Number(t.totalPromptTokensEst || 0);
  const cachedTot = Number(t.totalCachedTokensEst || 0);
  const ctxTot = uncachedTot + cachedTot;
  const pctVal = Number.isFinite(Number(t.cacheHitRatePct))
    ? Math.min(100, Math.max(0, Math.round(Number(t.cacheHitRatePct))))
    : (ctxTot > 0 ? Math.min(100, Math.max(0, Math.round((cachedTot / ctxTot) * 100))) : 0);
  document.getElementById('kCachePct').textContent = pctVal + '%';
  document.getElementById('kMsgs').textContent = (mem.messages?.total ?? 0) + ' / ' + (mem.messages?.unconsolidated ?? 0);
  document.getElementById('kFacts').textContent = (mem.memories?.valid ?? 0) + ' / ' + (mem.memories?.historical ?? 0);
  document.getElementById('kMembers').textContent = (mem.members?.profiled ?? 0) + ' / ' + (mem.members?.seen ?? 0);
  document.getElementById('statusJson').textContent = JSON.stringify({ onebot: st.onebot, runtime: st.runtime, router: st.router }, null, 2);
  renderSelfCheckReport(st.selfCheck);

  if (document.getElementById('tab-memory').classList.contains('active')) loadMemoryTab();
  if (document.getElementById('tab-traces').classList.contains('active')) loadTraces();
}

function renderSelfCheckReport(sc) {
  const el = document.getElementById('selfCheckBox');
  if (!el) return;
  if (!sc || !Array.isArray(sc.checks)) {
    el.textContent = '等待 60 秒自动巡检或点击右上角「立即自检并自动修复」...';
    return;
  }
  const iconOf = (s) => s === 'ok' ? '✅' : (s === 'action_required' ? '🔑' : (s === 'warn' ? '⚠️' : '❌'));
  const lines = [
    '状态总览: ' + (sc.overall || 'unknown').toUpperCase() + '  |  巡检时间: ' + fmtTime(sc.tsMs) + '  |  ' + (sc.summary || ''),
  ];
  if (Array.isArray(sc.healedActions) && sc.healedActions.length > 0) {
    lines.push('自动修复: ' + sc.healedActions.join('；'));
  }
  for (const c of sc.checks) {
    lines.push(iconOf(c.status) + ' [' + c.title + '] ' + c.detail);
  }
  el.textContent = lines.join('\\n');
}

async function runSelfCheckNow() {
  toast('正在执行 5 层全链路自检与自动修复...');
  const sc = await api('/api/selfcheck', { method: 'POST', body: JSON.stringify({ autoHeal: true }) });
  renderSelfCheckReport(sc);
  await refreshAll();
  await ntqqRefresh();
  toast(sc.overall === 'healthy' ? '✅ 全链路 5 项自检全部通过！' : ('自检结果: ' + (sc.summary || sc.overall)));
}

async function loadTraces() {
  const ck = getChatKey();
  const kind = document.getElementById('traceKindFilter').value;
  const q = new URLSearchParams({ limit: '50' });
  if (ck) q.set('chatKey', ck);
  if (kind) q.set('kind', kind);
  const res = await api('/api/traces?' + q.toString());
  const list = res.traces || [];
  const box = document.getElementById('traceList');
  if (list.length === 0) {
    box.innerHTML = '<div class="trace-item muted">当前会话还没有回合轨迹。群聊触发一次回复或运行睡眠整理后会出现在这里。</div>';
    return;
  }
  box.innerHTML = list.map((tr) => {
    const tok = Number(tr.actualInputTokens ?? tr.estPromptTokens ?? 0);
    const cache = Number(tr.actualCacheReadTokens ?? tr.estCachedTokens ?? 0);
    const denom = tok + cache;
    const cPct = denom > 0 ? Math.min(100, Math.max(0, Math.round((cache / denom) * 100))) : 0;
    return '<div class="trace-item ' + (tr.id === activeTraceId ? 'active' : '') + '" onclick="openTrace(\\'' + esc(tr.id) + '\\')">' +
      '<div class="trace-meta"><span><span class="tag ' + (tr.kind === 'consolidate' ? 'amber' : 'teal') + '">' + esc(tr.kind) + '</span> #' + tr.turnIndex + (tr.reusedEpisode ? ' · DELTA' : ' · NEW') + '</span><span>' + esc(fmtTime(tr.tsMs)) + '</span></div>' +
      '<div class="trace-title">' + esc(tr.triggerSummary || tr.chatKey) + '</div>' +
      '<div class="trace-meta mt8"><span>' + esc(tr.model) + '</span><span>in:' + tok + ' + cache:' + cache + ' (' + cPct + '%) · ' + tr.thinkingCount + ' 思考</span></div>' +
    '</div>';
  }).join('');
  if (!activeTraceId && list[0]) openTrace(list[0].id);
}

async function openTrace(id) {
  activeTraceId = id;
  document.querySelectorAll('.trace-item').forEach((el) => el.classList.remove('active'));
  const res = await api('/api/traces/' + encodeURIComponent(id));
  if (!res.ok || !res.trace) return;
  const tr = res.trace;
  const tokIn = Number(tr.actualInputTokens ?? tr.estPromptTokens ?? 0);
  const tokCache = Number(tr.actualCacheReadTokens ?? tr.estCachedTokens ?? 0);
  const detailDenom = tokIn + tokCache;
  const detailPct = detailDenom > 0 ? Math.min(100, Math.max(0, Math.round((tokCache / detailDenom) * 100))) : 0;
  const tokOut = tr.actualOutputTokens ?? '-';
  const isReal = tr.actualInputTokens != null;
  const colors = ['#38bdf8', '#818cf8', '#2dd4bf', '#fbbf24', '#4ade80', '#fb7185'];
  const totalSecTok = (tr.promptSections || []).reduce((a, s) => a + (s.tokensEst || 0), 0) || 1;
  const stripHtml = (tr.promptSections || []).map((s, idx) => {
    const w = Math.max(4, Math.round(((s.tokensEst || 1) / totalSecTok) * 100));
    return '<div title="' + esc(s.name) + ': ' + s.tokensEst + ' tok" style="width:' + w + '%;background:' + colors[idx % colors.length] + '"></div>';
  }).join('');

  const thoughtsHtml = (tr.thinking && tr.thinking.length > 0)
    ? tr.thinking.map((th, i) =>
        '<div class="thought-box"><div class="muted" style="margin-bottom:6px">思考步骤 #' + (i + 1) + ' · ' + esc(th.model || tr.model) + ' · in:' + (th.inputTokens || 0) + ' cache:' + (th.cacheReadTokens || 0) + ' out:' + (th.outputTokens || 0) + '</div>' + esc(th.thinking) + '</div>'
      ).join('')
    : '<div class="muted" style="padding:12px">本轮未从 Antigravity transcript 捕获到思考块（可能是离线模拟或模型未输出 thinking）。</div>';

  const sectionsHtml = (tr.promptSections || []).map((s, idx) =>
    '<div class="ctx-section"><div class="ctx-head" onclick="this.nextElementSibling.style.display=this.nextElementSibling.style.display===\\'none\\'?\\'block\\':\\'none\\'"><span><span style="color:' + colors[idx % colors.length] + '">●</span> [' + esc(s.name) + ']</span><span class="muted">' + s.chars + ' 字符 · ~' + s.tokensEst + ' tok</span></div><div class="ctx-body">' + esc(s.content) + '</div></div>'
  ).join('');

  const toolsHtml = (tr.toolCalls && tr.toolCalls.length > 0)
    ? tr.toolCalls.map((tc) => '<div class="fact-row"><div><span class="tag">' + esc(tc.name) + '</span> <span class="muted">step #' + tc.stepIndex + '</span></div><pre class="code mt8">' + esc(JSON.stringify(tc.args, null, 2)) + '</pre></div>').join('')
    : '<div class="muted">本轮无记录到的工具调用。</div>';

  document.getElementById('traceDetail').innerHTML =
    '<div class="row" style="justify-content:space-between;margin-bottom:10px">' +
      '<div><strong>' + esc(tr.chatKey) + '</strong> <span class="tag">' + esc(tr.model) + '</span> <span class="tag teal">' + (tr.reusedEpisode ? '复用 Episode #' + tr.turnIndex : '新 Episode #1') + '</span></div>' +
      '<div class="muted">' + esc(fmtTime(tr.tsMs)) + ' · 耗时 ' + tr.latencyMs + 'ms</div>' +
    '</div>' +
    '<div class="kpi-grid" style="margin-bottom:10px">' +
      '<div class="kpi"><div class="v">' + tokIn + '</div><div class="l">' + (isReal ? '新增输入 Token (未缓存)' : '估算新增输入 Token') + '</div></div>' +
      '<div class="kpi"><div class="v">' + tokCache + ' (' + detailPct + '%)</div><div class="l">' + (isReal ? '前缀缓存命中' : '估算缓存前缀') + '</div></div>' +
      '<div class="kpi"><div class="v">' + tokOut + '</div><div class="l">输出 Token</div></div>' +
      '<div class="kpi"><div class="v">' + (tr.conversationId ? tr.conversationId.slice(0, 8) : '-') + '</div><div class="l">Antigravity 会话 ID</div></div>' +
    '</div>' +
    '<div class="tok-strip">' + stripHtml + '</div>' +
    '<div class="subtabs">' +
      '<button class="subtab active" onclick="showTracePane(this, \\'pane-think\\')">🧠 思考过程 (' + (tr.thinking?.length || 0) + ')</button>' +
      '<button class="subtab" onclick="showTracePane(this, \\'pane-ctx\\')">📦 发送上下文 (' + (tr.promptSections?.length || 0) + ' 段)</button>' +
      '<button class="subtab" onclick="showTracePane(this, \\'pane-tools\\')">🔧 工具调用 (' + (tr.toolCalls?.length || 0) + ')</button>' +
      '<button class="subtab" onclick="showTracePane(this, \\'pane-raw\\')">📄 原始 Prompt</button>' +
    '</div>' +
    '<div id="pane-think" class="trace-pane">' + thoughtsHtml + '</div>' +
    '<div id="pane-ctx" class="trace-pane" style="display:none">' + sectionsHtml + '</div>' +
    '<div id="pane-tools" class="trace-pane" style="display:none">' + toolsHtml + '</div>' +
    '<div id="pane-raw" class="trace-pane" style="display:none"><pre class="code" style="max-height:420px">' + esc(tr.promptSent) + '</pre></div>';
}

function showTracePane(btn, paneId) {
  btn.parentElement.querySelectorAll('.subtab').forEach((b) => b.classList.remove('active'));
  btn.classList.add('active');
  document.querySelectorAll('.trace-pane').forEach((p) => { p.style.display = p.id === paneId ? 'block' : 'none'; });
}

async function loadMemoryTab() {
  const ck = getChatKey();
  const showHist = document.getElementById('showHistFacts').checked;
  const data = await api('/api/memory/overview?chatKey=' + encodeURIComponent(ck) + '&includeHistorical=' + (showHist ? '1' : '0'));
  const gc = data.coreBlocks?.group_core || { content: '', chars: 0, maxChars: 1200 };
  const wn = data.coreBlocks?.working_notes || { content: '', chars: 0, maxChars: 500 };

  document.getElementById('groupCoreInput').value = gc.content || '';
  document.getElementById('groupCoreCap').textContent = gc.chars + ' / ' + gc.maxChars + ' 字符';
  document.getElementById('groupCoreBar').style.width = Math.min(100, Math.round((gc.chars / Math.max(1, gc.maxChars)) * 100)) + '%';

  document.getElementById('notesInput').value = wn.content || '';
  document.getElementById('notesCap').textContent = wn.chars + ' / ' + wn.maxChars + ' 字符';
  document.getElementById('notesBar').style.width = Math.min(100, Math.round((wn.chars / Math.max(1, wn.maxChars)) * 100)) + '%';

  const facts = data.facts || [];
  document.getElementById('factsContainer').innerHTML = facts.length === 0
    ? '<div class="muted">暂无长期事实记录。</div>'
    : facts.map((f) =>
        '<div class="fact-row ' + (f.validUntilMs ? 'hist' : '') + '">' +
          '<div class="row" style="justify-content:space-between">' +
            '<div><span class="tag">' + esc(f.kind) + '</span> <span class="tag teal">' + esc(f.entityId || 'group') + '</span> ' +
              (f.validUntilMs ? '<span class="tag rose">已替代 → ' + esc(f.supersededBy || 'forgotten') + '</span>' : '<span class="tag">有效</span>') +
              ' <span class="muted">ID: ' + esc(f.id) + ' · 权重 ' + f.salience + ' · 召回 ' + f.accessCount + ' 次</span></div>' +
            (f.validUntilMs ? '' : '<button class="btn danger" onclick="forgetFact(\\'' + esc(f.id) + '\\')">遗忘</button>') +
          '</div>' +
          '<div class="mt8">' + esc(f.content) + '</div>' +
        '</div>'
      ).join('');

  const affinities = data.affinities || [];
  document.getElementById('affinityGrid').innerHTML = affinities.length === 0
    ? '<div class="muted">暂无好感度记录。</div>'
    : affinities.map((a) => {
        const sc = Number(a.score ?? 50);
        const pct = Math.max(0, Math.min(100, sc));
        return '<div class="member-card">' +
          '<div class="row" style="justify-content:space-between">' +
            '<strong>' + esc(a.displayName || '成员') + ' <span class="muted">(u' + esc(a.userId) + ')</span></strong>' +
            '<div class="row" style="gap:6px">' +
              '<span class="tag">' + esc(a.stage || '亲近') + '</span>' +
              (a.relationLabel ? '<span class="tag">' + esc(a.relationLabel) + '</span>' : '') +
              '<span class="tag">情绪:' + esc(a.mood || '平静') + '</span>' +
              '<strong>' + Math.round(sc) + '/100</strong>' +
            '</div>' +
          '</div>' +
          '<div class="bar mt8"><div style="width:' + pct + '%"></div></div>' +
          '<div class="row mt8" style="justify-content:space-between">' +
            '<span class="muted">互动 ' + (a.interactionCount || 0) + ' 次' + (a.lastReason ? ' · ' + esc(a.lastReason) : '') + '</span>' +
            '<div class="row" style="gap:6px">' +
              '<button class="btn sec" onclick="adjustAffinity(\\'' + esc(a.userId) + '\\', -5)">-5</button>' +
              '<button class="btn sec" onclick="adjustAffinity(\\'' + esc(a.userId) + '\\', 5)">+5</button>' +
            '</div>' +
          '</div>' +
        '</div>';
      }).join('');

  const slangList = data.slang || [];
  const slangBox = document.getElementById('slangContainer');
  if (slangBox) {
    slangBox.innerHTML = slangList.length === 0
      ? '<div class="muted">暂无群黑话记录。</div>'
      : slangList.map((s) =>
          '<div class="fact-row">' +
            '<div class="row" style="justify-content:space-between">' +
              '<strong>' + esc(s.term) + '</strong>' +
              '<button class="btn danger" onclick="deleteSlangItem(\\'' + esc(s.term) + '\\')">删除</button>' +
            '</div>' +
            '<div class="muted mt8">' + esc(s.meaning || '') + '</div>' +
          '</div>'
        ).join('');
  }

  const members = data.members || [];
  document.getElementById('membersGrid').innerHTML = members.length === 0
    ? '<div class="muted">暂未观察到群成员。</div>'
    : members.map((m) =>
        '<div class="member-card">' +
          '<div class="row" style="justify-content:space-between"><strong>' + esc(m.displayName || '群友') + ' <span class="muted">(u' + esc(m.userId) + ')</span></strong><span class="muted">消息数 ' + m.msgCount + '</span></div>' +
          '<textarea id="card-' + esc(m.userId) + '" class="mt8" style="min-height:68px" placeholder="编写该群友的紧凑画像卡（<=240字）...">' + esc(m.cardText || '') + '</textarea>' +
          '<div class="row mt8"><button class="btn sec" onclick="saveMemberCard(\\'' + esc(m.userId) + '\\', \\'' + esc(m.displayName || '') + '\\')">保存画像</button></div>' +
        '</div>'
      ).join('');
}

async function saveCore(blockName) {
  const content = document.getElementById(blockName === 'group_core' ? 'groupCoreInput' : 'notesInput').value;
  const r = await api('/api/memory/mutate', {
    method: 'POST',
    body: JSON.stringify({ chat_key: getChatKey(), action: 'set_core_block', block_name: blockName, mode: 'replace', content })
  });
  toast(r.ok ? '已保存 ' + blockName : '失败: ' + (r.message || r.error));
  loadMemoryTab();
}
function toggleAddFact() {
  const b = document.getElementById('addFactBox');
  b.style.display = b.style.display === 'none' ? 'block' : 'none';
}
async function submitNewFact() {
  const r = await api('/api/memory/mutate', {
    method: 'POST',
    body: JSON.stringify({
      chat_key: getChatKey(),
      action: 'upsert_fact',
      entity_id: document.getElementById('newFactEntity').value.trim() || getChatKey(),
      kind: document.getElementById('newFactKind').value,
      salience: Number(document.getElementById('newFactSalience').value) || 0.8,
      supersede_id: document.getElementById('newFactSupersede').value.trim() || undefined,
      content: document.getElementById('newFactContent').value.trim()
    })
  });
  toast(r.ok ? '已写入事实 (' + r.action + ')' : '写入失败: ' + r.error);
  if (r.ok) {
    document.getElementById('newFactContent').value = '';
    loadMemoryTab();
  }
}
async function forgetFact(id) {
  const r = await api('/api/memory/mutate', { method: 'POST', body: JSON.stringify({ chat_key: getChatKey(), action: 'forget_fact', memory_id: id }) });
  toast(r.ok ? '已将事实标记为历史失效' : '操作失败');
  loadMemoryTab();
}
async function saveMemberCard(userId, displayName) {
  const content = document.getElementById('card-' + userId).value;
  const r = await api('/api/memory/mutate', {
    method: 'POST',
    body: JSON.stringify({ chat_key: getChatKey(), action: 'set_speaker_card', user_id: userId, display_name: displayName, content })
  });
  toast(r.ok ? '已更新群友画像' : '保存失败: ' + (r.message || r.error));
  loadMemoryTab();
}
async function adjustAffinity(userId, delta) {
  const r = await api('/api/memory/mutate', {
    method: 'POST',
    body: JSON.stringify({ chat_key: getChatKey(), action: 'set_affinity', user_id: userId, delta, reason: 'WebUI 快捷调整' })
  });
  toast(r.ok ? '已调整好感度 (' + (delta > 0 ? '+' : '') + delta + ')' : '调整失败: ' + (r.error || ''));
  loadMemoryTab();
}
async function saveAffinityForm() {
  const userId = document.getElementById('affUserId').value.trim();
  if (!userId) return toast('请先输入 QQ 号');
  const scoreRaw = document.getElementById('affScore').value.trim();
  const payload = {
    chat_key: getChatKey(),
    action: 'set_affinity',
    user_id: userId,
    display_name: document.getElementById('affDisplayName').value.trim() || undefined,
    relation_label: document.getElementById('affRelation').value.trim() || undefined,
    mood: document.getElementById('affMood').value.trim() || undefined,
    set_score: scoreRaw !== '' ? Number(scoreRaw) : undefined,
    reason: 'WebUI 手动设定'
  };
  const r = await api('/api/memory/mutate', { method: 'POST', body: JSON.stringify(payload) });
  toast(r.ok ? '已保存好感度设定' : '保存失败: ' + (r.error || ''));
  loadMemoryTab();
}
async function submitSlang() {
  const term = document.getElementById('slangTerm').value.trim();
  const meaning = document.getElementById('slangMeaning').value.trim();
  if (!term || !meaning) return toast('请填写黑话词条和释义');
  const r = await api('/api/memory/mutate', {
    method: 'POST',
    body: JSON.stringify({ chat_key: getChatKey(), action: 'upsert_slang', term, meaning })
  });
  toast(r.ok ? '已保存黑话: ' + term : '保存失败: ' + (r.error || ''));
  if (r.ok) {
    document.getElementById('slangTerm').value = '';
    document.getElementById('slangMeaning').value = '';
    loadMemoryTab();
  }
}
async function deleteSlangItem(term) {
  const r = await api('/api/memory/mutate', {
    method: 'POST',
    body: JSON.stringify({ chat_key: getChatKey(), action: 'delete_slang', term })
  });
  toast(r.ok ? '已删除黑话: ' + term : '删除失败');
  loadMemoryTab();
}
async function doRecall() {
  const r = await api('/api/memory/recall', {
    method: 'POST',
    body: JSON.stringify({
      chat_key: getChatKey(),
      query: document.getElementById('recallQ').value.trim(),
      include_raw_messages: document.getElementById('recallRaw').checked,
      include_historical: document.getElementById('recallHist').checked,
      limit: 8
    })
  });
  document.getElementById('recallResult').textContent = JSON.stringify(r, null, 2);
}
async function runConsolidate() {
  const r = await api('/api/memory/consolidate', { method: 'POST', body: JSON.stringify({ chatKey: getChatKey() }) });
  toast('睡眠整理完成: ' + (r.runs?.length || 0) + ' 个会话已处理');
  refreshAll();
}

function updatePersonaMetrics() {
  const raw = document.getElementById('personaEditor').value;
  const clean = raw.replace(/<!--[\\s\\S]*?-->/g, '').trim();
  const est = Math.ceil(clean.length * 0.65);
  document.getElementById('personaMetrics').textContent = clean.length + ' 有效字符 · ~' + est + ' tokens';
}
async function loadPersonaTab() {
  const res = await api('/api/persona');
  if (res.ok) {
    document.getElementById('personaEditor').value = res.rawContent ?? res.content ?? '';
    updatePersonaMetrics();
    const list = res.backups || [];
    document.getElementById('personaHistoryList').innerHTML = list.length === 0
      ? '<div class="muted">暂无历史备份（保存修改后自动生成）。</div>'
      : list.map((b) =>
          '<div class="fact-row"><div style="font-size:12px">' + esc(b.name) + '</div><div class="row mt8"><span class="muted">' + b.size + ' bytes</span><button class="btn sec" onclick="restorePersona(\\'' + esc(b.name) + '\\')">加载到编辑器</button></div></div>'
        ).join('');
  }
}
async function savePersona() {
  const content = document.getElementById('personaEditor').value;
  const r = await api('/api/persona', { method: 'POST', body: JSON.stringify({ content }) });
  toast(r.ok ? '人格已保存，下一轮自动热加载生效' : '保存失败: ' + r.error);
  loadPersonaTab();
}
async function restorePersona(name) {
  const r = await api('/api/persona/backup?name=' + encodeURIComponent(name));
  if (r.ok && r.content != null) {
    document.getElementById('personaEditor').value = r.content;
    updatePersonaMetrics();
    toast('已载入备份内容，点击“保存并热加载人格”生效');
  }
}

async function refreshCuaHealth() {
  const axTag = document.getElementById('tagCuaAx');
  const scrTag = document.getElementById('tagCuaScreen');
  const kaTag = document.getElementById('tagKeepAwake');
  const lkTag = document.getElementById('tagScreenLock');
  const hint = document.getElementById('cuaHealthHint');
  if (!axTag) return;
  try {
    const res = await fetch('/api/cua/status?force=1', {
      headers: { 'content-type': 'application/json', 'x-qq-control-token': token }
    });
    if (!res.ok) {
      axTag.className = 'tag amber';
      axTag.textContent = '辅助功能: 自检失败';
      return;
    }
    const d = await res.json();
    const hs = d?.helperStatus || {};
    const axOk = hs?.permissions?.accessibility === true;
    const scrOk = hs?.permissions?.screenRecording === true;
    const locked = hs?.display?.screenLocked === true;
    const asleep = hs?.display?.asleep === true;
    const kaActive = d?.keepAwakeActive === true;
    axTag.className = 'tag ' + (axOk ? 'teal' : 'rose');
    axTag.textContent = '辅助功能: ' + (axOk ? '已授权' : (d.helperInstalled ? '未授权' : '未安装 Helper'));
    scrTag.className = 'tag ' + (scrOk ? 'teal' : 'rose');
    scrTag.textContent = '录屏权限: ' + (scrOk ? '已授权' : (d.helperInstalled ? '未授权' : '未安装 Helper'));
    kaTag.className = 'tag ' + (kaActive ? 'teal' : (d?.keepDisplayAwake ? 'amber' : ''));
    kaTag.textContent = '防息屏保活: ' + (kaActive ? ('运行中 PID ' + (d.keepAwakePid || '')) : (d?.keepDisplayAwake ? '待启动' : '未启用'));
    lkTag.className = 'tag ' + (locked ? 'rose' : (asleep ? 'amber' : 'teal'));
    lkTag.textContent = '锁屏状态: ' + (locked ? '已锁屏 (CUA 不可用)' : (asleep ? '显示休眠 (将自动唤醒)' : '桌面已解锁'));
    if (hint && hs?.error) hint.textContent = 'CUA 自检提示: ' + hs.error;
  } catch {
    axTag.className = 'tag amber';
    axTag.textContent = '辅助功能: 自检暂不可用';
  }
}

async function loadSettingsTab() {
  const r = await api('/api/config');
  if (!r.ok) return;
  const c = r.config;
  taskCenter.load(c.runtime?.tasks);
  document.getElementById('cfgChatModel').value = c.runtime?.model || 'gemini-helium-low';
  document.getElementById('cfgConsModel').value = c.runtime?.consolidatorModel || 'gemini-helium-medium';
  document.getElementById('cfgMaxEpTurns').value = c.runtime?.maxEpisodeTurns ?? 6;
  document.getElementById('cfgAllowWebSearch').checked = c.runtime?.allowWebSearch !== false;
  document.getElementById('cfgAllowBrowser').checked = c.runtime?.allowBrowser !== false;
  document.getElementById('cfgAllowComputerUse').checked = c.runtime?.allowComputerUse === true;
  document.getElementById('cfgCuaOwnerGroupAt').checked = c.runtime?.computerUseAllowOwnerGroupAt !== false;
  document.getElementById('cfgKeepDisplayAwake').checked = c.runtime?.keepDisplayAwake === true;
  document.getElementById('cfgTransport').value = c.onebot?.transport || 'reverse-ws';
  document.getElementById('cfgReverseWsPort').value = c.onebot?.reverseWs?.port ?? 3021;
  document.getElementById('cfgReverseWsPath').value = c.onebot?.reverseWs?.path || '/onebot/v11/ws';
  document.getElementById('cfgAllowGroups').value = (c.allow?.groups || []).join(', ');
  document.getElementById('cfgAllowPrivate').value = (c.allow?.private || []).join(', ');
  document.getElementById('cfgDenyUsers').value = (c.deny?.users || []).join(', ');
  document.getElementById('cfgOwnerQQ').value = c.ownerQQ || '';
  document.getElementById('cfgBotNames').value = (c.botNames || []).join(', ');
  document.getElementById('cfgMaxWakesHr').value = c.social?.rateLimit?.maxWakesPerHour ?? 240;
  document.getElementById('cfgMaxSendsMin').value = c.social?.rateLimit?.maxSendsPerMinute ?? 32;
  document.getElementById('cfgActiveProb').value = c.social?.activeReplyProbability ?? 0.85;
  document.getElementById('cfgAmbientProb').value = c.social?.ambientReplyProbability ?? 0.38;
  document.getElementById('cfgPersonaDriven').checked = c.social?.personaDrivenEngagement !== false;
  document.getElementById('cfgProactive').checked = c.social?.proactiveEnabled === true;
  refreshCuaHealth();
}
async function saveSettings() {
  const splitIds = (v) => String(v || '').split(/[,;\\s]+/).map((s) => s.trim()).filter(Boolean);
  const revPort = Number(document.getElementById('cfgReverseWsPort').value) || 3021;
  const revPath = document.getElementById('cfgReverseWsPath').value.trim() || '/onebot/v11/ws';
  const patch = {
    ownerQQ: document.getElementById('cfgOwnerQQ').value.trim(),
    botNames: splitIds(document.getElementById('cfgBotNames').value),
    allow: {
      groups: splitIds(document.getElementById('cfgAllowGroups').value),
      private: splitIds(document.getElementById('cfgAllowPrivate').value)
    },
    deny: {
      users: splitIds(document.getElementById('cfgDenyUsers').value)
    },
    onebot: {
      transport: document.getElementById('cfgTransport').value,
      reverseWs: {
        port: revPort,
        path: revPath
      }
    },
    runtime: {
      tasks: taskCenter.patch(),
      model: document.getElementById('cfgChatModel').value,
      consolidatorModel: document.getElementById('cfgConsModel').value,
      maxEpisodeTurns: Number(document.getElementById('cfgMaxEpTurns').value) || 6,
      allowWebSearch: document.getElementById('cfgAllowWebSearch').checked,
      allowBrowser: document.getElementById('cfgAllowBrowser').checked,
      allowComputerUse: document.getElementById('cfgAllowComputerUse').checked,
      computerUseAllowOwnerGroupAt: document.getElementById('cfgCuaOwnerGroupAt').checked,
      keepDisplayAwake: document.getElementById('cfgKeepDisplayAwake').checked
    },
    social: {
      personaDrivenEngagement: document.getElementById('cfgPersonaDriven').checked,
      proactiveEnabled: document.getElementById('cfgProactive').checked,
      activeReplyProbability: Number(document.getElementById('cfgActiveProb').value),
      ambientReplyProbability: Number(document.getElementById('cfgAmbientProb').value),
      rateLimit: {
        maxWakesPerHour: Number(document.getElementById('cfgMaxWakesHr').value) || 240,
        maxSendsPerMinute: Number(document.getElementById('cfgMaxSendsMin').value) || 32
      }
    }
  };
  const r = await api('/api/config', { method: 'POST', body: JSON.stringify(patch) });
  toast(r.ok ? '配置已保存并热生效' : '保存失败: ' + r.error);
  loadSettingsTab();
  refreshAll();
}

async function simPreview(persist) {
  const r = await api('/api/simulator/preview', {
    method: 'POST',
    body: JSON.stringify({
      chatKey: getChatKey(),
      userId: document.getElementById('simUserId').value.trim() || '10001',
      senderName: document.getElementById('simSender').value.trim() || '测试群友',
      content: document.getElementById('simText').value.trim(),
      atSelf: document.getElementById('simAt').checked,
      persist
    })
  });
  if (!r.ok) { toast('失败: ' + r.error); return; }
  document.getElementById('simOut').innerHTML =
    '<div class="tag">' + esc(taskCenter.desc(r.task)) + '</div><p class="muted">仅预览，不会执行任务。下方是普通聊天的上下文对照。</p>' +
    '<div class="muted" style="margin-bottom:8px">总估算 Token: <strong>' + r.frame.tokensEst + '</strong> (+ ~' + r.toolSchemaTokensEst + ' 工具 Schema) · 自动预召回命中: ' + (r.autoRecalls?.length || 0) + ' 条</div>' +
    (r.sections || []).map((s) =>
      '<div class="ctx-section"><div class="ctx-head"><span>[' + esc(s.name) + ']</span><span class="muted">' + s.chars + ' 字符 · ~' + s.tokensEst + ' tok</span></div><div class="ctx-body">' + esc(s.content) + '</div></div>'
    ).join('');
  if (persist) refreshAll();
}

function appendFeed(evt) {
  const box = document.getElementById('liveFeed');
  if (box.firstElementChild?.textContent?.includes('等待实时事件')) box.innerHTML = '';
  const row = document.createElement('div');
  row.className = 'feed-item';
  row.innerHTML = '<span class="muted">' + esc(new Date(evt.tsMs || Date.now()).toLocaleTimeString('zh-CN', { hour12: false })) + '</span><span class="tag">' + esc(evt.type) + '</span><span>' + esc(evt.summary || JSON.stringify(evt.data || {})) + '</span>';
  box.prepend(row);
  while (box.children.length > 80) box.lastElementChild.remove();
}
function clearFeed() { document.getElementById('liveFeed').innerHTML = ''; }

function connectSse() {
  try {
    const es = new EventSource('/api/events?token=' + encodeURIComponent(token));
    es.onmessage = (e) => {
      try {
        const evt = JSON.parse(e.data);
        appendFeed(evt);
        if (['turn_done', 'message_in', 'task_start', 'turn_error', 'task_review'].includes(evt.type)) refreshAll();
      } catch {}
    };
  } catch {}
}

function connectNtqqSse(direct = false) {
  try {
    const base = direct ? NTQQ_DIRECT : '';
    const es = new EventSource(base + '/api/ntqq/events?token=' + encodeURIComponent(token));
    es.addEventListener('status', (e) => {
      try { renderNtqq(JSON.parse(e.data)); } catch {}
    });
    es.addEventListener('log', () => {
      if (document.getElementById('tab-qqlogin')?.classList.contains('active')) ntqqRefresh();
    });
    es.onerror = () => {
      es.close();
      if (!direct) setTimeout(() => connectNtqqSse(true), 1200);
    };
  } catch {}
}

refreshAll();
ntqqRefresh();
connectSse();
connectNtqqSse(false);
</script>
</body>
</html>`;
}
