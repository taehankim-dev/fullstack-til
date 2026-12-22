import { describe, expect, it, vi } from "vitest";
import {
  ContextOverflowError,
  InvalidHistoryError,
  InvalidTrimOptionsError,
  trimHistory,
  type Message,
  type TokenCounter,
  type TrimOptions,
} from "./history-trimmer";

// ── 테스트 헬퍼 ──────────────────────────────────────────────
// 대부분의 메시지는 tokenCount를 미리 지정해서 토큰 수를 결정적으로 만든다.

const user = (id: string, tokens: number, extra: Partial<Message> = {}): Message => ({
  id,
  role: "user",
  content: [{ type: "text", text: id }],
  tokenCount: tokens,
  ...extra,
});

const assistant = (id: string, tokens: number, extra: Partial<Message> = {}): Message => ({
  id,
  role: "assistant",
  content: [{ type: "text", text: id }],
  tokenCount: tokens,
  ...extra,
});

/** tool_use 블록을 가진 assistant 메시지 (toolIds가 여러 개면 병렬 호출) */
const toolUse = (id: string, toolIds: string[], tokens: number): Message => ({
  id,
  role: "assistant",
  content: toolIds.map((toolId) => ({
    type: "tool_use" as const,
    id: toolId,
    name: "get_order",
    input: { orderId: 1 },
  })),
  tokenCount: tokens,
});

/** tool_result 블록을 가진 user 메시지 */
const toolResult = (id: string, toolIds: string[], tokens: number): Message => ({
  id,
  role: "user",
  content: toolIds.map((toolId) => ({
    type: "tool_result" as const,
    toolUseId: toolId,
    content: "배송 중",
  })),
  tokenCount: tokens,
});

/** 예산이 정확히 budget이 되도록 하는 옵션 */
const withBudget = (budget: number): TrimOptions => ({
  contextWindow: budget,
  maxOutputTokens: 0,
  fixedTokens: 0,
  safetyMargin: 0,
});

const noopCounter = (): TokenCounter => ({ count: vi.fn(() => 0) });

const ids = (messages: Message[]) => messages.map((m) => m.id);
const sorted = (values: string[]) => [...values].sort();

/** ContextOverflowError를 던지는지 확인하고 에러 객체를 돌려준다 */
const expectOverflow = (fn: () => unknown): ContextOverflowError => {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(ContextOverflowError);
    return e as ContextOverflowError;
  }
  throw new Error("ContextOverflowError가 발생해야 한다");
};

// ── 테스트 ─────────────────────────────────────────────────

