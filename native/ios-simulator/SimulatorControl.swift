import Foundation
import UIKit
import XCTest

private struct AppProcess: Decodable {
    let bundleId: String
    let pid: Int
}

private struct Point: Decodable {
    let x: CGFloat
    let y: CGFloat
}

private struct Control: Decodable {
    let label: String
    let rect: Rectangle
    let role: String
    let identifier: String?
}

private struct FingerPath: Decodable {
    let from: Point
    let to: Point
}

private struct Command: Decodable {
    let id: Int
    let action: String
    let apps: [AppProcess]
    let from: Point?
    let to: Point?
    let fingers: [FingerPath]?
    let duration: Double?
    let key: Int?
    let modifiers: UInt?
    let text: String?
    let clear: Bool?
    let expectedPid: Int?
    let field: Control?
}

private struct Rectangle: Codable {
    let x: CGFloat
    let y: CGFloat
    let width: CGFloat
    let height: CGFloat
}

private struct Node: Encodable {
    let id: String
    let pid: Int
    let label: String
    let role: String
    let value: String?
    let rect: Rectangle?
    let disabled: Bool
    let focused: Bool
    let parent: String?
    let identifier: String?
}

private struct Screen: Encodable {
    let width: CGFloat
    let height: CGFloat
    let apps: [Node]
    let nodes: [Node]
}

private struct Reply: Encodable {
    let id: Int
    var screen: Screen?
    var png: String?
    var error: String?
}

private struct ControlError: LocalizedError {
    let errorDescription: String?
    init(_ message: String) { errorDescription = message }
}

final class SimulatorControl: XCTestCase {
    private var recordingAction = false
    private var actionError: String?

    override func record(_ issue: XCTIssue) {
        if recordingAction { actionError = String(issue.compactDescription.prefix(1000)) }
        else { super.record(issue) }
    }

    @MainActor
    func testServe() async throws {
        continueAfterFailure = true
        guard let endpoint = ProcessInfo.processInfo.environment["MEARL_SIMULATOR_CONTROL"],
              let url = URL(string: endpoint), url.host == "127.0.0.1" else {
            throw ControlError("The simulator control endpoint is missing.")
        }
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 20
        let session = URLSession(configuration: config)
        defer { session.invalidateAndCancel() }
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = Data("{}".utf8)
        while !Task.isCancelled {
            let data: Data
            let response: URLResponse
            do { (data, response) = try await session.data(for: request) }
            catch { return }
            let status = (response as? HTTPURLResponse)?.statusCode
            if status == 204 {
                request.httpBody = Data("{}".utf8)
                continue
            }
            guard status == 200 else { return }
            let command = try JSONDecoder().decode(Command.self, from: data)
            var reply = Reply(id: command.id)
            recordingAction = true
            actionError = nil
            do { try await perform(command, &reply) }
            catch { reply.error = error.localizedDescription }
            reply.error = reply.error ?? actionError
            recordingAction = false
            request.httpBody = try JSONEncoder().encode(reply)
        }
    }

