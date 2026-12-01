package expo.modules.t3websocket;

import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.util.function.BooleanSupplier;

final class PinnedTlsResponsePrefix {
  static boolean copy(InputStream source, OutputStream destination, int limit, BooleanSupplier cancelled)
      throws IOException {
    byte[] buffer = new byte[Math.min(64 * 1024, limit)];
    int remaining = limit;
    while (remaining > 0) {
      if (cancelled.getAsBoolean()) throw new IOException("Request cancelled");
      int count = source.read(buffer, 0, Math.min(buffer.length, remaining));
      if (count < 0) return false;
      if (cancelled.getAsBoolean()) throw new IOException("Request cancelled");
      destination.write(buffer, 0, count);
      remaining -= count;
    }
    return true;
  }

  private PinnedTlsResponsePrefix() {}
}
