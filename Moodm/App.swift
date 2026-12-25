import SwiftUI
import WebKit
import Security
import AVFoundation
import UniformTypeIdentifiers
import AuthenticationServices
import CryptoKit

@main
struct MoodmApp: App {
    var body: some Scene {
        WindowGroup {
            WebShell()
                .ignoresSafeArea()
                .background(Color.black)
                .preferredColorScheme(.dark)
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
            cfg.userContentController.addUserScript(
                WKUserScript(source: js, injectionTime: .atDocumentStart, forMainFrameOnly: true)
            )
        }
        cfg.userContentController.addScriptMessageHandler(context.coordinator, contentWorld: .page, name: "native")

        let session = AVAudioSession.sharedInstance()
        try? session.setCategory(.playback, mode: .default)
        try? session.setActive(true)

        let web = WKWebView(frame: .zero, configuration: cfg)
        web.isOpaque = false
        web.backgroundColor = .black
        web.allowsBackForwardNavigationGestures = false
        web.allowsLinkPreview = false

        // Lock outer WKWebView scrollView so the app feels native (no web bounce/zoom/horizontal drag)
        let sv = web.scrollView
        sv.contentInsetAdjustmentBehavior = .never
        sv.isScrollEnabled = false
        sv.bounces = false
        sv.alwaysBounceVertical = false
        sv.alwaysBounceHorizontal = false
        sv.bouncesZoom = false
        sv.minimumZoomScale = 1.0
        sv.maximumZoomScale = 1.0
        sv.showsHorizontalScrollIndicator = false
        sv.showsVerticalScrollIndicator = false
        sv.delegate = context.coordinator

        context.coordinator.webView = web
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
        guard file.path.hasPrefix(root.standardizedFileURL.path),
              let data = try? Data(contentsOf: file) else {
            task.didFailWithError(URLError(.fileDoesNotExist))
            return
        }
        let type = UTType(filenameExtension: file.pathExtension)?.preferredMIMEType ?? "application/octet-stream"
        var headers = [
            "Content-Type": file.pathExtension == "js" ? "text/javascript" : type,
            "Access-Control-Allow-Origin": "*",
            "Accept-Ranges": "bytes"
        ]
        var body = data
        var status = 200
        if let range = task.request.value(forHTTPHeaderField: "Range"),
           range.hasPrefix("bytes="), !data.isEmpty {
            let p = range.dropFirst(6).split(separator: "-", omittingEmptySubsequences: false)
            let a = Int(p.first ?? "") ?? 0
            let b = min(p.count > 1 ? Int(p[1]) ?? data.count - 1 : data.count - 1, data.count - 1)
            if a >= 0 && a <= b {
                body = data.subdata(in: a..<(b + 1))
                status = 206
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

/// Reemplaza el proceso principal de Electron: red sin CORS, llavero y Google OAuth nativo.
final class Bridge: NSObject, WKScriptMessageHandlerWithReply, UIScrollViewDelegate, ASWebAuthenticationPresentationContextProviding {
    weak var webView: WKWebView?
    private var authSession: ASWebAuthenticationSession?

    // Prevent any outer WebView zoom or offset drift
    func viewForZooming(in scrollView: UIScrollView) -> UIView? { nil }
    func scrollViewDidScroll(_ scrollView: UIScrollView) {
        if scrollView.contentOffset != .zero {
            scrollView.contentOffset = .zero
        }
    }

    func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
        if let w = webView?.window { return w }
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        return scenes.flatMap(\.windows).first(where: \.isKeyWindow) ?? UIWindow()
    }

    private func base64Url(_ data: Data) -> String {
        data.base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }

    private func startGoogleOAuth(apiBase: String, replyHandler: @escaping (Any?, String?) -> Void) {
        var bytes = [UInt8](repeating: 0, count: 32)
        _ = SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes)
        let verifier = base64Url(Data(bytes))
        let challenge = base64Url(Data(SHA256.hash(data: Data(verifier.utf8))))

        let redirectUri = "moodm://auth"
        var comps = URLComponents(string: apiBase + "/v1/auth/oauth/google/start")
        comps?.queryItems = [
            URLQueryItem(name: "challenge", value: challenge),
            URLQueryItem(name: "redirect_uri", value: redirectUri)
        ]
        guard let startURL = comps?.url else {
            replyHandler(["ok": false, "message": "URL de Google inválida."], nil)
            return
        }

        let session = ASWebAuthenticationSession(url: startURL, callbackURLScheme: "moodm") { [weak self] callbackURL, error in
            DispatchQueue.main.async {
                self?.authSession = nil
                if let error = error as? ASWebAuthenticationSessionError, error.code == .canceledLogin {
                    replyHandler(["ok": false, "cancelled": true, "message": "Inicio de sesión con Google cancelado."], nil)
                    return
                }
                if let error = error {
                    replyHandler(["ok": false, "message": error.localizedDescription], nil)
                    return
                }
                guard let url = callbackURL,
                      let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems,
                      let code = items.first(where: { $0.name == "code" })?.value, !code.isEmpty else {
                    replyHandler(["ok": false, "message": "No se recibió el código de autorización de Google."], nil)
                    return
                }
                replyHandler(["ok": true, "code": code, "verifier": verifier], nil)
            }
        }
        session.presentationContextProvider = self
        session.prefersEphemeralWebBrowserSession = false
        self.authSession = session
        if !session.start() {
            self.authSession = nil
            replyHandler(["ok": false, "message": "No se pudo abrir la ventana de Google."], nil)
        }
    }

    func userContentController(_ c: WKUserContentController, didReceive m: WKScriptMessage,
                               replyHandler: @escaping (Any?, String?) -> Void) {
        guard let b = m.body as? [String: Any], let op = b["op"] as? String else {
            replyHandler(nil, "bad")
            return
        }
        switch op {
        case "getToken":
            replyHandler(Keychain.get() ?? "", nil)
        case "setToken":
            Keychain.set(b["value"] as? String ?? "")
            replyHandler(true, nil)
        case "readCache":
            let key = (b["key"] as? String ?? "default").replacingOccurrences(of: "[^a-zA-Z0-9_-]", with: "_", options: .regularExpression)
            replyHandler(NativeCache.read(key: key) ?? "", nil)
        case "writeCache":
            let key = (b["key"] as? String ?? "default").replacingOccurrences(of: "[^a-zA-Z0-9_-]", with: "_", options: .regularExpression)
            let value = b["value"] as? String ?? ""
            NativeCache.write(key: key, value: value)
            replyHandler(true, nil)
        case "oauthGoogle":
            let apiBase = (b["apiBase"] as? String) ?? "https://moodm-accounts.societext.workers.dev"
            DispatchQueue.main.async { [weak self] in
                self?.startGoogleOAuth(apiBase: apiBase, replyHandler: replyHandler)
            }
        case "http":
            guard let s = b["url"] as? String,
                  let url = URL(string: s),
                  url.scheme == "https" else {
                replyHandler(nil, "url")
                return
            }
            let method = (b["method"] as? String ?? "GET").uppercased()
            var r = URLRequest(url: url, timeoutInterval: 20)
            r.httpMethod = method
            r.httpShouldHandleCookies = false
            (b["headers"] as? [String: String])?.forEach { r.setValue($1, forHTTPHeaderField: $0) }
            if method != "GET" && method != "HEAD", let bodyStr = b["body"] as? String {
                r.httpBody = bodyStr.data(using: .utf8)
            }
            URLSession.shared.dataTask(with: r) { data, res, err in
                DispatchQueue.main.async {
                    guard let h = res as? HTTPURLResponse else {
                        replyHandler(nil, err?.localizedDescription ?? "net")
                        return
                    }
                    replyHandler([
                        "status": h.statusCode,
                        "token": h.value(forHTTPHeaderField: "set-auth-token") ?? "",
                        "text": String(data: data ?? Data(), encoding: .utf8) ?? ""
                    ], nil)
                }
            }.resume()
        default:
            replyHandler(nil, "op")
        }
    }
}

enum Keychain {
    static let base: [String: Any] = [
        kSecClass as String: kSecClassGenericPassword,
        kSecAttrAccount as String: "moodm-session"
    ]
    static func get() -> String? {
        var q = base
        q[kSecReturnData as String] = true
        var out: AnyObject?
        guard SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess,
              let d = out as? Data else { return nil }
        return String(data: d, encoding: .utf8)
    }
    static func set(_ v: String) {
        SecItemDelete(base as CFDictionary)
        if v.isEmpty { return }
        var q = base
        q[kSecValueData as String] = Data(v.utf8)
        SecItemAdd(q as CFDictionary, nil)
    }
}

/// Caché local en disco para la biblioteca sincronizada desde Cloudflare D1 (sin el límite de 5 MB de localStorage).
enum NativeCache {
    static func fileURL(key: String) -> URL? {
        guard let dir = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first?
            .appendingPathComponent("Moodm", isDirectory: true) else { return nil }
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir.appendingPathComponent("cache-\(key).json")
    }
    static func read(key: String) -> String? {
        guard let url = fileURL(key: key),
              let data = try? Data(contentsOf: url) else { return nil }
        return String(data: data, encoding: .utf8)
    }
    static func write(key: String, value: String) {
        guard let url = fileURL(key: key) else { return }
        if value.isEmpty {
            try? FileManager.default.removeItem(at: url)
            return
        }
        try? Data(value.utf8).write(to: url, options: .atomic)
    }
}
