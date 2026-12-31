import AppKit
import Network
import WebKit

final class AppDelegate: NSObject, NSApplicationDelegate, WKUIDelegate, WKNavigationDelegate, WKScriptMessageHandler {
    private static let appVersion = "1.1.0"
    private static let localPort: UInt16 = 47814
    private var window: NSWindow?
    private var listener: NWListener?
    private var webView: WKWebView?

    func applicationDidFinishLaunching(_ notification: Notification) {
        let configuration = WKWebViewConfiguration()
        let contentController = WKUserContentController()
        contentController.add(self, name: "vectorAiDownload")
        contentController.addUserScript(WKUserScript(
            source: """
            (() => {
              const click = HTMLAnchorElement.prototype.click;
              HTMLAnchorElement.prototype.click = function() {
                if (!this.hasAttribute("download") || !this.href.startsWith("blob:")) return click.call(this);
                const name = this.download || "vector-ai-export";
                fetch(this.href).then(response => response.blob()).then(blob => {
                  const reader = new FileReader();
                  reader.onload = () => window.webkit.messageHandlers.vectorAiDownload.postMessage({
                    name,
                    data: reader.result.split(",")[1]
                  });
                  reader.readAsDataURL(blob);
                });
              };
            })();
            """,
            injectionTime: .atDocumentEnd,
            forMainFrameOnly: true
        ))
        configuration.userContentController = contentController
        let view = WKWebView(frame: .zero, configuration: configuration)
        view.autoresizingMask = [.width, .height]
        view.uiDelegate = self
        view.navigationDelegate = self

        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 1200, height: 820),
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered,
            defer: false
        )
        window.title = "vector-ai"
        window.center()
        window.contentView = view
        window.makeKeyAndOrderFront(nil)
        self.window = window
        self.webView = view
        startServer()
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        true
    }

    func webView(
        _ webView: WKWebView,
        runOpenPanelWith parameters: WKOpenPanelParameters,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping ([URL]?) -> Void
    ) {
        let panel = NSOpenPanel()
        panel.canChooseFiles = true
        panel.canChooseDirectories = false
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.begin { response in
            completionHandler(response == .OK ? panel.urls : nil)
        }
    }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
    ) {
        guard let url = navigationAction.request.url else {
            decisionHandler(.cancel)
            return
        }
        if url.scheme == "http",
           url.host == "127.0.0.1",
           let port = url.port,
           port == Int(Self.localPort) {
            decisionHandler(.allow)
            return
        }
        if url.scheme == "http" || url.scheme == "https" {
            NSWorkspace.shared.open(url)
        }
        decisionHandler(.cancel)
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard
            let body = message.body as? [String: String],
            let name = body["name"],
            let encodedData = body["data"],
            let data = Data(base64Encoded: encodedData)
        else { return }

        let panel = NSSavePanel()
        panel.nameFieldStringValue = URL(fileURLWithPath: name).lastPathComponent
        panel.begin { response in
            guard response == .OK, let destination = panel.url else { return }
            do {
                try data.write(to: destination, options: .atomic)
            } catch {
                let alert = NSAlert(error: error)
                alert.runModal()
            }
        }
    }

    private func startServer() {
        do {
            let port = NWEndpoint.Port(rawValue: Self.localPort)!
            let parameters = NWParameters.tcp
            parameters.requiredLocalEndpoint = .hostPort(host: .ipv4(.loopback), port: port)
            let listener = try NWListener(using: parameters)
            listener.newConnectionHandler = { [weak self] connection in
                connection.start(queue: .global(qos: .userInitiated))
                self?.receiveRequest(on: connection)
            }
            listener.stateUpdateHandler = { [weak self] state in
                if case .ready = state {
                    DispatchQueue.main.async {
                        self?.webView?.load(URLRequest(url: URL(string: "http://127.0.0.1:\(Self.localPort)/")!))
                    }
                } else if case .failed(let error) = state {
                    NSLog("vector-ai local web server failed: %@", error.localizedDescription)
                    DispatchQueue.main.async {
                        let alert = NSAlert()
                        alert.messageText = "vector-ai could not start"
                        alert.informativeText = error.localizedDescription
                        alert.runModal()
                        NSApp.terminate(nil)
                    }
                }
            }
            self.listener = listener
            listener.start(queue: .global(qos: .userInitiated))
        } catch {
            NSLog("vector-ai could not start its local web server: %@", error.localizedDescription)
        }
    }

    private func receiveRequest(on connection: NWConnection, buffered: Data = Data()) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 16_384) { [weak self] data, _, complete, error in
            var request = buffered
            if let data { request.append(data) }
            let terminator = Data("\r\n\r\n".utf8)
            if request.range(of: terminator) != nil {
                self?.respond(to: request, on: connection)
            } else if request.count > 32_768 || complete || error != nil {
                self?.send(status: "400 Bad Request", type: "text/plain", body: Data(), on: connection)
            } else {
                self?.receiveRequest(on: connection, buffered: request)
            }
        }
    }

    private func respond(to request: Data, on connection: NWConnection) {
        guard
            let header = String(data: request, encoding: .utf8),
            let requestLine = header.components(separatedBy: "\r\n").first
        else {
            send(status: "400 Bad Request", type: "text/plain", body: Data(), on: connection)
            return
        }

        let requestParts = requestLine.split(separator: " ")
        guard
            requestParts.count >= 2,
            requestParts[0] == "GET",
            let encodedPath = String(requestParts[1]).components(separatedBy: "?").first,
            let path = encodedPath.removingPercentEncoding,
            !path.split(separator: "/").contains("..")
        else {
            send(status: "400 Bad Request", type: "text/plain", body: Data(), on: connection)
            return
        }

        let resources = Bundle.main.resourceURL!.appendingPathComponent("wwwroot", isDirectory: true)
        let relative = path == "/" ? "index.html" : String(path.dropFirst())
        let file = resources.appendingPathComponent(relative).standardizedFileURL
        guard file.path.hasPrefix(resources.standardizedFileURL.path + "/"),
              let data = try? Data(contentsOf: file) else {
            send(status: "404 Not Found", type: "text/plain", body: Data(), on: connection)
            return
        }
        let body: Data
        if file.lastPathComponent == "index.html" {
            body = Data(String(decoding: data, as: UTF8.self)
                .replacingOccurrences(of: "__VERSION__", with: Self.appVersion)
                .utf8)
        } else {
            body = data
        }
        send(status: "200 OK", type: contentType(for: file.pathExtension), body: body, on: connection)
    }

    private func contentType(for extensionName: String) -> String {
        switch extensionName.lowercased() {
        case "html": return "text/html; charset=utf-8"
        case "js": return "text/javascript; charset=utf-8"
        case "css": return "text/css; charset=utf-8"
        case "svg": return "image/svg+xml"
        case "webmanifest": return "application/manifest+json"
        case "json": return "application/json"
        case "png": return "image/png"
        case "jpg", "jpeg": return "image/jpeg"
        case "webp": return "image/webp"
        default: return "application/octet-stream"
        }
    }

    private func send(status: String, type: String, body: Data, on connection: NWConnection) {
        var response = Data("HTTP/1.1 \(status)\r\nContent-Type: \(type)\r\nContent-Length: \(body.count)\r\nConnection: close\r\nX-Content-Type-Options: nosniff\r\n\r\n".utf8)
        response.append(body)
        connection.send(content: response, completion: .contentProcessed { _ in connection.cancel() })
    }
}

@main
struct VectorAIApplication {
    static func main() {
        let application = NSApplication.shared
        let delegate = AppDelegate()
        application.delegate = delegate
        application.run()
    }
}
