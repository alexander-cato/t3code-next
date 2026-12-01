package expo.modules.t3websocket

import java.io.BufferedInputStream
import java.io.ByteArrayOutputStream
import java.io.Closeable
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Proxy
import java.net.ServerSocket
import java.net.Socket
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import okhttp3.HttpUrl
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import okio.ByteString.Companion.toByteString

private const val PROTOCOL = "t3-connect-tls-v1"
private const val HANDSHAKE_MS = 10_000L
private val loopback = InetAddress.getByAddress(byteArrayOf(127, 0, 0, 1))
private val client = OkHttpClient.Builder()
  .followRedirects(false)
  .followSslRedirects(false)
  .connectTimeout(HANDSHAKE_MS, TimeUnit.MILLISECONDS)
  .readTimeout(0, TimeUnit.MILLISECONDS)
  .build()

/** The loopback proxy carries only CONNECT metadata and inner TLS ciphertext. */
internal class PinnedTlsCarrier(origin: HttpUrl) : Closeable {
  private val server = ServerSocket(0, 24, loopback)
  private val sockets = mutableMapOf<Socket, CountDownLatch>()
  private val carrier = origin.newBuilder().encodedPath("/api/t3-connect/tls").build()
  private val host = if (':' in origin.host) "[${origin.host}]" else origin.host
  private val authority = "$host:${origin.port}"
  val proxy = Proxy(Proxy.Type.HTTP, InetSocketAddress(loopback, server.localPort))

  init {
    Thread(::accept, "t3-tls-accept").apply { isDaemon = true }.start()
  }

  private fun accept() {
    while (!server.isClosed) {
      val socket = runCatching { server.accept() }.getOrNull() ?: break
      val closed = CountDownLatch(1)
      val accepted = synchronized(sockets) {
        if (server.isClosed || sockets.size >= 24) {
          false
        } else {
          sockets[socket] = closed
          true
        }
      }
      if (accepted) {
        Thread({ bridge(socket, closed) }, "t3-tls-carrier").apply { isDaemon = true }.start()
      } else {
        runCatching { socket.close() }
      }
    }
  }

  private fun readConnect(input: BufferedInputStream): Boolean {
    val bytes = ByteArrayOutputStream()
    var tail = 0
    while (bytes.size() < 8192) {
      val byte = input.read()
      if (byte == -1) break
      bytes.write(byte)
      tail = (tail shl 8) or byte
      if (tail == 0x0d0a0d0a) {
        val line = bytes.toString(Charsets.US_ASCII.name()).substringBefore("\r\n")
        return line == "CONNECT $authority HTTP/1.1" || line == "CONNECT $authority HTTP/1.0"
      }
    }
    return false
  }

  private fun bridge(local: Socket, closed: CountDownLatch) {
    fun closeLocal() {
      closed.countDown()
      runCatching { local.close() }
    }
    var webSocket: WebSocket? = null
    try {
      local.soTimeout = HANDSHAKE_MS.toInt()
      val input = BufferedInputStream(local.getInputStream())
      if (!readConnect(input)) return
      local.soTimeout = 0
      val output = local.getOutputStream()
      val ready = CountDownLatch(1)
      val request = Request.Builder()
        .url(carrier)
        .header("Sec-WebSocket-Protocol", PROTOCOL)
        .build()
      val tunnel = client.newWebSocket(
        request,
        object : WebSocketListener() {
          override fun onOpen(webSocket: WebSocket, response: Response) {
            if (response.header("Sec-WebSocket-Protocol") != PROTOCOL) {
              closeLocal()
            } else {
              runCatching {
                output.write("HTTP/1.1 200 Connection Established\r\n\r\n".toByteArray())
              }
                .onFailure { closeLocal() }
            }
            ready.countDown()
          }

          override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
            if (bytes.size > 1024 * 1024) {
              closeLocal()
            } else {
              runCatching { output.write(bytes.toByteArray()) }.onFailure { closeLocal() }
            }
          }

          override fun onMessage(webSocket: WebSocket, text: String) {
            closeLocal()
          }

          override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
            closeLocal()
          }

          override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
            closeLocal()
            ready.countDown()
          }
        }
      )
      webSocket = tunnel
      if (!ready.await(HANDSHAKE_MS, TimeUnit.MILLISECONDS) || local.isClosed) return
      PinnedTlsOutbound.pump(input, tunnel::queueSize, { bytes, count ->
        tunnel.send(bytes.toByteString(0, count))
      }, closed)
    } catch (_: java.io.IOException) {
      // Closing either half ends this byte stream.
    } catch (_: InterruptedException) {
      Thread.currentThread().interrupt()
    } finally {
      webSocket?.cancel()
      closeLocal()
      synchronized(sockets) { sockets.remove(local) }
    }
  }

  override fun close() {
    synchronized(sockets) {
      runCatching { server.close() }
      for ((socket, closed) in sockets) {
        closed.countDown()
        runCatching { socket.close() }
      }
    }
  }
}
