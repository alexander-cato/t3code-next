import AppKit
@preconcurrency import ApplicationServices
import Carbon.HIToolbox
import ScreenCaptureKit
import os

struct Target: Codable, Equatable {
    let pid: pid_t
    let windowId: CGWindowID
    let name: String
    let bundleId: String
    let title: String
    let launchedAt: Double
}

private struct ListedTarget: Encodable {
    let target: Target
    let icon: String?

    private enum CodingKeys: String, CodingKey { case icon }

    func encode(to encoder: Encoder) throws {
        try target.encode(to: encoder)
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encodeIfPresent(icon, forKey: .icon)
    }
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
        let points: [[Double]]?
        let sourceSize: [Double]?
        let frame: Region?
        let button: String?
        let count: Int?
        let durationMs: Int?
    }

    struct Region: Decodable {
        let x, y, width, height: Double

        var fits: Bool {
            x >= 0 && y >= 0 && width > 0 && height > 0 && x + width <= 1 && y + height <= 1
        }
    }

    let region: Region?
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
    let windowSize: [CGFloat]
    let inFront: Bool
}

struct Failure: LocalizedError {
    let errorDescription: String?
    /// Reported apart from other failures, because CCode ends the session on it.
    let missingPermission: Bool

    init(_ description: String, missingPermission: Bool = false) {
        errorDescription = description
        self.missingPermission = missingPermission
    }
}

