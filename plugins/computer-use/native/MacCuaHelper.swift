import Foundation
import AppKit
import ApplicationServices
import Carbon.HIToolbox
import CoreGraphics
import ImageIO
import IOKit.pwr_mgt
import UniformTypeIdentifiers
import ScreenCaptureKit

// Magic tag placed on synthetic CGEvents so our physical Esc kill-switch never self-triggers.
private let CUA_EVENT_MAGIC: Int64 = 0x4147435541 // "AGCUA"

private let BLOCKED_BUNDLE_IDS: Set<String> = [
    "com.apple.keychainaccess",
    "com.apple.Passwords",
    "com.1password.1password",
    "com.agilebits.onepassword7",
    "com.bitwarden.desktop",
    "org.keepassxc.keepassxc",
    "com.apple.SecurityAgent",
]

private let INTERACTIVE_ROLES: Set<String> = [
    "AXButton", "AXTextField", "AXTextArea", "AXSecureTextField",
    "AXCheckBox", "AXRadioButton", "AXPopUpButton", "AXComboBox",
    "AXMenuButton", "AXMenuItem", "AXMenuBarItem", "AXLink",
    "AXSlider", "AXStepper", "AXSwitch", "AXTab", "AXRow", "AXCell",
    "AXDisclosureTriangle", "AXIncrementor", "AXSearchField",
    "AXColorWell", "AXDateField", "AXSegmentedControl", "AXListItem",
]

private let CONTAINER_ROLES: Set<String> = [
    "AXApplication", "AXWindow", "AXSheet", "AXDrawer", "AXGroup",
    "AXScrollArea", "AXSplitGroup", "AXTabGroup", "AXToolbar",
    "AXWebArea", "AXList", "AXOutline", "AXTable", "AXMenu",
    "AXMenuBar", "AXLayoutArea", "AXLayoutItem", "AXPopover",
    "AXDialog", "AXGenericElement", "AXSection", "AXNavigation",
    "AXMain", "AXLandmarkMain", "AXLandmarkNavigation", "AXForm",
]

// MARK: - Thread-safe Cancel State & Physical Esc Kill-Switch

final class CancelManager {
    static let shared = CancelManager()
    private let lock = NSLock()
    private var _cancelled = false
    private var _cancelledAtMs: Int64 = 0
    private var _tapActive = false
    private var eventTap: CFMachPort?

    var isCancelled: Bool {
        lock.lock()
        defer { lock.unlock() }
        return _cancelled
    }

    var cancelledAtMs: Int64 {
        lock.lock()
        defer { lock.unlock() }
        return _cancelledAtMs
    }

    var tapActive: Bool {
        lock.lock()
        defer { lock.unlock() }
        return _tapActive
    }

    func triggerCancel() {
        lock.lock()
        _cancelled = true
        _cancelledAtMs = Int64(Date().timeIntervalSince1970 * 1000)
        lock.unlock()
    }

    func reset() {
        lock.lock()
        _cancelled = false
        _cancelledAtMs = 0
        lock.unlock()
    }

    func installEscTap() {
        let mask = CGEventMask(1 << CGEventType.keyDown.rawValue)
        let callback: CGEventTapCallBack = { _, type, event, _ in
            if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
                if let tap = CancelManager.shared.eventTap {
                    CGEvent.tapEnable(tap: tap, enable: true)
                }
                return Unmanaged.passUnretained(event)
            }
            if type == .keyDown {
                let keyCode = event.getIntegerValueField(.keyboardEventKeycode)
                let userData = event.getIntegerValueField(.eventSourceUserData)
                if keyCode == Int64(kVK_Escape) && userData != CUA_EVENT_MAGIC {
                    CancelManager.shared.triggerCancel()
                }
            }
            return Unmanaged.passUnretained(event)
        }
        guard let tap = CGEvent.tapCreate(
            tap: .cgSessionEventTap,
            place: .headInsertEventTap,
            options: .listenOnly,
            eventsOfInterest: mask,
            callback: callback,
            userInfo: nil
        ) else {
            return
        }
        self.eventTap = tap
        let runLoopSource = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, tap, 0)
        CFRunLoopAddSource(CFRunLoopGetMain(), runLoopSource, .commonModes)
        CGEvent.tapEnable(tap: tap, enable: true)
        lock.lock()
        _tapActive = true
        lock.unlock()
    }
}

// MARK: - AX Element Ref Cache

final class AxRefStore {
    static let shared = AxRefStore()
    private let lock = NSLock()
    private var refs: [String: (element: AXUIElement, pid: pid_t, role: String, bundleId: String)] = [:]
    private var counter = 0

    func reset() {
        lock.lock()
        refs.removeAll()
        counter = 0
        lock.unlock()
    }

    func put(element: AXUIElement, pid: pid_t, role: String, bundleId: String) -> String {
        lock.lock()
        defer { lock.unlock() }
        counter += 1
        let id = "e\(counter)"
        refs[id] = (element, pid, role, bundleId)
        return id
    }

    func get(_ id: String) -> (element: AXUIElement, pid: pid_t, role: String, bundleId: String)? {
        lock.lock()
        defer { lock.unlock() }
        return refs[id]
    }
}

// MARK: - Accessibility Helpers

private func axAttr(_ elem: AXUIElement, _ attr: String) -> AnyObject? {
    var value: CFTypeRef?
    let err = AXUIElementCopyAttributeValue(elem, attr as CFString, &value)
    guard err == .success, let v = value else { return nil }
    return v
}

private func axString(_ elem: AXUIElement, _ attr: String) -> String? {
    guard let val = axAttr(elem, attr) else { return nil }
    if let s = val as? String { return s }
    if let num = val as? NSNumber { return num.stringValue }
    return nil
}

private func axBool(_ elem: AXUIElement, _ attr: String) -> Bool? {
    guard let val = axAttr(elem, attr) else { return nil }
    if let b = val as? Bool { return b }
    if let num = val as? NSNumber { return num.boolValue }
    return nil
}

private func axFrame(_ elem: AXUIElement) -> CGRect? {
    guard let posObj = axAttr(elem, kAXPositionAttribute),
          let sizeObj = axAttr(elem, kAXSizeAttribute),
          CFGetTypeID(posObj) == AXValueGetTypeID(),
          CFGetTypeID(sizeObj) == AXValueGetTypeID() else {
        return nil
    }
    var pt = CGPoint.zero
    var sz = CGSize.zero
    guard AXValueGetValue(posObj as! AXValue, .cgPoint, &pt),
          AXValueGetValue(sizeObj as! AXValue, .cgSize, &sz) else {
        return nil
    }
    return CGRect(origin: pt, size: sz)
}

private func axActions(_ elem: AXUIElement) -> [String] {
    var names: CFArray?
    guard AXUIElementCopyActionNames(elem, &names) == .success,
          let arr = names as? [String] else {
        return []
    }
    return arr
}

private func isBlockedApp(_ app: NSRunningApplication) -> Bool {
    if let bid = app.bundleIdentifier, BLOCKED_BUNDLE_IDS.contains(bid) {
        return true
    }
    return false
}

private func resolveTargetApp(appName: String?, bundleId: String?, pid: Int?) -> NSRunningApplication? {
    if let p = pid, p > 0 {
        return NSRunningApplication(processIdentifier: pid_t(p))
    }
    if let bid = bundleId, !bid.isEmpty {
        let lower = bid.lowercased()
        if let exact = NSWorkspace.shared.runningApplications.first(where: { ($0.bundleIdentifier ?? "").lowercased() == lower }) {
            return exact
        }
    }
    if let name = appName, !name.isEmpty {
        let lower = name.lowercased()
        let apps = NSWorkspace.shared.runningApplications.filter { $0.activationPolicy != .prohibited }
        if let exact = apps.first(where: { ($0.localizedName ?? "").lowercased() == lower }) {
            return exact
        }
        if let partial = apps.first(where: {
            ($0.localizedName ?? "").lowercased().contains(lower) ||
            ($0.bundleIdentifier ?? "").lowercased().contains(lower)
        }) {
            return partial
        }
    }
    return NSWorkspace.shared.frontmostApplication
}

