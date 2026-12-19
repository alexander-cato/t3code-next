package expo.modules.t3websocket

import android.net.Uri
import android.os.Build
import android.util.Base64
import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.modules.ModuleDefinitionBuilder
import java.io.ByteArrayOutputStream
import java.io.Closeable
import java.io.File
import java.io.IOException
import java.security.KeyStore
import java.security.cert.CertificateException
import java.security.cert.CertificateFactory
import java.security.cert.X509Certificate
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import javax.net.ssl.KeyManagerFactory
import javax.net.ssl.SSLContext
import javax.net.ssl.X509TrustManager
import okhttp3.Call
import okhttp3.Callback
import okhttp3.ConnectionSpec
import okhttp3.Headers.Companion.toHeaders
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.RequestBody
import okhttp3.MediaType
import okhttp3.TlsVersion
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.Buffer
import okio.BufferedSource
import okio.ByteString
import okio.BufferedSink
import okio.source
import okio.sink
import okio.ByteString.Companion.toByteString

private const val MAX_RESPONSE = 64 * 1024 * 1024L

private fun createDownloadFile(call: Call, file: File) {
  if (call.isCanceled() || !file.createNewFile()) throw IOException("Cannot create download")
}

private fun readResponsePrefix(
  call: Call,
  source: BufferedSource?,
  file: File?,
  limit: Int
): ByteArray {
  val bounded = source?.inputStream() ?: throw IOException("Empty response")
  if (file == null) {
    val bytes = ByteArrayOutputStream()
    if (PinnedTlsResponsePrefix.copy(bounded, bytes, limit, call::isCanceled)) call.cancel()
    return bytes.toByteArray()
  }
  createDownloadFile(call, file)
  file.outputStream().use { sink ->
    if (PinnedTlsResponsePrefix.copy(bounded, sink, limit, call::isCanceled)) call.cancel()
  }
  return ByteArray(0)
}

private fun downloadResponse(call: Call, source: BufferedSource?, file: File) {
  val content = source ?: throw IOException("Empty response")
  createDownloadFile(call, file)
  file.sink().use { sink ->
    val buffer = Buffer()
    while (!call.isCanceled()) {
      val count = content.read(buffer, 64 * 1024L)
      if (count < 0) break
      sink.write(buffer, count)
    }
  }
}

private fun readResponseBody(
  response: Response,
  call: Call,
  file: File?,
  method: String,
  maxDownloadBytes: Int?
): ByteArray {
  val source = response.body?.source()
  return when {
    maxDownloadBytes != null && response.isSuccessful ->
      readResponsePrefix(call, source, file, maxDownloadBytes)
    maxDownloadBytes != null -> ByteArray(0)
    file == null -> {
      if (source?.request(MAX_RESPONSE + 1) == true) throw IOException("Response too large")
      source?.readByteArray() ?: ByteArray(0)
    }
    else -> {
      if (method == "GET" && response.isSuccessful) {
        downloadResponse(call, source, file)
      }
      ByteArray(0)
    }
  }
}

private class StreamedUpload(
  private val file: File,
  private val limit: Long,
  private val progress: (Long, Long) -> Unit
) : RequestBody() {
  private val size = file.length()

  init {
    require(file.isFile && limit > 0 && size <= limit)
  }

  override fun contentType(): MediaType? = null

  override fun contentLength() = size

  override fun writeTo(sink: BufferedSink) {
    file.source().use { source ->
      var sent = 0L
      var reported = 0L
      while (sent < size) {
        val count = source.read(sink.buffer, minOf(64 * 1024L, size - sent))
        if (count < 0) throw IOException("Attachment changed during upload")
        sink.emitCompleteSegments()
        sent += count
        if (sent - reported >= 256 * 1024L || sent == size) {
          progress(sent, size)
          reported = sent
        }
      }
    }
  }
}

private class PinnedTrust(cert: X509Certificate) : X509TrustManager {
  private val pin = cert.encoded

  override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()

  override fun checkClientTrusted(
    chain: Array<X509Certificate>?,
    authType: String?
  ): Unit = throw CertificateException("Unexpected client trust request")

  override fun checkServerTrusted(chain: Array<X509Certificate>?, authType: String?) {
    val leaf = chain?.firstOrNull() ?: throw CertificateException("Missing environment certificate")
    if (!leaf.encoded.contentEquals(pin)) {
      throw CertificateException("Environment certificate pin mismatch")
    }
    leaf.checkValidity()
    val uses = leaf.extendedKeyUsage
    if (uses != null && "1.3.6.1.5.5.7.3.1" !in uses) {
      throw CertificateException("Invalid environment certificate purpose")
    }
  }
}

