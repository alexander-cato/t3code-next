package expo.modules.t3websocket;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.util.Random;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicLong;
import org.junit.Test;

public class PinnedTlsOutboundTest {
  @Test
  public void forwardsPayloadLargerThanTheQueueAfterItDrains() throws Exception {
    byte[] payload = new byte[3 * 1024 * 1024 + 17];
    new Random(23).nextBytes(payload);
    ByteArrayOutputStream forwarded = new ByteArrayOutputStream();
    CountDownLatch saturated = new CountDownLatch(1);
    CountDownLatch closed = new CountDownLatch(1);
    AtomicLong queued = new AtomicLong();
    ExecutorService worker = Executors.newSingleThreadExecutor();
    try {
      Future<?> pumping = worker.submit(() -> {
        PinnedTlsOutbound.pump(new ByteArrayInputStream(payload), queued::get, (bytes, count) -> {
          forwarded.write(bytes, 0, count);
          if (forwarded.size() <= PinnedTlsOutbound.MAX_QUEUED_BYTES) {
            long total = queued.addAndGet(count);
            assertTrue(total <= PinnedTlsOutbound.MAX_QUEUED_BYTES);
            if (total == PinnedTlsOutbound.MAX_QUEUED_BYTES) saturated.countDown();
          }
          return true;
        }, closed);
        return null;
      });
      assertTrue(saturated.await(5, TimeUnit.SECONDS));
      assertEquals(PinnedTlsOutbound.MAX_QUEUED_BYTES, forwarded.size());
      queued.set(0);
      pumping.get(5, TimeUnit.SECONDS);
      assertArrayEquals(payload, forwarded.toByteArray());
    } finally {
      closed.countDown();
      worker.shutdownNow();
    }
  }

  @Test
  public void cancellationWakesAWriterWaitingForCapacity() throws Exception {
    CountDownLatch awaitingCapacity = new CountDownLatch(1);
    CountDownLatch closed = new CountDownLatch(1);
    ByteArrayInputStream source = new ByteArrayInputStream(new byte[] {1});
    ExecutorService worker = Executors.newSingleThreadExecutor();
    try {
      Future<?> pumping = worker.submit(() -> {
        PinnedTlsOutbound.pump(source, () -> {
          awaitingCapacity.countDown();
          return PinnedTlsOutbound.MAX_QUEUED_BYTES;
        }, (bytes, count) -> { throw new AssertionError("Sent after cancel"); }, closed);
        return null;
      });
      assertTrue(awaitingCapacity.await(5, TimeUnit.SECONDS));
      closed.countDown();
      pumping.get(5, TimeUnit.SECONDS);
      assertEquals(1, source.available());
    } finally {
      closed.countDown();
      worker.shutdownNow();
    }
  }
}