private func truncateStr(_ s: String, maxLen: Int = 140) -> String {
    let cleaned = s.replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression)
        .trimmingCharacters(in: .whitespacesAndNewlines)
    if cleaned.count <= maxLen { return cleaned }
    return String(cleaned.prefix(maxLen)) + "…"
}

// MARK: - Display Power & Lock State

private func queryDisplayPowerState() -> (count: Int, asleep: Bool, screenLocked: Bool) {
    var activeCount: UInt32 = 0
    _ = CGGetActiveDisplayList(0, nil, &activeCount)
    let mainId = CGMainDisplayID()
    let asleep = (CGDisplayIsAsleep(mainId) != 0)
    var screenLocked = false
    if let session = CGSessionCopyCurrentDictionary() as? [String: Any] {
        if let lockedBool = session["CGSSessionScreenIsLocked"] as? Bool {
            screenLocked = lockedBool
        } else if let lockedNum = session["CGSSessionScreenIsLocked"] as? NSNumber {
            screenLocked = lockedNum.boolValue
        }
    }
    return (Int(activeCount), asleep, screenLocked)
}

private func declareDisplayUserActivity() {
    var assertionId: IOPMAssertionID = 0
    let ret = IOPMAssertionDeclareUserActivity(
        "Antigravity CUA Display Wake" as CFString,
        kIOPMUserActiveLocal,
        &assertionId
    )
    usleep(550_000)
    if ret == kIOReturnSuccess && assertionId != 0 {
        IOPMAssertionRelease(assertionId)
    }
}

// MARK: - Core Actions

private func handleStatus(params: [String: Any]) -> [String: Any] {
    if (params["reset_cancel"] as? Bool) == true {
        CancelManager.shared.reset()
    }
    let axTrusted = AXIsProcessTrusted()
    let screenGranted = CGPreflightScreenCaptureAccess()
    let disp = queryDisplayPowerState()
    let front = NSWorkspace.shared.frontmostApplication
    let mainBounds = CGDisplayBounds(CGMainDisplayID())
    let scale = NSScreen.main?.backingScaleFactor ?? 2.0
    let runningApps: [[String: Any]] = NSWorkspace.shared.runningApplications
        .filter { $0.activationPolicy == .regular }
        .prefix(30)
        .map { app in
            [
                "name": app.localizedName ?? "",
                "bundleId": app.bundleIdentifier ?? "",
                "pid": Int(app.processIdentifier),
                "active": app.isActive,
                "hidden": app.isHidden,
            ]
        }

    return [
        "ok": true,
        "permissions": [
            "accessibility": axTrusted,
            "screenRecording": screenGranted,
            "secureInputActive": IsSecureEventInputEnabled(),
        ],
        "display": [
            "count": disp.count,
            "asleep": disp.asleep,
            "screenLocked": disp.screenLocked,
        ],
        "helperPath": CommandLine.arguments.first ?? "",
        "escKillSwitch": [
            "tapActive": CancelManager.shared.tapActive,
            "cancelled": CancelManager.shared.isCancelled,
            "cancelledAtMs": CancelManager.shared.cancelledAtMs,
        ],
        "screen": [
            "width": Int(mainBounds.width),
            "height": Int(mainBounds.height),
            "scale": Double(scale),
        ],
        "frontmostApp": [
            "name": front?.localizedName ?? "",
            "bundleId": front?.bundleIdentifier ?? "",
            "pid": Int(front?.processIdentifier ?? 0),
        ],
        "runningApps": runningApps,
    ]
}

private func handleListWindows(params: [String: Any]) -> [String: Any] {
    let filterApp = (params["app"] as? String)?.lowercased() ?? ""
    let onScreenOnly = (params["on_screen_only"] as? Bool) ?? true
    let options: CGWindowListOption = onScreenOnly
        ? [.optionOnScreenOnly, .excludeDesktopElements]
        : [.optionAll, .excludeDesktopElements]

    guard let rawList = CGWindowListCopyWindowInfo(options, kCGNullWindowID) as? [[String: Any]] else {
        return ["ok": false, "error": "Failed to query CGWindowListCopyWindowInfo"]
    }

    let frontPid = NSWorkspace.shared.frontmostApplication?.processIdentifier ?? -1
    var results: [[String: Any]] = []
    for win in rawList {
        let layer = (win[kCGWindowLayer as String] as? Int) ?? 0
        if layer != 0 { continue }
        let pid = (win[kCGWindowOwnerPID as String] as? Int) ?? 0
        let ownerName = (win[kCGWindowOwnerName as String] as? String) ?? ""
        let title = (win[kCGWindowName as String] as? String) ?? ""
        let winId = (win[kCGWindowNumber as String] as? Int) ?? 0
        guard let boundsDict = win[kCGWindowBounds as String] as? [String: Any] else { continue }
        let x = Int((boundsDict["X"] as? Double) ?? 0)
        let y = Int((boundsDict["Y"] as? Double) ?? 0)
        let w = Int((boundsDict["Width"] as? Double) ?? 0)
        let h = Int((boundsDict["Height"] as? Double) ?? 0)
        if w < 40 || h < 24 { continue }

        let appObj = NSRunningApplication(processIdentifier: pid_t(pid))
        let bundleId = appObj?.bundleIdentifier ?? ""
        if BLOCKED_BUNDLE_IDS.contains(bundleId) { continue }

        if !filterApp.isEmpty {
            let match = ownerName.lowercased().contains(filterApp) ||
                bundleId.lowercased().contains(filterApp) ||
                title.lowercased().contains(filterApp)
            if !match { continue }
        }

        results.append([
            "windowId": winId,
            "pid": pid,
            "app": ownerName,
            "bundleId": bundleId,
            "title": truncateStr(title, maxLen: 120),
            "frontmost": pid == Int(frontPid),
            "bounds": ["x": x, "y": y, "w": w, "h": h],
        ])
        if results.count >= 40 { break }
    }

    return [
        "ok": true,
        "count": results.count,
        "windows": results,
    ]
}

