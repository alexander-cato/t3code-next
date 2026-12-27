import AppKit
@preconcurrency import ApplicationServices
import Carbon.HIToolbox

/// Reads the controls of one approved window, and presses or sets them while it stays where it is.
///
/// It sends no mouse or key events, so nothing here can land in the app the user is working in.
/// `verify` is the only barrier between a control the agent saw and an action on it.
@MainActor
final class WindowElements {
    struct Request: Decodable {
        let target: Target
        let operation: String
        let element: String?
        let text: String?
        let value: Double?
    }

    private struct Reply: Encodable {
        var controls: String?
        var outcome: String?
        var error: String?
        var missingPermission: Bool?
    }

    private enum Use { case press, set, adjust }

    /// What the agent was shown about a control. Anything else there now is a different control.
    private struct Fingerprint: Equatable {
        let role: String
        let subrole: String
        let label: String
        let identifier: String
        let value: String
        let range: ClosedRange<Double>?
        let enabled: Bool
        let frame: CGRect
    }

    private struct Control {
        let element: AXUIElement
        let use: Use
        let fingerprint: Fingerprint
        /// Lists reuse one view for many rows, so the row's text is part of what the agent saw.
        let row: String?
        /// The app offers to confirm this field, which acts like Return in it.
        let submits: Bool
    }

    private struct Listing {
        var lines: [String] = []
        var controls: [String: Control] = [:]
        var visited = 0
    }

    private static let nodeLimit = 2000
    private static let listLimit = 200
    private static let depthLimit = 60
    private static let readingTime: TimeInterval = 1.5

    private static let windowButtons: Set<String> = [
        kAXCloseButtonSubrole, kAXMinimizeButtonSubrole, kAXZoomButtonSubrole,
        kAXFullScreenButtonSubrole,
    ]
    private static let pressable: [String: String] = [
        kAXButtonRole: "button", kAXCheckBoxRole: "checkbox", kAXRadioButtonRole: "radio button",
        kAXDisclosureTriangleRole: "disclosure triangle",
    ]
    private static let writable: [String: String] = [
        kAXTextFieldRole: "text field", kAXTextAreaRole: "text area",
    ]
    private static let frontOnly: [String: String] = [
        kAXPopUpButtonRole: "pop-up button", kAXMenuButtonRole: "menu button",
        kAXComboBoxRole: "combo box", kAXSliderRole: "slider",
    ]
    private static let webArea = "AXWebArea"
    /// These are windows of their own, which the user did not approve.
    private static let otherWindows: Set<String> = [
        kAXWindowRole, kAXSheetRole, kAXDrawerRole, kAXMenuRole, "AXPopover",
    ]
    private static let rows: Set<String> = [kAXRowRole, kAXCellRole]

    private static let changed = Failure(
        "That control changed or is gone since you last looked, so nothing was done. Look again and use a control from the new list."
    )

    private let target: Target
    private let parentPid: pid_t
    private let startedAt: TimeInterval
    private let app: AXUIElement
    private let window: AXUIElement
    private var controls: [String: Control] = [:]

    /// Answers one JSON request per line until CCode closes the pipe or kills this process.
    static func serve(parentPid: pid_t) throws {
        // Set on the system-wide element, the limit covers every element this process reads.
        AXUIElementSetMessagingTimeout(AXUIElementCreateSystemWide(), 1)
        var elements: WindowElements?
        while let line = readLine() {
            var reply = Reply()
            do {
                let request = try JSONDecoder().decode(Request.self, from: Data(line.utf8))
                if let bound = elements?.target {
                    guard bound == request.target else { throw Failure("The approved window changed.") }
                } else {
                    elements = try WindowElements(request.target, parentPid: parentPid)
                }
                if let elements { reply = try elements.answer(request) }
            } catch {
                reply.error = error.localizedDescription
                reply.missingPermission = (error as? Failure)?.missingPermission
            }
            try FileHandle.standardOutput.write(contentsOf: JSONEncoder().encode(reply) + Data("\n".utf8))
        }
    }

