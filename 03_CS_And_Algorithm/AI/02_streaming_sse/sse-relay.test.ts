import { describe, expect, it } from "vitest";
import {
  ClientWriteError,
  LlmErrorEvent,
  relayStream,
  SseEventTooLargeError,
  SseParser,
  type ClientSink,
  type LlmClient,
  type SseEvent,
} from "./sse-relay";

// ── 테스트 헬퍼 ──────────────────────────────────────────────

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

const parseAll = (chunks: Uint8Array[]): SseEvent[] => {
  const parser = new SseParser();
  return chunks.flatMap((chunk) => parser.push(chunk));
};

/** LLM API가 보내는 이벤트 한 개를 SSE 텍스트로 만든다 */
const llm = (type: string, body: object = {}): string =>
  `event: ${type}\ndata: ${JSON.stringify({ type, ...body })}\n\n`;

const START = llm("message_start", { message: { usage: { input_tokens: 10 } } });
const delta = (text: string): string =>
  llm("content_block_delta", { index: 0, delta: { type: "text_delta", text } });
const stop = (reason: string): string =>
  llm("message_delta", { delta: { stop_reason: reason }, usage: { output_tokens: 5 } }) +
  llm("message_stop");

/** 정해진 청크를 순서대로 내보내는 mock */
const clientOf = (...chunks: string[]): LlmClient => ({
  async *stream() {
    for (const chunk of chunks) yield bytes(chunk);
  },
});

/** 클라이언트에 나간 내용을 파싱하기 쉬운 형태로 모은다 */
const recordingSink = () => {
  const writes: string[] = [];
  const sink: ClientSink = {
    write: async (text) => {
      writes.push(text);
    },
  };
  return { sink, writes };
};

const sentDelta = (text: string) => `event: delta\ndata: ${JSON.stringify({ text })}\n\n`;
const sentDone = (stopReason: string) => `event: done\ndata: ${JSON.stringify({ stopReason })}\n\n`;
const sentError = (code: string) => `event: error\ndata: ${JSON.stringify({ code })}\n\n`;

const notAborted = () => new AbortController().signal;

// ── 1단계 ────────────────────────────────────────────────────

describe("SseParser", () => {
  it("P1: 이벤트 하나를 파싱한다", () => {
    expect(parseAll([bytes("event: ping\ndata: {}\n\n")])).toEqual([{ event: "ping", data: "{}" }]);
  });

  it("P2: 한 청크에 이벤트가 여러 개면 순서대로 모두 반환한다", () => {
    expect(parseAll([bytes("data: a\n\ndata: b\n\n")])).toEqual([
      { event: "message", data: "a" },
      { event: "message", data: "b" },
    ]);
  });

  it("P3: 빈 줄이 오기 전까지는 반환하지 않는다", () => {
    const parser = new SseParser();
    expect(parser.push(bytes("event: x\ndata: hel"))).toEqual([]);
    expect(parser.push(bytes("lo\n"))).toEqual([]);
    expect(parser.push(bytes("\n"))).toEqual([{ event: "x", data: "hello" }]);
  });

  it.each([
    ["LF", "\n"],
    ["CRLF", "\r\n"],
  ])("P4: 어느 바이트에서 잘려도 결과가 같다 (한글 포함, %s)", (_name, eol) => {
    const source = bytes(
      ["event: a", "data: 주문 상태 확인", "", ": ping", "", "data: 배송중 🚚", "", ""].join(eol),
    );
    const expected = [
      { event: "a", data: "주문 상태 확인" },
      { event: "message", data: "배송중 🚚" },
    ];

    for (let i = 0; i <= source.length; i++) {
      expect(parseAll([source.slice(0, i), source.slice(i)]), `${i}번째 바이트에서 분할`).toEqual(expected);
    }
    expect(parseAll(Array.from(source, (b) => Uint8Array.of(b))), "1바이트씩").toEqual(expected);
  });

  it("P5: data가 여러 줄이면 줄바꿈으로 이어 붙인다", () => {
    expect(parseAll([bytes("data: a\ndata: b\n\n")])).toEqual([{ event: "message", data: "a\nb" }]);
  });

  it("P6: 주석과 data 없는 이벤트는 반환하지 않고, 다음 이벤트에 영향을 주지 않는다", () => {
    expect(parseAll([bytes(": ping\n\nevent: empty\n\ndata: a\n\n")])).toEqual([
      { event: "message", data: "a" },
    ]);
  });

  it("P7: 콜론 뒤 공백은 한 칸만 제거하고, 값 안의 콜론은 유지한다", () => {
    expect(parseAll([bytes("data:a\n\ndata:  b: c\n\n")])).toEqual([
      { event: "message", data: "a" },
      { event: "message", data: " b: c" },
    ]);
  });

  it("P8: 줄바꿈 없이 최대 크기를 넘으면 에러를 던진다", () => {
    const parser = new SseParser(10);
    expect(parser.push(bytes("data: 1234"))).toEqual([]); // 정확히 10자
    expect(() => parser.push(bytes("5"))).toThrow(SseEventTooLargeError);
  });

  it("P9: 줄바꿈은 오지만 빈 줄이 오지 않아도 최대 크기를 넘으면 에러를 던진다", () => {
    const parser = new SseParser(20);
    expect(() => {
      for (let i = 0; i < 100; i++) parser.push(bytes("data: a\n"));
    }).toThrow(SseEventTooLargeError);
  });

  it("P10: 크기 제한은 이벤트마다 적용되고 스트림 전체에 누적되지 않는다", () => {
    const parser = new SseParser(10);
    expect(parser.push(bytes("data: a\n\n".repeat(100)))).toHaveLength(100);
    expect(parser.push(bytes("data: b\n\n"))).toEqual([{ event: "message", data: "b" }]);
  });
});

