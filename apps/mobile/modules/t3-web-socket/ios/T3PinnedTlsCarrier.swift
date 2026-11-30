import Foundation
import Network

private let carrierProtocol = "t3-connect-tls-v1"
private let chunkSize = 64 * 1024

/// The loopback port only sees CONNECT metadata and TLS ciphertext. Client identity and
/// decrypted HTTP never enter this listener.
final class T3PinnedTlsCarrier: @unchecked Sendable {
  private let listener: NWListener
  private let queue = DispatchQueue(label: "com.t3tools.pinned-tls")
  private let endpoint: URL
  private let authority: String
  private var readiness: CheckedContinuation<NWEndpoint.Port, Error>?
  private var connections: [ObjectIdentifier: CarrierConnection] = [:]

  init(origin: URL) throws {
    guard let host = origin.host, var url = URLComponents(url: origin, resolvingAgainstBaseURL: false) else {
      throw URLError(.badURL)
    }
    authority = "\(host):\(origin.port ?? 443)"
    url.scheme = "wss"
    url.path = "/api/t3-connect/tls"
    guard let endpoint = url.url else { throw URLError(.badURL) }
    self.endpoint = endpoint
    let parameters = NWParameters.tcp
    parameters.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
    listener = try NWListener(using: parameters)
  }

  func start() async throws -> NWEndpoint.Port {
    try await withCheckedThrowingContinuation { continuation in
      readiness = continuation
      listener.stateUpdateHandler = { [weak self] state in
        guard let self, let pending = readiness else { return }
        switch state {
        case .ready:
          readiness = nil
          if let port = listener.port { pending.resume(returning: port) }
          else { pending.resume(throwing: URLError(.cannotConnectToHost)) }
        case .failed, .cancelled:
          readiness = nil
          pending.resume(throwing: URLError(.cannotConnectToHost))
        default:
          break
        }
      }
      listener.newConnectionHandler = { [weak self] local in
        guard let self, connections.count < 24 else { return local.cancel() }
        let id = ObjectIdentifier(local)
        let bridge = CarrierConnection(local: local, queue: queue, endpoint: endpoint, authority: authority) { [weak self] in
          self?.connections.removeValue(forKey: id)
        }
        connections[id] = bridge
        bridge.start()
      }
      listener.start(queue: queue)
    }
  }

  func close() {
    queue.async { [self] in
      listener.cancel()
      let open = Array(connections.values)
      for connection in open { connection.close() }
    }
  }
}

private final class CarrierConnection: NSObject, URLSessionWebSocketDelegate, @unchecked Sendable {
  private let local: NWConnection
  private let queue: DispatchQueue
  private let endpoint: URL
  private let authority: String
  private let onClose: () -> Void
  private var session: URLSession?
  private var header = Data()
  private var closed = false
  private var opened = false

  init(local: NWConnection, queue: DispatchQueue, endpoint: URL, authority: String, onClose: @escaping () -> Void) {
    self.local = local
    self.queue = queue
    self.endpoint = endpoint
    self.authority = authority
    self.onClose = onClose
  }

  func start() {
    local.stateUpdateHandler = { [weak self] state in
      switch state {
      case .failed, .cancelled: self?.close()
      default: break
      }
    }
    local.start(queue: queue)
    queue.asyncAfter(deadline: .now() + 10) { [weak self] in
      if let self, !opened { close() }
    }
    readConnect()
  }

  func close() {
    guard !closed else { return }
    closed = true
    local.cancel()
    session?.invalidateAndCancel()
    session = nil
    onClose()
  }

  private func readConnect() {
    local.receive(minimumIncompleteLength: 1, maximumLength: 8192) { [weak self] data, _, complete, error in
      guard let self, !closed else { return }
      if complete || error != nil { return close() }
      if let data { header.append(data) }
      guard header.count <= 8192 else { return close() }
      guard let end = header.range(of: Data("\r\n\r\n".utf8)) else { return readConnect() }
      let firstLine = String(decoding: header, as: UTF8.self).components(separatedBy: "\r\n")[0]
      guard end.upperBound == header.endIndex,
            firstLine == "CONNECT \(authority) HTTP/1.1" || firstLine == "CONNECT \(authority) HTTP/1.0"
      else { return close() }
      header = Data()
      let configuration = URLSessionConfiguration.ephemeral
      configuration.protocolClasses = []
      configuration.httpShouldSetCookies = false
      configuration.urlCredentialStorage = nil
      let session = URLSession(configuration: configuration, delegate: self, delegateQueue: nil)
      let task = session.webSocketTask(with: endpoint, protocols: [carrierProtocol])
      task.maximumMessageSize = 1024 * 1024
      self.session = session
      task.resume()
    }
  }

  func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask, didOpenWithProtocol negotiated: String?) {
    queue.async { [self] in
      guard !closed, negotiated == carrierProtocol else { return close() }
      opened = true
      local.send(content: Data("HTTP/1.1 200 Connection Established\r\n\r\n".utf8), completion: .contentProcessed { [weak self] error in
        guard let self, !closed else { return }
        guard error == nil else { return close() }
        sendToCarrier(webSocketTask)
        receiveFromCarrier(webSocketTask)
      })
    }
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
    completionHandler(nil)
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
    queue.async { [weak self] in self?.close() }
  }

  private func sendToCarrier(_ task: URLSessionWebSocketTask) {
    local.receive(minimumIncompleteLength: 1, maximumLength: chunkSize) { [weak self] data, _, complete, error in
      guard let self, !closed else { return }
      guard let data, !data.isEmpty, error == nil else { return close() }
      task.send(.data(data)) { [weak self] error in
        self?.queue.async { [weak self] in
          guard let self, !closed else { return }
          if error != nil || complete { close() } else { sendToCarrier(task) }
        }
      }
    }
  }

  private func receiveFromCarrier(_ task: URLSessionWebSocketTask) {
    task.receive { [weak self] result in
      self?.queue.async { [weak self] in
        guard let self, !closed else { return }
        guard case .success(.data(let data)) = result else { return close() }
        local.send(content: data, completion: .contentProcessed { [weak self] error in
          guard let self, !closed else { return }
          if error != nil { close() } else { receiveFromCarrier(task) }
        })
      }
    }
  }
}
