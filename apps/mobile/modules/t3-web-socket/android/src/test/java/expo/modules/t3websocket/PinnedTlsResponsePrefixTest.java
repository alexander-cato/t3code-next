package expo.modules.t3websocket;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.OutputStream;
import java.nio.file.Files;
import java.nio.file.Path;
import org.junit.Test;

public class PinnedTlsResponsePrefixTest {
  @Test
  public void limitsDiskWritesAndReadsWhenServerIgnoresRange() throws Exception {
    byte[] body = new byte[256 * 1024];
    body[0] = 42;
    ByteArrayInputStream response = new ByteArrayInputStream(body);
    Path downloaded = Files.createTempFile("t3-prefix", ".bin");
    try {
      try (OutputStream destination = Files.newOutputStream(downloaded)) {
        assertTrue(PinnedTlsResponsePrefix.copy(response, destination, 5, () -> false));
      }
      assertArrayEquals(new byte[] {42, 0, 0, 0, 0}, Files.readAllBytes(downloaded));
      assertEquals(body.length - 5, response.available());
    } finally {
      Files.delete(downloaded);
    }
  }

  @Test
  public void limitsInMemoryProbeWhenServerIgnoresRange() throws Exception {
    byte[] body = new byte[256 * 1024];
    body[0] = 42;
    ByteArrayInputStream response = new ByteArrayInputStream(body);
    ByteArrayOutputStream output = new ByteArrayOutputStream();
    assertTrue(PinnedTlsResponsePrefix.copy(response, output, 1, () -> false));
    assertArrayEquals(new byte[] {42}, output.toByteArray());
    assertEquals(body.length - 1, response.available());
  }
}
