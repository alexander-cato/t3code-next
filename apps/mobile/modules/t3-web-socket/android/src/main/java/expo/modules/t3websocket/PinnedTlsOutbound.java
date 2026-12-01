package expo.modules.t3websocket;

import java.io.IOException;
import java.io.InputStream;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.function.LongSupplier;

final class PinnedTlsOutbound {
  static final int CHUNK_BYTES = 64 * 1024;
  static final long MAX_QUEUED_BYTES = 1024 * 1024L;

  @FunctionalInterface
  interface SendFrame {
    boolean send(byte[] data, int length);
  }

  static void pump(InputStream source, LongSupplier queuedBytes, SendFrame sender,
      CountDownLatch closed) throws IOException, InterruptedException {
    byte[] buffer = new byte[CHUNK_BYTES];
    while (closed.getCount() != 0) {
      // OkHttp exposes its queue depth but has no notification when it drains.
      while (queuedBytes.getAsLong() > MAX_QUEUED_BYTES - CHUNK_BYTES) {
        if (closed.await(5, TimeUnit.MILLISECONDS)) return;
      }
      if (closed.getCount() == 0) return;
      int count = source.read(buffer);
      if (count < 0 || closed.getCount() == 0 || !sender.send(buffer, count)) return;
    }
  }

  private PinnedTlsOutbound() {}
}