    @MainActor
    private func perform(_ command: Command, _ reply: inout Reply) async throws {
        guard let process = command.apps.first(where: {
            (command.expectedPid == nil || $0.pid == command.expectedPid)
                && XCUIApplication(bundleIdentifier: $0.bundleId).state == .runningForeground
        }) else { throw ControlError("No foreground iOS Simulator app was found.") }
        let app = XCUIApplication(bundleIdentifier: process.bundleId)
        switch command.action {
        case "snapshot":
            reply.screen = try snapshot(app, process.pid)
        case "screenshot":
            let frame = viewportFrame(try app.snapshot())
            let screenshot = activeScreen(frame).screenshot()
            let orientation = UIInterfaceOrientation(rawValue: MearlSimulatorInterfaceOrientation(app))
            reply.png = normalizedScreenshot(screenshot, frame: frame, orientation: orientation).base64EncodedString()
        case "tap":
            guard let field = command.field else { throw ControlError("Missing Simulator control.") }
            try resolveControl(app, field).tap()
        case "scroll":
            guard let from = command.from, let to = command.to else { throw ControlError("Missing scroll coordinates.") }
            let frame = viewportFrame(try app.snapshot())
            let center = CGPoint(x: frame.minX + (from.x + to.x) / 2, y: frame.minY + (from.y + to.y) / 2)
            let candidates = app.scrollViews.allElementsBoundByIndex + app.webViews.allElementsBoundByIndex
            let surface = candidates.filter { $0.isHittable && $0.frame.contains(center) }
                .min { $0.frame.width * $0.frame.height < $1.frame.width * $1.frame.height } ?? app.windows.firstMatch
            if from.y > to.y { surface.swipeUp() }
            else { surface.swipeDown() }
        case "multiGesture":
            guard let fingers = command.fingers, fingers.count >= 2 else {
                throw ControlError("Missing multi-touch finger paths.")
            }
            let appFrame = viewportFrame(try app.snapshot())
            let window = app.windows.allElementsBoundByIndex.min {
                frameDistance($0.frame, appFrame) < frameDistance($1.frame, appFrame)
            } ?? app.windows.firstMatch
            let windowFrame = window.frame
            let duration = max(0.05, (command.duration ?? 600) / 1000)
            guard windowFrame.width > 0, windowFrame.height > 0 else { throw ControlError("No visible Simulator window.") }
            func screenPoint(_ point: Point) -> CGPoint {
                window.coordinate(withNormalizedOffset: .zero)
                    .withOffset(CGVector(dx: point.x + appFrame.minX - windowFrame.minX,
                                         dy: point.y + appFrame.minY - windowFrame.minY))
                    .screenPoint
            }
            let screen = activeScreen(appFrame)
            let fromValues = fingers.map { NSValue(cgPoint: screenPoint($0.from)) }
            let toValues = fingers.map { NSValue(cgPoint: screenPoint($0.to)) }
            let ok: Bool = try await withCheckedThrowingContinuation { continuation in
                let supported = MearlSendSimulatorMultiTouch(XCUIDevice.shared, app, screen, fromValues, toValues, duration) { success, error in
                    if success { continuation.resume(returning: true) }
                    else { continuation.resume(throwing: error ?? ControlError("XCTest did not deliver the multi-touch gesture.")) }
                }
                if !supported { continuation.resume(returning: false) }
            }
            if !ok { throw ControlError("This Xcode XCTest runtime does not support multi-touch synthesis.") }
        case "gesture":
            guard let from = command.from, let to = command.to else { throw ControlError("Missing touch coordinates.") }
            let appFrame = viewportFrame(try app.snapshot())
            let window = app.windows.allElementsBoundByIndex.min {
                frameDistance($0.frame, appFrame) < frameDistance($1.frame, appFrame)
            } ?? app.windows.firstMatch
            let windowFrame = window.frame
            let duration = max(0.05, (command.duration ?? 600) / 1000)
            guard windowFrame.width > 0, windowFrame.height > 0 else { throw ControlError("No visible Simulator window.") }
            func coordinate(_ point: Point) -> XCUICoordinate {
                window.coordinate(withNormalizedOffset: .zero)
                    .withOffset(CGVector(dx: point.x + appFrame.minX - windowFrame.minX,
                                         dy: point.y + appFrame.minY - windowFrame.minY))
            }
            let start = coordinate(from)
            let end = coordinate(to)
            let screen = activeScreen(appFrame)
            if screen !== XCUIScreen.main || XCUIScreen.screens.count > 1 {
                if try await sendDisplayGesture(app, screen, start.screenPoint, end.screenPoint, duration) { return }
            }
            if from.x == to.x && from.y == to.y { start.tap() }
            else {
                let distance = hypot(to.x - from.x, to.y - from.y)
                let speed = distance / duration
                start.press(forDuration: 0.05, thenDragTo: end,
                            withVelocity: XCUIGestureVelocity(rawValue: speed), thenHoldForDuration: 0)
            }
        case "press":
            guard let usage = command.key, let key = keyboardKey(usage) else { throw ControlError("Unsupported keyboard key.") }
            let target = try keyboardTarget(app, command.field)
            let modifiers = XCUIElement.KeyModifierFlags(rawValue: command.modifiers ?? 0)
            if command.field != nil && modifiers.isEmpty && [0x28, 0x2a, 0x2c].contains(usage) {
                target.typeText(key)
            } else {
                target.typeKey(key, modifierFlags: modifiers)
            }
        case "type":
            guard let text = command.text else { throw ControlError("Missing text.") }
            let target = try keyboardTarget(app, command.field)
            if command.clear == true {
                try clearText(target)
            }
            if !text.isEmpty { target.typeText(text) }
        default:
            throw ControlError("Unknown simulator control command.")
        }
    }

