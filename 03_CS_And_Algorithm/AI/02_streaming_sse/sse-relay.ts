import { StringDecoder } from "node:string_decoder";

// ── 1단계: SSE 형식 파싱 ─────────────────────────────────────
// 제공자와 무관하게 "바이트 → 완성된 이벤트"만 담당한다. JSON 해석은 하지 않는다.

export interface SseEvent {
  event: string; // event 필드가 없으면 "message"
  data: string;  // data가 여러 줄이면 "\n"으로 이어 붙인 값
}

/** 이벤트 하나가 허용 크기를 넘음 (줄바꿈이나 빈 줄이 오지 않는 비정상 스트림) */
export class SseEventTooLargeError extends Error {
  constructor(public readonly limit: number) {
    super(`SSE 이벤트가 최대 크기(${limit}자)를 넘음`);
    this.name = "SseEventTooLargeError";
  }
}

const DEFAULT_MAX_EVENT_LENGTH = 1_000_000;

export class SseParser {
  /** 청크 하나를 받아, 이번에 완성된 이벤트만 반환한다. 미완성 조각은 다음 호출까지 기억한다 */
  private decoder = new StringDecoder("utf8");
  private buffer = "";
  private eventType = "";
  private dataLines: string[] = [];
  private dataLength = 0; // dataLines에 쌓인 글자 수

  constructor(private readonly maxEventLength: number = DEFAULT_MAX_EVENT_LENGTH) {}

  push(chunk: Uint8Array): SseEvent[] {
    this.buffer += this.decoder.write(chunk);
    const events: SseEvent[] = [];

    let newlineIndex: number;
    while ((newlineIndex = this.buffer.indexOf("\n")) !== -1) {
      let line = this.buffer.slice(0, newlineIndex);
      this.buffer = this.buffer.slice(newlineIndex + 1);

      if (line.endsWith("\r")) {
        line = line.slice(0, -1);
      }

      if (line === "") {
        if (this.dataLines.length > 0) {
          events.push({
            event: this.eventType || "message",
            data: this.dataLines.join("\n"),
          });
        }
        this.eventType = "";
        this.dataLines = [];
        this.dataLength = 0;
        continue;
      }

      if (line.startsWith(":")) {
        continue;
      }

      const colonIndex = line.indexOf(":");
      const field = colonIndex === -1 ? line : line.slice(0, colonIndex);
      let value = colonIndex === -1 ? "" : line.slice(colonIndex + 1);
      if (value.startsWith(" ")) {
        value = value.slice(1);
      }

      if (field === "event") {
        this.eventType = value;
      } else if (field === "data") {
        this.dataLines.push(value);
        this.dataLength += value.length + 1; // +1: 줄바꿈. 빈 data 줄이 반복돼도 크기가 늘어난다
        this.assertWithinLimit(this.dataLength);
      }
    }

    this.assertWithinLimit(this.dataLength + this.buffer.length);
    return events;
  }

  private assertWithinLimit(length: number): void {
    if (length > this.maxEventLength) {
      throw new SseEventTooLargeError(this.maxEventLength);
    }
  }
}

// ── 2단계: 중계 ──────────────────────────────────────────────
// LLM 이벤트를 해석해서 우리 서비스의 이벤트(delta / done / error)로 바꿔 보낸다.

export interface LlmClient {
  /** signal이 abort되면 LLM 요청을 취소하고 예외를 던진다 (fetch와 같은 동작) */
  stream(signal: AbortSignal): AsyncIterable<Uint8Array>;
}

export interface ClientSink {
  /** 클라이언트가 더 받을 수 있게 되면 resolve, 연결이 끊겼으면 reject된다 */
  write(text: string): Promise<void>;
}

export type RelayStatus =
  | "completed" // 정상 종료
  | "truncated" // 정상 종료됐지만 max_tokens로 잘림
  | "failed"    // error 이벤트, 연결 예외, 종료 신호 없이 끊김
  | "aborted";  // 클라이언트 이탈 (쓰기 실패 포함)

