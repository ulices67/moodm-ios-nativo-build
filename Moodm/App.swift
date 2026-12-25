import SwiftUI
import WebKit
import Security
import AVFoundation
import UniformTypeIdentifiers

@main
struct MoodmApp: App {
    var body: some Scene {
        WindowGroup {
            WebShell().ignoresSafeArea().background(Color.black).preferredColorScheme(.dark)
        }
    }
}

struct WebShell: UIViewRepresentable {
    func makeCoordinator() -> Bridge { Bridge() }
    func makeUIView(context: Context) -> WKWebView {
        let cfg = WKWebViewConfiguration()
        cfg.allowsInlineMediaPlayback = true
        cfg.mediaTypesRequiringUserActionForPlayback = []
        cfg.setURLSchemeHandler(WebFiles(), forURLScheme: "moodm-app")
        if let u = Bundle.main.url(forResource: "bridge", withExtension: "js"),
           let js = try? String(contentsOf: u, encoding: .utf8) {
            cfg.userContentController.addUserScript(WKUserScript(source: js, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        }
        cfg.userContentController.addScriptMessageHandler(context.coordinator, contentWorld: .page, name: "native")
        try? AVAudioSession.sharedInstance().setCategory(.playback)
        let web = WKWebView(frame: .zero, configuration: cfg)
        web.isOpaque = false
        web.backgroundColor = .black
        web.scrollView.contentInsetAdjustmentBehavior = .never
        web.scrollView.bounces = false
        web.load(URLRequest(url: URL(string: "moodm-app://app/index.html")!))
        return web
    }
    func updateUIView(_ uiView: WKWebView, context: Context) {}
}

/// Sirve la interfaz original de Windows (carpeta web) sin modificarla.
final class WebFiles: NSObject, WKURLSchemeHandler {
    func webView(_ webView: WKWebView, start task: WKURLSchemeTask) {
        guard let url = task.request.url,
              let root = Bundle.main.url(forResource: "web", withExtension: nil) else { return }
        let file = root.appendingPathComponent(url.path).standardizedFileURL
        guard file.path.hasPrefix(root.standardizedFileURL.path), let data = try? Data(contentsOf: file) else {
            task.didFailWithError(URLError(.fileDoesNotExist)); return
        }
        let type = UTType(filenameExtension: file.pathExtension)?.preferredMIMEType ?? "application/octet-stream"
        var headers = ["Content-Type": file.pathExtension == "js" ? "text/javascript" : type,
                       "Access-Control-Allow-Origin": "*", "Accept-Ranges": "bytes"]
        var body = data
        var status = 200
        if let range = task.request.value(forHTTPHeaderField: "Range"), range.hasPrefix("bytes="), !data.isEmpty {
            let p = range.dropFirst(6).split(separator: "-", omittingEmptySubsequences: false)
            let a = Int(p.first ?? "") ?? 0
            let b = min(p.count > 1 ? Int(p[1]) ?? data.count - 1 : data.count - 1, data.count - 1)
            if a >= 0 && a <= b {
                body = data.subdata(in: a..<(b + 1)); status = 206
                headers["Content-Range"] = "bytes \(a)-\(b)/\(data.count)"
            }
        }
        headers["Content-Length"] = String(body.count)
        task.didReceive(HTTPURLResponse(url: url, statusCode: status, httpVersion: "HTTP/1.1", headerFields: headers)!)
        task.didReceive(body)
        task.didFinish()
    }
    func webView(_ webView: WKWebView, stop task: WKURLSchemeTask) {}
}

/// Reemplaza el proceso principal de Electron: red sin CORS y llavero.
final class Bridge: NSObject, WKScriptMessageHandlerWithReply {
    func userContentController(_ c: WKUserContentController, didReceive m: WKScriptMessage,
                               replyHandler: @escaping (Any?, String?) -> Void) {
        guard let b = m.body as? [String: Any], let op = b["op"] as? String else { replyHandler(nil, "bad"); return }
        switch op {
        case "getToken": replyHandler(Keychain.get() ?? "", nil)
        case "setToken": Keychain.set(b["value"] as? String ?? ""); replyHandler(true, nil)
        case "http":
            guard let s = b["url"] as? String, let url = URL(string: s), url.scheme == "https" else { replyHandler(nil, "url"); return }
            var r = URLRequest(url: url, timeoutInterval: 20)
            r.httpMethod = b["method"] as? String ?? "GET"
            r.httpShouldHandleCookies = false
            (b["headers"] as? [String: String])?.forEach { r.setValue($1, forHTTPHeaderField: $0) }
            r.httpBody = (b["body"] as? String)?.data(using: .utf8)
            URLSession.shared.dataTask(with: r) { data, res, err in
                DispatchQueue.main.async {
                    guard let h = res as? HTTPURLResponse else { replyHandler(nil, err?.localizedDescription ?? "net"); return }
                    replyHandler(["status": h.statusCode,
                                  "token": h.value(forHTTPHeaderField: "set-auth-token") ?? "",
                                  "text": String(data: data ?? Data(), encoding: .utf8) ?? ""], nil)
                }
            }.resume()
        default: replyHandler(nil, "op")
        }
    }
}

enum Keychain {
    static let base: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrAccount as String: "moodm-session"]
    static func get() -> String? {
        var q = base; q[kSecReturnData as String] = true
        var out: AnyObject?
        guard SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess, let d = out as? Data else { return nil }
        return String(data: d, encoding: .utf8)
    }
    static func set(_ v: String) {
        SecItemDelete(base as CFDictionary)
        if v.isEmpty { return }
        var q = base; q[kSecValueData as String] = Data(v.utf8)
        SecItemAdd(q as CFDictionary, nil)
    }
}
