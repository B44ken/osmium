import AppKit
import WebKit
import SwiftTerm

// a terminal tab drawn by xterm.js in a webview; the pty lives in the editor server (core/web/server.ts /pty)
@MainActor
final class WebTerm: NSObject {
    let web = WKWebView()
    var pid: pid_t = 0
    var onExit: () -> Void = {}
    var onPainted: () -> Void = {}

    init(cwd: String) {
        super.init()
        web.configuration.userContentController.add(TermMessages(self), name: "term")
        web.setValue(false, forKey: "drawsBackground")
        web.underPageBackgroundColor = .clear
        // start zsh now, while the webview spins up; the page's socket picks it up by id (80x24 until the page sizes it)
        let id = UUID().uuidString
        var spawn = URLComponents(string: "http://127.0.0.1:7223/pty")!
        spawn.queryItems = [URLQueryItem(name: "id", value: id), URLQueryItem(name: "cwd", value: cwd),
                            URLQueryItem(name: "cols", value: "80"), URLQueryItem(name: "rows", value: "24")]
        var req = URLRequest(url: spawn.url!)
        req.httpMethod = "POST"
        URLSession.shared.dataTask(with: req) { _, res, err in
            precondition(err == nil && (res as! HTTPURLResponse).statusCode == 200, "pty spawn failed: \(String(describing: err))")
        }.resume()
        var url = URLComponents(string: "http://127.0.0.1:7223/term")!
        url.queryItems = [URLQueryItem(name: "id", value: id), URLQueryItem(name: "cwd", value: cwd), URLQueryItem(name: "font", value: cfg.font.mono),
                          URLQueryItem(name: "size", value: String(Fonts.shared.size(.terminal)))]
        web.load(URLRequest(url: url.url!))
    }
}

private final class TermMessages: NSObject, WKScriptMessageHandler {
    weak var term: WebTerm?
    init(_ term: WebTerm) { self.term = term }
    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        MainActor.assumeIsolated {
            let m = message.body as! [String: Any]
            if let pid = m["pid"] as? Int { term?.pid = pid_t(pid) }
            if m["painted"] != nil { term?.onPainted() }
            if m["exit"] != nil { term?.onExit() }
        }
    }
}

// the native terminal, reporting its first output the way the web one reports its first paint
final class NativeTerm: LocalProcessTerminalView {
    var onPainted: (() -> Void)?
    override func dataReceived(slice: ArraySlice<UInt8>) {
        super.dataReceived(slice: slice)
        // the bytes are fed; they reach the screen on the next display pass
        if let f = onPainted { onPainted = nil; DispatchQueue.main.async(execute: f) }
    }
}

// wall-clock start of this process, so cold launch can be timed from before main() runs
let launchedAt: Date = {
    var info = kinfo_proc(), size = MemoryLayout<kinfo_proc>.size
    var mib = [CTL_KERN, KERN_PROC, KERN_PROC_PID, getpid()]
    precondition(sysctl(&mib, 4, &info, &size, nil, 0) == 0)
    let t = info.kp_proc.p_un.__p_starttime
    return Date(timeIntervalSince1970: Double(t.tv_sec) + Double(t.tv_usec) / 1e6)
}()