private func handleAxTree(params: [String: Any]) -> [String: Any] {
    if !AXIsProcessTrusted() {
        return [
            "ok": false,
            "error": "Accessibility permission not granted. Please enable MacCuaHelper in System Settings -> Privacy & Security -> Accessibility.",
            "needsPermission": "accessibility",
            "helperPath": CommandLine.arguments.first ?? "",
        ]
    }

    let appName = params["app"] as? String
    let bundleIdParam = params["bundle_id"] as? String
    var pidParam = params["pid"] as? Int
    let windowIdParam = params["window_id"] as? Int
    let maxDepth = max(2, min(14, (params["max_depth"] as? Int) ?? 8))
    let maxNodes = max(20, min(400, (params["max_nodes"] as? Int) ?? 200))
    let interactiveOnly = (params["interactive_only"] as? Bool) ?? true
    let search = (params["search"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""

    var targetCgTitle: String? = nil
    var targetCgBounds: CGRect? = nil
    if let wid = windowIdParam, wid > 0,
       let rawList = CGWindowListCopyWindowInfo([.optionAll, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] {
        if let matched = rawList.first(where: { (($0[kCGWindowNumber as String] as? Int) ?? 0) == wid }) {
            if let ownerPid = matched[kCGWindowOwnerPID as String] as? Int, ownerPid > 0 {
                pidParam = ownerPid
            }
            targetCgTitle = (matched[kCGWindowName as String] as? String)
            if let b = matched[kCGWindowBounds as String] as? [String: Any] {
                targetCgBounds = CGRect(
                    x: (b["X"] as? Double) ?? 0,
                    y: (b["Y"] as? Double) ?? 0,
                    width: (b["Width"] as? Double) ?? 0,
                    height: (b["Height"] as? Double) ?? 0
                )
            }
        }
    }

    guard let app = resolveTargetApp(appName: appName, bundleId: bundleIdParam, pid: pidParam) else {
        return ["ok": false, "error": "Target application not found or not running."]
    }
    if isBlockedApp(app) {
        return ["ok": false, "error": "Security guard: inspecting password/keychain app '\(app.bundleIdentifier ?? "")' is blocked."]
    }

    let pid = app.processIdentifier
    let bid = app.bundleIdentifier ?? ""
    let axApp = AXUIElementCreateApplication(pid)
    // Enable accessibility trees inside Electron / Chromium / webview apps automatically.
    AXUIElementSetAttributeValue(axApp, "AXManualAccessibility" as CFString, kCFBooleanTrue)
    AXUIElementSetAttributeValue(axApp, "AXEnhancedUserInterface" as CFString, kCFBooleanTrue)

    AxRefStore.shared.reset()
    let secureActive = IsSecureEventInputEnabled()

    var nodes: [[String: Any]] = []
    var visitedCount = 0
    let maxVisited = 2500
    var seenElements: [AXUIElement] = []

    func isSeen(_ el: AXUIElement) -> Bool {
        for prev in seenElements {
            if CFEqual(prev, el) { return true }
        }
        return false
    }

    func markSeen(_ el: AXUIElement) {
        if seenElements.count < 3000 {
            seenElements.append(el)
        }
    }

    let focusedElement: AXUIElement? = {
        if let f = axAttr(axApp, kAXFocusedUIElementAttribute), CFGetTypeID(f) == AXUIElementGetTypeID() {
            return (f as! AXUIElement)
        }
        return nil
    }()

    func childPriority(_ el: AXUIElement) -> Int {
        let role = axString(el, kAXRoleAttribute) ?? ""
        if role == "AXSheet" || role == "AXDialog" || role == "AXPopover" {
            return 0
        }
        if let fe = focusedElement, CFEqual(el, fe) {
            return 1
        }
        if (axBool(el, kAXFocusedAttribute) ?? false) {
            return 1
        }
        if role == "AXToolbar" || role == "AXMenuBar" || role == "AXCloseButton" || role == "AXMinimizeButton" || role == "AXZoomButton" || role == "AXFullScreenButton" {
            return 3
        }
        return 2
    }

    func getChildren(_ el: AXUIElement) -> [AXUIElement] {
        var raw: [AXUIElement] = []
        if let arr = axAttr(el, kAXChildrenAttribute) as? [AXUIElement], !arr.isEmpty {
            raw = arr
        } else if let arr = axAttr(el, kAXVisibleChildrenAttribute) as? [AXUIElement], !arr.isEmpty {
            raw = arr
        }
        if raw.count <= 1 { return raw }
        return raw.enumerated()
            .sorted { a, b in
                let pa = childPriority(a.element)
                let pb = childPriority(b.element)
                return pa != pb ? pa < pb : a.offset < b.offset
            }
            .map(\.element)
    }

    func walk(_ el: AXUIElement, depth: Int) {
        if depth > maxDepth || nodes.count >= maxNodes || visitedCount >= maxVisited { return }
        if isSeen(el) { return }
        markSeen(el)
        visitedCount += 1

        let role = axString(el, kAXRoleAttribute) ?? ""
        let subrole = axString(el, kAXSubroleAttribute) ?? ""
        let isSecure = role == "AXSecureTextField" || subrole == "AXSecureTextField" || secureActive
        let title = axString(el, kAXTitleAttribute) ?? ""
        let desc = axString(el, kAXDescriptionAttribute) ?? ""
        let help = axString(el, kAXHelpAttribute) ?? ""
        let placeholder = axString(el, "AXPlaceholderValue") ?? ""
        let rawVal = isSecure ? (role == "AXSecureTextField" ? "[REDACTED_SECURE_FIELD]" : "") : (axString(el, kAXValueAttribute) ?? "")
        let enabled = axBool(el, kAXEnabledAttribute) ?? true
        let focused = axBool(el, kAXFocusedAttribute) ?? false
        let frame = axFrame(el)
        let actions = axActions(el)

        let label = [title, desc, placeholder, help].first(where: { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }) ?? ""
        let hasText = !label.isEmpty || !rawVal.isEmpty
        let hasValidSize = frame.map { $0.width >= 2 && $0.height >= 2 } ?? false
        let isInteractive = INTERACTIVE_ROLES.contains(role) || actions.contains("AXPress") || actions.contains("AXConfirm")

        var include = false
        if !search.isEmpty {
            let haystack = "\(role) \(subrole) \(title) \(desc) \(placeholder) \(rawVal)".lowercased()
            include = haystack.contains(search) && (hasValidSize || isInteractive)
        } else if interactiveOnly {
            include = isInteractive && (hasValidSize || hasText)
            if !include && role == "AXStaticText" && hasText && hasValidSize && depth <= 5 {
                include = true
            }
        } else {
            include = (hasText || isInteractive) && (hasValidSize || role == "AXWindow")
        }

        if include && role != "AXApplication" {
            let ref = AxRefStore.shared.put(element: el, pid: pid, role: role, bundleId: bid)
            var item: [String: Any] = [
                "ref": ref,
                "role": role,
                "depth": depth,
            ]
            if !subrole.isEmpty { item["subrole"] = subrole }
            if !title.isEmpty { item["title"] = truncateStr(title, maxLen: 90) }
            if !desc.isEmpty && desc != title { item["desc"] = truncateStr(desc, maxLen: 90) }
            if !placeholder.isEmpty { item["placeholder"] = truncateStr(placeholder, maxLen: 60) }
            if !rawVal.isEmpty { item["value"] = truncateStr(rawVal, maxLen: 100) }
            if !enabled { item["enabled"] = false }
            if focused { item["focused"] = true }
            if let f = frame {
                item["frame"] = [
                    "x": Int(f.origin.x.rounded()),
                    "y": Int(f.origin.y.rounded()),
                    "w": Int(f.size.width.rounded()),
                    "h": Int(f.size.height.rounded()),
                ]
            }
            let usefulActions = actions.filter { ["AXPress", "AXConfirm", "AXShowMenu", "AXIncrement", "AXDecrement", "AXRaise"].contains($0) }
            if !usefulActions.isEmpty { item["actions"] = usefulActions }
            nodes.append(item)
        }

        if depth < maxDepth && nodes.count < maxNodes && visitedCount < maxVisited {
            if CONTAINER_ROLES.contains(role) || !INTERACTIVE_ROLES.contains(role) || role == "AXRow" || role == "AXCell" {
                let kids = getChildren(el)
                for kid in kids {
                    if nodes.count >= maxNodes || visitedCount >= maxVisited { break }
                    walk(kid, depth: depth + 1)
                }
            }
        }
    }

    // Start from targeted window_id (if supplied), else focused window (or all windows if unavailable)
    var roots: [AXUIElement] = []
    let allWins = (axAttr(axApp, kAXWindowsAttribute) as? [AXUIElement]) ?? []
    if windowIdParam != nil && !allWins.isEmpty {
        var matchedWin: AXUIElement? = nil
        if let wantBounds = targetCgBounds {
            var bestDist = Double.greatestFiniteMagnitude
            for w in allWins {
                if let f = axFrame(w) {
                    let dist = abs(f.origin.x - wantBounds.origin.x)
                        + abs(f.origin.y - wantBounds.origin.y)
                        + abs(f.size.width - wantBounds.size.width)
                        + abs(f.size.height - wantBounds.size.height)
                    if dist < bestDist && dist < 40 {
                        bestDist = dist
                        matchedWin = w
                    }
                }
            }
        }
        if matchedWin == nil, let wantTitle = targetCgTitle, !wantTitle.isEmpty {
            matchedWin = allWins.first(where: { (axString($0, kAXTitleAttribute) ?? "") == wantTitle })
        }
        if let mw = matchedWin {
            roots.append(mw)
        }
    }
    if roots.isEmpty, let focusedWin = axAttr(axApp, kAXFocusedWindowAttribute), CFGetTypeID(focusedWin) == AXUIElementGetTypeID() {
        roots.append(focusedWin as! AXUIElement)
    }
    if roots.isEmpty && !allWins.isEmpty {
        roots.append(contentsOf: allWins.prefix(2))
    }
    if roots.isEmpty {
        roots.append(axApp)
    }

    // Prioritize any attached modal sheet/dialog/popover directly on root window(s)
    var modalRoots: [AXUIElement] = []
    for r in roots {
        if let kids = axAttr(r, kAXChildrenAttribute) as? [AXUIElement] {
            for k in kids {
                let kr = axString(k, kAXRoleAttribute) ?? ""
                if kr == "AXSheet" || kr == "AXDialog" || kr == "AXPopover" {
                    modalRoots.append(k)
                }
            }
        }
    }
    let orderedRoots = modalRoots + roots

    var windowTitle = ""
    if let firstWin = roots.first {
        windowTitle = axString(firstWin, kAXTitleAttribute) ?? ""
    }

    for r in orderedRoots {
        walk(r, depth: 0)
    }

    // Electron / Chromium apps materialize AXWebArea lazily ~150ms after AXManualAccessibility is enabled
    if nodes.count <= 5 && search.isEmpty {
        usleep(180_000)
        AxRefStore.shared.reset()
        nodes.removeAll()
        seenElements.removeAll()
        visitedCount = 0
        for r in orderedRoots {
            walk(r, depth: 0)
        }
    }

    // Also include top menu bar items if explicitly requested
    if (params["include_menubar"] as? Bool) == true,
       let mb = axAttr(axApp, kAXMenuBarAttribute),
       CFGetTypeID(mb) == AXUIElementGetTypeID() {
        walk(mb as! AXUIElement, depth: 0)
    }

    return [
        "ok": true,
        "app": app.localizedName ?? "",
        "bundleId": bid,
        "pid": Int(pid),
        "windowTitle": truncateStr(windowTitle, maxLen: 120),
        "nodeCount": nodes.count,
        "visitedCount": visitedCount,
        "truncated": nodes.count >= maxNodes || visitedCount >= maxVisited,
        "nodes": nodes,
    ]
}

// MARK: - Synthetic Mouse & Keyboard

private func checkCancelGuard() -> [String: Any]? {
    if CancelManager.shared.isCancelled {
        return [
            "ok": false,
            "cancelled": true,
            "error": "Emergency stop active: user pressed physical Esc. Call cua_status(reset_cancel=true) only when starting a fresh user-approved task.",
        ]
    }
    return nil
}

private func postMouseEvent(type: CGEventType, point: CGPoint, button: CGMouseButton, clickState: Int64 = 1) {
    guard let src = CGEventSource(stateID: .hidSystemState),
          let ev = CGEvent(mouseEventSource: src, mouseType: type, mouseCursorPosition: point, mouseButton: button) else {
        return
    }
    ev.setIntegerValueField(.mouseEventClickState, value: clickState)
    ev.setIntegerValueField(.eventSourceUserData, value: CUA_EVENT_MAGIC)
    ev.post(tap: .cghidEventTap)
}

private func performClick(at pt: CGPoint, button: CGMouseButton = .left, clicks: Int = 1) {
    let downType: CGEventType = button == .right ? .rightMouseDown : .leftMouseDown
    let upType: CGEventType = button == .right ? .rightMouseUp : .leftMouseUp
    postMouseEvent(type: .mouseMoved, point: pt, button: button, clickState: 0)
    usleep(18_000)
    for c in 1...max(1, clicks) {
        postMouseEvent(type: downType, point: pt, button: button, clickState: Int64(c))
        usleep(22_000)
        postMouseEvent(type: upType, point: pt, button: button, clickState: Int64(c))
        if c < clicks { usleep(35_000) }
    }
}

private func handleAct(params: [String: Any]) -> [String: Any] {
    if let cancelled = checkCancelGuard() { return cancelled }
    if !AXIsProcessTrusted() {
        return ["ok": false, "error": "Accessibility permission not granted.", "needsPermission": "accessibility"]
    }
    guard let ref = params["ref"] as? String, !ref.isEmpty else {
        return ["ok": false, "error": "ref (e.g. 'e1') is required. Call cua_ax_tree first."]
    }
    guard let entry = AxRefStore.shared.get(ref) else {
        return ["ok": false, "error": "Unknown or stale element ref '\(ref)'. Call cua_ax_tree again to refresh."]
    }
    if BLOCKED_BUNDLE_IDS.contains(entry.bundleId) {
        return ["ok": false, "error": "Security guard: cannot interact with blocked app '\(entry.bundleId)'."]
    }

    let action = ((params["action"] as? String) ?? "press").lowercased()
    let fallbackClick = (params["fallback_click"] as? Bool) ?? true
    let elem = entry.element

    if action == "focus" {
        if let app = NSRunningApplication(processIdentifier: entry.pid) {
            app.activate(options: [])
        }
        let err = AXUIElementSetAttributeValue(elem, kAXFocusedAttribute as CFString, kCFBooleanTrue)
        return ["ok": err == .success, "ref": ref, "action": action, "axError": err.rawValue]
    }

    if action == "set_value" {
        if entry.role == "AXSecureTextField" || IsSecureEventInputEnabled() {
            return ["ok": false, "error": "Security guard: refusing to write into secure password field."]
        }
        let text = (params["value"] as? String) ?? (params["text"] as? String) ?? ""
        let err = AXUIElementSetAttributeValue(elem, kAXValueAttribute as CFString, text as CFTypeRef)
        if err == .success {
            return ["ok": true, "ref": ref, "action": action, "method": "AXValue"]
        }
        // Fallback: focus/click + clipboard paste or type
        if let f = axFrame(elem) {
            if let app = NSRunningApplication(processIdentifier: entry.pid) {
                app.activate(options: [])
                usleep(80_000)
            }
            let center = CGPoint(x: f.midX, y: f.midY)
            performClick(at: center, button: .left, clicks: 1)
            usleep(60_000)
            _ = sendHotkey(keys: "cmd+a")
            usleep(40_000)
            _ = typeText(text, usePaste: true)
            return ["ok": true, "ref": ref, "action": action, "method": "click_and_paste_fallback"]
        }
        return ["ok": false, "ref": ref, "action": action, "error": "AXValue set failed (code \(err.rawValue)) and no frame for click fallback."]
    }

    if action == "click_center" || action == "double_click" || action == "right_click" {
        guard let f = axFrame(elem) else {
            return ["ok": false, "ref": ref, "error": "Element has no readable screen frame."]
        }
        if let app = NSRunningApplication(processIdentifier: entry.pid) {
            app.activate(options: [])
            usleep(70_000)
        }
        let center = CGPoint(x: f.midX, y: f.midY)
        if action == "right_click" {
            performClick(at: center, button: .right, clicks: 1)
        } else if action == "double_click" {
            performClick(at: center, button: .left, clicks: 2)
        } else {
            performClick(at: center, button: .left, clicks: 1)
        }
        return [
            "ok": true,
            "ref": ref,
            "action": action,
            "point": ["x": Int(center.x.rounded()), "y": Int(center.y.rounded())],
        ]
    }

    let axActionMap: [String: String] = [
        "press": kAXPressAction,
        "confirm": kAXConfirmAction,
        "show_menu": kAXShowMenuAction,
        "increment": kAXIncrementAction,
        "decrement": kAXDecrementAction,
        "raise": kAXRaiseAction,
    ]
    let targetAxAction = axActionMap[action] ?? kAXPressAction
    let err = AXUIElementPerformAction(elem, targetAxAction as CFString)
    if err == .success {
        return ["ok": true, "ref": ref, "action": action, "method": targetAxAction]
    }

    if fallbackClick, let f = axFrame(elem) {
        if let app = NSRunningApplication(processIdentifier: entry.pid) {
            app.activate(options: [])
            usleep(70_000)
        }
        let center = CGPoint(x: f.midX, y: f.midY)
        performClick(at: center, button: .left, clicks: 1)
        return [
            "ok": true,
            "ref": ref,
            "action": action,
            "method": "center_click_fallback",
            "axError": err.rawValue,
            "point": ["x": Int(center.x.rounded()), "y": Int(center.y.rounded())],
        ]
    }

    return ["ok": false, "ref": ref, "action": action, "error": "AX action '\(targetAxAction)' failed with code \(err.rawValue)"]
}

private func handleMouse(params: [String: Any]) -> [String: Any] {
    if let cancelled = checkCancelGuard() { return cancelled }
    if !AXIsProcessTrusted() {
        return ["ok": false, "error": "Accessibility permission not granted.", "needsPermission": "accessibility"]
    }
    let action = ((params["action"] as? String) ?? "click").lowercased()
    let x = (params["x"] as? Double) ?? Double((params["x"] as? Int) ?? 0)
    let y = (params["y"] as? Double) ?? Double((params["y"] as? Int) ?? 0)
    let pt = CGPoint(x: x, y: y)

    switch action {
    case "move":
        postMouseEvent(type: .mouseMoved, point: pt, button: .left, clickState: 0)
        return ["ok": true, "action": "move", "x": x, "y": y]
    case "click":
        performClick(at: pt, button: .left, clicks: 1)
        return ["ok": true, "action": "click", "x": x, "y": y]
    case "double_click":
        performClick(at: pt, button: .left, clicks: 2)
        return ["ok": true, "action": "double_click", "x": x, "y": y]
    case "right_click":
        performClick(at: pt, button: .right, clicks: 1)
        return ["ok": true, "action": "right_click", "x": x, "y": y]
    case "drag":
        let tx = (params["to_x"] as? Double) ?? Double((params["to_x"] as? Int) ?? Int(x))
        let ty = (params["to_y"] as? Double) ?? Double((params["to_y"] as? Int) ?? Int(y))
        let endPt = CGPoint(x: tx, y: ty)
        postMouseEvent(type: .mouseMoved, point: pt, button: .left, clickState: 0)
        usleep(20_000)
        postMouseEvent(type: .leftMouseDown, point: pt, button: .left, clickState: 1)
        let steps = 12
        for i in 1...steps {
            if CancelManager.shared.isCancelled { break }
            let t = Double(i) / Double(steps)
            let cur = CGPoint(x: x + (tx - x) * t, y: y + (ty - y) * t)
            postMouseEvent(type: .leftMouseDragged, point: cur, button: .left, clickState: 1)
            usleep(14_000)
        }
        postMouseEvent(type: .leftMouseUp, point: endPt, button: .left, clickState: 1)
        return ["ok": true, "action": "drag", "from": ["x": x, "y": y], "to": ["x": tx, "y": ty]]
    case "scroll":
        if params["x"] != nil && params["y"] != nil {
            postMouseEvent(type: .mouseMoved, point: pt, button: .left, clickState: 0)
            usleep(15_000)
        }
        let dy = Int32((params["dy"] as? Int) ?? Int((params["dy"] as? Double) ?? -3))
        let dx = Int32((params["dx"] as? Int) ?? Int((params["dx"] as? Double) ?? 0))
        if let src = CGEventSource(stateID: .hidSystemState),
           let ev = CGEvent(scrollWheelEvent2Source: src, units: .line, wheelCount: 2, wheel1: dy, wheel2: dx, wheel3: 0) {
            ev.setIntegerValueField(.eventSourceUserData, value: CUA_EVENT_MAGIC)
            ev.post(tap: .cghidEventTap)
            return ["ok": true, "action": "scroll", "dx": dx, "dy": dy]
        }
        return ["ok": false, "error": "Failed to synthesize scroll event"]
    default:
        return ["ok": false, "error": "Unsupported mouse action: \(action)"]
    }
}

private let KEYCODE_MAP: [String: CGKeyCode] = [
    "a": CGKeyCode(kVK_ANSI_A), "b": CGKeyCode(kVK_ANSI_B), "c": CGKeyCode(kVK_ANSI_C),
    "d": CGKeyCode(kVK_ANSI_D), "e": CGKeyCode(kVK_ANSI_E), "f": CGKeyCode(kVK_ANSI_F),
    "g": CGKeyCode(kVK_ANSI_G), "h": CGKeyCode(kVK_ANSI_H), "i": CGKeyCode(kVK_ANSI_I),
    "j": CGKeyCode(kVK_ANSI_J), "k": CGKeyCode(kVK_ANSI_K), "l": CGKeyCode(kVK_ANSI_L),
    "m": CGKeyCode(kVK_ANSI_M), "n": CGKeyCode(kVK_ANSI_N), "o": CGKeyCode(kVK_ANSI_O),
    "p": CGKeyCode(kVK_ANSI_P), "q": CGKeyCode(kVK_ANSI_Q), "r": CGKeyCode(kVK_ANSI_R),
    "s": CGKeyCode(kVK_ANSI_S), "t": CGKeyCode(kVK_ANSI_T), "u": CGKeyCode(kVK_ANSI_U),
    "v": CGKeyCode(kVK_ANSI_V), "w": CGKeyCode(kVK_ANSI_W), "x": CGKeyCode(kVK_ANSI_X),
    "y": CGKeyCode(kVK_ANSI_Y), "z": CGKeyCode(kVK_ANSI_Z),
    "0": CGKeyCode(kVK_ANSI_0), "1": CGKeyCode(kVK_ANSI_1), "2": CGKeyCode(kVK_ANSI_2),
    "3": CGKeyCode(kVK_ANSI_3), "4": CGKeyCode(kVK_ANSI_4), "5": CGKeyCode(kVK_ANSI_5),
    "6": CGKeyCode(kVK_ANSI_6), "7": CGKeyCode(kVK_ANSI_7), "8": CGKeyCode(kVK_ANSI_8),
    "9": CGKeyCode(kVK_ANSI_9),
    "return": CGKeyCode(kVK_Return), "enter": CGKeyCode(kVK_Return),
    "tab": CGKeyCode(kVK_Tab), "space": CGKeyCode(kVK_Space),
    "escape": CGKeyCode(kVK_Escape), "esc": CGKeyCode(kVK_Escape),
    "backspace": CGKeyCode(kVK_Delete), "delete": CGKeyCode(kVK_Delete),
    "forwarddelete": CGKeyCode(kVK_ForwardDelete),
    "up": CGKeyCode(kVK_UpArrow), "down": CGKeyCode(kVK_DownArrow),
    "left": CGKeyCode(kVK_LeftArrow), "right": CGKeyCode(kVK_RightArrow),
    "home": CGKeyCode(kVK_Home), "end": CGKeyCode(kVK_End),
    "pageup": CGKeyCode(kVK_PageUp), "pagedown": CGKeyCode(kVK_PageDown),
    "f1": CGKeyCode(kVK_F1), "f2": CGKeyCode(kVK_F2), "f3": CGKeyCode(kVK_F3),
    "f4": CGKeyCode(kVK_F4), "f5": CGKeyCode(kVK_F5), "f6": CGKeyCode(kVK_F6),
    "f7": CGKeyCode(kVK_F7), "f8": CGKeyCode(kVK_F8), "f9": CGKeyCode(kVK_F9),
    "f10": CGKeyCode(kVK_F10), "f11": CGKeyCode(kVK_F11), "f12": CGKeyCode(kVK_F12),
    "-": CGKeyCode(kVK_ANSI_Minus), "=": CGKeyCode(kVK_ANSI_Equal),
    "[": CGKeyCode(kVK_ANSI_LeftBracket), "]": CGKeyCode(kVK_ANSI_RightBracket),
    "\\": CGKeyCode(kVK_ANSI_Backslash), ";": CGKeyCode(kVK_ANSI_Semicolon),
    "'": CGKeyCode(kVK_ANSI_Quote), ",": CGKeyCode(kVK_ANSI_Comma),
    ".": CGKeyCode(kVK_ANSI_Period), "/": CGKeyCode(kVK_ANSI_Slash),
    "`": CGKeyCode(kVK_ANSI_Grave),
]

private func sendKey(code: CGKeyCode, flags: CGEventFlags = []) -> Bool {
    guard let src = CGEventSource(stateID: .hidSystemState),
          let down = CGEvent(keyboardEventSource: src, virtualKey: code, keyDown: true),
          let up = CGEvent(keyboardEventSource: src, virtualKey: code, keyDown: false) else {
        return false
    }
    down.flags = flags
    up.flags = flags
    down.setIntegerValueField(.eventSourceUserData, value: CUA_EVENT_MAGIC)
    up.setIntegerValueField(.eventSourceUserData, value: CUA_EVENT_MAGIC)
    down.post(tap: .cghidEventTap)
    usleep(20_000)
    up.post(tap: .cghidEventTap)
    return true
}

private func sendHotkey(keys: String) -> [String: Any] {
    let tokens = keys.lowercased()
        .split(whereSeparator: { $0 == "+" || $0 == " " })
        .map(String.init)
        .filter { !$0.isEmpty }
    if tokens.isEmpty {
        return ["ok": false, "error": "Empty hotkey string"]
    }
    var flags: CGEventFlags = []
    var mainKey: String? = nil
    for tok in tokens {
        switch tok {
        case "cmd", "command", "meta", "super": flags.insert(.maskCommand)
        case "ctrl", "control": flags.insert(.maskControl)
        case "alt", "opt", "option": flags.insert(.maskAlternate)
        case "shift": flags.insert(.maskShift)
        case "fn": flags.insert(.maskSecondaryFn)
        default: mainKey = tok
        }
    }
    guard let k = mainKey, let code = KEYCODE_MAP[k] else {
        return ["ok": false, "error": "Unknown key in hotkey '\(keys)'"]
    }
    let ok = sendKey(code: code, flags: flags)
    return ["ok": ok, "keys": keys]
}

private func typeText(_ text: String, usePaste: Bool?) -> [String: Any] {
    if IsSecureEventInputEnabled() {
        return ["ok": false, "error": "Security guard: secure password input is currently active."]
    }
    let hasNonAsciiOrNewline = text.unicodeScalars.contains { $0.value > 127 || $0 == "\n" || $0 == "\r" }
    let shouldPaste = usePaste ?? hasNonAsciiOrNewline

    if shouldPaste {
        let pb = NSPasteboard.general
        // Snapshot ALL pasteboard items and ALL UTI raw Data payloads before overwriting
        var savedItems: [[(NSPasteboard.PasteboardType, Data)]] = []
        if let items = pb.pasteboardItems {
            for item in items {
                var pairs: [(NSPasteboard.PasteboardType, Data)] = []
                for t in item.types {
                    if let d = item.data(forType: t) {
                        pairs.append((t, d))
                    }
                }
                if !pairs.isEmpty {
                    savedItems.append(pairs)
                }
            }
        }
        pb.clearContents()
        pb.setString(text, forType: .string)
        usleep(30_000)
        _ = sendKey(code: CGKeyCode(kVK_ANSI_V), flags: .maskCommand)
        usleep(220_000)
        if !savedItems.isEmpty {
            pb.clearContents()
            let restored: [NSPasteboardItem] = savedItems.map { pairs in
                let ni = NSPasteboardItem()
                for (t, d) in pairs {
                    ni.setData(d, forType: t)
                }
                return ni
            }
            pb.writeObjects(restored)
        }
        return ["ok": true, "method": "clipboard_paste", "chars": text.count]
    }

    guard let src = CGEventSource(stateID: .hidSystemState) else {
        return ["ok": false, "error": "Failed to create CGEventSource"]
    }
    let utf16 = Array(text.utf16)
    let chunkSize = 16
    var offset = 0
    while offset < utf16.count {
        if CancelManager.shared.isCancelled {
            return ["ok": false, "cancelled": true, "error": "Cancelled mid-typing by Esc."]
        }
        let end = min(offset + chunkSize, utf16.count)
        let slice = Array(utf16[offset..<end])
        if let down = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: true),
           let up = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: false) {
            down.keyboardSetUnicodeString(stringLength: slice.count, unicodeString: slice)
            up.keyboardSetUnicodeString(stringLength: slice.count, unicodeString: slice)
            down.setIntegerValueField(.eventSourceUserData, value: CUA_EVENT_MAGIC)
            up.setIntegerValueField(.eventSourceUserData, value: CUA_EVENT_MAGIC)
            down.post(tap: .cghidEventTap)
            usleep(12_000)
            up.post(tap: .cghidEventTap)
            usleep(12_000)
        }
        offset = end
    }
    return ["ok": true, "method": "unicode_cgevent", "chars": text.count]
}

private func handleKeyboard(params: [String: Any]) -> [String: Any] {
    if let cancelled = checkCancelGuard() { return cancelled }
    if !AXIsProcessTrusted() {
        return ["ok": false, "error": "Accessibility permission not granted.", "needsPermission": "accessibility"]
    }
    let action = ((params["action"] as? String) ?? (params["text"] != nil ? "type" : "hotkey")).lowercased()
    if action == "type" {
        let text = (params["text"] as? String) ?? ""
        if text.isEmpty { return ["ok": false, "error": "text is required for action=type"] }
        let pasteOpt = params["paste"] as? Bool
        var res = typeText(text, usePaste: pasteOpt)
        if (params["press_enter"] as? Bool) == true && (res["ok"] as? Bool) == true {
            usleep(40_000)
            _ = sendKey(code: CGKeyCode(kVK_Return), flags: [])
            res["pressedEnter"] = true
        }
        return res
    }
    if action == "key" || action == "hotkey" {
        let keys = (params["keys"] as? String) ?? (params["key"] as? String) ?? ""
        return sendHotkey(keys: keys)
    }
    return ["ok": false, "error": "Unsupported keyboard action: \(action)"]
}

// MARK: - App & Window Control

private func handleApp(params: [String: Any]) -> [String: Any] {
    if let cancelled = checkCancelGuard() { return cancelled }
    let action = ((params["action"] as? String) ?? "activate").lowercased()

    if action == "wait" {
        let ms = max(50, min(10_000, (params["ms"] as? Int) ?? 500))
        usleep(useconds_t(ms) * 1000)
        return ["ok": true, "action": "wait", "ms": ms]
    }

    if action == "open_url" {
        guard let urlStr = params["url"] as? String,
              let url = URL(string: urlStr),
              let scheme = url.scheme?.lowercased(),
              ["http", "https"].contains(scheme) else {
            return ["ok": false, "error": "Valid http/https url is required for open_url"]
        }
        let ok = NSWorkspace.shared.open(url)
        return ["ok": ok, "action": "open_url", "url": urlStr]
    }

    let appName = params["app"] as? String
    let bundleId = params["bundle_id"] as? String
    let pid = params["pid"] as? Int

    if let bid = bundleId, BLOCKED_BUNDLE_IDS.contains(bid) {
        return ["ok": false, "error": "Security guard: blocked app '\(bid)'"]
    }

    if action == "launch" || action == "activate" {
        if let running = resolveTargetApp(appName: appName, bundleId: bundleId, pid: pid),
           (appName != nil || bundleId != nil || pid != nil) {
            if isBlockedApp(running) {
                return ["ok": false, "error": "Security guard: blocked app"]
            }
            if running.isHidden { running.unhide() }
            let ok = running.activate(options: [])
            return [
                "ok": ok,
                "action": action,
                "app": running.localizedName ?? "",
                "bundleId": running.bundleIdentifier ?? "",
                "pid": Int(running.processIdentifier),
                "alreadyRunning": true,
            ]
        }

        // Launch via bundle ID or /Applications/<name>.app
        var appUrl: URL? = nil
        if let bid = bundleId, !bid.isEmpty {
            appUrl = NSWorkspace.shared.urlForApplication(withBundleIdentifier: bid)
        }
        if appUrl == nil, let name = appName, !name.isEmpty {
            let candidates = [
                "/Applications/\(name).app",
                "/Applications/\(name)",
                "/System/Applications/\(name).app",
                "/System/Applications/Utilities/\(name).app",
                NSHomeDirectory() + "/Applications/\(name).app",
            ]
            for c in candidates {
                if FileManager.default.fileExists(atPath: c) {
                    appUrl = URL(fileURLWithPath: c)
                    break
                }
            }
        }
        guard let url = appUrl else {
            return ["ok": false, "error": "Application not found: \(appName ?? bundleId ?? "")"]
        }
        let sem = DispatchSemaphore(value: 0)
        var launchedApp: NSRunningApplication? = nil
        var launchErr: Error? = nil
        let cfg = NSWorkspace.OpenConfiguration()
        cfg.activates = true
        NSWorkspace.shared.openApplication(at: url, configuration: cfg) { app, err in
            launchedApp = app
            launchErr = err
            sem.signal()
        }
        _ = sem.wait(timeout: .now() + 8)
        if let err = launchErr {
            return ["ok": false, "error": "Failed to launch app: \(err.localizedDescription)"]
        }
        return [
            "ok": launchedApp != nil,
            "action": "launch",
            "app": launchedApp?.localizedName ?? (appName ?? ""),
            "bundleId": launchedApp?.bundleIdentifier ?? (bundleId ?? ""),
            "pid": Int(launchedApp?.processIdentifier ?? 0),
        ]
    }

    guard let target = resolveTargetApp(appName: appName, bundleId: bundleId, pid: pid) else {
        return ["ok": false, "error": "Target app not found"]
    }
    if isBlockedApp(target) {
        return ["ok": false, "error": "Security guard: blocked app"]
    }

    if action == "hide" {
        let ok = target.hide()
        return ["ok": ok, "action": "hide", "app": target.localizedName ?? ""]
    }

    return ["ok": false, "error": "Unsupported app action: \(action)"]
}

// MARK: - Screenshot (ScreenCaptureKit + JPEG Compression)

private func resizeCGImage(_ img: CGImage, maxWidth: Int) -> CGImage {
    let w = img.width
    let h = img.height
    if w <= maxWidth || maxWidth <= 0 { return img }
    let ratio = Double(maxWidth) / Double(w)
    let nw = max(1, Int((Double(w) * ratio).rounded()))
    let nh = max(1, Int((Double(h) * ratio).rounded()))
    guard let cs = img.colorSpace ?? CGColorSpace(name: CGColorSpace.sRGB),
          let ctx = CGContext(
            data: nil,
            width: nw,
            height: nh,
            bitsPerComponent: 8,
            bytesPerRow: 0,
            space: cs,
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
          ) else {
        return img
    }
    ctx.interpolationQuality = .high
    ctx.draw(img, in: CGRect(x: 0, y: 0, width: nw, height: nh))
    return ctx.makeImage() ?? img
}

private func encodeJpeg(_ img: CGImage, quality: Double) -> Data? {
    let data = NSMutableData()
    guard let dest = CGImageDestinationCreateWithData(data as CFMutableData, UTType.jpeg.identifier as CFString, 1, nil) else {
        return nil
    }
    let props: [CFString: Any] = [kCGImageDestinationLossyCompressionQuality: max(0.25, min(0.95, quality))]
    CGImageDestinationAddImage(dest, img, props as CFDictionary)
    guard CGImageDestinationFinalize(dest) else { return nil }
    return data as Data
}

private func captureViaScreenCaptureKit(windowId: Int?, appName: String?, maxWidth: Int) -> (image: CGImage?, targetTitle: String, error: String?) {
    let sem = DispatchSemaphore(value: 0)
    var outImage: CGImage? = nil
    var outTitle = "display"
    var outErr: String? = nil

    Task {
        do {
            let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
            var filter: SCContentFilter? = nil
            var captureWidth = 0
            var captureHeight = 0

            if let wid = windowId, wid > 0 {
                if let win = content.windows.first(where: { Int($0.windowID) == wid }) {
                    let bid = win.owningApplication?.bundleIdentifier ?? ""
                    if BLOCKED_BUNDLE_IDS.contains(bid) {
                        outErr = "Security guard: cannot screenshot blocked app '\(bid)'."
                        sem.signal()
                        return
                    }
                    filter = SCContentFilter(desktopIndependentWindow: win)
                    captureWidth = Int(win.frame.width * 2)
                    captureHeight = Int(win.frame.height * 2)
                    outTitle = "\(win.owningApplication?.applicationName ?? "") - \(win.title ?? "")"
                }
            } else if let name = appName, !name.isEmpty {
                let lower = name.lowercased()
                if let win = content.windows.first(where: { w in
                    let oname = (w.owningApplication?.applicationName ?? "").lowercased()
                    let bid = (w.owningApplication?.bundleIdentifier ?? "").lowercased()
                    return (oname.contains(lower) || bid.contains(lower)) && w.frame.width >= 80 && w.frame.height >= 60 && w.windowLayer == 0
                }) {
                    let bid = win.owningApplication?.bundleIdentifier ?? ""
                    if BLOCKED_BUNDLE_IDS.contains(bid) {
                        outErr = "Security guard: cannot screenshot blocked app '\(bid)'."
                        sem.signal()
                        return
                    }
                    filter = SCContentFilter(desktopIndependentWindow: win)
                    captureWidth = Int(win.frame.width * 2)
                    captureHeight = Int(win.frame.height * 2)
                    outTitle = "\(win.owningApplication?.applicationName ?? "") - \(win.title ?? "")"
                }
            }

            if filter == nil {
                guard let display = content.displays.first else {
                    outErr = "No active display found via ScreenCaptureKit."
                    sem.signal()
                    return
                }
                let blockedApps = content.applications.filter { BLOCKED_BUNDLE_IDS.contains($0.bundleIdentifier) }
                let blockedWins = content.windows.filter { w in
                    guard let bid = w.owningApplication?.bundleIdentifier else { return false }
                    return BLOCKED_BUNDLE_IDS.contains(bid)
                }
                if !blockedApps.isEmpty || !blockedWins.isEmpty {
                    filter = SCContentFilter(display: display, excludingWindows: blockedWins)
                } else {
                    filter = SCContentFilter(display: display, excludingWindows: [])
                }
                captureWidth = display.width * 2
                captureHeight = display.height * 2
                outTitle = "Main Display (\(display.width)x\(display.height))"
            }

            let cfg = SCStreamConfiguration()
            if maxWidth > 0 && captureWidth > maxWidth {
                let ratio = Double(maxWidth) / Double(captureWidth)
                cfg.width = maxWidth
                cfg.height = max(1, Int((Double(captureHeight) * ratio).rounded()))
            } else {
                cfg.width = max(1, captureWidth)
                cfg.height = max(1, captureHeight)
            }
            cfg.showsCursor = true
            cfg.capturesAudio = false

            outImage = try await SCScreenshotManager.captureImage(contentFilter: filter!, configuration: cfg)
        } catch {
            outErr = error.localizedDescription
        }
        sem.signal()
    }

    _ = sem.wait(timeout: .now() + 8)
    return (outImage, outTitle, outErr)
}

private func handleScreenshot(params: [String: Any]) -> [String: Any] {
    if let cancelled = checkCancelGuard() { return cancelled }

    let windowId = params["window_id"] as? Int
    let appName = params["app"] as? String
    let maxWidth = max(320, min(2048, (params["max_width"] as? Int) ?? 1280))
    let quality = (params["quality"] as? Double) ?? 0.78
    let outPath = (params["out_path"] as? String) ?? ""

    var disp = queryDisplayPowerState()
    if disp.screenLocked {
        return [
            "ok": false,
            "screenLocked": true,
            "displayAsleep": disp.asleep,
            "error": "macOS 已处于锁屏状态 (screenLocked=true)，受系统安全策略限制无法在锁屏时截屏或操控桌面。请先解锁 Mac，或开启「防息屏保活」并将屏幕亮度调至 0 保持常黑。",
        ]
    }

    if disp.asleep || disp.count == 0 {
        declareDisplayUserActivity()
        disp = queryDisplayPowerState()
        if disp.screenLocked {
            return [
                "ok": false,
                "screenLocked": true,
                "displayAsleep": disp.asleep,
                "error": "macOS 唤醒后处于锁屏状态 (screenLocked=true)，请先手动解锁 Mac 后再重试。",
            ]
        }
    }

    // Attempt ScreenCaptureKit directly (macOS 15/16 can report false on CGPreflightScreenCaptureAccess for child helpers even when parent app is permitted)
    var sc = captureViaScreenCaptureKit(windowId: windowId, appName: appName, maxWidth: maxWidth)
    if sc.image == nil, let errStr = sc.error, errStr.contains("No active display") {
        let checkDisp = queryDisplayPowerState()
        if checkDisp.screenLocked {
            return [
                "ok": false,
                "screenLocked": true,
                "displayAsleep": checkDisp.asleep,
                "error": "macOS 已处于锁屏状态 (screenLocked=true)，无法获取活跃显示器。",
            ]
        }
        declareDisplayUserActivity()
        sc = captureViaScreenCaptureKit(windowId: windowId, appName: appName, maxWidth: maxWidth)
    }

    guard var cgImg = sc.image else {
        let postDisp = queryDisplayPowerState()
        if postDisp.screenLocked {
            return [
                "ok": false,
                "screenLocked": true,
                "displayAsleep": postDisp.asleep,
                "error": "macOS 已处于锁屏状态 (screenLocked=true)，无法截屏。",
            ]
        }
        if !CGPreflightScreenCaptureAccess() {
            return [
                "ok": false,
                "error": "Screen Recording permission not granted. Please enable Antigravity and MacCuaHelper in System Settings -> Privacy & Security -> Screen & System Audio Recording, then restart Antigravity.",
                "needsPermission": "screenRecording",
                "screenLocked": postDisp.screenLocked,
                "displayAsleep": postDisp.asleep,
                "detail": sc.error ?? "",
                "helperPath": CommandLine.arguments.first ?? "",
            ]
        }
        return [
            "ok": false,
            "error": sc.error ?? "Failed to capture screenshot",
            "screenLocked": postDisp.screenLocked,
            "displayAsleep": postDisp.asleep,
        ]
    }

    // Optional region crop in normalized or logical pixel bounds
    if let rect = params["rect"] as? [String: Any],
       let rx = rect["x"] as? Double,
       let ry = rect["y"] as? Double,
       let rw = rect["w"] as? Double,
       let rh = rect["h"] as? Double,
       rw > 4, rh > 4 {
        let screenW = CGDisplayBounds(CGMainDisplayID()).width
        let scale = screenW > 0 ? (Double(cgImg.width) / Double(screenW)) : 1.0
        let cropRect = CGRect(x: rx * scale, y: ry * scale, width: rw * scale, height: rh * scale)
        if let cropped = cgImg.cropping(to: cropRect) {
            cgImg = cropped
        }
    }

    let finalImg = resizeCGImage(cgImg, maxWidth: maxWidth)
    guard let jpegData = encodeJpeg(finalImg, quality: quality) else {
        return ["ok": false, "error": "Failed to encode screenshot as JPEG"]
    }

    if !outPath.isEmpty {
        do {
            try jpegData.write(to: URL(fileURLWithPath: outPath))
        } catch {
            return ["ok": false, "error": "Failed to save screenshot: \(error.localizedDescription)"]
        }
    }

    return [
        "ok": true,
        "target": sc.targetTitle,
        "width": finalImg.width,
        "height": finalImg.height,
        "bytes": jpegData.count,
        "mimeType": "image/jpeg",
        "savedPath": outPath,
        "base64": jpegData.base64EncodedString(),
    ]
}

// MARK: - Dispatch Loop

private func dispatchCommand(_ req: [String: Any]) -> [String: Any] {
    let method = (req["method"] as? String) ?? ""
    let params = (req["params"] as? [String: Any]) ?? [:]

    switch method {
    case "status": return handleStatus(params: params)
    case "list_windows": return handleListWindows(params: params)
    case "ax_tree": return handleAxTree(params: params)
    case "act": return handleAct(params: params)
    case "mouse": return handleMouse(params: params)
    case "keyboard": return handleKeyboard(params: params)
    case "app": return handleApp(params: params)
    case "screenshot": return handleScreenshot(params: params)
    case "ping": return ["ok": true, "pong": true]
    default: return ["ok": false, "error": "Unknown method: \(method)"]
    }
}

private func writeJsonLine(_ obj: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: obj, options: []),
          var str = String(data: data, encoding: .utf8) else {
        return
    }
    str.append("\n")
    if let outData = str.data(using: .utf8) {
        FileHandle.standardOutput.write(outData)
    }
}

// MARK: - Main Entry

// Lightweight one-shot CLI diagnostic mode (no NSApplication or CGEventTap)
if CommandLine.arguments.contains("--status-once") {
    let status = handleStatus(params: [:])
    writeJsonLine(status)
    exit(0)
}

// Configure headless accessory policy so AppKit APIs work without showing a Dock icon or stealing focus.
let app = NSApplication.shared
app.setActivationPolicy(.prohibited)

// Install non-blocking physical Esc kill-switch on main CFRunLoop.
CancelManager.shared.installEscTap()

// Process stdin NDJSON requests on a dedicated serial queue while main thread pumps CFRunLoop.
let workerQueue = DispatchQueue(label: "com.antigravity.cua.worker")
workerQueue.async {
    while let line = readLine(strippingNewline: true) {
        let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty { continue }
        guard let data = trimmed.data(using: .utf8),
              let req = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
            writeJsonLine(["id": NSNull(), "result": ["ok": false, "error": "Invalid JSON request"]])
            continue
        }
        let reqId = req["id"] ?? NSNull()
        let result = dispatchCommand(req)
        writeJsonLine(["id": reqId, "result": result])
    }
    exit(0)
}

CFRunLoopRun()