    private init(_ target: Target, parentPid: pid_t) throws {
        guard let running = NSRunningApplication(processIdentifier: target.pid),
            HostComputerUse.launchedAt(target.pid, app: running) == target.launchedAt,
            running.bundleIdentifier.map({ String($0.prefix(160)) }) == target.bundleId,
            let startedAt = HostComputerUse.startedAt(target.pid)
        else { throw HostComputerUse.windowGone }
        guard !Self.shipsBrowserEngine(running.bundleURL) else {
            throw Failure("This app is built on a web browser.")
        }
        // Apps leave windows on another Space out of the list below.
        _ = try HostComputerUse.onScreen(target)
        let app = AXUIElementCreateApplication(target.pid)
        let windows = try Self.required(app, kAXWindowsAttribute) as? [AXUIElement] ?? []
        let found = windows.filter { HostComputerUse.windowId($0) == target.windowId }
        guard found.count == 1, let window = found.first else {
            throw Failure("Could not identify the approved Accessibility window.")
        }
        self.target = target
        self.parentPid = parentPid
        self.startedAt = startedAt
        self.app = app
        self.window = window
    }

    private func answer(_ request: Request) throws -> Reply {
        switch request.operation {
        case "look":
            return Reply(controls: try look())
        case "press":
            let control = try control(request.element, for: .press)
            try verify(control)
            // One action per look: whatever happens next, the agent has to look again.
            controls = [:]
            try check(AXUIElementPerformAction(control.element, kAXPressAction as CFString))
            return Reply(outcome: "pressed")
        case "set":
            guard let text = request.text, text.utf16.count <= 4096 else {
                throw Failure("Provide at most 4096 characters.")
            }
            let control = try control(request.element, for: .set)
            try verify(control)
            controls = [:]
            return Reply(outcome: try set(text, in: control))
        case "adjust":
            let control = try control(request.element, for: .adjust)
            guard let value = request.value, value.isFinite, control.fingerprint.range?.contains(value) == true else {
                throw Failure("Use a value inside the slider's listed range.")
            }
            try verify(control)
            controls = [:]
            try check(AXUIElementSetAttributeValue(
                control.element, kAXValueAttribute as CFString, NSNumber(value: value)
            ))
            let actual = try? Self.required(control.element, kAXValueAttribute) as? NSNumber
            return Reply(outcome: actual?.doubleValue == value ? "adjusted" : "adjust-reads-differently")
        case "submit":
            let control = try control(request.element, for: .set)
            guard control.submits else { throw Failure("That field cannot be submitted.") }
            try verify(control)
            controls = [:]
            try check(AXUIElementPerformAction(control.element, kAXConfirmAction as CFString))
            return Reply(outcome: "submitted")
        default:
            throw Failure("Unknown host computer use operation.")
        }
    }

    // MARK: The barrier

    /// Throws unless the control is still the one the agent saw, in the approved window, with no
    /// dialog open. Asking the app can take seconds, so what can change meanwhile is checked last.
    private func verify(_ control: Control) throws {
        try verifyWindow()
        let row = try ancestry(from: Self.required(control.element, kAXParentAttribute))
        guard try row.map(text(in:)) == control.row else { throw Self.changed }
        try refuseDialogs()
        let origin = try Self.origin(of: window)
        try confirmWindow()
        let now = try fingerprint(control.element, origin: origin).fingerprint
        guard now == control.fingerprint, Self.use(now) == control.use else { throw Self.changed }
        if control.use == .set { try refuseSecureInput() }
        try verifyApproved()
    }

    private func verifyWindow() throws {
        try confirmWindow()
        try verifyApproved()
    }

    private func confirmWindow() throws {
        try HostComputerUse.confirmWindow(
            window, target: target, parentPid: parentPid, startedAt: startedAt
        )
    }

    private func verifyApproved() throws {
        try HostComputerUse.verifyApproved(target, parentPid: parentPid, startedAt: startedAt)
    }

