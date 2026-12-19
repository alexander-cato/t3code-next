import AppKit
@preconcurrency import ApplicationServices
import Carbon.HIToolbox
import ScreenCaptureKit

private struct Target: Codable {
    let pid: pid_t
    let windowId: CGWindowID
    let name: String
    let bundleId: String
    let title: String
    let launchedAt: Double
}

private struct Request: Decodable {
    struct Action: Decodable {
        let kind: String
        let x: Double?
        let y: Double?
        let text: String?
        let path: [String]?
        let key: String?
        let modifiers: [String]?
        let dx: Int32?
        let dy: Int32?
    }

    let target: Target?
    let action: Action?
    let focus: Bool?
    let permission: String?
}

private struct Permissions: Encodable {
    let accessibility: Bool
    let screenRecording: Bool

    static var current: Self {
        Self(accessibility: AXIsProcessTrusted(), screenRecording: CGPreflightScreenCaptureAccess())
    }
}

private struct Preview: Encodable {
    let dataUrl: String
    let width: Int
    let height: Int
}

private struct Failure: LocalizedError {
    let errorDescription: String?

    init(_ description: String) {
        errorDescription = description
    }
}

@MainActor
@main
private struct HostComputerUse {
    static func main() async {
        do {
            guard let command = CommandLine.arguments.dropFirst().first else {
                throw Failure("Missing host computer use command.")
            }
            let parentPid = try desktopParent()
            let request = try JSONDecoder().decode(
                Request.self, from: FileHandle.standardInput.readDataToEndOfFile()
            )
            switch command {
            case "permissions":
                try write(Permissions.current)
            case "request-permission":
                if request.permission == "screenRecording" {
                    try write(CGRequestScreenCaptureAccess())
                } else if request.permission == "accessibility" {
                    let key = kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String
                    try write(AXIsProcessTrustedWithOptions([key: true] as CFDictionary))
                } else {
                    throw Failure("Unknown macOS permission.")
                }
            case "list":
                let windows = try await availableWindows(parentPid: parentPid)
                try write(windows.compactMap { target(for: $0) })
            case "watch":
                // This helper stays open for the session. It must not touch ScreenCaptureKit:
                // macOS can withhold capture completions from a second process at this path.
                guard let approved = request.target else { throw Failure("Missing approved window.") }
                try await waitUntilClosed(approved, parentPid: parentPid)
                try write(true)
            case "preview", "act":
                guard let approved = request.target else { throw Failure("Missing approved window.") }
                let windows = try await availableWindows(parentPid: parentPid)
                guard let window = windows.first(where: {
                    $0.windowID == approved.windowId && $0.owningApplication?.processID == approved.pid
                }),
                    let current = target(for: window),
                    current.launchedAt == approved.launchedAt,
                    current.bundleId == approved.bundleId
                else {
                    throw Failure("The approved app window is no longer available.")
                }
                if command == "preview" {
                    try write(try await preview(window))
                } else if let action = request.action {
                    try await perform(
                        action, target: current, frame: window.frame,
                        focusFrom: request.focus == true ? parentPid : nil
                    )
                    try write(true)
                } else {
                    throw Failure("Missing host computer use action.")
                }
            default:
                throw Failure("Unknown host computer use command.")
            }
        } catch {
            FileHandle.standardError.write(Data(error.localizedDescription.utf8))
            exit(1)
        }
    }

    private static func desktopParent() throws -> pid_t {
        let pid = getppid()
        let executable = Bundle.main.executableURL
            ?? URL(fileURLWithPath: CommandLine.arguments[0])
        guard let parent = NSRunningApplication(processIdentifier: pid)?.bundleURL,
            let resources = Bundle(url: parent)?.resourceURL,
            isDesktopParent(executable: executable, parent: parent, resources: resources)
        else { throw Failure("Host computer use must be opened from the Desktop app.") }
        return pid
    }