private class PinnedTransport(
  private val origin: HttpUrl,
  private val carrier: PinnedTlsCarrier,
  val client: OkHttpClient
) : Closeable {
  fun url(path: String): HttpUrl {
    require(path.startsWith("/") && '#' !in path)
    val parsed = (origin.toString().removeSuffix("/") + path).toHttpUrl()
    require(parsed.host == origin.host && parsed.port == origin.port && parsed.isHttps)
    return parsed
  }

  override fun close() {
    client.dispatcher.cancelAll()
    client.connectionPool.evictAll()
    carrier.close()
  }
}

class T3PinnedTlsModule : Module() {
  private val transports = ConcurrentHashMap<String, PinnedTransport>()

  private class HttpRequest(
    val transport: PinnedTransport,
    val maxDownloadBytes: Int?,
    var call: Call? = null
  )

  private val requests = mutableMapOf<Int, HttpRequest>()
  private val sockets = ConcurrentHashMap<Int, Pair<PinnedTransport, WebSocket>>()
  private val sequence = AtomicInteger()
  private var destroyed = false

  private fun reserveRequest(enrollmentId: String, maxDownloadBytes: Int? = null): Int =
    synchronized(requests) {
      val transport = checkNotNull(transports[enrollmentId])
      val id = sequence.incrementAndGet()
      requests[id] = HttpRequest(transport, maxDownloadBytes)
      id
    }

  override fun definition() = ModuleDefinition {
    Name("T3PinnedTls")
    Events("open", "message", "error", "close", "uploadProgress")

    Function("isSupported") { Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q }

    defineEnrollment()
    defineRequests()
    defineSockets()
    OnDestroy {
      val closing = synchronized(transports) {
        destroyed = true
        transports.values.toList().also { transports.clear() }
      }
      closing.forEach(::discard)
    }
  }

  private fun ModuleDefinitionBuilder.defineEnrollment() {
    AsyncFunction("activate") {
        id: String,
        address: String,
        pem: String,
        identity: String,
        password: String
      ->
      check(Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) { "TLS 1.3 is unavailable" }
      val origin = address.toHttpUrl()
      require(
        origin.isHttps && origin.encodedPath == "/" && origin.query == null &&
          origin.fragment == null &&
          origin.username.isEmpty() && origin.password.isEmpty() && password.isNotEmpty()
      )
      val cert = CertificateFactory.getInstance("X.509")
        .generateCertificate(pem.byteInputStream()) as X509Certificate
      val trust = PinnedTrust(cert)
      val keyStore = KeyStore.getInstance("PKCS12")
      val secret = password.toCharArray()
      val keys = try {
        Base64.decode(identity, Base64.NO_WRAP).inputStream().use { keyStore.load(it, secret) }
        require(keyStore.aliases().toList().count { keyStore.isKeyEntry(it) } == 1)
        KeyManagerFactory.getInstance(KeyManagerFactory.getDefaultAlgorithm()).apply {
          init(keyStore, secret)
        }.keyManagers
      } finally {
        secret.fill('\u0000')
      }
      val context = SSLContext.getInstance("TLSv1.3").apply { init(keys, arrayOf(trust), null) }
      val carrier = PinnedTlsCarrier(origin)
      var admitted = false
      try {
        val tls13 = ConnectionSpec.Builder(ConnectionSpec.MODERN_TLS)
          .tlsVersions(TlsVersion.TLS_1_3)
          .build()
        val client = OkHttpClient.Builder()
          .proxy(carrier.proxy)
          .sslSocketFactory(context.socketFactory, trust)
          .hostnameVerifier { host, _ -> host == origin.host }
          .connectionSpecs(listOf(tls13))
          .followRedirects(false)
          .followSslRedirects(false)
          .callTimeout(30, TimeUnit.SECONDS)
          .build()
        admitted = synchronized(transports) {
          !destroyed && transports.putIfAbsent(id, PinnedTransport(origin, carrier, client)) == null
        }
        check(admitted)
      } finally {
        if (!admitted) carrier.close()
      }
    }

    Function("forget") { id: String ->
      transports.remove(id)?.let(::discard)
    }
  }

