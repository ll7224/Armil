// Standalone macOS acceptance window for the offline Armil replay. Only its own web view is captured.
import AppKit
import WebKit

let args = CommandLine.arguments
guard args.count == 6, let width = Double(args[2]), let height = Double(args[3]) else {
    fatalError("quiet-webkit page.html width height scene output-prefix")
}
let page = URL(fileURLWithPath: args[1])
let output = args[5]
let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let rect = NSRect(x: 0, y: 0, width: width, height: height)
final class ReplayWindow: NSWindow {
    override var canBecomeKey: Bool { true }
}
let window = ReplayWindow(contentRect: rect, styleMask: [.borderless], backing: .buffered, defer: false)
let config = WKWebViewConfiguration()
config.websiteDataStore = .nonPersistent()
let view = WKWebView(frame: rect, configuration: config)

final class Report: NSObject, WKScriptMessageHandler, WKNavigationDelegate {
    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        window.orderFrontRegardless()
    }
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        print("Web content process exited"); exit(6)
    }
    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.frameInfo.isMainFrame, let text = message.body as? String else { return }
        if text == "background" {
            window.orderOut(nil)
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.75) { window.orderFrontRegardless() }
            return
        }
        if text == "return-key" && args[4].hasPrefix("nav") {
            // Queue only in this probe process. Never send input to another app.
            for kind in [NSEvent.EventType.keyDown, .keyUp] {
                guard let event = NSEvent.keyEvent(with: kind, location: .zero, modifierFlags: [],
                    timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber,
                    context: nil, characters: "\r", charactersIgnoringModifiers: "\r", isARepeat: false, keyCode: 36)
                    else { print("Cannot create Return event"); exit(8) }
                app.postEvent(event, atStart: false)
            }
            return
        }
        if text == "mark" || text == "commit" {
            guard let input = window.firstResponder as? NSTextInputClient else {
                print("No native text input client on this window"); exit(7)
            }
            let current = NSRange(location: NSNotFound, length: 0)
            if text == "mark" {
                input.setMarkedText("huanxing", selectedRange: NSRange(location: 8, length: 0), replacementRange: current)
            } else {
                input.insertText("唤醒", replacementRange: current)
            }
            return
        }
        if text == "narrow" {
            window.setContentSize(NSSize(width: 1024, height: view.bounds.height))
            return
        }
        do {
            try text.write(toFile: output + ".json", atomically: true, encoding: .utf8)
            print(text.prefix(800))
        } catch { print(error); exit(2) }
        let snapshot = WKSnapshotConfiguration()
        snapshot.snapshotWidth = NSNumber(value: view.bounds.width / (window.screen?.backingScaleFactor ?? 1))
        view.takeSnapshot(with: snapshot) { image, error in
            guard let data = image?.tiffRepresentation, let png = NSBitmapImageRep(data: data)?.representation(using: .png, properties: [:])
                else { print(error as Any); exit(3) }
            do { try png.write(to: URL(fileURLWithPath: output + ".png")) }
            catch { print(error); exit(4) }
            exit(text.contains("\"error\":") ? 1 : 0)
        }
    }
}

let probe = Report()
view.navigationDelegate = probe
view.configuration.userContentController.add(probe, name: "report")
window.contentView = view
window.center()
window.orderFrontRegardless()
if ["compose", "bench", "journey", "nav"].contains(where: { args[4].hasPrefix($0) }) {
    app.activate(ignoringOtherApps: true)
    window.makeKeyAndOrderFront(nil)
    window.makeFirstResponder(view)
}
var source = URLComponents(url: page, resolvingAgainstBaseURL: false)!
source.fragment = args[4]
view.loadFileURL(source.url!, allowingReadAccessTo: page.deletingLastPathComponent())
DispatchQueue.main.asyncAfter(deadline: .now() + 18) {
    print("Replay stalled. Visible:", window.occlusionState.contains(.visible), "loading:", view.isLoading)
    view.evaluateJavaScript("[document.visibilityState, document.readyState, document.hasFocus(), document.querySelectorAll('article').length]") { state, error in
        print(state as Any, error as Any)
    }
}
DispatchQueue.main.asyncAfter(deadline: .now() + 30) { print("WKWebView replay timed out"); exit(5) }
app.run()