    private static func isDesktopParent(executable: URL, parent: URL, resources: URL) -> Bool {
        let packaged = resources.appendingPathComponent("host-computer-use/t3-host-computer-use")
            .resolvingSymlinksInPath().path
        if executable.resolvingSymlinksInPath().path == packaged { return true }

        let root = executable.deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        // Use one POSIX spelling for development paths under aliases such as /tmp and /private/tmp.
        guard let rootPath = canonicalPath(root),
            let helperPath = canonicalPath(executable),
            helperPath.hasPrefix(rootPath + "/native/host-computer-use/build/"),
            let parentPath = canonicalPath(parent)
        else { return false }
        let devApps = [
            "apps/desktop/.electron-runtime/T3 Code (Dev).app",
            "apps/desktop/.electron-runtime/T3 Code (Beta).app",
            "apps/desktop/node_modules/electron/dist/Electron.app",
        ]
        return devApps.contains { canonicalPath(root.appendingPathComponent($0)) == parentPath }
    }

    private static func canonicalPath(_ url: URL) -> String? {
        url.withUnsafeFileSystemRepresentation { path in
            guard let path, let resolved = realpath(path, nil) else { return nil }
            defer { free(resolved) }
            return String(validatingCString: resolved)
        }
    }

    private static func write(_ value: some Encodable) throws {
        try FileHandle.standardOutput.write(contentsOf: JSONEncoder().encode(value))
    }

    private static func availableWindows(parentPid: pid_t) async throws -> [SCWindow] {
        let permissions = Permissions.current
        guard permissions.accessibility && permissions.screenRecording else {
            throw Failure("Allow Accessibility and Screen Recording in System Settings.")
        }
        return try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
            .windows.filter {
                $0.windowLayer == 0 && $0.isOnScreen && $0.owningApplication?.processID != parentPid
                    && $0.frame.width >= 40 && $0.frame.height >= 40
            }
    }