@MainActor
@main
struct HostComputerUse {
    static func main() async {
        do {
            guard let command = CommandLine.arguments.dropFirst().first else {
                throw Failure("Missing host computer use command.")
            }
            let parentPid = try desktopParent()
            if command == "elements" {
                // Stays open for the session, so like `watch` it must not touch ScreenCaptureKit.
                try WindowElements.serve(parentPid: parentPid)
                return
            }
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
                try write(listed(windows))
            case "watch":
                // This helper stays open for the session. It must not touch ScreenCaptureKit:
                // macOS can withhold capture completions from a second process at this path.
                guard let approved = request.target else { throw Failure("Missing approved window.") }
                try await waitUntilClosed(approved, parentPid: parentPid)
                try write(true)
            case "preview", "act":
                guard let approved = request.target else { throw Failure("Missing approved window.") }
                let windows = try await availableWindows(parentPid: parentPid)
                _ = try onScreen(approved)
                guard let window = windows.first(where: {
                    $0.windowID == approved.windowId && $0.owningApplication?.processID == approved.pid
                }),
                    let current = target(for: window),
                    current.launchedAt == approved.launchedAt,
                    current.bundleId == approved.bundleId
                else { throw windowGone }
                if command == "preview" {
                    let image = try await preview(window, region: request.region)
                    _ = try onScreen(approved)
                    try write(image)
                } else if let action = request.action {
                    try await perform(
                        action, target: current, frame: window.frame, parentPid: parentPid,
                        focus: request.focus == true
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
            exit((error as? Failure)?.missingPermission == true ? 3 : 1)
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
        guard permissions.accessibility && permissions.screenRecording else { throw permissionMissing }
        return try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
            .windows.filter {
                $0.windowLayer == 0 && $0.isOnScreen && $0.owningApplication?.processID != parentPid
                    && $0.frame.width >= 40 && $0.frame.height >= 40
            }
    }

    static func launchedAt(_ pid: pid_t, app: NSRunningApplication?) -> TimeInterval? {
        app?.launchDate?.timeIntervalSince1970 ?? startedAt(pid)
    }

    /// When the kernel started the process, which a reused process id cannot repeat.
    static func startedAt(_ pid: pid_t) -> TimeInterval? {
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

    /// Front to back. The first window of each app carries the app's icon.
    private static func listed(_ windows: [SCWindow]) -> [ListedTarget] {
        let onScreen = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID)
            as? [[CFString: Any]] ?? []
        let order = onScreen.enumerated().reduce(into: [CGWindowID: Int]()) { order, entry in
            guard let id = entry.element[kCGWindowNumber] as? CGWindowID else { return }
            order[id] = entry.offset
        }
        var seen = Set<pid_t>()
        return windows
            .sorted { (order[$0.windowID] ?? .max) < (order[$1.windowID] ?? .max) }
            .compactMap { target(for: $0) }
            .map { ListedTarget(target: $0, icon: seen.insert($0.pid).inserted ? icon($0.pid) : nil) }
    }

    private static func icon(_ pid: pid_t) -> String? {
        let size = 32
        guard let image = NSRunningApplication(processIdentifier: pid)?.icon,
            let bitmap = NSBitmapImageRep(
                bitmapDataPlanes: nil, pixelsWide: size, pixelsHigh: size, bitsPerSample: 8,
                samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB,
                bytesPerRow: 0, bitsPerPixel: 0
            )
        else { return nil }
        NSGraphicsContext.saveGraphicsState()
        defer { NSGraphicsContext.restoreGraphicsState() }
        NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: bitmap)
        image.draw(in: NSRect(x: 0, y: 0, width: size, height: size))
        guard let png = bitmap.representation(using: .png, properties: [:]), png.count <= 16_384
        else { return nil }
        return "data:image/png;base64," + png.base64EncodedString()
    }

    /// Screenshot pixels per point, so both helpers give an agent the same coordinates.
    static func previewScale(_ size: CGSize) -> CGFloat {
        min(1, 1280 / max(size.width, size.height))
    }

    private static func preview(_ window: SCWindow, region: Request.Region?) async throws -> Preview {
        // The standalone helper needs an AppKit WindowServer connection before creating a filter.
        let application = NSApplication.shared
        guard application.activationPolicy() == .prohibited || application.setActivationPolicy(.prohibited)
        else { throw Failure("Could not initialize window capture as a background process.") }

        let filter = SCContentFilter(desktopIndependentWindow: window)
        let configuration = SCStreamConfiguration()
        let size = window.frame.size
        var scale = previewScale(size)
        if let region {
            guard region.fits else { throw Failure("Invalid zoom region.") }
            // Crop the same isolated window, with more pixels for small controls. Bound both
            // the intermediate surface and the portion that goes back to the agent.
            scale = min(CGFloat(filter.pointPixelScale), 4096 / max(size.width, size.height),
                        1280 / max(size.width * region.width, size.height * region.height))
        }
        configuration.width = max(1, Int(window.frame.width * scale))
        configuration.height = max(1, Int(window.frame.height * scale))
        configuration.showsCursor = false
        configuration.ignoreShadowsSingleWindow = true
        configuration.includeChildWindows = false
        let image = try await SCScreenshotManager.captureImage(
            contentFilter: filter, configuration: configuration
        )
        let result: CGImage
        if let region {
            let crop = CGRect(
                x: region.x * Double(image.width), y: region.y * Double(image.height),
                width: region.width * Double(image.width), height: region.height * Double(image.height)
            )
            guard crop.width >= 1, crop.height >= 1, let detail = image.cropping(to: crop) else {
                throw Failure("The requested region is too small.")
            }
            result = detail
        } else {
            result = image
        }
        let bitmap = NSBitmapImageRep(cgImage: result)
        guard let bytes = bitmap.representation(using: .jpeg, properties: [.compressionFactor: 0.72])
        else { throw Failure("Could not encode the approved window.") }
        let active = NSWorkspace.shared.frontmostApplication?.processIdentifier
        var inFront = false
        if let active, window.owningApplication?.processID == active {
            let app = AXUIElementCreateApplication(active)
            AXUIElementSetMessagingTimeout(app, 0.1)
            if let focused = element(attribute(app, kAXFocusedWindowAttribute)) {
                inFront = windowId(focused) == window.windowID
            }
        }
        return Preview(
            dataUrl: "data:image/jpeg;base64," + bytes.base64EncodedString(),
            width: result.width, height: result.height, windowSize: [size.width, size.height],
            inFront: inFront
        )
    }

    static func attribute(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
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

    static func element(_ value: CFTypeRef?) -> AXUIElement? {
        guard let value, CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
        return unsafeDowncast(value, to: AXUIElement.self)
    }

    static func bounds(_ window: AXUIElement) -> CGRect? {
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

    private typealias WindowIdFunction = @convention(c) (
        AXUIElement, UnsafeMutablePointer<CGWindowID>
    ) -> AXError

    /// Private API, checked on macOS 27.2. No public call links an Accessibility window to the
    /// window id the user approved, and another window can have the same frame and title. If macOS
    /// drops it, no window can be confirmed, so nothing is acted on and a share ends as it starts.
    private static let windowIdFunction: WindowIdFunction? = {
        guard let symbol = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "_AXUIElementGetWindow")
        else { return nil }
        return unsafeBitCast(symbol, to: WindowIdFunction.self)
    }()

    static func windowId(_ window: AXUIElement) -> CGWindowID? {
        var id = CGWindowID(0)
        guard let windowIdFunction, windowIdFunction(window, &id) == .success, id != 0 else { return nil }
        return id
    }

    /// This can wait for the app, so read what else depends on the app after it, and then call
    /// `verifyApproved`.
    static func confirmWindow(
        _ window: AXUIElement, target: Target, parentPid: pid_t, startedAt: TimeInterval
    ) throws {
        guard windowId(window) == target.windowId else {
            // A lock or a missing permission also hides the id, and is the better reason.
            try verifyApproved(target, parentPid: parentPid, startedAt: startedAt)
            throw windowGone
        }
    }

    /// What can change while an app is slow to answer. It never waits for the app, so call it last,
    /// right before the action.
    static func verifyApproved(
        _ target: Target, parentPid: pid_t, startedAt: TimeInterval
    ) throws {
        let permissions = Permissions.current
        guard permissions.accessibility && permissions.screenRecording else { throw permissionMissing }
        guard getppid() == parentPid else { throw Failure("CCode is no longer running.") }
        let entry = try onScreen(target)
        guard self.startedAt(target.pid) == startedAt,
            entry[kCGWindowLayer as String] as? Int == 0
        else { throw windowGone }
    }

    private static func matches(_ window: AXUIElement, target: Target, frame: CGRect) -> Bool {
        guard let bounds = bounds(window),
            abs(bounds.minX - frame.minX) <= 1, abs(bounds.minY - frame.minY) <= 1,
            abs(bounds.width - frame.width) <= 1, abs(bounds.height - frame.height) <= 1
        else { return false }
        // Custom windows can expose a different title to Accessibility and ScreenCaptureKit.
        return windowId(window) == target.windowId
    }

    private static func verifyFocus(
        _ app: AXUIElement, window: AXUIElement, target: Target, parentPid: pid_t,
        startedAt: TimeInterval
    ) throws {
        try confirmWindow(window, target: target, parentPid: parentPid, startedAt: startedAt)
        guard let focused = element(attribute(app, kAXFocusedWindowAttribute)),
            CFEqual(focused, window),
            NSWorkspace.shared.frontmostApplication?.processIdentifier == target.pid,
            launchedAt(target.pid, app: NSRunningApplication(processIdentifier: target.pid))
                == target.launchedAt
        else { throw Failure("Bring the approved app window to the front and try again.") }
        try verifyApproved(target, parentPid: parentPid, startedAt: startedAt)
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

        // Every window's handle is invalid while the screen is locked and valid again afterwards,
        // and the lock is not reported at the same instant. Closing sets the flag either way.
        var invalidChecks = 0
        while !flag.closed, getppid() == parentPid, AXIsProcessTrusted(),
            launchedAt(target.pid, app: NSRunningApplication(processIdentifier: target.pid))
                == target.launchedAt,
            existing(target) != nil, invalidChecks < 4
        {
            invalidChecks = isInvalid(window) && !screenIsLocked() ? invalidChecks + 1 : 0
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

    static let permissionMissing = Failure(
        "Allow Accessibility and Screen Recording in System Settings.", missingPermission: true
    )
    static let windowGone = Failure("The approved app window is no longer available.")

    /// The approved window's entry while it can be used, or a throw saying why it cannot be.
    static func onScreen(_ target: Target) throws -> [String: Any] {
        guard !screenIsLocked() else { throw Failure("The Mac's screen is locked.") }
        guard let entry = existing(target) else { throw windowGone }
        guard entry[kCGWindowIsOnscreen as String] as? Bool == true else {
            throw Failure("The window is minimized, hidden or on another Space.")
        }
        return entry
    }

    /// Unlike `windowInfo`, this still finds the window while it is minimized or its app is hidden.
    private static func existing(_ target: Target) -> [String: Any]? {
        var id = UnsafeRawPointer(bitPattern: UInt(target.windowId))
        let ids = CFArrayCreate(nil, &id, 1, nil)
        guard let entry = (CGWindowListCreateDescriptionFromArray(ids) as? [[String: Any]])?.first,
            entry[kCGWindowOwnerPID as String] as? pid_t == target.pid
        else { return nil }
        return entry
    }

    private static func isInvalid(_ window: AXUIElement) -> Bool {
        var role: CFTypeRef?
        return AXUIElementCopyAttributeValue(window, kAXRoleAttribute as CFString, &role)
            == .invalidUIElement
    }

    private static func screenIsLocked() -> Bool {
        let session = CGSessionCopyCurrentDictionary() as? [String: Any]
        return session?["CGSSessionScreenIsLocked"] as? Bool ?? false
    }

    // US-ANSI virtual key codes from Carbon's Events.h.
    private static let keyCodes: [String: CGKeyCode] = {
        var codes: [String: CGKeyCode] = [
            "return": 36, "tab": 48, "space": 49, "delete": 51, "escape": 53,
            "forwardDelete": 117, "home": 115, "end": 119, "pageUp": 116, "pageDown": 121,
            "left": 123, "right": 124, "down": 125, "up": 126,
            "=": 24, "-": 27, "]": 30, "[": 33, "'": 39, ";": 41, "\\": 42, ",": 43,
            "/": 44, ".": 47, "`": 50,
            "f1": 122, "f2": 120, "f3": 99, "f4": 118, "f5": 96, "f6": 97,
            "f7": 98, "f8": 100, "f9": 101, "f10": 109, "f11": 103, "f12": 111,
            "f13": 105, "f14": 107, "f15": 113, "f16": 106, "f17": 64, "f18": 79,
            "f19": 80, "f20": 90,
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
        x: Double?, y: Double?, target: Target, frame: CGRect
    ) throws -> CGPoint {
        guard let x, let y, (0...1).contains(x), (0...1).contains(y) else {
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
        guard let topWindow, topWindow[kCGWindowNumber as String] as? CGWindowID == target.windowId,
            let bounds = topWindow[kCGWindowBounds as String] as? NSDictionary,
            let current = CGRect(dictionaryRepresentation: bounds), current == frame
        else {
            throw Failure("The point is covered by a different window.")
        }
        return point
    }

    private static func address(_ event: CGEvent, to target: Target, point: CGPoint, frame: CGRect) {
        event.setIntegerValueField(.eventTargetUnixProcessID, value: Int64(target.pid))
        for raw in [91, 92, 51] as [UInt32] {
            if let field = CGEventField(rawValue: raw) {
                event.setIntegerValueField(field, value: Int64(target.windowId))
            }
        }
        if let field = CGEventField(rawValue: 58) { event.setIntegerValueField(field, value: 1) }
        setWindowLocation?(event, CGPoint(x: point.x - frame.minX, y: point.y - frame.minY))
    }

    // One operation per process. Stop must unwind the matching up event even during a long drag.
    private nonisolated static let stopped = OSAllocatedUnfairLock(initialState: false)

    private static func cancellationSource() -> any DispatchSourceSignal {
        let source = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .global())
        source.setEventHandler { @Sendable in stopped.withLock { $0 = true } }
        source.resume()
        signal(SIGTERM, SIG_IGN)
        return source
    }

    private static func checkCancellation() throws {
        if stopped.withLock({ $0 }) { throw Failure("The action was interrupted.") }
    }

    private static func hold(_ milliseconds: Int, verify: () throws -> Void) async throws {
        let clock = ContinuousClock()
        let end = clock.now + .milliseconds(milliseconds)
        while clock.now < end {
            try await clock.sleep(until: min(end, clock.now + .milliseconds(30)))
            try checkCancellation()
            try verify()
        }
    }

    private static func pointer(
        _ action: Request.Action, target: Target, frame: CGRect, startedAt: TimeInterval,
        flags: CGEventFlags, duration: Int, verify: () throws -> Void
    ) async throws {
        let button: CGMouseButton
        let down, dragged, up: CGEventType
        switch action.button ?? "left" {
        case "left": (button, down, dragged, up) = (.left, .leftMouseDown, .leftMouseDragged, .leftMouseUp)
        case "right": (button, down, dragged, up) = (.right, .rightMouseDown, .rightMouseDragged, .rightMouseUp)
        case "middle": (button, down, dragged, up) = (.center, .otherMouseDown, .otherMouseDragged, .otherMouseUp)
        default: throw Failure("Unknown mouse button.")
        }
        let count = action.count ?? 1
        guard (1...3).contains(count), count == 1 || action.durationMs == nil else {
            throw Failure("Only a single click can be held.")
        }
        let path = action.points ?? []
        guard action.kind != "drag" || ((1...64).contains(path.count) &&
            path.allSatisfy({ $0.count == 2 && $0.allSatisfy { (0...1).contains($0) } }))
        else { throw Failure("Provide a path inside the shared window.") }
        let source = CGEventSource(stateID: .privateState)
        func event(_ type: CGEventType, _ point: CGPoint, _ clicks: Int) throws -> CGEvent {
            guard let event = CGEvent(mouseEventSource: source, mouseType: type,
                                      mouseCursorPosition: point, mouseButton: button)
            else { throw Failure("Could not create the pointer event.") }
            address(event, to: target, point: point, frame: frame)
            event.flags = flags
            event.setIntegerValueField(.mouseEventClickState, value: Int64(clicks))
            event.setDoubleValueField(.mouseEventPressure, value: type == down || type == dragged ? 1 : 0)
            return event
        }

        let cancellation = cancellationSource()
        defer { cancellation.cancel() }
        func checkedPoint(_ x: Double?, _ y: Double?) throws -> CGPoint {
            try checkCancellation()
            try verify()
            let point = try visiblePoint(x: x, y: y, target: target, frame: frame)
            try checkCancellation()
            return point
        }
        guard let x = action.x, let y = action.y else { throw Failure("Missing pointer position.") }
        if action.kind == "move" {
            try event(.mouseMoved, checkedPoint(x, y), 0).postToPid(target.pid)
            return
        }
        for click in 1...count {
            if click > 1 { try await Task.sleep(for: .milliseconds(40)) }
            let start = try checkedPoint(x, y)
            var release = try event(up, start, click)
            let press = try event(down, start, click)
            try checkCancellation()
            press.postToPid(target.pid)
            defer {
                if self.startedAt(target.pid) == startedAt { release.postToPid(target.pid) }
            }
            if action.kind == "click" {
                try await hold(duration, verify: verify)
                continue
            }
            // AX checks take time. Schedule against the original press rather than extending
            // a held button by one round trip to the target for every sample.
            let clock = ContinuousClock()
            let began = clock.now
            let steps = max(1, duration / (16 * path.count))
            var previous = [x, y]
            for (index, destination) in path.enumerated() {
                for step in 1...steps {
                    let time = began + .milliseconds(duration * (index * steps + step) / (path.count * steps))
                    if step < steps && time < clock.now { continue }
                    try await clock.sleep(until: time)
                    let t = Double(step) / Double(steps)
                    let point = try checkedPoint(
                        previous[0] + (destination[0] - previous[0]) * t,
                        previous[1] + (destination[1] - previous[1]) * t
                    )
                    let motion = try event(dragged, point, click)
                    let nextRelease = try event(up, point, click)
                    try checkCancellation()
                    motion.postToPid(target.pid)
                    release = nextRelease
                }
                previous = destination
            }
        }
    }

    private static func setFrame(
        _ region: Request.Region?, window: AXUIElement, current: CGRect, verify: () throws -> Void
    ) throws {
        try verify()
        let screens = NSScreen.screens
        guard let region, region.fits, let top = screens.first?.frame.maxY,
            let screen = screens.first(where: {
                $0.frame.contains(CGPoint(x: current.midX, y: top - current.midY))
            }), attribute(window, "AXFullScreen") as? Bool != true
        else { throw Failure("Choose a frame within the window’s current display, outside full screen.") }

        // AX uses global top-left coordinates. Only expose fractions of this display's work area.
        let area = screen.visibleFrame
        var origin = CGPoint(
            x: (area.minX + region.x * area.width).rounded(),
            y: (top - area.maxY + region.y * area.height).rounded()
        )
        var size = CGSize(
            width: (region.width * area.width).rounded(.down),
            height: (region.height * area.height).rounded(.down)
        )
        let position = kAXPositionAttribute as CFString
        let extent = kAXSizeAttribute as CFString
        func writable(_ key: CFString) -> Bool {
            var value = DarwinBoolean(false)
            return AXUIElementIsAttributeSettable(window, key, &value) == .success && value.boolValue
        }
        guard size.width >= 100, size.height >= 80,
            let move = AXValueCreate(.cgPoint, &origin), let resize = AXValueCreate(.cgSize, &size),
            (current.size == size || writable(extent)), (current.origin == origin || writable(position))
        else { throw Failure("The window cannot be moved or resized to that frame.") }
        let partial = Failure("The app did not confirm that frame. Check the window before trying again.")
        func moveWindow() throws {
            try verify()
            guard AXUIElementSetAttributeValue(window, position, move) == .success else { throw partial }
        }
        // macOS clips a growing window at the Dock. Move away from the edge first, then correct
        // any position constraint that only goes away once the other dimension has shrunk.
        if current.origin != origin && (size.width > current.width || size.height > current.height) {
            try moveWindow()
        }
        if size != current.size {
            try verify()
            guard AXUIElementSetAttributeValue(window, extent, resize) == .success,
                let resized = bounds(window), resized.size == size
            else { throw partial }
        }
        if bounds(window)?.origin != origin { try moveWindow() }
        try verify()
        guard bounds(window) == CGRect(origin: origin, size: size) else { throw partial }
    }

    private static func perform(
        _ action: Request.Action, target: Target, frame: CGRect, parentPid: pid_t, focus: Bool
    ) async throws {
        guard let startedAt = startedAt(target.pid) else { throw windowGone }
        let app = AXUIElementCreateApplication(target.pid)
        AXUIElementSetMessagingTimeout(app, 0.5)
        _ = attribute(app, kAXRoleAttribute)
        let windows = attribute(app, kAXWindowsAttribute) as? [AXUIElement] ?? []
        let matchingWindows = windows.filter { matches($0, target: target, frame: frame) }
        guard matchingWindows.count == 1, let window = matchingWindows.first else {
            try verifyApproved(target, parentPid: parentPid, startedAt: startedAt)
            throw Failure("Could not identify the approved Accessibility window.")
        }

        func verify() throws {
            try verifyFocus(
                app, window: window, target: target, parentPid: parentPid, startedAt: startedAt
            )
        }

        if focus, NSWorkspace.shared.frontmostApplication?.processIdentifier == parentPid,
            let running = NSRunningApplication(processIdentifier: target.pid),
            launchedAt(target.pid, app: running) == target.launchedAt
        {
            try confirmWindow(window, target: target, parentPid: parentPid, startedAt: startedAt)
            try verifyApproved(target, parentPid: parentPid, startedAt: startedAt)
            _ = running.activate()
            AXUIElementPerformAction(window, kAXRaiseAction as CFString)
            for _ in 0..<8 {
                do {
                    try verify()
                    break
                } catch let failure as Failure where failure.missingPermission { throw failure } catch {}
                try await Task.sleep(for: .milliseconds(40))
            }
        }

        var flags = CGEventFlags()
        for modifier in action.modifiers ?? [] {
            guard let flag = modifierFlags[modifier] else { throw Failure("Unknown modifier.") }
            flags.insert(flag)
        }
        let duration = action.durationMs ?? (action.kind == "drag" ? 360 : 20)
        guard (1...3000).contains(duration) else { throw Failure("Invalid duration.") }
        if let sourceSize = action.sourceSize, sourceSize != [frame.width, frame.height] {
            throw Failure("The window was resized. Take a new screenshot before acting.")
        }
        switch action.kind {
        case "focus":
            guard focus else { throw Failure("Bringing the window forward needs approval.") }
            try verify()

        case "frame":
            try setFrame(action.frame, window: window, current: frame, verify: verify)

        case "move", "click", "drag":
            try await pointer(action, target: target, frame: frame, startedAt: startedAt,
                              flags: flags, duration: duration, verify: verify)

        case "scroll":
            try verify()
            let point = try visiblePoint(x: action.x, y: action.y, target: target, frame: frame)
            let dx = action.dx ?? 0
            let dy = action.dy ?? 0
            guard (-50...50).contains(dx), (-50...50).contains(dy),
                let scroll = CGEvent(scrollWheelEvent2Source: nil, units: .line, wheelCount: 2,
                                     wheel1: -dy, wheel2: -dx, wheel3: 0)
            else { throw Failure("Scroll by at most 50 lines each way.") }
            scroll.location = point
            scroll.flags = flags
            address(scroll, to: target, point: point, frame: frame)
            try verify()
            scroll.postToPid(target.pid)

        case "key":
            try verify()
            guard let name = action.key, let code = keyCodes[name] else {
                throw Failure("Unknown key.")
            }
            guard !(name == "v" && flags.contains(.maskCommand)) else { throw clipboardFailure }
            _ = try focusedField(app, window: window)
            guard let down = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: true),
                let up = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: false)
            else { throw Failure("Could not create the key press.") }
            down.flags = flags
            up.flags = flags
            let cancellation = cancellationSource()
            defer { cancellation.cancel() }
            try verify()
            try refuseSecureInput()
            try checkCancellation()
            down.postToPid(target.pid)
            defer {
                if self.startedAt(target.pid) == startedAt { up.postToPid(target.pid) }
            }
            if action.durationMs != nil {
                try await hold(duration) {
                    try verify()
                    try refuseSecureInput()
                }
            }

        case "type", "paste":
            try verify()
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
                guard let latest = try focusedField(app, window: window), CFEqual(field, latest),
                    attribute(field, kAXValueAttribute) as? String == current
                else { throw Failure("The text field changed. Look again.") }
                try verify()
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
                    guard let currentField = try focusedField(app, window: window),
                        CFEqual(currentField, field),
                        let down = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: true),
                        let up = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: false)
                    else { throw Failure("The approved text field lost focus.") }
                    let units = Array(String(character).utf16)
                    down.keyboardSetUnicodeString(stringLength: units.count, unicodeString: units)
                    up.keyboardSetUnicodeString(stringLength: units.count, unicodeString: units)
                    try verify()
                    try refuseSecureInput()
                    down.postToPid(target.pid)
                    up.postToPid(target.pid)
                }
            }

        case "menu":
            try verify()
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
            _ = try focusedField(app, window: window)
            try verify()
            try refuseSecureInput()
            guard AXUIElementPerformAction(menu, kAXPressAction as CFString) == .success else {
                throw Failure("Could not select the approved app's menu item.")
            }

        default:
            throw Failure("Unknown host computer use action.")
        }
    }
}
