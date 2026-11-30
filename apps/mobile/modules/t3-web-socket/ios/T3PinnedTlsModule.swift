import ExpoModulesCore
import Foundation
import Network
import Security

private struct Enrollment {
  let origin: URL
  let certificate: SecCertificate
  let clientCredential: URLCredential

  init(origin: URL, certificate pem: String, identity: String, password: String) throws {
    guard origin.scheme == "https", origin.host != nil, origin.user == nil, origin.password == nil,
          origin.path.isEmpty, origin.query == nil, origin.fragment == nil,
          let p12 = Data(base64Encoded: identity), !password.isEmpty
    else { throw URLError(.badURL) }

    let parts = pem.trimmingCharacters(in: .whitespacesAndNewlines)
      .components(separatedBy: "-----")
    guard parts.count == 5, parts[0].isEmpty, parts[1] == "BEGIN CERTIFICATE",
          parts[3] == "END CERTIFICATE", parts[4].isEmpty,
          let der = Data(base64Encoded: parts[2].components(separatedBy: .whitespacesAndNewlines).joined()),
          let certificate = SecCertificateCreateWithData(nil, der as CFData)
    else { throw URLError(.serverCertificateUntrusted) }

    var imported: CFArray?
    guard SecPKCS12Import(p12 as CFData, [kSecImportExportPassphrase: password, kSecImportToMemoryOnly: true] as CFDictionary, &imported) == errSecSuccess,
          let items = imported as? [[String: Any]], items.count == 1,
          let item = items.first, let rawIdentity = item[kSecImportItemIdentity as String],
          CFGetTypeID(rawIdentity as CFTypeRef) == SecIdentityGetTypeID()
    else { throw URLError(.clientCertificateRejected) }
    let clientIdentity = rawIdentity as! SecIdentity
    var clientCertificate: SecCertificate?
    guard SecIdentityCopyCertificate(clientIdentity, &clientCertificate) == errSecSuccess,
          let clientCertificate
    else { throw URLError(.clientCertificateRejected) }
    let clientLeaf = SecCertificateCopyData(clientCertificate) as Data
    let chain = (item[kSecImportItemCertChain as String] as? [SecCertificate])?.filter {
      SecCertificateCopyData($0) as Data != clientLeaf
    }
    self.origin = origin
    self.certificate = certificate
    self.clientCredential = URLCredential(
      identity: clientIdentity, certificates: chain, persistence: .none
    )
  }

  func url(path: String, websocket: Bool = false) throws -> URL {
    guard path.hasPrefix("/"), !path.contains("#"),
          let url = URL(string: (websocket ? "wss" + origin.absoluteString.dropFirst(5) : origin.absoluteString) + path),
          url.host == origin.host, url.port == origin.port
    else { throw URLError(.badURL) }
    return url
  }
}

private final class PinnedTlsResponsePrefix {
  private var remaining: Int
  private let destination: URL?
  private var file: FileHandle?
  private(set) var data = Data()

  init(limit: Int, destination: URL?) {
    precondition(limit > 0)
    self.remaining = limit
    self.destination = destination
  }

  func open() throws {
    if let destination {
      try Data().write(to: destination, options: .withoutOverwriting)
      file = try FileHandle(forWritingTo: destination)
    }
  }

  /// Returns true once the caller can cancel the rest of the response.
  func write(_ chunk: Data) throws -> Bool {
    let prefix = chunk.prefix(remaining)
    if let file { try file.write(contentsOf: prefix) }
    else { data.append(prefix) }
    remaining -= prefix.count
    return remaining == 0
  }

  func close() throws {
    let handle = file
    file = nil
    try handle?.close()
  }
}