    private static func launchedAt(_ pid: pid_t, app: NSRunningApplication?) -> TimeInterval? {
        if let date = app?.launchDate { return date.timeIntervalSince1970 }
        var info = proc_bsdinfo()
        let size = MemoryLayout<proc_bsdinfo>.size
        guard proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, Int32(size)) == size else { return nil }
        return TimeInterval(info.pbi_start_tvsec) + TimeInterval(info.pbi_start_tvusec) / 1_000_000
    }

    private static func target(for window: SCWindow) -> Target? {
        guard let owner = window.owningApplication,
            let app = NSRunningApplication(processIdentifier: owner.processID),
            app.activationPolicy == .regular,
            let launchedAt = launchedAt(owner.processID, app: app),
            !owner.bundleIdentifier.isEmpty,
            !["com.apple.systempreferences", "com.apple.SecurityAgent"].contains(owner.bundleIdentifier)
        else { return nil }
        return Target(
            pid: owner.processID, windowId: window.windowID,
            name: String(owner.applicationName.prefix(160)),
            bundleId: String(owner.bundleIdentifier.prefix(160)),
            title: String((window.title ?? "").prefix(160)),
            launchedAt: launchedAt
        )
    }

    private static func preview(_ window: SCWindow) async throws -> Preview {
        // The standalone helper needs an AppKit WindowServer connection before creating a filter.
        let application = NSApplication.shared
        guard application.activationPolicy() == .prohibited || application.setActivationPolicy(.prohibited)
        else { throw Failure("Could not initialize window capture as a background process.") }

        let filter = SCContentFilter(desktopIndependentWindow: window)
        let configuration = SCStreamConfiguration()
        let scale = min(1, 1280 / max(window.frame.width, window.frame.height))
        configuration.width = max(1, Int(window.frame.width * scale))
        configuration.height = max(1, Int(window.frame.height * scale))
        configuration.showsCursor = false
        configuration.ignoreShadowsSingleWindow = true
        configuration.includeChildWindows = false
        let image = try await SCScreenshotManager.captureImage(
            contentFilter: filter, configuration: configuration
        )
        let bitmap = NSBitmapImageRep(cgImage: image)
        guard let bytes = bitmap.representation(using: .jpeg, properties: [.compressionFactor: 0.72])
        else { throw Failure("Could not encode the approved window.") }
        return Preview(
            dataUrl: "data:image/jpeg;base64," + bytes.base64EncodedString(),
            width: image.width, height: image.height
        )
    }

    private static func attribute(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success else {
            return nil
        }
        return value
    }

    /// `nil` only when the app says it has no such value, so a timeout or an app that does not
    /// answer never passes for "nothing is focused" or "not a password field".
    private static func requiredAttribute(
        _ element: AXUIElement, _ name: String
    ) throws -> CFTypeRef? {
        var value: CFTypeRef?
        switch AXUIElementCopyAttributeValue(element, name as CFString, &value) {
        case .success: return value
        case .noValue, .attributeUnsupported: return nil
        default: throw Failure("The app did not say which field is focused. Try again.")
        }
    }

    /// macOS turns this on while a password field in any app is being typed into, including web
    /// pages whose fields Accessibility does not show.
    private static func refuseSecureInput() throws {
        guard !IsSecureEventInputEnabled() else {
            throw Failure(
                "A password field is focused or an app has turned on secure keyboard entry, so an agent cannot type, press keys or use menus."
            )
        }
    }

    /// Chromium builds its web accessibility tree after an assistive client first uses the
    /// application element. Reading the role makes that request without putting the app into a
    /// permanent screen-reader mode.
    private static func focusedEditableField(
        _ app: AXUIElement, window: AXUIElement
    ) async throws -> AXUIElement? {
        for attempt in 0..<8 {
            if let field = try focusedField(app, window: window), isEditable(field),
                let fieldWindow = element(attribute(field, kAXWindowAttribute)),
                CFEqual(fieldWindow, window)
            {
                return field
            }
            if attempt < 7 { try await Task.sleep(for: .milliseconds(100)) }
        }
        return nil
    }

    /// The focused field, once it is known not to be a password field or in another window.
    private static func focusedField(
        _ app: AXUIElement, window: AXUIElement
    ) throws -> AXUIElement? {
        try refuseSecureInput()
        guard let field = element(try requiredAttribute(app, kAXFocusedUIElementAttribute)) else {
            return nil
        }
        let fieldWindow = element(try requiredAttribute(field, kAXWindowAttribute))
        let subrole = try requiredAttribute(field, kAXSubroleAttribute) as? String
        guard fieldWindow == nil || CFEqual(fieldWindow, window),
            subrole != kAXSecureTextFieldSubrole
        else { throw Failure("The focused field does not accept input from an agent.") }
        return field
    }

    /// Whether typed text lands in this element itself, not in something it only contains, like
    /// the page a browser reports as focused before it has described the page's fields.
    private static func isEditable(_ field: AXUIElement) -> Bool {
        let role = attribute(field, kAXRoleAttribute) as? String
        if role == "AXWebArea" { return false }
        if [kAXTextFieldRole, kAXTextAreaRole, kAXComboBoxRole].contains(role) { return true }
        var settable = DarwinBoolean(false)
        return AXUIElementIsAttributeSettable(field, kAXValueAttribute as CFString, &settable)
            == .success && settable.boolValue
    }

    /// Pasting would put the user's clipboard, which is not part of the shared window, into it.
    private static func pastes(_ item: AXUIElement) throws -> Bool {
        // The command character and action name do not change with the app's language.
        let key = try requiredAttribute(item, kAXMenuItemCmdCharAttribute) as? String
        let identifier = try requiredAttribute(item, kAXIdentifierAttribute) as? String
        let title = try requiredAttribute(item, kAXTitleAttribute) as? String
        return key?.lowercased() == "v"
            || [identifier, title].contains { $0?.lowercased().contains("paste") == true }
    }

    private static func element(_ value: CFTypeRef?) -> AXUIElement? {
        guard let value, CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
        return unsafeDowncast(value, to: AXUIElement.self)
    }

    private static func bounds(_ window: AXUIElement) -> CGRect? {
        guard let rawPosition = attribute(window, kAXPositionAttribute),
            let rawSize = attribute(window, kAXSizeAttribute),
            CFGetTypeID(rawPosition) == AXValueGetTypeID(),
            CFGetTypeID(rawSize) == AXValueGetTypeID()
        else { return nil }
        var position = CGPoint.zero
        var size = CGSize.zero
        guard AXValueGetValue(unsafeDowncast(rawPosition, to: AXValue.self), .cgPoint, &position),
            AXValueGetValue(unsafeDowncast(rawSize, to: AXValue.self), .cgSize, &size)
        else { return nil }
        return CGRect(origin: position, size: size)
    }

    private static func matches(_ window: AXUIElement, target: Target, frame: CGRect) -> Bool {
        guard let bounds = bounds(window),
            abs(bounds.minX - frame.minX) <= 1, abs(bounds.minY - frame.minY) <= 1,
            abs(bounds.width - frame.width) <= 1, abs(bounds.height - frame.height) <= 1
        else { return false }
        let title = (attribute(window, kAXTitleAttribute) as? String ?? "")
        return target.title.isEmpty || title == target.title || title == target.title + " - " + target.name
    }

    private static func verifyFocus(
        _ app: AXUIElement, window: AXUIElement, target: Target
    ) throws {
        let permissions = Permissions.current
        guard permissions.accessibility && permissions.screenRecording,
            NSWorkspace.shared.frontmostApplication?.processIdentifier == target.pid,
            launchedAt(target.pid, app: NSRunningApplication(processIdentifier: target.pid))
                == target.launchedAt,
            let focused = element(attribute(app, kAXFocusedWindowAttribute)),
            CFEqual(focused, window)
        else { throw Failure("Bring the approved app window to the front and try again.") }
    }

    private final class ClosedFlag {
        var closed = false
    }

    /// Returns once the window closes, its app quits, or CCode exits. Minimizing, hiding and
    /// moving to another Space keep the window, so they do not count as closing.
    private static func waitUntilClosed(_ target: Target, parentPid: pid_t) async throws {
        let app = AXUIElementCreateApplication(target.pid)
        AXUIElementSetMessagingTimeout(app, 0.5)
        guard let window = try await accessibilityWindow(app, target: target) else {
            throw Failure("Could not identify the approved Accessibility window.")
        }

        let flag = ClosedFlag()
        var created: AXObserver?
        guard AXObserverCreate(target.pid, { _, _, _, context in
            guard let context else { return }
            Unmanaged<ClosedFlag>.fromOpaque(context).takeUnretainedValue().closed = true
        }, &created) == .success, let observer = created,
            AXObserverAddNotification(
                observer, window, kAXUIElementDestroyedNotification as CFString,
                Unmanaged.passUnretained(flag).toOpaque()
            ) == .success
        else { throw Failure("Could not watch the approved window.") }
        CFRunLoopAddSource(
            CFRunLoopGetMain(), AXObserverGetRunLoopSource(observer), .defaultMode
        )

        while !flag.closed, getppid() == parentPid, AXIsProcessTrusted(),
            launchedAt(target.pid, app: NSRunningApplication(processIdentifier: target.pid))
                == target.launchedAt,
            isOpen(window, app: app, target: target)
        {
            try await Task.sleep(for: .milliseconds(250))
        }
        withExtendedLifetime((observer, flag)) {}
    }

    private static func accessibilityWindow(
        _ app: AXUIElement, target: Target
    ) async throws -> AXUIElement? {
        // The window can still be moving when the session starts.
        for _ in 0..<10 {
            if let entry = windowInfo(target.windowId),
                let rawBounds = entry[kCGWindowBounds as String] as? NSDictionary,
                let frame = CGRect(dictionaryRepresentation: rawBounds)
            {
                let windows = attribute(app, kAXWindowsAttribute) as? [AXUIElement] ?? []
                let found = windows.filter { matches($0, target: target, frame: frame) }
                if found.count == 1 { return found.first }
            }
            try await Task.sleep(for: .milliseconds(200))
        }
        return nil
    }

    private static func windowInfo(_ windowId: CGWindowID) -> [String: Any]? {
        (CGWindowListCopyWindowInfo([.optionIncludingWindow], windowId) as? [[String: Any]])?.first
    }

    private static func isOpen(_ window: AXUIElement, app: AXUIElement, target: Target) -> Bool {
        guard let entry = windowInfo(target.windowId),
            entry[kCGWindowOwnerPID as String] as? pid_t == target.pid
        else { return false }
        var role: CFTypeRef?
        return AXUIElementCopyAttributeValue(window, kAXRoleAttribute as CFString, &role)
            != .invalidUIElement
    }

    // US-ANSI virtual key codes from Carbon's Events.h.
    private static let keyCodes: [String: CGKeyCode] = {
        var codes: [String: CGKeyCode] = [
            "return": 36, "tab": 48, "space": 49, "delete": 51, "escape": 53,
            "forwardDelete": 117, "home": 115, "end": 119, "pageUp": 116, "pageDown": 121,
            "left": 123, "right": 124, "down": 125, "up": 126,
        ]
        let letters: [(String, CGKeyCode)] = [
            ("a", 0), ("s", 1), ("d", 2), ("f", 3), ("h", 4), ("g", 5), ("z", 6), ("x", 7),
            ("c", 8), ("v", 9), ("b", 11), ("q", 12), ("w", 13), ("e", 14), ("r", 15),
            ("y", 16), ("t", 17), ("1", 18), ("2", 19), ("3", 20), ("4", 21), ("6", 22),
            ("5", 23), ("9", 25), ("7", 26), ("8", 28), ("0", 29), ("o", 31), ("u", 32),
            ("i", 34), ("p", 35), ("l", 37), ("j", 38), ("k", 40), ("n", 45), ("m", 46),
        ]
        for (name, code) in letters { codes[name] = code }
        return codes
    }()

    private static let clipboardFailure = Failure(
        "An agent cannot paste the user's clipboard. Use a paste action with the text instead."
    )

    private static let modifierFlags: [String: CGEventFlags] = [
        "command": .maskCommand, "shift": .maskShift, "option": .maskAlternate,
        "control": .maskControl,
    ]

    private typealias SetWindowLocationFunction = @convention(c) (CGEvent, CGPoint) -> Void

    private static let setWindowLocation: SetWindowLocationFunction? = {
        _ = dlopen("/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight", RTLD_LAZY)
        guard let symbol = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "CGEventSetWindowLocation")
        else { return nil }
        return unsafeBitCast(symbol, to: SetWindowLocationFunction.self)
    }()

    /// A point inside the approved window that no other window covers.
    private static func visiblePoint(
        _ action: Request.Action, target: Target, frame: CGRect
    ) throws -> CGPoint {
        guard let x = action.x, let y = action.y, (0...1).contains(x), (0...1).contains(y) else {
            throw Failure("Coordinates must be between 0 and 1.")
        }
        let point = CGPoint(
            x: frame.minX + min(frame.width - 1, x * frame.width),
            y: frame.minY + min(frame.height - 1, y * frame.height)
        )
        let visible = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], 0)
            as? [[String: Any]] ?? []
        let topWindow = visible.first { entry in
            guard entry[kCGWindowLayer as String] as? Int == 0,
                let bounds = entry[kCGWindowBounds as String] as? NSDictionary,
                let rectangle = CGRect(dictionaryRepresentation: bounds)
            else { return false }
            return rectangle.contains(point)
        }
        guard topWindow?[kCGWindowNumber as String] as? CGWindowID == target.windowId else {
            throw Failure("The point is covered by a different window.")
        }
        return point
    }

    private static func perform(
        _ action: Request.Action, target: Target, frame: CGRect, focusFrom: pid_t?
    ) async throws {
        let app = AXUIElementCreateApplication(target.pid)
        AXUIElementSetMessagingTimeout(app, 0.5)
        _ = attribute(app, kAXRoleAttribute)
        let windows = attribute(app, kAXWindowsAttribute) as? [AXUIElement] ?? []
        let matchingWindows = windows.filter { matches($0, target: target, frame: frame) }
        guard matchingWindows.count == 1, let window = matchingWindows.first else {
            throw Failure("Could not identify the approved Accessibility window.")
        }

        if let focusFrom, NSWorkspace.shared.frontmostApplication?.processIdentifier == focusFrom,
            let running = NSRunningApplication(processIdentifier: target.pid),
            launchedAt(target.pid, app: running) == target.launchedAt
        {
            _ = running.activate()
            AXUIElementPerformAction(window, kAXRaiseAction as CFString)
            for _ in 0..<8 {
                if (try? verifyFocus(app, window: window, target: target)) != nil { break }
                try await Task.sleep(for: .milliseconds(40))
            }
        }

        switch action.kind {
        case "click":
            try verifyFocus(app, window: window, target: target)
            let point = try visiblePoint(action, target: target, frame: frame)
            let source = CGEventSource(stateID: .combinedSessionState)
            guard let down = CGEvent(mouseEventSource: source, mouseType: .leftMouseDown,
                                     mouseCursorPosition: point, mouseButton: .left),
                let up = CGEvent(mouseEventSource: source, mouseType: .leftMouseUp,
                                 mouseCursorPosition: point, mouseButton: .left)
            else { throw Failure("Could not create the click.") }
            for event in [down, up] {
                event.setIntegerValueField(.eventTargetUnixProcessID, value: Int64(target.pid))
                event.setIntegerValueField(
                    CGEventField(rawValue: 91)!, value: Int64(target.windowId)
                )
                event.setIntegerValueField(
                    CGEventField(rawValue: 92)!, value: Int64(target.windowId)
                )
                if let field = CGEventField(rawValue: 51) {
                    event.setIntegerValueField(field, value: Int64(target.windowId))
                }
                if let field = CGEventField(rawValue: 58) {
                    event.setIntegerValueField(field, value: 1)
                }
            }
            let windowLocalPoint = CGPoint(x: point.x - frame.minX, y: point.y - frame.minY)
            if let setWindowLocation {
                setWindowLocation(down, windowLocalPoint)
                setWindowLocation(up, windowLocalPoint)
            }
            down.setIntegerValueField(.mouseEventClickState, value: 1)
            down.setDoubleValueField(.mouseEventPressure, value: 1)
            up.setIntegerValueField(.mouseEventClickState, value: 1)
            up.setDoubleValueField(.mouseEventPressure, value: 0)
            try verifyFocus(app, window: window, target: target)
            down.postToPid(target.pid)
            try await Task.sleep(for: .milliseconds(20))
            up.postToPid(target.pid)

        case "scroll":
            try verifyFocus(app, window: window, target: target)
            let point = try visiblePoint(action, target: target, frame: frame)
            let dx = action.dx ?? 0
            let dy = action.dy ?? 0
            guard (-50...50).contains(dx), (-50...50).contains(dy),
                let scroll = CGEvent(scrollWheelEvent2Source: nil, units: .line, wheelCount: 2,
                                     wheel1: -dy, wheel2: -dx, wheel3: 0)
            else { throw Failure("Scroll by at most 50 lines each way.") }
            scroll.location = point
            try verifyFocus(app, window: window, target: target)
            scroll.postToPid(target.pid)

        case "key":
            try verifyFocus(app, window: window, target: target)
            guard let name = action.key, let code = keyCodes[name] else {
                throw Failure("Unknown key.")
            }
            var flags = CGEventFlags()
            for modifier in action.modifiers ?? [] {
                guard let flag = modifierFlags[modifier] else { throw Failure("Unknown modifier.") }
                flags.insert(flag)
            }
            guard !(name == "v" && flags.contains(.maskCommand)) else { throw clipboardFailure }
            _ = try focusedField(app, window: window)
            guard let down = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: true),
                let up = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: false)
            else { throw Failure("Could not create the key press.") }
            down.flags = flags
            up.flags = flags
            try verifyFocus(app, window: window, target: target)
            try refuseSecureInput()
            down.postToPid(target.pid)
            up.postToPid(target.pid)

        case "type", "paste":
            try verifyFocus(app, window: window, target: target)
            guard let text = action.text, !text.isEmpty, text.utf16.count <= 4096,
                let field = try await focusedEditableField(app, window: window)
            else { throw Failure("Focus an editable field in the approved window.") }

            if action.kind == "paste" {
                // Replacing the selection never reads or changes the shared system clipboard. Set
                // the whole value rather than AXSelectedText: browsers can accept that write and
                // then leave the field unchanged.
                guard let current = attribute(field, kAXValueAttribute) as? String
                else { throw Failure("The focused field does not support pasting through Accessibility.") }
                let currentValue = current as NSString
                var range = CFRange(location: currentValue.length, length: 0)
                if let rawRange = attribute(field, kAXSelectedTextRangeAttribute),
                    CFGetTypeID(rawRange) == AXValueGetTypeID()
                {
                    var selected = CFRange()
                    if AXValueGetValue(unsafeDowncast(rawRange, to: AXValue.self), .cfRange, &selected),
                        selected.location >= 0, selected.length >= 0,
                        selected.location <= currentValue.length,
                        selected.location + selected.length <= currentValue.length
                    {
                        range = selected
                    }
                }
                let next = currentValue.replacingCharacters(
                    in: NSRange(location: range.location, length: range.length), with: text
                )
                try refuseSecureInput()
                guard AXUIElementSetAttributeValue(field, kAXValueAttribute as CFString,
                                                   next as CFString) == .success
                else { throw Failure("The focused field does not support pasting through Accessibility.") }
                var insertion = CFRange(
                    location: range.location + (text as NSString).length, length: 0
                )
                if let selection = AXValueCreate(.cfRange, &insertion) {
                    AXUIElementSetAttributeValue(
                        field, kAXSelectedTextRangeAttribute as CFString, selection
                    )
                }
            } else {
                for character in text {
                    try verifyFocus(app, window: window, target: target)
                    try refuseSecureInput()
                    guard let currentField = element(attribute(app, kAXFocusedUIElementAttribute)),
                        CFEqual(currentField, field),
                        let down = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: true),
                        let up = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: false)
                    else { throw Failure("The approved text field lost focus.") }
                    let units = Array(String(character).utf16)
                    down.keyboardSetUnicodeString(stringLength: units.count, unicodeString: units)
                    up.keyboardSetUnicodeString(stringLength: units.count, unicodeString: units)
                    down.postToPid(target.pid)
                    up.postToPid(target.pid)
                }
            }

        case "menu":
            try verifyFocus(app, window: window, target: target)
            guard let path = action.path, (2...6).contains(path.count),
                var menu = element(attribute(app, kAXMenuBarAttribute))
            else { throw Failure("Provide a menu and an item in the approved app.") }
            for title in path {
                var children = attribute(menu, kAXChildrenAttribute) as? [AXUIElement] ?? []
                if children.count == 1, let submenu = children.first,
                    attribute(submenu, kAXRoleAttribute) as? String == kAXMenuRole
                {
                    children = attribute(submenu, kAXChildrenAttribute) as? [AXUIElement] ?? []
                }
                let matchingItems = children.filter { attribute($0, kAXTitleAttribute) as? String == title }
                guard matchingItems.count == 1, let item = matchingItems.first else {
                    throw Failure("The menu path does not identify a unique item.")
                }
                // Every level counts, so "Paste Special > Values" is refused too.
                guard !(try pastes(item)) else { throw clipboardFailure }
                menu = item
            }
            try verifyFocus(app, window: window, target: target)
            _ = try focusedField(app, window: window)
            guard AXUIElementPerformAction(menu, kAXPressAction as CFString) == .success else {
                throw Failure("Could not select the approved app's menu item.")
            }

        default:
            throw Failure("Unknown host computer use action.")
        }
    }
}