    private func refuseDialogs() throws {
        for child in try Self.required(window, kAXChildrenAttribute) as? [AXUIElement] ?? [] {
            guard try Self.required(child, kAXRoleAttribute) as? String != kAXSheetRole else {
                throw Failure("A dialog is open in the window.")
            }
        }
        for other in try Self.required(app, kAXWindowsAttribute) as? [AXUIElement] ?? []
        where !CFEqual(other, window) {
            guard try Self.required(other, kAXModalAttribute) as? Bool != true else {
                throw Failure("The app has a dialog open in another window.")
            }
        }
    }

    /// Walks up to the approved window, and returns the outermost list row on the way.
    private func ancestry(from firstParent: CFTypeRef?) throws -> AXUIElement? {
        var row: AXUIElement?
        var current = firstParent
        for _ in 0..<Self.depthLimit {
            guard let parent = HostComputerUse.element(current) else { throw Self.changed }
            if CFEqual(parent, window) { return row }
            let (role, values) = try labelNode(parent)
            if Self.rows.contains(role) { row = parent }
            current = values[12]
        }
        throw Self.changed
    }

    // MARK: Actions

    private func control(_ reference: String?, for use: Use) throws -> Control {
        guard let reference, let control = controls[reference] else { throw Self.changed }
        guard control.use == use else {
            throw Failure("That control does not support this action.")
        }
        return control
    }

    /// Only writes the text. Many apps notice it once the field is confirmed, but confirming acts
    /// like Return and can send or submit, so that is always the agent's separate, named action.
    private func set(_ text: String, in control: Control) throws -> String {
        try check(
            AXUIElementSetAttributeValue(control.element, kAXValueAttribute as CFString, text as CFString)
        )
        let value = try? Self.required(control.element, kAXValueAttribute) as? String
        guard value == text else { return "set-reads-differently" }
        return control.submits ? "set-not-confirmed" : "set"
    }

    private func refuseSecureInput() throws {
        guard !IsSecureEventInputEnabled() else {
            throw Failure(
                "A password field is focused or an app has turned on secure keyboard entry, so an agent cannot change or submit text."
            )
        }
    }

    private func check(_ result: AXError) throws {
        switch result {
        case .success: return
        case .cannotComplete:
            throw Failure("The app did not answer in time, so this may have happened. Look before you try again.")
        case .invalidUIElement: throw Self.changed
        default: throw Failure("The app did not accept this action on that control.")
        }
    }

    // MARK: Looking

    private func look() throws -> String {
        controls = [:]
        try verifyWindow()
        try refuseDialogs()
        let origin = try Self.origin(of: window)
        guard let frame = HostComputerUse.bounds(window) else {
            throw Failure("The app did not describe its window.")
        }
        // Different for every look, so an older list never names a control in this one.
        let prefix = String((0..<5).map { _ in "abcdefghjkmnpqrstuvwxyz23456789".randomElement()! })
        var listing = Listing()
        let deadline = Date(timeIntervalSinceNow: Self.readingTime)
        let scale = HostComputerUse.previewScale(frame.size)

        func visit(_ element: AXUIElement, parent: AXUIElement, clip: CGRect, row: String?, depth: Int) throws {
            listing.visited += 1
            guard listing.visited <= Self.nodeLimit, depth < Self.depthLimit, Date() < deadline else {
                throw Failure("This window has too much in it to check.")
            }
            let (now, children) = try fingerprint(element, origin: origin, parent: parent)
            if Self.otherWindows.contains(now.role) || now.role == kAXColumnRole { return }
            let row = try row ?? (Self.rows.contains(now.role) ? text(in: element) : nil)
            let centre = CGPoint(x: now.frame.midX, y: now.frame.midY)
            if now.enabled, !now.frame.isEmpty, clip.contains(centre), let name = Self.name(now) {
                var reference = "-"
                let use = Self.use(now)
                if let use, Self.allows(use, element) {
                    reference = "\(prefix)-\(listing.controls.count + 1)"
                    listing.controls[reference] = Control(
                        element: element, use: use, fingerprint: now, row: row,
                        submits: use == .set && Self.offers(kAXConfirmAction, element)
                    )
                }
                listing.lines.append(
                    Self.line(
                        reference, name: name, control: now, row: row,
                        submits: listing.controls[reference]?.submits == true,
                        at: CGPoint(x: centre.x * scale, y: centre.y * scale)
                    )
                )
            }
            guard listing.visited + children.count <= Self.nodeLimit else {
                throw Failure("This window has too much in it to check.")
            }
            let inner = now.role == kAXScrollAreaRole ? clip.intersection(now.frame) : clip
            for child in children { try visit(child, parent: element, clip: inner, row: row, depth: depth + 1) }
        }

        let whole = CGRect(origin: .zero, size: frame.size)
        for child in try Self.required(window, kAXChildrenAttribute) as? [AXUIElement] ?? [] {
            try visit(child, parent: window, clip: whole, row: nil, depth: 0)
        }
        try verifyWindow()
        // Only a whole reading without web content counts, so nothing is offered before this.
        let lines = listing.lines.prefix(Self.listLimit)
        let shown = Set(lines.compactMap { $0.split(separator: " ").first.map(String.init) })
        controls = listing.controls.filter { shown.contains($0.key) }
        if lines.isEmpty { return "This window has no controls an agent can use in the background." }
        let hidden = listing.lines.count - lines.count
        return (lines + (hidden > 0 ? ["\(hidden) more controls are not listed."] : []))
            .joined(separator: "\n")
    }

