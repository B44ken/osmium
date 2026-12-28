// the mac app: one native window around the page, as platform/win/Osmium.cs is on windows. built by mkapp.
import AppKit
import WebKit

@MainActor
class Osmium: NSObject, NSApplicationDelegate, WKUIDelegate, WKNavigationDelegate {
    var window: GlassWindow?
    var web: WKWebView!
    var home: URL?          // the page's address, once the server is up
    var waiting: [String] = []   // files finder asked for before that
    var told = false        // the server is already quitting

    override init() {
        super.init()
        setupMenu()
        NSApp.delegate = self
        let args = CommandLine.arguments
        if let at = args.firstIndex(of: "--url"), args.count > at + 3, let url = URL(string: args[at + 1]), let width = Double(args[at + 2]), let height = Double(args[at + 3]) {
            told = true   // another computer's osmium stays on when its window here closes
            open(url, CGSize(width: width, height: height))
            return
        }
        // `osm start` makes sure the server is up, then prints: url width height
        osm(["start"]) { ok, out in
            let line = out.split(separator: "\n").last { $0.hasPrefix("http") }?.split(separator: " ") ?? []
            guard ok, line.count == 3, let url = URL(string: String(line[0])), let width = Double(line[1]), let height = Double(line[2]) else {
                self.told = true   // there is no server to quit
                self.alert("the osmium server did not start", "see \(root.appending(path: "log.txt").path)")
                return NSApp.terminate(nil)
            }
            self.open(url, CGSize(width: width, height: height))
        }
    }

    func open(_ url: URL, _ size: CGSize) {
        home = url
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
        web = WKWebView(frame: .zero, configuration: config)
        web.setValue(false, forKey: "drawsBackground")
        web.underPageBackgroundColor = .clear
        web.uiDelegate = self
        web.navigationDelegate = self
        let window = GlassWindow(size: size, web)
        self.window = window
        NSEvent.addLocalMonitorForEvents(matching: [.keyDown, .keyUp, .flagsChanged]) { self.forward($0); return $0 }
        web.load(URLRequest(url: url))
        show()
        if !waiting.isEmpty { osm(["edit"] + waiting); waiting = [] }
    }

    func show() {
        window?.makeKeyAndOrderFront(nil)
        window?.makeFirstResponder(web)
        NSApp.activate(ignoringOtherApps: true)
    }

    // a page of another site keeps its keys to itself, so option's are played to the shell as well
    func forward(_ event: NSEvent) {
        guard event.window === window else { return }
        let codes: [UInt16: String] = [58: "AltLeft", 61: "AltRight", 17: "KeyT", 13: "KeyW", 15: "KeyR", 12: "KeyQ", 33: "BracketLeft", 30: "BracketRight", 24: "Equal", 27: "Minus"]
        let alt = event.modifierFlags.contains(.option)
        guard let code = codes[event.keyCode], alt || code.hasPrefix("Alt"), !event.modifierFlags.contains(.control) else { return }
        let down = event.type == .flagsChanged ? alt : event.type == .keyDown
        let again = event.type != .flagsChanged && event.isARepeat
        web.evaluateJavaScript("""
            (() => {
                const frame = document.activeElement
                if (frame?.tagName !== 'IFRAME') return
                try { if (frame.contentWindow.document) return } catch {}
                window.dispatchEvent(new KeyboardEvent('\(down ? "keydown" : "keyup")', { code: '\(code)', key: '\(code.hasPrefix("Alt") ? "Alt" : "")', altKey: \(alt), repeat: \(again) }))
            })()
            """)
    }

    // MARK: the page

