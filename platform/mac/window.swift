// the mac app: one native window around the page, as platform/win/Osmium.cs is on windows. built by mkapp.
import AppKit
import WebKit

@MainActor
class Osmium: NSObject, NSApplicationDelegate, WKUIDelegate, WKNavigationDelegate, WKScriptMessageHandler {
    let window: GlassWindow
    let web: WKWebView
    let home: URL           // the page's address
    var told: Bool          // the server is already quitting

    init(_ url: URL, _ size: CGSize, remote: Bool) {
        home = url
        told = remote   // another computer's osmium stays on when its window here closes
        let config = WKWebViewConfiguration()
        config.preferences.inactiveSchedulingPolicy = .none   // cmd+w only hides the window
        // the page shows the real glass behind it, and uses this mac's accent colour
        let accent = NSColor.controlAccentColor.usingColorSpace(.sRGB)!
        let rgb = [accent.redComponent, accent.greenComponent, accent.blueComponent].map { String(Int($0 * 255)) }.joined(separator: " ")
        config.userContentController.addUserScript(WKUserScript(source: """
            if (location.origin === '\(url.scheme!)://\(url.host()!):\(url.port ?? 80)') {
                document.documentElement.classList.add('glass')
                document.documentElement.style.setProperty('--accent', 'rgb(\(rgb))')
            }
            """, injectionTime: .atDocumentStart, forMainFrameOnly: false))
        // a page of another site keeps its keys to itself, so this runs in each and passes option's on to the shell. it is in a
        // world of its own, so that a page can't pass on keys nobody pressed
        let world = WKContentWorld.world(name: "osmium")
        config.userContentController.addUserScript(WKUserScript(source: """
            for (const type of ['keydown', 'keyup']) addEventListener(type, ({ isTrusted, code, key, altKey, ctrlKey, repeat }) => {
                if (isTrusted && (altKey || key === 'Alt') && !ctrlKey) webkit.messageHandlers.key.postMessage(JSON.stringify({ type, code, key, altKey, repeat }))
            }, true)
            """, injectionTime: .atDocumentStart, forMainFrameOnly: false, in: world))
        web = WKWebView(frame: .zero, configuration: config)
        web.setValue(false, forKey: "drawsBackground")
        web.underPageBackgroundColor = .clear
        window = GlassWindow(size, web)
        super.init()
        web.uiDelegate = self
        web.navigationDelegate = self
        config.userContentController.add(self, contentWorld: world, name: "key")
        web.load(URLRequest(url: url))
    }

    func show() {
        window.makeKeyAndOrderFront(nil)
        window.makeFirstResponder(web)
        NSApp.activate(ignoringOtherApps: true)
    }

    func userContentController(_ content: WKUserContentController, didReceive message: WKScriptMessage) {
        web.evaluateJavaScript("window.osmKey?.(\(message.body))")
    }
    // the page closes itself when the server says it is quitting
    func webViewDidClose(_ webView: WKWebView) { told = true; NSApp.terminate(nil) }
    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        browse(action.request.url)
        return nil
    }
    // nothing may take the shell's own page away, such as a dropped file
    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void) {
        guard let url = action.request.url, action.targetFrame?.isMainFrame == true, url.host() != home.host() || url.port != home.port else { return decisionHandler(.allow) }
        decisionHandler(.cancel)
        browse(url)
    }
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { webView.reload() }
    private func browse(_ url: URL?) { if let url, ["http", "https"].contains(url.scheme) { NSWorkspace.shared.open(url) } }

    // before the window, so files that osmium was opened with find it there
    func applicationWillFinishLaunching(_ notification: Notification) { show() }
    func application(_ application: NSApplication, open urls: [URL]) {
        show()
        _ = try? osm(["edit"] + urls.map(\.path))
    }
    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool { show(); return true }
    // cmd+q quits, as opt+q does; the server keeps the tabs for next time, and starts again unseen if remote is on
    func applicationWillTerminate(_ notification: Notification) { if !told { _ = try? osm(["close"]).readToEnd() } }
}

