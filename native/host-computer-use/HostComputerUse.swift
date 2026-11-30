import AppKit
@preconcurrency import ApplicationServices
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

    private static func target(for window: SCWindow) -> Target? {
        guard let owner = window.owningApplication,
            let app = NSRunningApplication(processIdentifier: owner.processID),
            app.activationPolicy == .regular,
            let date = app.launchDate,
            !owner.bundleIdentifier.isEmpty,
            !["com.apple.systempreferences", "com.apple.SecurityAgent"].contains(owner.bundleIdentifier)
        else { return nil }
        return Target(
            pid: owner.processID, windowId: window.windowID,
            name: String(owner.applicationName.prefix(160)),
            bundleId: String(owner.bundleIdentifier.prefix(160)),
            title: String((window.title ?? "").prefix(160)),
            launchedAt: date.timeIntervalSince1970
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
        return target.title.isEmpty
            || String((attribute(window, kAXTitleAttribute) as? String ?? "").prefix(160)) == target.title
    }

    private static func verifyFocus(
        _ app: AXUIElement, window: AXUIElement, target: Target
    ) throws {
        let permissions = Permissions.current
        guard permissions.accessibility && permissions.screenRecording,
            NSWorkspace.shared.frontmostApplication?.processIdentifier == target.pid,
            NSRunningApplication(processIdentifier: target.pid)?.launchDate?.timeIntervalSince1970
                == target.launchedAt,
            let focused = element(attribute(app, kAXFocusedWindowAttribute)),
            CFEqual(focused, window)
        else { throw Failure("Bring the approved app window to the front and try again.") }
    }

    private static func perform(
        _ action: Request.Action, target: Target, frame: CGRect, focusFrom: pid_t?
    ) async throws {
        let app = AXUIElementCreateApplication(target.pid)
        AXUIElementSetMessagingTimeout(app, 0.5)
        let windows = attribute(app, kAXWindowsAttribute) as? [AXUIElement] ?? []
        let matchingWindows = windows.filter { matches($0, target: target, frame: frame) }
        guard matchingWindows.count == 1, let window = matchingWindows.first else {
            throw Failure("Could not identify the approved Accessibility window.")
        }

        if let focusFrom, NSWorkspace.shared.frontmostApplication?.processIdentifier == focusFrom,
            let running = NSRunningApplication(processIdentifier: target.pid),
            running.launchDate?.timeIntervalSince1970 == target.launchedAt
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
            guard let x = action.x, let y = action.y, (0...1).contains(x), (0...1).contains(y) else {
                throw Failure("Click coordinates must be between 0 and 1.")
            }
            let point = CGPoint(
                x: frame.minX + min(frame.width - 1, x * frame.width),
                y: frame.minY + min(frame.height - 1, y * frame.height)
            )
            let visible = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], 0)
                as? [[String: Any]] ?? []
            let topWindow = visible.first { entry in
                guard let bounds = entry[kCGWindowBounds as String] as? NSDictionary,
                    let rectangle = CGRect(dictionaryRepresentation: bounds)
                else { return false }
                return rectangle.contains(point)
            }
            guard topWindow?[kCGWindowNumber as String] as? CGWindowID == target.windowId,
                let down = CGEvent(mouseEventSource: nil, mouseType: .leftMouseDown,
                                   mouseCursorPosition: point, mouseButton: .left),
                let up = CGEvent(mouseEventSource: nil, mouseType: .leftMouseUp,
                                 mouseCursorPosition: point, mouseButton: .left)
            else { throw Failure("The point is covered by a different window.") }
            try verifyFocus(app, window: window, target: target)
            down.postToPid(target.pid)
            up.postToPid(target.pid)

        case "type", "paste":
            try verifyFocus(app, window: window, target: target)
            guard let text = action.text, !text.isEmpty, text.utf16.count <= 4096,
                let field = element(attribute(app, kAXFocusedUIElementAttribute)),
                let fieldWindow = element(attribute(field, kAXWindowAttribute)),
                CFEqual(fieldWindow, window),
                attribute(field, kAXSubroleAttribute) as? String != kAXSecureTextFieldSubrole
            else { throw Failure("Focus an editable field in the approved window.") }

            if action.kind == "paste" {
                // Replacing the selection never reads or changes the shared system clipboard.
                guard AXUIElementSetAttributeValue(field, kAXSelectedTextAttribute as CFString,
                                                   text as CFString) == .success
                else { throw Failure("The focused field does not support pasting through Accessibility.") }
            } else {
                for character in text {
                    try verifyFocus(app, window: window, target: target)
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
                menu = item
            }
            try verifyFocus(app, window: window, target: target)
            guard AXUIElementPerformAction(menu, kAXPressAction as CFString) == .success else {
                throw Failure("Could not select the approved app's menu item.")
            }

        default:
            throw Failure("Unknown host computer use action.")
        }
    }
}