    // the page closes itself when the server says it is quitting
    func webViewDidClose(_ webView: WKWebView) { told = true; NSApp.terminate(nil) }
    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        browse(action.request.url)
        return nil
    }
    // nothing may take the shell's own page away, such as a dropped file
    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void) {
        guard let url = action.request.url, action.targetFrame?.isMainFrame == true, url.host() != home?.host() || url.port != home?.port else { return decisionHandler(.allow) }
        decisionHandler(.cancel)
        browse(url)
    }
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { webView.reload() }
    private func browse(_ url: URL?) { if let url, ["http", "https"].contains(url.scheme) { NSWorkspace.shared.open(url) } }

    // MARK: the app

    func application(_ application: NSApplication, open urls: [URL]) {
        let files = urls.filter(\.isFileURL).map(\.path)
        if home == nil { waiting += files } else if !files.isEmpty { show(); osm(["edit"] + files) }
    }
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }
    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool { show(); return true }
    // cmd+q quits, as opt+q does; the server keeps the tabs for next time, and starts again unseen if remote is on
    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        guard !told, let home else { return .terminateNow }
        told = true
        var request = URLRequest(url: home.appending(path: "quit"), timeoutInterval: 3)
        request.httpMethod = "POST"
        URLSession.shared.dataTask(with: request) { _, _, _ in Task { @MainActor in sender.reply(toApplicationShouldTerminate: true) } }.resume()
        return .terminateLater
    }

    func alert(_ title: String, _ text: String) {
        let alert = NSAlert()
        alert.messageText = title; alert.informativeText = text
        alert.runModal()
    }

    // finder starts apps with a bare PATH, so the build notes where bun and node are
    func osm(_ args: [String], done: @escaping @MainActor (Bool, String) -> Void = { _, _ in }) {
        let process = Process(), out = Pipe()
        process.executableURL = URL(filePath: Bundle.main.object(forInfoDictionaryKey: "OsmiumBunExecutable") as! String)
        process.environment = ProcessInfo.processInfo.environment.merging(["PATH": Bundle.main.object(forInfoDictionaryKey: "OsmiumPath") as! String]) { $1 }
        process.arguments = [root.appending(path: "core/cmd/osm.ts").path] + args
        process.standardOutput = out
        process.terminationHandler = { process in
            let text = String(decoding: out.fileHandleForReading.availableData, as: UTF8.self), ok = process.terminationStatus == 0
            Task { @MainActor in done(ok, text) }
        }
        do { try process.run() } catch { done(false, "") }
    }
}

private let root = URL(filePath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()

final class GlassWindow: NSWindow {
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { true }

    // osm.yaml has the first size; after that the window comes back as it was left
    init(size: CGSize, _ content: NSView) {
        super.init(contentRect: NSRect(origin: .zero, size: size), styleMask: [.borderless, .resizable], backing: .buffered, defer: false)
        isReleasedWhenClosed = false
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
        if event.type == .leftMouseDown, let b = contentView?.bounds {
            let resize = !b.insetBy(dx: 8, dy: 8).contains(event.locationInWindow)
            let drag = !b.insetBy(dx: 16, dy: 16).contains(event.locationInWindow)
            if drag && !resize { return performDrag(with: event) }
        }
        super.sendEvent(event)
    }
}

@MainActor
func setupMenu() {
    let app = NSApplication.shared
    app.setActivationPolicy(.regular)
    let bar = NSMenu()
    func add(_ title: String, _ items: [NSMenuItem]) {
        let item = NSMenuItem(), menu = NSMenu(title: title)
        items.forEach(menu.addItem)
        item.submenu = menu
        bar.addItem(item)
    }
    func item(_ title: String, _ action: String, _ key: String) -> NSMenuItem { NSMenuItem(title: title, action: Selector((action)), keyEquivalent: key) }
    add("Osmium", [item("Quit", "terminate:", "q")])
    let redo = item("Redo", "redo:", "z")
    redo.keyEquivalentModifierMask = [.command, .shift]
    add("Edit", [item("Undo", "undo:", "z"), redo, .separator(), item("Cut", "cut:", "x"), item("Copy", "copy:", "c"), item("Paste", "paste:", "v"), item("Select All", "selectAll:", "a")])
    add("Window", [item("Close", "orderOut:", "w")])   // hides it; nothing in it stops
    app.mainMenu = bar
}