// osm is beside this program: the whole of osmium in a release, else a script mkapp wrote that runs the source
func osm(_ args: [String]) throws -> FileHandle {
    let process = Process(), out = Pipe()
    process.executableURL = Bundle.main.url(forAuxiliaryExecutable: "osm")
    // finder starts apps with a bare PATH, so whatever installed this noted the one of its terminal
    if let path = Bundle.main.object(forInfoDictionaryKey: "OsmiumPath") as? String {
        process.environment = ProcessInfo.processInfo.environment.merging(["PATH": path]) { $1 }
    }
    process.arguments = args
    process.standardOutput = out
    try process.run()
    return out.fileHandleForReading
}

final class GlassWindow: NSWindow {
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { true }

    // osm.yaml has the first size; after that the window comes back as it was left
    init(_ size: CGSize, _ content: NSView) {
        super.init(contentRect: NSRect(origin: .zero, size: size), styleMask: [.borderless, .resizable], backing: .buffered, defer: false)
        isOpaque = false
        backgroundColor = .clear
        let glass = NSVisualEffectView()
        glass.material = .sidebar
        glass.blendingMode = .behindWindow
        glass.state = .active
        glass.wantsLayer = true
        glass.layer!.cornerRadius = 12
        glass.layer!.cornerCurve = .continuous
        glass.layer!.masksToBounds = true
        contentView = glass
        content.frame = glass.bounds
        content.autoresizingMask = [.width, .height]
        glass.addSubview(content)
        center()
        setFrameAutosaveName("osmium")
    }

    // a borderless window has no title bar: the 8pt at its edges resize it, and the 8pt inside those move it
    override func sendEvent(_ event: NSEvent) {
        if event.type == .leftMouseDown, let edge = contentView?.bounds.insetBy(dx: 8, dy: 8),
           edge.contains(event.locationInWindow), !edge.insetBy(dx: 8, dy: 8).contains(event.locationInWindow) {
            return performDrag(with: event)
        }
        super.sendEvent(event)
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.regular)
app.mainMenu = NSMenu()
@MainActor func add(_ title: String, _ items: [(String, Selector, String)]) {
    let menu = NSMenu(title: title)
    for (title, action, key) in items { menu.addItem(withTitle: title, action: action, keyEquivalent: key) }
    app.mainMenu!.addItem(withTitle: title, action: nil, keyEquivalent: "").submenu = menu
}
add("Osmium", [("Quit", #selector(NSApplication.terminate), "q")])
add("Edit", [("Undo", Selector(("undo:")), "z"), ("Redo", Selector(("redo:")), "Z"), ("Cut", #selector(NSText.cut), "x"),
    ("Copy", #selector(NSText.copy(_:)), "c"), ("Paste", #selector(NSText.paste), "v"), ("Select All", #selector(NSText.selectAll), "a")])
add("Window", [("Close", #selector(NSWindow.orderOut), "w")])   // hides it; nothing in it stops

// url width height, for another computer's osmium after --url. else `osm start` makes sure the server is up and prints them
let remote = CommandLine.arguments.dropFirst().first == "--url"
let out = remote ? nil : try? osm(["start"]).readToEnd()
let line = remote ? Array(CommandLine.arguments.dropFirst(2)) : String(decoding: out ?? Data(), as: UTF8.self).split(whereSeparator: \.isWhitespace).map(String.init)
guard line.count == 3, let url = URL(string: line[0]), let width = Double(line[1]), let height = Double(line[2]) else {
    let alert = NSAlert()
    alert.messageText = "the osmium server did not start"
    alert.informativeText = "see ~/.osm/log.txt"
    alert.runModal()
    exit(1)
}
let osmium = Osmium(url, CGSize(width: width, height: height), remote: remote)
app.delegate = osmium
app.run()