    private static func line(
        _ reference: String, name: String, control: Fingerprint, row: String?, submits: Bool,
        at point: CGPoint
    ) -> String {
        let secret = control.subrole == kAXSecureTextFieldSubrole
        var parts = [reference, name]
        if !control.label.isEmpty { parts.append(quoted(control.label, limit: 80)) }
        if !secret, !control.value.isEmpty { parts.append("= " + quoted(control.value, limit: 160)) }
        if let range = control.range, reference != "-" {
            parts.append("(adjust \(range.lowerBound)…\(range.upperBound))")
        }
        if let row, !row.isEmpty { parts.append("in row " + quoted(row, limit: 80)) }
        parts.append("at \(Int(point.x)),\(Int(point.y))")
        if secret {
            parts.append("(agents can't use it)")
        } else if reference == "-" {
            parts.append("(needs the window in front)")
        } else if submits {
            parts.append("(can be submitted)")
        }
        return parts.joined(separator: " ")
    }

    /// One line, whatever the app put in its text.
    private static func quoted(_ text: String, limit: Int) -> String {
        let flat = text.replacing(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\s]+/, with: " ")
            .replacingOccurrences(of: "\"", with: "'")
        return "\"" + (flat.count > limit ? flat.prefix(limit) + "…" : flat) + "\""
    }

    private static func name(_ control: Fingerprint) -> String? {
        if control.subrole == kAXSecureTextFieldSubrole { return "password field" }
        if windowButtons.contains(control.subrole) { return nil }
        return pressable[control.role] ?? writable[control.role] ?? frontOnly[control.role]
    }

    private static func use(_ control: Fingerprint) -> Use? {
        guard control.enabled, control.subrole != kAXSecureTextFieldSubrole,
            !windowButtons.contains(control.subrole)
        else { return nil }
        if control.range != nil { return .adjust }
        if pressable[control.role] != nil { return .press }
        return writable[control.role] == nil ? nil : .set
    }

    private static func offers(_ action: String, _ element: AXUIElement) -> Bool {
        var names: CFArray?
        return AXUIElementCopyActionNames(element, &names) == .success
            && (names as? [String])?.contains(action) == true
    }

    private static func allows(_ use: Use, _ element: AXUIElement) -> Bool {
        switch use {
        case .press:
            return offers(kAXPressAction, element)
        case .set, .adjust:
            var settable = DarwinBoolean(false)
            guard AXUIElementIsAttributeSettable(element, kAXValueAttribute as CFString, &settable)
                == .success, settable.boolValue else { return false }
            return use == .adjust || HostComputerUse.attribute(element, kAXValueAttribute) is String
        }
    }

    // MARK: Reading the app

    private static let attributes = [
        kAXRoleAttribute, kAXSubroleAttribute, kAXChildrenAttribute, "AXDOMIdentifier",
        "AXDOMClassList", kAXTitleAttribute, kAXDescriptionAttribute, kAXIdentifierAttribute,
        kAXValueAttribute, kAXEnabledAttribute, kAXPositionAttribute, kAXSizeAttribute, kAXParentAttribute,
    ]
    /// The attributes above that decide what an element is. The app has to answer for these.
    private static let deciding = 5

    private func read(_ element: AXUIElement) throws -> (String, [CFTypeRef?]) {
        try checkOwner(element)
        let attributes = Self.attributes
        var raw: CFArray?
        let result = AXUIElementCopyMultipleAttributeValues(
            element, attributes as CFArray, AXCopyMultipleAttributeOptions(), &raw
        )
        guard result == .success, let raw = raw as? [CFTypeRef], raw.count == attributes.count
        else { throw Self.changed }
        let values = try raw.enumerated().map { index, value -> CFTypeRef? in
            guard let error = Self.placeholder(value) else { return value }
            guard index >= Self.deciding || error == .noValue || error == .attributeUnsupported
            else { throw Failure("The app did not describe its controls.") }
            return nil
        }
        guard let role = values[0] as? String else { throw Failure("The app did not describe its controls.") }
        guard role != Self.webArea, values[3] == nil, values[4] == nil else {
            throw Failure("This window shows web content.")
        }
        return (role, values)
    }

    /// Everything about an element in one request, so its parts belong together.
    private func fingerprint(
        _ element: AXUIElement, origin: CGPoint, parent: AXUIElement? = nil
    ) throws -> (fingerprint: Fingerprint, children: [AXUIElement]) {
        let (role, values) = try read(element)
        if let parent, !Self.otherWindows.contains(role), role != kAXColumnRole {
            guard let actual = HostComputerUse.element(values[12]), CFEqual(actual, parent)
            else { throw Self.changed }
        }
        var position = CGPoint.zero
        var size = CGSize.zero
        if let point = values[10], CFGetTypeID(point) == AXValueGetTypeID() {
            AXValueGetValue(unsafeDowncast(point, to: AXValue.self), .cgPoint, &position)
        }
        if let extent = values[11], CFGetTypeID(extent) == AXValueGetTypeID() {
            AXValueGetValue(unsafeDowncast(extent, to: AXValue.self), .cgSize, &size)
        }
        var subrole = values[1] as? String ?? ""
        var label = [values[5], values[6]].lazy.compactMap { $0 as? String }.first { !$0.isEmpty } ?? ""
        if label.isEmpty, (Self.pressable[role] ?? Self.writable[role] ?? Self.frontOnly[role]) != nil {
            label = try outsideLabel(element)
            // Finding that label asks the app more, and the field may have become a password field.
            let latest = try Self.required(element, kAXSubroleAttribute) as? String ?? ""
            if subrole != kAXSecureTextFieldSubrole { subrole = latest }
        }
        var range: ClosedRange<Double>?
        if role == kAXSliderRole, subrole != kAXSecureTextFieldSubrole,
            let value = (values[8] as? NSNumber)?.doubleValue, value.isFinite,
            let low = (HostComputerUse.attribute(element, kAXMinValueAttribute) as? NSNumber)?.doubleValue,
            let high = (HostComputerUse.attribute(element, kAXMaxValueAttribute) as? NSNumber)?.doubleValue,
            low.isFinite, high.isFinite, low < high, (low...high).contains(value)
        {
            range = low...high
        }
        let fingerprint = Fingerprint(
            role: role, subrole: subrole,
            label: label,
            identifier: values[7] as? String ?? "",
            // A password field's value is never kept or shown.
            value: subrole == kAXSecureTextFieldSubrole ? "" : Self.describe(values[8], role: role),
            range: range,
            enabled: values[9] as? Bool ?? true,
            frame: CGRect(
                x: (position.x - origin.x).rounded(), y: (position.y - origin.y).rounded(),
                width: size.width.rounded(), height: size.height.rounded()
            )
        )
        return (fingerprint, values[2] as? [AXUIElement] ?? [])
    }

    private static func placeholder(_ value: CFTypeRef) -> AXError? {
        guard CFGetTypeID(value) == AXValueGetTypeID() else { return nil }
        let value = unsafeDowncast(value, to: AXValue.self)
        guard AXValueGetType(value) == .axError else { return nil }
        var error = AXError.failure
        AXValueGetValue(value, .axError, &error)
        return error
    }

    private static func describe(_ value: CFTypeRef?, role: String) -> String {
        if let text = value as? String { return text }
        guard let number = value as? NSNumber else { return "" }
        guard [kAXCheckBoxRole, kAXRadioButtonRole, kAXDisclosureTriangleRole].contains(role)
        else { return number.stringValue }
        return ["off", "on"].indices.contains(number.intValue) ? ["off", "on"][number.intValue] : "mixed"
    }

    private func checkOwner(_ element: AXUIElement) throws {
        var owner = pid_t(0)
        guard AXUIElementGetPid(element, &owner) == .success, owner == target.pid else {
            throw Failure("Part of this window is drawn by another process.")
        }
    }

    // Label links and row searches can reach nodes the main walk never visits.
    private func labelNode(_ element: AXUIElement) throws -> (String, [CFTypeRef?]) {
        let (role, values) = try read(element)
        guard !Self.otherWindows.contains(role), role != kAXColumnRole,
            values[1] as? String != kAXSecureTextFieldSubrole
        else { throw Self.changed }
        return (role, values)
    }

    private func outsideLabel(_ element: AXUIElement) throws -> String {
        if let title = HostComputerUse.element(try Self.required(element, kAXTitleUIElementAttribute)) {
            let (role, values) = try labelNode(title)
            guard role == kAXStaticTextRole else { throw Self.changed }
            _ = try ancestry(from: values[12])
            for case let text as String in [values[8], values[5]] where !text.isEmpty {
                return text
            }
        }
        return HostComputerUse.attribute(element, kAXPlaceholderValueAttribute) as? String ?? ""
    }

    private func text(in row: AXUIElement) throws -> String {
        var found: [String] = []
        var queue: [(AXUIElement, AXUIElement?)] = [(row, nil)]
        var visited = 0
        while let (next, parent) = queue.first, visited < 40 {
            queue.removeFirst()
            visited += 1
            let (role, values) = try labelNode(next)
            if let parent {
                guard let actual = HostComputerUse.element(values[12]), CFEqual(actual, parent)
                else { throw Self.changed }
            } else {
                _ = try ancestry(from: values[12])
            }
            if role == kAXStaticTextRole, let text = values[8] as? String, !text.isEmpty {
                found.append(text)
            }
            let children = values[2] as? [AXUIElement] ?? []
            queue += children.prefix(40 - visited).map { ($0, next) }
        }
        return found.joined(separator: " ")
    }

    private static func origin(of window: AXUIElement) throws -> CGPoint {
        guard let bounds = HostComputerUse.bounds(window) else {
            throw Failure("The app did not describe its window.")
        }
        return bounds.origin
    }

    /// `nil` only when the app says there is no such value, never because it did not answer.
    private static func required(_ element: AXUIElement, _ name: String) throws -> CFTypeRef? {
        var value: CFTypeRef?
        switch AXUIElementCopyAttributeValue(element, name as CFString, &value) {
        case .success: return value
        case .noValue, .attributeUnsupported: return nil
        case .invalidUIElement: throw changed
        default: throw Failure("The app did not answer.")
        }
    }

    /// Browsers and web-based apps carry Chromium's or Firefox's engine inside the app. Safari and
    /// apps that embed WebKit are caught by the web content in the window itself.
    private static func shipsBrowserEngine(_ app: URL?) -> Bool {
        guard let contents = app?.appendingPathComponent("Contents") else { return true }
        let files = FileManager.default
        if files.fileExists(atPath: contents.appendingPathComponent("MacOS/XUL").path) { return true }
        let frameworks = contents.appendingPathComponent("Frameworks")
        let names = (try? files.contentsOfDirectory(atPath: frameworks.path)) ?? []
        return names.contains { name in
            files.fileExists(
                atPath: frameworks.appendingPathComponent(name)
                    .appendingPathComponent("Resources/icudtl.dat").path
            )
        }
    }
}