    @MainActor
    private func activeScreen(_ frame: CGRect) -> XCUIScreen {
        let displays = XCUIScreen.screens
        if displays.count <= 1 { return displays.first ?? .main }
        let aspect = max(frame.width, frame.height) / max(1, min(frame.width, frame.height))
        let measured = displays.map { screen in
            let size = screen.screenshot().image.size
            return (screen, abs(max(size.width, size.height) / min(size.width, size.height) - aspect))
        }
        return measured.min { $0.1 < $1.1 }?.0 ?? .main
    }

    private func frameDistance(_ left: CGRect, _ right: CGRect) -> CGFloat {
        abs(left.minX - right.minX) + abs(left.minY - right.minY)
            + abs(left.width - right.width) + abs(left.height - right.height)
    }

    @MainActor
    private func sendDisplayGesture(_ app: XCUIApplication, _ screen: XCUIScreen,
                                    _ from: CGPoint, _ to: CGPoint, _ duration: TimeInterval) async throws -> Bool {
        try await withCheckedThrowingContinuation { continuation in
            let supported = MearlSendSimulatorTouch(XCUIDevice.shared, app, screen, from, to, duration) { success, error in
                if success { continuation.resume(returning: true) }
                else { continuation.resume(throwing: error ?? ControlError("XCTest did not deliver the touch.")) }
            }
            if !supported { continuation.resume(returning: false) }
        }
    }