private final class PinnedSession: NSObject, URLSessionWebSocketDelegate, URLSessionDataDelegate, @unchecked Sendable {
  let carrier: T3PinnedTlsCarrier
  let enrollment: Enrollment
  let configuration: URLSessionConfiguration
  private let event: (String, [String: Any]) -> Void
  private let lock = NSLock()
  private var sockets: [Int: URLSessionWebSocketTask] = [:]
  private var uploads: [Int: Int] = [:]
  fileprivate typealias HttpCompletion = @Sendable (URLResponse?, Data?, URL?, Error?) -> Void
  private var boundedResponses: [Int: (prefix: PinnedTlsResponsePrefix, complete: HttpCompletion)] = [:]
  private var session: URLSession?

  init(enrollment: Enrollment, carrier: T3PinnedTlsCarrier, port: NWEndpoint.Port, event: @escaping (String, [String: Any]) -> Void) {
    self.enrollment = enrollment
    self.carrier = carrier
    self.event = event
    configuration = .ephemeral
    var proxy = ProxyConfiguration(httpCONNECTProxy: .hostPort(host: "127.0.0.1", port: port))
    proxy.allowFailover = false
    configuration.proxyConfigurations = [proxy]
    configuration.protocolClasses = []
    configuration.httpShouldSetCookies = false
    configuration.urlCredentialStorage = nil
    configuration.tlsMinimumSupportedProtocolVersion = .TLSv13
    configuration.tlsMaximumSupportedProtocolVersion = .TLSv13
    super.init()
    session = URLSession(configuration: configuration, delegate: self, delegateQueue: nil)
  }