/** 클라이언트와 약속한 에러 코드. 상세 원인은 보내지 않는다 */
export type RelayErrorCode = "upstream_error" | "incomplete_stream";

export interface RelayResult {
  status: RelayStatus;
  text: string;              // 지금까지 받은 텍스트 전체 (중단돼도 보존)
  stopReason: string | null; // 받지 못했으면 null
  cause?: unknown;           // 실패 원인. 서버 로그용이며 클라이언트에 보내지 않는다
}

/** LLM API가 스트림 중간에 보낸 error 이벤트. data에 원본(overloaded_error 등)을 보존한다 */
export class LlmErrorEvent extends Error {
  constructor(public readonly data: string) {
    super(`LLM error 이벤트: ${data}`);
    this.name = "LlmErrorEvent";
  }
}

/** 클라이언트로 쓰기 실패 */
export class ClientWriteError extends Error {
  constructor(cause: unknown) {
    super("클라이언트에 쓰지 못함", { cause });
    this.name = "ClientWriteError";
  }
}

const formatSse = (event: string, data: object): string =>
  `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

export async function relayStream(
  client: LlmClient,
  sink: ClientSink,
  signal: AbortSignal,
): Promise<RelayResult> {
  const parser = new SseParser();
  // 사용자가 떠났을 때(signal)와 우리가 중계를 그만둘 때(upstream) 모두 LLM 요청을 취소한다
  const upstream = new AbortController();
  let text = "";
  let stopReason: string | null = null;

  const send = async (event: string, data: object): Promise<void> => {
    try {
      await sink.write(formatSse(event, data));
    } catch (cause) {
      upstream.abort();
      throw new ClientWriteError(cause);
    }
  };

  const fail = async (code: RelayErrorCode, cause: unknown): Promise<RelayResult> => {
    // 에러를 알리는 쓰기까지 실패해도 원래 원인을 잃지 않도록 무시한다
    await send("error", { code }).catch(() => {});
    return { status: "failed", text, stopReason, cause };
  };

  if (signal.aborted) {
    return { status: "aborted", text, stopReason };
  }

  try {
    for await (const chunk of client.stream(AbortSignal.any([signal, upstream.signal]))) {
      for (const event of parser.push(chunk)) {
        if (signal.aborted) {
          return { status: "aborted", text, stopReason };
        }

        if (event.event === "content_block_delta") {
          const payload = JSON.parse(event.data);
          if (payload?.delta?.type === "text_delta" && typeof payload.delta.text === "string") {
            const deltaText = payload.delta.text;
            text += deltaText;
            await send("delta", { text: deltaText });
          }
        } else if (event.event === "message_delta") {
          const payload = JSON.parse(event.data);
          if (typeof payload?.delta?.stop_reason === "string") {
            stopReason = payload.delta.stop_reason;
          }
        } else if (event.event === "message_stop") {
          await send("done", { stopReason });
          return {
            status: stopReason === "max_tokens" ? "truncated" : "completed",
            text,
            stopReason,
          };
        } else if (event.event === "error") {
          return await fail("upstream_error", new LlmErrorEvent(event.data));
        }
      }
    }
  } catch (cause) {
    if (signal.aborted) {
      return { status: "aborted", text, stopReason };
    }
    if (cause instanceof ClientWriteError) {
      return { status: "aborted", text, stopReason, cause };
    }
    return await fail("upstream_error", cause);
  } finally {
    upstream.abort(); // 어떤 경로로 끝나든 LLM 연결을 남기지 않는다 (이미 끝났다면 영향 없음)
  }

  if (signal.aborted) {
    return { status: "aborted", text, stopReason };
  }

  return await fail("incomplete_stream", new Error("message_stop 없이 스트림이 종료됨"));
}