// ── 2단계 ────────────────────────────────────────────────────

describe("relayStream", () => {
  it("R1: 텍스트를 delta로 중계하고 done으로 끝낸다", async () => {
    const { sink, writes } = recordingSink();
    const result = await relayStream(
      clientOf(START, delta("주문"), delta(" 완료"), stop("end_turn")),
      sink,
      notAborted(),
    );

    expect(writes).toEqual([sentDelta("주문"), sentDelta(" 완료"), sentDone("end_turn")]);
    expect(result).toEqual({ status: "completed", text: "주문 완료", stopReason: "end_turn" });
  });

  it("R2: max_tokens로 끝나면 done을 보내되 상태는 truncated", async () => {
    const { sink, writes } = recordingSink();
    const result = await relayStream(clientOf(START, delta("주"), stop("max_tokens")), sink, notAborted());

    expect(writes.at(-1)).toBe(sentDone("max_tokens"));
    expect(result).toEqual({ status: "truncated", text: "주", stopReason: "max_tokens" });
  });

  it("R3: ping, 모르는 이벤트, 텍스트가 아닌 delta는 무시한다", async () => {
    const { sink, writes } = recordingSink();
    const toolDelta = llm("content_block_delta", {
      index: 1,
      delta: { type: "input_json_delta", partial_json: "{" },
    });
    const result = await relayStream(
      clientOf(START, llm("ping"), llm("future_event"), toolDelta, delta("A"), stop("end_turn")),
      sink,
      notAborted(),
    );

    expect(writes).toEqual([sentDelta("A"), sentDone("end_turn")]);
    expect(result.text).toBe("A");
  });

  it("R4: error 이벤트가 오면 upstream_error를 보내고, 받은 텍스트는 보존한다", async () => {
    const { sink, writes } = recordingSink();
    const result = await relayStream(
      clientOf(START, delta("주문"), llm("error", { error: { type: "overloaded_error", message: "internal" } })),
      sink,
      notAborted(),
    );

    expect(writes).toEqual([sentDelta("주문"), sentError("upstream_error")]);
    expect(result).toEqual({
      status: "failed",
      text: "주문",
      stopReason: null,
      cause: expect.any(LlmErrorEvent),
    });
  });

  it("R5: message_stop 없이 스트림이 끝나면 incomplete_stream", async () => {
    const { sink, writes } = recordingSink();
    const result = await relayStream(clientOf(START, delta("주문")), sink, notAborted());

    expect(writes).toEqual([sentDelta("주문"), sentError("incomplete_stream")]);
    expect(result).toEqual({
      status: "failed",
      text: "주문",
      stopReason: null,
      cause: expect.any(Error),
    });
  });

  it("R6: 스트림이 예외를 던져도 relayStream은 던지지 않고 failed를 반환한다", async () => {
    const { sink, writes } = recordingSink();
    const client: LlmClient = {
      async *stream() {
        yield bytes(START + delta("주문"));
        throw new Error("ECONNRESET");
      },
    };
    const result = await relayStream(client, sink, notAborted());

    expect(writes).toEqual([sentDelta("주문"), sentError("upstream_error")]);
    expect(result).toEqual({
      status: "failed",
      text: "주문",
      stopReason: null,
      cause: expect.objectContaining({ message: "ECONNRESET" }),
    });
  });

  it("R7: 클라이언트가 떠나면 LLM 요청도 취소되고, 더 쓰지 않는다", async () => {
    const { sink, writes } = recordingSink();
    const controller = new AbortController();
    let upstreamAborted = false;
    const client: LlmClient = {
      async *stream(signal) {
        yield bytes(START + delta("주문"));
        // 다음 토큰을 기다리는 동안 사용자가 탭을 닫은 상황
        await new Promise<void>((_, reject) => {
          const onAbort = () => {
            upstreamAborted = true;
            reject(new DOMException("aborted", "AbortError"));
          };
          if (signal.aborted) return onAbort();
          signal.addEventListener("abort", onAbort, { once: true });
          setTimeout(() => controller.abort(), 0);
        });
      },
    };
    const result = await relayStream(client, sink, controller.signal);

    expect(upstreamAborted).toBe(true);
    expect(writes).toEqual([sentDelta("주문")]);
    expect(result).toEqual({ status: "aborted", text: "주문", stopReason: null });
  });

  it("R8: 이전 write가 끝나기 전에는 다음 write도, 다음 청크 읽기도 하지 않는다", async () => {
    let writing = false;
    let overlapped = false;
    const sink: ClientSink = {
      write: async () => {
        if (writing) overlapped = true;
        writing = true;
        await new Promise((resolve) => setTimeout(resolve, 5));
        writing = false;
      },
    };
    const client: LlmClient = {
      async *stream() {
        for (const chunk of [START, delta("A") + delta("B"), delta("C"), stop("end_turn")]) {
          if (writing) overlapped = true;
          yield bytes(chunk);
        }
      },
    };
    const result = await relayStream(client, sink, notAborted());

    expect(overlapped).toBe(false);
    expect(result.text).toBe("ABC");
  });

  it("R9: 클라이언트 쓰기가 실패하면 이탈로 보고 LLM 요청을 취소한다", async () => {
    let writeCount = 0;
    let upstreamSignal: AbortSignal | undefined;
    const sink: ClientSink = {
      write: async () => {
        writeCount++;
        throw new Error("EPIPE");
      },
    };
    const client: LlmClient = {
      async *stream(signal) {
        upstreamSignal = signal;
        yield bytes(START + delta("주문") + delta(" 완료"));
      },
    };
    const result = await relayStream(client, sink, notAborted());

    expect(upstreamSignal?.aborted).toBe(true);
    expect(writeCount).toBe(1);
    expect(result).toEqual({
      status: "aborted",
      text: "주문",
      stopReason: null,
      cause: expect.any(ClientWriteError),
    });
  });

  it("R10: 깨진 JSON은 원인을 결과에 남기고, 클라이언트에는 code만 보낸다", async () => {
    const { sink, writes } = recordingSink();
    const result = await relayStream(
      clientOf(START, "event: content_block_delta\ndata: {broken\n\n"),
      sink,
      notAborted(),
    );

    expect(writes).toEqual([sentError("upstream_error")]);
    expect(result.status).toBe("failed");
    expect((result.cause as Error).name).toBe("SyntaxError");
  });

  it("R11: 에러를 알리는 쓰기까지 실패해도 던지지 않고 원래 원인을 보존한다", async () => {
    const sink: ClientSink = {
      write: async () => {
        throw new Error("EPIPE");
      },
    };
    const result = await relayStream(
      clientOf(START, llm("error", { error: { type: "overloaded_error" } })),
      sink,
      notAborted(),
    );

    expect(result.status).toBe("failed");
    expect((result.cause as LlmErrorEvent).data).toContain("overloaded_error");
  });

  it("R12: 이벤트가 너무 크면 실패로 끝내고 LLM 요청을 취소한다", async () => {
    const { sink, writes } = recordingSink();
    let upstreamSignal: AbortSignal | undefined;
    const client: LlmClient = {
      async *stream(signal) {
        upstreamSignal = signal;
        // 줄바꿈 없이 계속 들어오는 상황. 제한이 없으면 200번을 모두 읽게 된다
        for (let i = 0; i < 200; i++) yield bytes("x".repeat(10_000));
      },
    };
    const result = await relayStream(client, sink, notAborted());

    expect(upstreamSignal?.aborted).toBe(true);
    expect(writes).toEqual([sentError("upstream_error")]);
    expect(result.status).toBe("failed");
    expect(result.cause).toBeInstanceOf(SseEventTooLargeError);
  });
});