    @MainActor
    private func clearText(_ target: XCUIElement) throws {
        let count = (target.value as? String ?? "").count
        if count == 0 { return }
        target.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: count))
        guard let remaining = target.value as? String, !remaining.isEmpty, remaining != target.placeholderValue else { return }
        target.typeText(String(repeating: XCUIKeyboardKey.forwardDelete.rawValue, count: remaining.count))
        if let value = target.value as? String, !value.isEmpty, value != target.placeholderValue {
            throw ControlError("XCTest did not clear the Simulator field.")
        }
    }

    @MainActor
    private func normalizedScreenshot(_ screenshot: XCUIScreenshot, frame: CGRect, orientation: UIInterfaceOrientation?) -> Data {
        let image = screenshot.image
        let needsRotation = (image.size.width > image.size.height) != (frame.width > frame.height)
        if !needsRotation && image.imageOrientation == .up { return screenshot.pngRepresentation }
        let size = needsRotation ? CGSize(width: image.size.height, height: image.size.width) : image.size
        let format = UIGraphicsImageRendererFormat()
        format.scale = image.scale
        return UIGraphicsImageRenderer(size: size, format: format).pngData { renderer in
            let context = renderer.cgContext
            if needsRotation {
                if orientation == .landscapeLeft {
                    context.translateBy(x: 0, y: size.height)
                    context.rotate(by: -.pi / 2)
                } else {
                    context.translateBy(x: size.width, y: 0)
                    context.rotate(by: .pi / 2)
                }
            }
            image.draw(in: CGRect(origin: .zero, size: image.size))
        }
    }

    @MainActor
    private func keyboardTarget(_ app: XCUIApplication, _ field: Control?) throws -> XCUIElement {
        guard let field else { return app }
        return try resolveControl(app, field)
    }

    @MainActor
    private func resolveControl(_ app: XCUIApplication, _ control: Control) throws -> XCUIElement {
        let frame = viewportFrame(try app.snapshot())
        let expected = CGRect(x: frame.minX + control.rect.x, y: frame.minY + control.rect.y,
                              width: control.rect.width, height: control.rect.height)
        var query = app.descendants(matching: .any)
        if let id = control.identifier, !id.isEmpty {
            query = query.matching(NSPredicate(format: "identifier == %@", id))
        } else if !control.label.isEmpty {
            query = query.matching(NSPredicate(format: "label == %@", control.label))
        }
        let candidates = query.allElementsBoundByIndex.filter {
            role($0.elementType) == control.role && $0.isEnabled
        }
        if candidates.count == 1 && (!control.label.isEmpty || control.identifier != nil) { return candidates[0] }
        let matches = candidates.filter {
            let actual = $0.frame
            return abs(actual.minX - expected.minX) < 2 && abs(actual.minY - expected.minY) < 2
                && abs(actual.width - expected.width) < 2 && abs(actual.height - expected.height) < 2
        }
        if matches.count == 1 { return matches[0] }
        let visible = matches.filter { $0.isHittable }
        guard visible.count == 1 else { throw ControlError("The Simulator control changed. Take a fresh snapshot.") }
        return visible[0]
    }

    private func keyboardKey(_ usage: Int) -> String? {
        if (4...29).contains(usage), let character = UnicodeScalar(usage + 93) { return String(character) }
        if (30...38).contains(usage) { return String(usage - 29) }
        if usage == 39 { return "0" }
        let keys: [Int: XCUIKeyboardKey] = [
            0x28: .return, 0x29: .escape, 0x2a: .delete, 0x2b: .tab, 0x2c: .space,
            0x4a: .home, 0x4b: .pageUp, 0x4c: .forwardDelete, 0x4d: .end, 0x4e: .pageDown,
            0x4f: .rightArrow, 0x50: .leftArrow, 0x51: .downArrow, 0x52: .upArrow,
        ]
        return keys[usage]?.rawValue
    }

    @MainActor
    private func snapshot(_ app: XCUIApplication, _ pid: Int) throws -> Screen {
        let snapshot = try app.snapshot()
        let frame = viewportFrame(snapshot)
        guard frame.width.isFinite, frame.height.isFinite, frame.width > 0, frame.height > 0
        else { throw ControlError("The foreground Simulator app has no visible screen.") }
        var nodes: [Node] = []
        func append(_ entry: any XCUIElementSnapshot, id: String, parent: String?, depth: Int) {
            guard nodes.count < 4000, depth <= 40 else { return }
            let bounds = entry.elementType == .application ? frame : entry.frame
            let rect = bounds.isNull || bounds.isInfinite || bounds.isEmpty ? nil : Rectangle(
                x: bounds.minX - frame.minX, y: bounds.minY - frame.minY,
                width: bounds.width, height: bounds.height)
            let value = entry.elementType == .secureTextField ? nil : entry.value as? String
            nodes.append(Node(id: id, pid: pid, label: entry.label, role: role(entry.elementType), value: value,
                              rect: rect, disabled: !entry.isEnabled, focused: entry.hasFocus, parent: parent,
                              identifier: entry.identifier.isEmpty ? nil : entry.identifier))
            for (index, child) in entry.children.enumerated() {
                append(child, id: "\(id).\(index)", parent: id, depth: depth + 1)
            }
        }
        append(snapshot, id: String(pid), parent: nil, depth: 0)
        return Screen(width: frame.width, height: frame.height, apps: [nodes[0]], nodes: nodes)
    }

    private func viewportFrame(_ application: any XCUIElementSnapshot) -> CGRect {
        // On Duo the app root may still describe the cover orientation.
        let windows = application.children.filter { $0.elementType == .window }
            .map(\.frame).filter { !$0.isEmpty && !$0.isInfinite }
        return windows.max { $0.width * $0.height < $1.width * $1.height } ?? application.frame
    }

    private func role(_ type: XCUIElement.ElementType) -> String {
        switch type {
        case .application: return "application"
        case .window: return "window"
        case .button, .menuButton: return "button"
        case .textField, .secureTextField, .textView: return "textbox"
        case .searchField: return "searchbox"
        case .staticText: return "text"
        case .link: return "link"
        case .image: return "img"
        case .switch: return "switch"
        case .slider: return "slider"
        case .cell: return "row"
        case .table, .collectionView: return "list"
        case .alert: return "alert"
        case .scrollView: return "scrollview"
        default: return "generic"
        }
    }
}