  private fun ModuleDefinitionBuilder.defineRequests() {
    Function("reserveRequest") { enrollmentId: String -> reserveRequest(enrollmentId) }

    Function("reserveBoundedRequest") { enrollmentId: String, maxBytes: Int ->
      require(maxBytes > 0)
      reserveRequest(enrollmentId, maxBytes)
    }

    Function("cancelRequest") { id: Int ->
      synchronized(requests) { requests.remove(id) }?.call?.cancel()
    }

    AsyncFunction("request") {
        id: Int,
        path: String,
        method: String,
        headers: Map<String, String>,
        body: ByteArray?,
        uri: String?,
        maxUploadBytes: Int,
        promise: Promise
      ->
      val pending = synchronized(requests) { requests[id] }
      if (pending == null) {
        promise.reject("ERR_PINNED_TLS_HTTP", "Pinned TLS request cancelled.", null)
        return@AsyncFunction
      }
      try {
        val file = uri?.let {
          val parsed = Uri.parse(it)
          require(parsed.scheme == "file" && parsed.authority.isNullOrEmpty())
          File(checkNotNull(parsed.path))
        }
        val maxDownloadBytes = pending.maxDownloadBytes
        require(maxDownloadBytes == null || method == "GET")
        val upload = if (file != null && method == "POST") {
          StreamedUpload(file, maxUploadBytes.toLong()) { sent, total ->
            sendEvent(
              "uploadProgress",
              mapOf("id" to id, "bytesSent" to sent, "totalBytes" to total)
            )
          }
        } else {
          null
        }
        val request = Request.Builder()
          .url(pending.transport.url(path))
          .headers(headers.toHeaders())
          .method(method, upload ?: body?.toRequestBody())
          .build()
        val call = pending.transport.client.newCall(request)
        if (file != null) call.timeout().clearTimeout()
        val admitted = synchronized(requests) {
          if (requests[id] == null) {
            false
          } else {
            pending.call = call
            true
          }
        }
        if (!admitted) {
          call.cancel()
          promise.reject("ERR_PINNED_TLS_HTTP", "Pinned TLS request cancelled.", null)
          return@AsyncFunction
        }
        call.enqueue(object : Callback {
          override fun onFailure(call: Call, e: IOException) {
            synchronized(requests) { requests.remove(id) }
            promise.reject("ERR_PINNED_TLS_HTTP", "Pinned TLS request failed.", null)
          }

          override fun onResponse(call: Call, response: Response) {
            try {
              val result = response.use {
                val data = readResponseBody(it, call, file, method, maxDownloadBytes)
                val responseHeaders = it.headers.names().associateWith { name ->
                  it.headers.values(name).joinToString(", ")
                }
                mapOf("status" to it.code, "headers" to responseHeaders, "body" to data)
              }
              val completed = synchronized(requests) { requests.remove(id) } != null
              if (!completed) throw IOException("Request cancelled")
              promise.resolve(result)
            } catch (_: IOException) {
              synchronized(requests) { requests.remove(id) }
              promise.reject("ERR_PINNED_TLS_HTTP", "Pinned TLS response failed.", null)
            }
          }
        })
      } catch (_: Exception) {
        synchronized(requests) { requests.remove(id) }
        promise.reject("ERR_PINNED_TLS_HTTP", "Pinned TLS request failed.", null)
      }
    }
  }

  private fun ModuleDefinitionBuilder.defineSockets() {
    Function("connect") { address: String, protocols: List<String> ->
      val slash = address.indexOf('/')
      require(slash > 0)
      val transport = checkNotNull(transports[address.substring(0, slash)])
      val request = Request.Builder().url(transport.url(address.substring(slash)))
      if (protocols.isNotEmpty()) {
        request.header(
          "Sec-WebSocket-Protocol",
          protocols.joinToString(", ")
        )
      }
      val id = sequence.incrementAndGet()
      synchronized(sockets) {
        val socket = transport.client.newWebSocket(
          request.build(),
          object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
              sendEvent("open", mapOf("id" to id))
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
              sendEvent("message", mapOf("id" to id, "text" to text))
            }

            override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
              sendEvent("message", mapOf("id" to id, "data" to bytes.toByteArray()))
            }

            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
              webSocket.close(code, reason)
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
              finish(id, code, reason, clean = true)
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
              finish(id, 1006, "", clean = false)
            }
          }
        )
        sockets[id] = transport to socket
      }
      id
    }

    Function("sendText") { id: Int, text: String ->
      sockets[id]?.second?.send(text)
      Unit
    }
    Function("sendBinary") { id: Int, data: ByteArray ->
      sockets[id]?.second?.send(data.toByteString())
      Unit
    }
    Function("close") { id: Int, code: Int, reason: String ->
      val socket = sockets[id]?.second
      if (socket != null && !socket.close(code, reason)) {
        socket.cancel()
        finish(id, code, "", clean = false)
      }
    }
  }

  private fun discard(transport: PinnedTransport) {
    synchronized(requests) { requests.entries.removeAll { it.value.transport === transport } }
    transport.close()
    for ((id, owned) in sockets.entries) {
      if (owned.first === transport) {
        owned.second.cancel()
        finish(id, 1001, "", clean = false)
      }
    }
  }

  private fun finish(id: Int, code: Int, reason: String, clean: Boolean) {
    val removed = synchronized(sockets) { sockets.remove(id) } ?: return
    if (!clean) removed.second.cancel()
    if (code == 1006) {
      sendEvent("error", mapOf("id" to id, "message" to "Pinned TLS WebSocket failed."))
    }
    sendEvent("close", mapOf("id" to id, "code" to code, "reason" to reason, "wasClean" to clean))
  }
}
