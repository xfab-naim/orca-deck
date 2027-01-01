// Quarterdeck as its own Mac app: a window with the dashboard, its own Dock icon and menus.
// "quarterdeck app" compiles this file with the command's path and the port baked into Info.plist.
import Cocoa
import WebKit

var signalSources: [DispatchSourceSignal] = []

final class App: NSObject, NSApplicationDelegate, WKNavigationDelegate, WKUIDelegate {
  var window: NSWindow!
  var web: WKWebView!
  let info = Bundle.main.infoDictionary ?? [:]
  lazy var port = info["QuarterdeckPort"] as? String ?? "4517"
  lazy var command = info["QuarterdeckCommand"] as? String ?? "quarterdeck"
  lazy var home = URL(string: "http://127.0.0.1:\(port)/")!
  var tries = 0

  func applicationDidFinishLaunching(_ note: Notification) {
    buildMenu()
    let config = WKWebViewConfiguration()
    config.websiteDataStore = .default()
    // Ends the user agent, so the page can tell it runs in the app (the dictation messages use it).
    config.applicationNameForUserAgent = "Quarterdeck"
    web = WKWebView(frame: .zero, configuration: config)
    web.navigationDelegate = self
    web.uiDelegate = self
    web.allowsBackForwardNavigationGestures = true
    window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1400, height: 900), styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
    window.title = "Quarterdeck"
    window.contentView = web
    window.center()
    window.setFrameAutosaveName("QuarterdeckWindow")
    window.makeKeyAndOrderFront(nil)
    NSApp.activate(ignoringOtherApps: true)
    showWaiting("Starting Quarterdeck…")
    startServerIfNeeded()
  }

  func applicationShouldTerminateAfterLastWindowClosed(_ app: NSApplication) -> Bool { true }

  // The server keeps running when the window closes, so agents and workflows go on.
  func startServerIfNeeded() {
    answers { up in
      if up { return self.openDashboard() }
      // A login shell, so the server gets the same PATH and JIRA_API_TOKEN as a terminal.
      let task = Process()
      task.executableURL = URL(fileURLWithPath: "/bin/zsh")
      task.arguments = ["-lic", "'\(self.command.replacingOccurrences(of: "'", with: "'\\''"))' start"]
      task.standardOutput = FileHandle.nullDevice
      task.standardError = FileHandle.nullDevice
      try? task.run()
      self.waitForServer()
    }
  }

  func waitForServer() {
    tries += 1
    answers { up in
      if up { return self.openDashboard() }
      if self.tries > 60 { return self.showWaiting("Quarterdeck did not start. Run “quarterdeck start” in a terminal to see why, then press ⌘R.") }
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { self.waitForServer() }
    }
  }

  func openDashboard() { _ = web.load(URLRequest(url: home)) }

  func answers(_ done: @escaping (Bool) -> Void) {
    var request = URLRequest(url: home)
    request.timeoutInterval = 2
    URLSession.shared.dataTask(with: request) { _, response, _ in
      let ok = (response as? HTTPURLResponse)?.statusCode == 200
      DispatchQueue.main.async { done(ok) }
    }.resume()
  }

  func showWaiting(_ text: String) {
    let html = "<html><body style='font:15px -apple-system;background:#111317;color:#c9ccd1;display:flex;align-items:center;justify-content:center;height:100vh;margin:0'>\(text)</body></html>"
    web.loadHTMLString(html, baseURL: nil)
  }

  // Links that leave the dashboard open in the default browser.
  func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
    if let url = action.request.url, let host = url.host, host != "127.0.0.1", host != "localhost", url.scheme?.hasPrefix("http") == true {
      NSWorkspace.shared.open(url)
      return decisionHandler(.cancel)
    }
    decisionHandler(.allow)
  }

  func webView(_ webView: WKWebView, createWebViewWith config: WKWebViewConfiguration, for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
    if let url = action.request.url { NSWorkspace.shared.open(url) }
    return nil
  }

  // A server restart (quarterdeck update) drops the page; load it again once it answers.
  // Only a failure to reach the server counts; a link sent to the browser also ends a navigation.
  func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { retry(error) }
  func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) { retry(error) }
  func retry(_ error: Error) {
    let failure = error as NSError
    guard failure.domain == NSURLErrorDomain, failure.code != NSURLErrorCancelled else { return }
    tries = 0
    DispatchQueue.main.asyncAfter(deadline: .now() + 1) { self.waitForServer() }
  }

  func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) {
    let alert = NSAlert(); alert.messageText = message; alert.runModal(); completionHandler()
  }

  func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
    let alert = NSAlert(); alert.messageText = message; alert.addButton(withTitle: "OK"); alert.addButton(withTitle: "Cancel")
    completionHandler(alert.runModal() == .alertFirstButtonReturn)
  }

  // Dictation: the dashboard's own page may use the microphone, and nothing else may capture anything.
  // Granting here means WebKit shows no prompt of its own; macOS still asks once for the app.
  @available(macOS 12.0, *)
  func webView(_ webView: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin, initiatedByFrame frame: WKFrameInfo, type: WKMediaCaptureType, decisionHandler: @escaping (WKPermissionDecision) -> Void) {
    let own = origin.protocol == "http" && ["127.0.0.1", "localhost"].contains(origin.host) && String(origin.port) == port
    decisionHandler(type == .microphone && own ? .grant : .deny)
  }

  func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping ([URL]?) -> Void) {
    let panel = NSOpenPanel(); panel.allowsMultipleSelection = parameters.allowsMultipleSelection
    panel.begin { completionHandler($0 == .OK ? panel.urls : nil) }
  }

  @objc func reload() {
    if web.url?.host == "127.0.0.1" { _ = web.reload() } else { tries = 0; startServerIfNeeded() }
  }
  @objc func openInBrowser() { NSWorkspace.shared.open(home) }

  // Without an Edit menu, ⌘C and ⌘V do nothing in a web view.
  func buildMenu() {
    let main = NSMenu()
    func add(_ title: String, _ items: [NSMenuItem]) {
      let item = NSMenuItem(); let menu = NSMenu(title: title)
      items.forEach(menu.addItem); item.submenu = menu; main.addItem(item)
    }
    func item(_ title: String, _ action: Selector?, _ key: String, _ mods: NSEvent.ModifierFlags = .command) -> NSMenuItem {
      let i = NSMenuItem(title: title, action: action, keyEquivalent: key); i.keyEquivalentModifierMask = mods; return i
    }
    add("Quarterdeck", [item("Hide Quarterdeck", #selector(NSApplication.hide(_:)), "h"), item("Hide Others", #selector(NSApplication.hideOtherApplications(_:)), "h", [.command, .option]), .separator(), item("Quit Quarterdeck", #selector(NSApplication.terminate(_:)), "q")])
    add("Edit", [item("Undo", Selector(("undo:")), "z"), item("Redo", Selector(("redo:")), "z", [.command, .shift]), .separator(), item("Cut", #selector(NSText.cut(_:)), "x"), item("Copy", #selector(NSText.copy(_:)), "c"), item("Paste", #selector(NSText.paste(_:)), "v"), item("Select All", #selector(NSText.selectAll(_:)), "a")])
    let reloadItem = item("Reload", #selector(reload), "r"); reloadItem.target = self
    let browserItem = item("Open in Browser", #selector(openInBrowser), "o", [.command, .shift]); browserItem.target = self
    add("View", [reloadItem, browserItem, item("Enter Full Screen", #selector(NSWindow.toggleFullScreen(_:)), "f", [.command, .control])])
    add("Window", [item("Minimize", #selector(NSWindow.performMiniaturize(_:)), "m"), item("Close", #selector(NSWindow.performClose(_:)), "w")])
    NSApp.mainMenu = main
  }
}

// "--serve": no window. Runs the server as this app's child and lives as long as it does.
// Autostart has launchd start the server this way, so macOS asks once whether Quarterdeck may
// read folders such as Documents, where repositories often live. A server that launchd starts
// directly cannot be given that access: macOS refuses without asking.
if CommandLine.arguments.contains("--serve") {
  let info = Bundle.main.infoDictionary ?? [:]
  let command = info["QuarterdeckCommand"] as? String ?? "quarterdeck"
  let server = Process()
  server.executableURL = URL(fileURLWithPath: "/bin/zsh")
  // A login shell, so the server gets the same PATH and JIRA_API_TOKEN as a terminal.
  server.arguments = ["-lic", "exec '\(command.replacingOccurrences(of: "'", with: "'\\''"))' serve"]
  do { try server.run() } catch { FileHandle.standardError.write("Could not start \(command): \(error)\n".data(using: .utf8)!); exit(1) }
  // launchd stops the app with SIGTERM; pass it on so the server stops too.
  for signal in [SIGTERM, SIGINT, SIGHUP] {
    Foundation.signal(signal, SIG_IGN)
    let source = DispatchSource.makeSignalSource(signal: signal, queue: .main)
    source.setEventHandler { server.terminate() }
    source.resume()
    signalSources.append(source)
  }
  server.terminationHandler = { exit($0.terminationStatus) }
  dispatchMain()
}

let app = NSApplication.shared
let delegate = App()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()
