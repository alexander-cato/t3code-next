import Foundation

@main
struct PinnedTlsResponsePrefixTest {
  static func main() throws {
    let destination = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: destination) }
    let prefix = PinnedTlsResponsePrefix(limit: 5, destination: destination)
    try prefix.open()
    let firstComplete = try prefix.write(Data([1, 2]))
    precondition(!firstComplete)

    // URLSession can deliver a large chunk when the host returns 200 and ignores Range.
    let oversizedBody = Data([3, 4, 5]) + Data(repeating: 9, count: 256 * 1024)
    let limitReached = try prefix.write(oversizedBody)
    precondition(limitReached)
    try prefix.close()
    let saved = try Data(contentsOf: destination)
    precondition(saved == Data([1, 2, 3, 4, 5]))
    precondition(prefix.data.isEmpty)

    let probe = PinnedTlsResponsePrefix(limit: 1, destination: nil)
    try probe.open()
    let probeComplete = try probe.write(oversizedBody)
    precondition(probeComplete)
    precondition(probe.data == Data([3]))
    try probe.close()
  }
}