  fileprivate func httpTask(
    _ id: Int,
    request: URLRequest,
    file: URL?,
    maxUploadBytes: Int,
    maxDownloadBytes: Int?,
    complete: @escaping HttpCompletion
  ) throws -> URLSessionTask {
    guard let session = lock.withLock({ session }) else { throw URLError(.cancelled) }
    if let maxDownloadBytes {
      guard request.httpMethod == "GET", file?.isFileURL != false else { throw URLError(.badURL) }
      let task = session.dataTask(with: request)
      let prefix = PinnedTlsResponsePrefix(limit: maxDownloadBytes, destination: file)
      lock.withLock { boundedResponses[task.taskIdentifier] = (prefix, complete) }
      return task
    }
    if let file {
      guard file.isFileURL else { throw URLError(.badURL) }
      if request.httpMethod == "GET" {
        return session.downloadTask(with: request) { location, response, error in
          complete(response, nil, location, error)
        }
      }
      let values = try file.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey])
      guard request.httpMethod == "POST", values.isRegularFile == true,
            let size = values.fileSize, size <= maxUploadBytes, maxUploadBytes > 0
      else { throw URLError(.dataLengthExceedsMaximum) }
      let task = session.uploadTask(with: request, fromFile: file) { data, response, error in
        self.lock.withLock {
          if let taskId = self.uploads.first(where: { $0.value == id })?.key {
            self.uploads.removeValue(forKey: taskId)
          }
        }
        complete(response, data, nil, error)
      }
      lock.withLock { uploads[task.taskIdentifier] = id }
      return task
    }
    return session.dataTask(with: request) { data, response, error in
      complete(response, data, nil, error)
    }
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, didSendBodyData bytesSent: Int64, totalBytesSent: Int64, totalBytesExpectedToSend: Int64) {
    guard let id = lock.withLock({ uploads[task.taskIdentifier] }) else { return }
    event("uploadProgress", ["id": id, "bytesSent": totalBytesSent, "totalBytes": totalBytesExpectedToSend])
  }

  func connect(_ id: Int, url: URL, protocols: [String]) throws {
    let task = try lock.withLock { () throws -> URLSessionWebSocketTask in
      guard let session else { throw URLError(.cancelled) }
      // The protocols overload emits an invalid empty Sec-WebSocket-Protocol header for [].
      let task = protocols.isEmpty
        ? session.webSocketTask(with: url)
        : session.webSocketTask(with: url, protocols: protocols)
      task.maximumMessageSize = 128 * 1024 * 1024
      sockets[id] = task
      return task
    }
    task.resume()
    receive(id, task)
  }

  func send(_ id: Int, message: URLSessionWebSocketTask.Message) {
    guard let task = lock.withLock({ sockets[id] }) else { return }
    task.send(message) { [weak self] error in
      if error != nil { self?.finish(id, code: 1006, failed: true) }
    }
  }

  func close(_ id: Int, code: Int) {
    finish(id, code: code, failed: false)
  }

  func stop() {
    let (session, ids) = lock.withLock { () -> (URLSession?, [Int]) in
      let prior = session
      session = nil
      return (prior, Array(sockets.keys))
    }
    for id in ids { close(id, code: 1001) }
    session?.invalidateAndCancel()
    carrier.close()
  }

  private func socketId(_ task: URLSessionTask) -> Int? {
    lock.withLock { sockets.first(where: { $0.value === task })?.key }
  }

  private func receive(_ id: Int, _ task: URLSessionWebSocketTask) {
    task.receive { [weak self] result in
      guard let self else { return }
      switch result {
      case .success(.data(let data)): event("message", ["id": id, "data": data])
      case .success(.string(let text)): event("message", ["id": id, "text": text])
      case .success: break
      case .failure:
        if task.state == .running && task.closeCode == .invalid { finish(id, code: 1006, failed: true) }
        return
      }
      receive(id, task)
    }
  }

  private func finish(_ id: Int, code: Int, failed: Bool) {
    guard let task = lock.withLock({ sockets.removeValue(forKey: id) }) else { return }
    task.cancel()
    if failed { event("error", ["id": id, "message": "Pinned TLS WebSocket failed."]) }
    event("close", ["id": id, "code": code, "reason": "", "wasClean": !failed])
  }

  func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask, didOpenWithProtocol protocolName: String?) {
    if let id = socketId(webSocketTask) { event("open", ["id": id]) }
  }

  func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask, didCloseWith closeCode: URLSessionWebSocketTask.CloseCode, reason: Data?) {
    if let id = socketId(webSocketTask) { finish(id, code: closeCode.rawValue, failed: false) }
  }

  private func finishBounded(_ task: URLSessionTask, response: URLResponse?, error: Error?) {
    guard let bounded = lock.withLock({ boundedResponses.removeValue(forKey: task.taskIdentifier) }) else { return }
    do {
      try bounded.prefix.close()
      bounded.complete(response, bounded.prefix.data, nil, error)
    } catch {
      bounded.complete(response, nil, nil, error)
    }
  }

  func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse, completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
    guard let bounded = lock.withLock({ boundedResponses[dataTask.taskIdentifier] }) else {
      return completionHandler(.allow)
    }
    guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
      finishBounded(dataTask, response: response, error: nil)
      return completionHandler(.cancel)
    }
    do {
      try bounded.prefix.open()
      completionHandler(.allow)
    } catch {
      finishBounded(dataTask, response: response, error: error)
      completionHandler(.cancel)
    }
  }

  func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
    guard let bounded = lock.withLock({ boundedResponses[dataTask.taskIdentifier] }) else { return }
    let response = dataTask.response
    do {
      if try bounded.prefix.write(data) {
        dataTask.cancel()
        finishBounded(dataTask, response: response, error: nil)
      }
    } catch {
      dataTask.cancel()
      finishBounded(dataTask, response: response, error: error)
    }
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
    finishBounded(task, response: task.response, error: error)
    _ = lock.withLock { uploads.removeValue(forKey: task.taskIdentifier) }
    if let id = socketId(task) { finish(id, code: 1006, failed: true) }
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
    completionHandler(nil)
  }

  func urlSession(_ session: URLSession, didReceive challenge: URLAuthenticationChallenge, completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
    let space = challenge.protectionSpace
    guard !space.isProxy(), space.host == enrollment.origin.host,
          space.port == enrollment.origin.port ?? 443, challenge.previousFailureCount == 0
    else { return completionHandler(.cancelAuthenticationChallenge, nil) }
    switch space.authenticationMethod {
    case NSURLAuthenticationMethodClientCertificate:
      completionHandler(.useCredential, enrollment.clientCredential)
    case NSURLAuthenticationMethodServerTrust:
      guard let trust = space.serverTrust,
            SecTrustSetPolicies(trust, SecPolicyCreateSSL(true, nil)) == errSecSuccess,
            SecTrustSetAnchorCertificates(trust, [enrollment.certificate] as CFArray) == errSecSuccess,
            SecTrustSetAnchorCertificatesOnly(trust, true) == errSecSuccess,
            SecTrustSetNetworkFetchAllowed(trust, false) == errSecSuccess,
            SecTrustEvaluateWithError(trust, nil),
            let leaf = (SecTrustCopyCertificateChain(trust) as? [SecCertificate])?.first,
            SecCertificateCopyData(leaf) as Data == SecCertificateCopyData(enrollment.certificate) as Data
      else { return completionHandler(.cancelAuthenticationChallenge, nil) }
      completionHandler(.useCredential, URLCredential(trust: trust))
    default:
      completionHandler(.cancelAuthenticationChallenge, nil)
    }
  }
}

