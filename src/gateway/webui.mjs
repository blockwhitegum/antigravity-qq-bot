// Full-featured 6-tab Antigravity QQ-Agent Management WebUI (zero build step, self-contained HTML/CSS/JS).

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
    --bg: #080c16; --panel: #0f1629; --panel2: #141d35; --border: #233052;
    --text: #e8eefc; --muted: #8a9bc2; --accent: #38bdf8; --teal: #2dd4bf;
    --indigo: #818cf8; --amber: #fbbf24; --rose: #fb7185; --green: #4ade80;
  }
  * { box-sizing: border-box; }
  html, body { height: 100%; margin: 0; background: var(--bg); color: var(--text); font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", sans-serif; font-size: 13.5px; }
  .shell { display: grid; grid-template-columns: 236px 1fr; height: 100vh; overflow: hidden; }
  .sidebar { background: #0b1020; border-right: 1px solid var(--border); display: flex; flex-direction: column; padding: 16px 12px; gap: 6px; }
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

  .grid2 { display: grid; grid-template-columns: repeat(auto-fit, minmax(360px, 1fr)); gap: 16px; }
  .kpi-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(165px, 1fr)); gap: 12px; margin-bottom: 16px; }
  .kpi { background: var(--panel); border: 1px solid var(--border); border-radius: 11px; padding: 13px 14px; }
  .kpi .v { font-size: 22px; font-weight: 700; color: #fff; font-variant-numeric: tabular-nums; }
  .kpi .l { font-size: 11.5px; color: var(--muted); margin-top: 3px; }
  .card { background: var(--panel); border: 1px solid var(--border); border-radius: 12px; padding: 16px; margin-bottom: 16px; }
  .card h3 { margin: 0 0 11px; font-size: 13.5px; color: var(--teal); letter-spacing: .03em; display: flex; align-items: center; justify-content: space-between; gap: 8px; }

  input, textarea, select { width: 100%; background: #080d1a; color: var(--text); border: 1px solid var(--border); border-radius: 8px; padding: 8px 10px; font-family: inherit; font-size: 13px; outline: none; }
  input:focus, textarea:focus, select:focus { border-color: var(--accent); }
  textarea { font-family: ui-monospace, "SF Mono", Consolas, monospace; line-height: 1.5; resize: vertical; }
  button.btn { background: linear-gradient(135deg, #0ea5e9, #6366f1); color: #fff; border: 0; border-radius: 8px; padding: 7px 14px; cursor: pointer; font-weight: 600; font-size: 12.5px; white-space: nowrap; }
  button.btn:hover { filter: brightness(1.08); }
  button.btn.sec { background: var(--panel2); border: 1px solid var(--border); color: var(--text); }
  button.btn.danger { background: rgba(251,113,133,.16); border: 1px solid rgba(251,113,133,.4); color: var(--rose); }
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
  @media (max-width: 900px) {
    .shell { grid-template-columns: 1fr; }
    .sidebar { display: none; }
    .trace-layout { grid-template-columns: 1fr; }
  }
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
    <button class="nav-btn" data-tab="traces" onclick="switchTab('traces')">🧠 思考过程与上下文</button>
    <button class="nav-btn" data-tab="memory" onclick="switchTab('memory')">🗂️ 四层记忆管理</button>
    <button class="nav-btn" data-tab="persona" onclick="switchTab('persona')">✨ 人格设定工作室</button>
    <button class="nav-btn" data-tab="settings" onclick="switchTab('settings')">⚙️ 模型与系统配置</button>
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
      </div>
      <div class="row">
        <button class="btn sec" onclick="runConsolidate()">🌙 立即睡眠整理记忆</button>
        <button class="btn" onclick="switchTab('persona')">✏️ 编辑人格</button>
      </div>
    </header>

    <div class="content">
      <!-- TAB 1: OVERVIEW -->
      <section class="tab active" id="tab-overview">
        <div class="kpi-grid">
          <div class="kpi"><div class="v" id="kTurns">-</div><div class="l">累计模型回合</div></div>
          <div class="kpi"><div class="v" id="kAvgTok">-</div><div class="l">平均输入 Token</div></div>
          <div class="kpi"><div class="v" id="kCachePct">-</div><div class="l">前缀缓存命中率</div></div>
          <div class="kpi"><div class="v" id="kMsgs">-</div><div class="l">归档消息 / 待整理</div></div>
          <div class="kpi"><div class="v" id="kFacts">-</div><div class="l">有效事实 / 历史替代</div></div>
          <div class="kpi"><div class="v" id="kMembers">-</div><div class="l">群友画像 / 已见成员</div></div>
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
        <div class="grid2">
          <div class="card">
            <h3>模型与思考强度 (低幻觉推荐配置)</h3>
            <label class="muted">聊天主模型 (推荐 gemini-helium-high：低幻觉与响应速度最佳平衡)</label>
            <select id="cfgChatModel" class="mt8">
              <option value="gemini-helium-high">gemini-helium-high（推荐 · 高思考低幻觉）</option>
              <option value="gemini-helium-medium">gemini-helium-medium（更快 · 中等思考）</option>
              <option value="gemini-helium-xhigh">gemini-helium-xhigh（极限推理 · 耗时与Token更高）</option>
              <option value="gemini-helium-low">gemini-helium-low（极速 · 低思考）</option>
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
              <div style="flex:1">
                <label class="muted">OneBot 传输模式</label>
                <select id="cfgTransport" class="mt8">
                  <option value="auto">auto（macOS 自动反向 WS，Win 自动 SnowLuma）</option>
                  <option value="reverse-ws">reverse-ws（macOS 原生 Lagrange.OneBot / NapCat）</option>
                  <option value="forward-ws">forward-ws（Windows SnowLuma 正向 WS+HTTP）</option>
                  <option value="both">both（同时启用）</option>
                </select>
              </div>
            </div>
          </div>

          <div class="card">
            <h3>白名单、社交防抖与安全限流</h3>
            <label class="muted">允许群白名单（英文逗号分隔，留空拒绝所有群）</label>
            <input id="cfgAllowGroups" class="mt8" placeholder="例如: 123456789" />
            <label class="muted mt12" style="display:block">允许私聊白名单（英文逗号分隔）</label>
            <input id="cfgAllowPrivate" class="mt8" placeholder="留空则不接私聊" />
            <div class="row mt12">
              <div style="flex:1">
                <label class="muted">管理员 QQ (ownerQQ)</label>
                <input id="cfgOwnerQQ" class="mt8" />
              </div>
              <div style="flex:1">
                <label class="muted">机器人称呼关键词（逗号分隔）</label>
                <input id="cfgBotNames" class="mt8" placeholder="用于被叫名字时唤醒" />
              </div>
            </div>
            <div class="row mt12">
              <div style="flex:1">
                <label class="muted">每小时最大唤醒次数</label>
                <input id="cfgMaxWakesHr" type="number" min="1" max="200" class="mt8" />
              </div>
              <div style="flex:1">
                <label class="muted">每分钟最大发送条数</label>
                <input id="cfgMaxSendsMin" type="number" min="1" max="30" class="mt8" />
              </div>
              <div style="flex:1">
                <label class="muted">活跃跟聊概率 (0~1)</label>
                <input id="cfgActiveProb" type="number" step="0.05" min="0" max="1" class="mt8" />
              </div>
            </div>
          </div>
        </div>
        <div class="row">
          <button class="btn" onclick="saveSettings()">💾 保存配置并热重载</button>
          <span class="muted">修改白名单、模型、称呼和限流立即热生效；修改 OneBot 端口/传输模式需重启 Sidecar。</span>
        </div>
      </section>

      <!-- TAB 6: DRY-RUN CONTEXT SIMULATOR -->
      <section class="tab" id="tab-simulator">
        <div class="card">
          <h3>上下文装配预览 &amp; 记忆沙盒（0 Token 预览真实发给模型的 Prompt）</h3>
          <div class="row">
            <input id="simUserId" value="10001" placeholder="模拟发言者 QQ" style="width:140px" />
            <input id="simSender" value="测试群友" placeholder="发言者昵称" style="width:150px" />
            <input id="simText" placeholder="输入一句模拟群消息，例如：@你 你觉得电子工程和音乐有什么共同点？" style="flex:1" />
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
  if (name === 'traces') loadTraces();
  if (name === 'memory') loadMemoryTab();
  if (name === 'persona') loadPersonaTab();
  if (name === 'settings') loadSettingsTab();
}

async function refreshAll() {
  const ck = getChatKey();
  const st = await api('/api/status?chatKey=' + encodeURIComponent(ck));
  const ob = st.onebot || {};
  const online = Boolean(ob.reverseWsConnected || ob.forwardWsConnected);
  const dot = document.getElementById('dotOneBot');
  dot.className = 'dot ' + (online ? 'ok' : '');
  document.getElementById('lblOneBot').textContent = ob.reverseWsConnected
    ? 'OneBot 反向WS 已连'
    : (ob.forwardWsConnected ? 'OneBot 正向WS 已连' : 'OneBot 等待连接');
  document.getElementById('lblModel').textContent = st.runtime?.model || 'gemini-helium-high';
  document.getElementById('lblTransport').textContent = 'mode: ' + (ob.transport || 'auto');

  const dl = document.getElementById('knownChats');
  dl.innerHTML = (st.knownChats || []).map((c) => '<option value="' + esc(c) + '"></option>').join('');

  const mem = st.memory || {};
  const t = mem.telemetry || {};
  document.getElementById('kTurns').textContent = t.turns ?? 0;
  document.getElementById('kAvgTok').textContent = t.avgPromptTokensEst ?? 0;
  const pct = t.totalPromptTokensEst > 0 ? Math.round((t.totalCachedTokensEst / t.totalPromptTokensEst) * 100) + '%' : '0%';
  document.getElementById('kCachePct').textContent = pct;
  document.getElementById('kMsgs').textContent = (mem.messages?.total ?? 0) + ' / ' + (mem.messages?.unconsolidated ?? 0);
  document.getElementById('kFacts').textContent = (mem.memories?.valid ?? 0) + ' / ' + (mem.memories?.historical ?? 0);
  document.getElementById('kMembers').textContent = (mem.members?.profiled ?? 0) + ' / ' + (mem.members?.seen ?? 0);
  document.getElementById('statusJson').textContent = JSON.stringify({ onebot: st.onebot, runtime: st.runtime, router: st.router }, null, 2);

  if (document.getElementById('tab-memory').classList.contains('active')) loadMemoryTab();
  if (document.getElementById('tab-traces').classList.contains('active')) loadTraces();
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
    const tok = tr.actualInputTokens ?? tr.estPromptTokens;
    const cache = tr.actualCacheReadTokens ?? tr.estCachedTokens;
    const cPct = tok > 0 ? Math.round((cache / tok) * 100) : 0;
    return '<div class="trace-item ' + (tr.id === activeTraceId ? 'active' : '') + '" onclick="openTrace(\\'' + esc(tr.id) + '\\')">' +
      '<div class="trace-meta"><span><span class="tag ' + (tr.kind === 'consolidate' ? 'amber' : 'teal') + '">' + esc(tr.kind) + '</span> #' + tr.turnIndex + (tr.reusedEpisode ? ' · DELTA' : ' · NEW') + '</span><span>' + esc(fmtTime(tr.tsMs)) + '</span></div>' +
      '<div class="trace-title">' + esc(tr.triggerSummary || tr.chatKey) + '</div>' +
      '<div class="trace-meta mt8"><span>' + esc(tr.model) + '</span><span>' + tok + ' tok (cache ' + cPct + '%) · ' + tr.thinkingCount + ' 思考</span></div>' +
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
  const tokIn = tr.actualInputTokens ?? tr.estPromptTokens;
  const tokCache = tr.actualCacheReadTokens ?? tr.estCachedTokens;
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
      '<div class="kpi"><div class="v">' + tokIn + '</div><div class="l">' + (isReal ? '真实输入 Token' : '估算输入 Token') + '</div></div>' +
      '<div class="kpi"><div class="v">' + tokCache + '</div><div class="l">' + (isReal ? '真实缓存命中' : '估算缓存前缀') + '</div></div>' +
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

async function loadSettingsTab() {
  const r = await api('/api/config');
  if (!r.ok) return;
  const c = r.config;
  document.getElementById('cfgChatModel').value = c.runtime?.model || 'gemini-helium-high';
  document.getElementById('cfgConsModel').value = c.runtime?.consolidatorModel || 'gemini-helium-medium';
  document.getElementById('cfgMaxEpTurns').value = c.runtime?.maxEpisodeTurns ?? 6;
  document.getElementById('cfgTransport').value = c.onebot?.transport || 'auto';
  document.getElementById('cfgAllowGroups').value = (c.allow?.groups || []).join(', ');
  document.getElementById('cfgAllowPrivate').value = (c.allow?.private || []).join(', ');
  document.getElementById('cfgOwnerQQ').value = c.ownerQQ || '';
  document.getElementById('cfgBotNames').value = (c.botNames || []).join(', ');
  document.getElementById('cfgMaxWakesHr').value = c.social?.rateLimit?.maxWakesPerHour ?? 12;
  document.getElementById('cfgMaxSendsMin').value = c.social?.rateLimit?.maxSendsPerMinute ?? 4;
  document.getElementById('cfgActiveProb').value = c.social?.activeReplyProbability ?? 0.35;
}
async function saveSettings() {
  const splitIds = (v) => String(v || '').split(/[,;\\s]+/).map((s) => s.trim()).filter(Boolean);
  const patch = {
    ownerQQ: document.getElementById('cfgOwnerQQ').value.trim(),
    botNames: splitIds(document.getElementById('cfgBotNames').value),
    allow: {
      groups: splitIds(document.getElementById('cfgAllowGroups').value),
      private: splitIds(document.getElementById('cfgAllowPrivate').value)
    },
    onebot: { transport: document.getElementById('cfgTransport').value },
    runtime: {
      model: document.getElementById('cfgChatModel').value,
      consolidatorModel: document.getElementById('cfgConsModel').value,
      maxEpisodeTurns: Number(document.getElementById('cfgMaxEpTurns').value) || 6
    },
    social: {
      activeReplyProbability: Number(document.getElementById('cfgActiveProb').value),
      rateLimit: {
        maxWakesPerHour: Number(document.getElementById('cfgMaxWakesHr').value) || 12,
        maxSendsPerMinute: Number(document.getElementById('cfgMaxSendsMin').value) || 4
      }
    }
  };
  const r = await api('/api/config', { method: 'POST', body: JSON.stringify(patch) });
  toast(r.ok ? '配置已保存并热生效' : '保存失败: ' + r.error);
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
      persist
    })
  });
  if (!r.ok) { toast('失败: ' + r.error); return; }
  document.getElementById('simOut').innerHTML =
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
        if (evt.type === 'turn_done' || evt.type === 'message_in') refreshAll();
      } catch {}
    };
  } catch {}
}

refreshAll();
connectSse();
</script>
</body>
</html>`;
}
