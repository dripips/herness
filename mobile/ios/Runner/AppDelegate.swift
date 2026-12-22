import Flutter
import UIKit

@main
@objc class AppDelegate: FlutterAppDelegate, FlutterImplicitEngineDelegate {
  private let discovery = HernessDiscovery()

  override func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?
  ) -> Bool {
    return super.application(application, didFinishLaunchingWithOptions: launchOptions)
  }

  func didInitializeImplicitFlutterEngine(_ engineBridge: FlutterImplicitEngineBridge) {
    GeneratedPluginRegistrant.register(with: engineBridge.pluginRegistry)
    guard let registrar = engineBridge.pluginRegistry.registrar(forPlugin: "HernessDiscovery")
    else { return }
    FlutterEventChannel(name: "app.herness/lan", binaryMessenger: registrar.messenger())
      .setStreamHandler(discovery)
  }
}

/// Browse only Herness, resolving only instance names matching already paired peers.
/// The authenticated WebSocket exchange in Dart verifies the actual device identity.
private final class HernessDiscovery: NSObject, FlutterStreamHandler,
  NetServiceBrowserDelegate, NetServiceDelegate {
  private var browser: NetServiceBrowser?
  private var names: Set<String> = []
  private var services: [String: NetService] = [:]
  private var emit: FlutterEventSink?

  func onListen(withArguments arguments: Any?, eventSink events: @escaping FlutterEventSink)
    -> FlutterError? {
    stop()
    names = Set(arguments as? [String] ?? [])
    guard !names.isEmpty else { return nil }
    emit = events
    let scanner = NetServiceBrowser()
    browser = scanner
    scanner.delegate = self
    scanner.searchForServices(ofType: "_herness._tcp.", inDomain: "local.")
    return nil
  }

  func onCancel(withArguments arguments: Any?) -> FlutterError? {
    stop()
    return nil
  }

  private func stop() {
    emit = nil
    browser?.delegate = nil
    browser?.stop()
    browser = nil
    for service in services.values {
      service.delegate = nil
      service.stop()
    }
    services.removeAll()
    names.removeAll()
  }

  func netServiceBrowser(_ sender: NetServiceBrowser, didNotSearch errorDict: [String: NSNumber]) {
    guard sender === browser else { return }
    emit?(FlutterError(code: "lan", message: "Bonjour unavailable", details: nil))
    stop()
  }

  func netServiceBrowser(_ sender: NetServiceBrowser, didFind service: NetService,
                         moreComing: Bool) {
    let name = service.name.lowercased()
    guard sender === browser, names.contains(name), services[name] == nil else { return }
    services[name] = service
    service.delegate = self
    service.resolve(withTimeout: 5)
  }

  func netServiceBrowser(_ sender: NetServiceBrowser, didRemove service: NetService,
                         moreComing: Bool) {
    let name = service.name.lowercased()
    guard sender === browser, let old = services.removeValue(forKey: name) else { return }
    old.delegate = nil
    old.stop()
    emit?(["name": name, "host": "", "port": 0, "removed": true])
  }

  func netService(_ sender: NetService, didNotResolve errorDict: [String: NSNumber]) {
    DispatchQueue.main.asyncAfter(deadline: .now() + 8) { [weak self, weak sender] in
      guard let sender, self?.services[sender.name.lowercased()] === sender else { return }
      sender.resolve(withTimeout: 5)
    }
  }

  func netServiceDidResolveAddress(_ sender: NetService) {
    let name = sender.name.lowercased()
    guard services[name] === sender else { return }
    for data in sender.addresses ?? [] where data.count >= MemoryLayout<sockaddr_in>.size {
      var address = data.withUnsafeBytes { $0.loadUnaligned(as: sockaddr_in.self) }
      guard address.sin_family == AF_INET else { continue }
      var host = [CChar](repeating: 0, count: Int(INET_ADDRSTRLEN))
      guard inet_ntop(AF_INET, &address.sin_addr, &host, socklen_t(INET_ADDRSTRLEN)) != nil
      else { continue }
      emit?(["name": name, "host": String(cString: host), "port": sender.port])
    }
  }
}