public final class T3PinnedTlsModule: Module {
  private let lock = NSLock()
  private var transports: [String: PinnedSession] = [:]
  private struct HttpRequest {
    let session: PinnedSession
    var maxDownloadBytes: Int?
    var task: URLSessionTask?
  }

  private var httpRequests: [Int: HttpRequest] = [:]
  private var socketOwners: [Int: PinnedSession] = [:]
  private var sequence = 0
  private var destroyed = false

  private func reserveRequest(_ id: String, maxDownloadBytes: Int? = nil) throws -> Int {
    try lock.withLock {
      guard let session = transports[id] else { throw URLError(.cancelled) }
      sequence += 1
      httpRequests[sequence] = HttpRequest(session: session, maxDownloadBytes: maxDownloadBytes)
      return sequence
    }
  }

  public func definition() -> ModuleDefinition {
    Name("T3PinnedTls")
    Events("open", "message", "error", "close", "uploadProgress")

    AsyncFunction("activate") { (id: String, origin: URL, certificate: String, identity: String, password: String) in
      let enrollment = try Enrollment(origin: origin, certificate: certificate, identity: identity, password: password)
      let carrier = try T3PinnedTlsCarrier(origin: origin)
      let port: NWEndpoint.Port
      do { port = try await carrier.start() }
      catch { carrier.close(); throw error }
      let session = PinnedSession(enrollment: enrollment, carrier: carrier, port: port) { [weak self = self] event, data in
        if event == "close", let id = data["id"] as? Int {
          self?.lock.withLock { self?.socketOwners[id] = nil }
        }
        self?.sendEvent(event, data)
      }
      let admitted = self.lock.withLock {
        guard !self.destroyed, self.transports[id] == nil else { return false }
        self.transports[id] = session
        return true
      }
      if !admitted { session.stop(); throw URLError(.cancelled) }
    }

    Function("forget") { (id: String) in
      let session = self.lock.withLock { () -> PinnedSession? in
        guard let session = self.transports.removeValue(forKey: id) else { return nil }
        self.httpRequests = self.httpRequests.filter { $0.value.session !== session }
        return session
      }
      session?.stop()
    }

    Function("reserveRequest") { (id: String) -> Int in
      try self.reserveRequest(id)
    }

    Function("reserveBoundedRequest") { (id: String, maxBytes: Int) -> Int in
      guard maxBytes > 0 else { throw URLError(.dataLengthExceedsMaximum) }
      return try self.reserveRequest(id, maxDownloadBytes: maxBytes)
    }

    Function("cancelRequest") { (id: Int) in
      self.lock.withLock { self.httpRequests.removeValue(forKey: id) }?.task?.cancel()
    }

    AsyncFunction("request") { (id: Int, path: String, method: String, headers: [String: String], body: Uint8Array?, file: URL?, maxUploadBytes: Int, promise: Promise) in
      do {
        guard let pendingRequest = self.lock.withLock({ self.httpRequests[id] }) else { throw URLError(.cancelled) }
        let session = pendingRequest.session
        let maxDownloadBytes = pendingRequest.maxDownloadBytes
        var request = URLRequest(url: try session.enrollment.url(path: path), timeoutInterval: 30)
        request.httpMethod = method
        for (name, value) in headers { request.setValue(value, forHTTPHeaderField: name) }
        if let body, body.byteLength > 0 {
          request.httpBody = Data(bytes: body.rawPointer, count: body.byteLength)
        }
        let task = try session.httpTask(
          id, request: request, file: file, maxUploadBytes: maxUploadBytes, maxDownloadBytes: maxDownloadBytes
        ) { [weak self = self] response, data, location, error in
          let pending = self?.lock.withLock { self?.httpRequests.removeValue(forKey: id) }
          guard pending != nil, error == nil, let response = response as? HTTPURLResponse else {
            return promise.reject("ERR_PINNED_TLS_HTTP", "Pinned TLS request failed.")
          }
          do {
            if let file, maxDownloadBytes == nil, method == "GET", (200..<300).contains(response.statusCode) {
              guard let location else { throw URLError(.cannotCreateFile) }
              try FileManager.default.moveItem(at: location, to: file)
            }
            let payload = file == nil ? data ?? Data() : Data()
            guard payload.count <= 64 * 1024 * 1024 else { throw URLError(.dataLengthExceedsMaximum) }
            let headers = response.allHeaderFields.reduce(into: [String: String]()) {
              if let name = $1.key as? String, let value = $1.value as? String { $0[name] = value }
            }
            promise.resolve(["status": response.statusCode, "headers": headers, "body": payload])
          } catch {
            promise.reject("ERR_PINNED_TLS_HTTP", "Pinned TLS response failed.")
          }
        }
        let admitted = self.lock.withLock {
          guard self.httpRequests[id] != nil else { return false }
          self.httpRequests[id]?.task = task
          return true
        }
        if admitted { task.resume() } else {
          task.cancel()
          promise.reject("ERR_PINNED_TLS_HTTP", "Pinned TLS request cancelled.")
        }
      } catch {
        _ = self.lock.withLock { self.httpRequests.removeValue(forKey: id) }
        promise.reject("ERR_PINNED_TLS_HTTP", "Pinned TLS request failed.")
      }
    }

    Function("connect") { (address: String, protocols: [String]) -> Int in
      guard let slash = address.firstIndex(of: "/") else { throw URLError(.badURL) }
      let key = String(address[..<slash])
      let (id, session) = try self.lock.withLock { () throws -> (Int, PinnedSession) in
        guard let session = self.transports[key] else { throw URLError(.cancelled) }
        self.sequence += 1
        self.socketOwners[self.sequence] = session
        return (self.sequence, session)
      }
      do { try session.connect(id, url: try session.enrollment.url(path: String(address[slash...]), websocket: true), protocols: protocols) }
      catch {
        self.lock.withLock { self.socketOwners[id] = nil }
        throw error
      }
      return id
    }

    Function("sendText") { (id: Int, text: String) in
      self.lock.withLock { self.socketOwners[id] }?.send(id, message: .string(text))
    }
    Function("sendBinary") { (id: Int, bytes: Uint8Array) in
      self.lock.withLock { self.socketOwners[id] }?.send(id, message: .data(Data(bytes: bytes.rawPointer, count: bytes.byteLength)))
    }
    Function("close") { (id: Int, code: Int, _: String) in
      self.lock.withLock { self.socketOwners[id] }?.close(id, code: code)
    }
    OnDestroy {
      let sessions = self.lock.withLock {
        self.destroyed = true
        let sessions = Array(self.transports.values)
        self.transports.removeAll()
        self.httpRequests.removeAll()
        return sessions
      }
      for session in sessions { session.stop() }
    }
  }
}