describe("trimHistory", () => {
  describe("기본 예산 동작", () => {
    it("T1. 전체가 예산 안에 들어가면 순서 그대로 모두 반환한다", () => {
      const history = [user("u1", 10), assistant("a1", 10), user("u2", 10)];

      const result = trimHistory(history, withBudget(100), noopCounter());

      expect(ids(result.messages)).toEqual(["u1", "a1", "u2"]);
      expect(result.droppedIds).toEqual([]);
      expect(result.usedTokens).toBe(30);
      expect(result.budget).toBe(100);
    });

    it("T2. 예산을 넘으면 오래된 메시지부터 제외하고 최신 메시지를 유지한다", () => {
      const history = [
        user("u1", 30),
        assistant("a1", 30),
        user("u2", 30),
        assistant("a2", 30),
        user("u3", 30),
      ];

      const result = trimHistory(history, withBudget(100), noopCounter());

      expect(ids(result.messages)).toEqual(["u2", "a2", "u3"]);
      expect(sorted(result.droppedIds)).toEqual(sorted(["u1", "a1"]));
      expect(result.usedTokens).toBe(90);
    });

    it("T3. 예산 = contextWindow - maxOutputTokens - fixedTokens - safetyMargin", () => {
      const options: TrimOptions = {
        contextWindow: 1000,
        maxOutputTokens: 200,
        fixedTokens: 100,
        safetyMargin: 50,
      };

      const result = trimHistory([user("u1", 10)], options, noopCounter());

      expect(result.budget).toBe(650);
    });
  });

  describe("ContextOverflowError", () => {
    it("T4. 이번 메시지 하나가 예산보다 크면 required/available을 담아 던진다", () => {
      const history = [user("u1", 10), assistant("a1", 10), user("u2", 500)];

      const error = expectOverflow(() => trimHistory(history, withBudget(100), noopCounter()));

      expect(error.required).toBe(500);
      expect(error.available).toBe(100);
    });

    it("T4-2. pinned + 마지막 메시지 합계가 예산을 넘어도 던진다", () => {
      const history = [user("u1", 60, { pinned: true }), assistant("a1", 10), user("u2", 50)];

      const error = expectOverflow(() => trimHistory(history, withBudget(100), noopCounter()));

      expect(error.required).toBe(110);
      expect(error.available).toBe(100);
    });

  });

  describe("입력·설정 검증 (Overflow와 구분)", () => {
    it("T4-3. 빈 이력이면 InvalidHistoryError를 던진다", () => {
      expect(() => trimHistory([], withBudget(100), noopCounter())).toThrow(InvalidHistoryError);
    });

    it("T12. 옵션만으로 예산이 0 이하면 InvalidTrimOptionsError를 던진다 (서버 설정 버그)", () => {
      const options: TrimOptions = {
        contextWindow: 1000,
        maxOutputTokens: 800,
        fixedTokens: 200,
        safetyMargin: 50,
      };

      expect(() => trimHistory([user("u1", 1)], options, noopCounter())).toThrow(
        InvalidTrimOptionsError,
      );
    });
  });

  describe("pinned", () => {
    it("T5. pinned 메시지는 예산과 무관하게 유지되고 원래 위치(시간 순서)에 놓인다", () => {
      const history = [
        user("u1", 20, { pinned: true }),
        assistant("a1", 30),
        user("u2", 30),
        assistant("a2", 30),
        user("u3", 20),
      ];
      // 고정: u1(20) + u3(20) = 40 → 남은 60: a2(30), u2(30) 담고 a1에서 멈춤

      const result = trimHistory(history, withBudget(100), noopCounter());

      expect(ids(result.messages)).toEqual(["u1", "u2", "a2", "u3"]);
      expect(result.droppedIds).toEqual(["a1"]);
      expect(result.usedTokens).toBe(100);
    });
  });

  describe("tool_use / tool_result 묶음", () => {
    it("T6. tool_result만 들어갈 자리가 있어도 tool_use와 묶음째 제외한다", () => {
      const history = [
        user("u1", 10, { pinned: true }),
        toolUse("a1", ["t1"], 40),
        toolResult("u2", ["t1"], 10),
        assistant("a2", 10),
        user("u3", 10),
      ];
      // 고정: u1 + u3 = 20 → 남은 20: a2(10) 담음 → 남은 10
      // u2(10)만 보면 들어가지만, a1과 묶음(50)이라 통째로 제외

      const result = trimHistory(history, withBudget(40), noopCounter());

      expect(ids(result.messages)).toEqual(["u1", "a2", "u3"]);
      expect(sorted(result.droppedIds)).toEqual(sorted(["a1", "u2"]));
    });

    it("T7. 병렬 tool 호출(tool_use 2개)도 하나의 묶음으로 함께 포함된다", () => {
      const history = [
        user("u1", 10, { pinned: true }),
        toolUse("a1", ["t1", "t2"], 20),
        toolResult("u2", ["t1", "t2"], 20),
        assistant("a2", 10),
        user("u3", 10),
      ];

      const result = trimHistory(history, withBudget(70), noopCounter());

      expect(ids(result.messages)).toEqual(["u1", "a1", "u2", "a2", "u3"]);
    });

    it("T7-2. 병렬 tool 호출 묶음이 안 들어가면 함께 제외된다", () => {
      const history = [
        user("u1", 10, { pinned: true }),
        toolUse("a1", ["t1", "t2"], 20),
        toolResult("u2", ["t1", "t2"], 20),
        assistant("a2", 10),
        user("u3", 10),
      ];
      // 고정 20 + a2 10 = 30 → 묶음 40을 더하면 70 > 60

      const result = trimHistory(history, withBudget(60), noopCounter());

      expect(ids(result.messages)).toEqual(["u1", "a2", "u3"]);
      expect(sorted(result.droppedIds)).toEqual(sorted(["a1", "u2"]));
    });

    it("T11. 마지막 묶음이 tool_result면 직전 tool_use 메시지까지 항상 포함한다", () => {
      const history = [
        user("u1", 10),
        assistant("a1", 10),
        user("u2", 10),
        toolUse("a2", ["t1"], 30),
        toolResult("u3", ["t1"], 30),
      ];
      // 마지막 묶음: a2 + u3 = 60 → 남은 10: u2 담고 a1에서 멈춤

      const result = trimHistory(history, withBudget(70), noopCounter());

      expect(ids(result.messages)).toEqual(["u2", "a2", "u3"]);
    });

    it("T11-2. 마지막 묶음(tool_use + tool_result) 합계가 예산을 넘으면 던진다", () => {
      const history = [user("u1", 10), toolUse("a1", ["t1"], 30), toolResult("u2", ["t1"], 30)];

      const error = expectOverflow(() => trimHistory(history, withBudget(50), noopCounter()));

      expect(error.required).toBe(60);
      expect(error.available).toBe(50);
    });
  });

  describe("id 기반 묶음 / 깨진 짝 처리", () => {
    it("T13. 병렬 tool 결과가 여러 메시지로 나뉘어 와도 하나의 묶음으로 처리한다", () => {
      const history = [
        user("u1", 10, { pinned: true }),
        toolUse("a1", ["t1", "t2"], 20),
        toolResult("r1", ["t1"], 10),
        toolResult("r2", ["t2"], 10),
        assistant("a2", 10),
        user("u3", 10),
      ];
      // 고정 20 + a2 10 = 30 → 묶음(a1+r1+r2) 40을 더하면 70 > 60

      const result = trimHistory(history, withBudget(60), noopCounter());

      expect(ids(result.messages)).toEqual(["u1", "a2", "u3"]);
      expect(sorted(result.droppedIds)).toEqual(sorted(["a1", "r1", "r2"]));
    });

    it("T14. 다음 메시지의 tool_result가 다른 id를 가리키면 묶지 않고, 짝 없는 양쪽 모두 제외한다", () => {
      const history = [
        user("u1", 10),
        toolUse("a1", ["t1"], 10),
        toolResult("u2", ["t999"], 10), // 존재하지 않는 tool_use를 가리킴
        assistant("a2", 10),
        user("u3", 10),
      ];

      const result = trimHistory(history, withBudget(1000), noopCounter());

      expect(ids(result.messages)).toEqual(["u1", "a2", "u3"]);
      expect(sorted(result.droppedIds)).toEqual(sorted(["a1", "u2"]));
    });

    it("T15. 결과를 받지 못한 tool_use(중단된 에이전트 루프)는 제외한다", () => {
      const history = [user("u1", 10), toolUse("a1", ["t1"], 10), user("u2", 10)];

      const result = trimHistory(history, withBudget(1000), noopCounter());

      expect(ids(result.messages)).toEqual(["u1", "u2"]);
      expect(result.droppedIds).toEqual(["a1"]);
    });

    it("T16. 이번 요청(마지막 메시지)의 짝이 깨져 있으면 InvalidHistoryError를 던진다", () => {
      const history = [user("u1", 10), assistant("a1", 10), toolResult("u2", ["t999"], 10)];

      expect(() => trimHistory(history, withBudget(1000), noopCounter())).toThrow(
        InvalidHistoryError,
      );
    });
  });

  describe("연속성", () => {
    it("T8. 안 들어가는 묶음을 만나면 멈추고, 더 오래된 작은 메시지를 건너뛰어 담지 않는다", () => {
      const history = [user("uA", 10), assistant("aB", 80), user("uC", 10)];
      // uC(10) 담고 aB(80)에서 멈춤 → uA는 자리가 있어도 제외

      const result = trimHistory(history, withBudget(50), noopCounter());

      expect(ids(result.messages)).toEqual(["uC"]);
      expect(sorted(result.droppedIds)).toEqual(sorted(["uA", "aB"]));
    });
  });

  describe("토큰 계산", () => {
    it("T9. tokenCount가 캐시된 메시지는 counter를 호출하지 않는다", () => {
      const uncached: Message = {
        id: "a1",
        role: "assistant",
        content: [{ type: "text", text: "abcde" }],
      };
      const history = [user("u1", 10), uncached, user("u2", 10)];
      const counter: TokenCounter = {
        count: vi.fn((m: Message) =>
          m.content.reduce((sum, b) => sum + (b.type === "text" ? b.text.length : 0), 0),
        ),
      };

      const result = trimHistory(history, withBudget(100), counter);

      expect(counter.count).toHaveBeenCalled();
      const calledIds = vi.mocked(counter.count).mock.calls.map(([m]) => m.id);
      expect(calledIds.every((id) => id === "a1")).toBe(true);
      expect(result.usedTokens).toBe(25);
    });
  });

  describe("불변성", () => {
    it("T10. 입력 배열과 메시지 객체를 변경하지 않는다", () => {
      const history = [
        user("u1", 30, { pinned: true }),
        toolUse("a1", ["t1"], 30),
        toolResult("u2", ["t1"], 30),
        assistant("a2", 30),
        user("u3", 30),
      ];
      const snapshot = structuredClone(history);

      trimHistory(history, withBudget(100), noopCounter());

      expect(history).toEqual(snapshot);
    });
  });
});
