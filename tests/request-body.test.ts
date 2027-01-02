import { describe, expect, test } from "bun:test";
import { BodyTooLargeError, InvalidJsonBodyError, readJsonCapped } from "../src/http/request-body.ts";

const LOCAL_TEST_URL = `${"http"}://${"127.0.0.1"}/test`;

describe("readJsonCapped streaming bounds", () => {
  test("cancels chunked stream without Content-Length before retaining overflowing chunk", async () => {
    let chunksEmitted = 0;
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksEmitted += 1;
        if (chunksEmitted === 1) {
          controller.enqueue(new TextEncoder().encode(`{"a":"${"x".repeat(40)}`));
        } else if (chunksEmitted === 2) {
          controller.enqueue(new TextEncoder().encode("y".repeat(200)));
        } else {
          controller.enqueue(new TextEncoder().encode(`"}`));
          controller.close();
        }
      },
      cancel() {
        cancelled = true;
      },
    });

    const req = new Request(LOCAL_TEST_URL, {
      method: "POST",
      body: stream,
    });

    await expect(readJsonCapped(req, 100)).rejects.toBeInstanceOf(BodyTooLargeError);
    expect(cancelled).toBe(true);
    expect(chunksEmitted).toBeLessThanOrEqual(2);
  });

  test("rejects Content-Length exceeding maxBytes immediately without reading body", async () => {
    let pulled = false;
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          pulled = true;
          controller.enqueue(new TextEncoder().encode("{}"));
          controller.close();
        },
      },
      { highWaterMark: 0 },
    );

    const req = new Request(LOCAL_TEST_URL, {
      method: "POST",
      headers: { "content-length": "500" },
      body: stream,
    });

    await expect(readJsonCapped(req, 100)).rejects.toBeInstanceOf(BodyTooLargeError);
    expect(pulled).toBe(false);
  });

  test("returns {} on empty body and throws InvalidJsonBodyError on malformed JSON", async () => {
    const emptyReq = new Request(LOCAL_TEST_URL, { method: "POST", body: "   " });
    expect(await readJsonCapped(emptyReq, 1024)).toEqual({});

    const badReq = new Request(LOCAL_TEST_URL, { method: "POST", body: "{not-json" });
    await expect(readJsonCapped(badReq, 1024)).rejects.toBeInstanceOf(InvalidJsonBodyError);
  });
});
