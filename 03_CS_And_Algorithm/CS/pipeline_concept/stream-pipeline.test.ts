import { describe, expect, it } from "vitest";
import { fromArray, map, pipe, runBatch } from "./stream-pipeline";

// 시간 대신 "이벤트 로그의 순서"로 검증한다 → 타이밍에 따라 흔들리지 않는 테스트
function makeStep(name: string, log: string[], fn: (x: number) => number) {
  return async (x: number) => {
    log.push(`${name}:start:${x}`);
    await Promise.resolve(); // 비동기 작업 흉내
    log.push(`${name}:end:${x}`);
    return fn(x);
  };
}

async function collect<T>(stream: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const item of stream) out.push(item);
  return out;
}

// 몇 개를 꺼내 갔는지, 정리(finally)가 호출됐는지 기록하는 소스
async function* trackedSource(items: number[], log: string[]) {
  try {
    for (const item of items) {
      log.push(`source:emit:${item}`);
      yield item;
    }
  } finally {
    log.push("source:closed");
  }
}

describe("기본 동작", () => {
  it("fromArray는 배열 항목을 순서대로 흘려보낸다", async () => {
    expect(await collect(fromArray([1, 2, 3]))).toEqual([1, 2, 3]);
  });

  it("pipe는 단계를 순서대로 연결하고 항목 순서를 유지한다", async () => {
    const result = await collect(
      pipe(
        fromArray([1, 2, 3]),
        map(async (x: number) => x + 1),
        map(async (x: number) => x * 10),
      ),
    );
    expect(result).toEqual([20, 30, 40]);
  });

  it("단계 없이 pipe하면 소스 그대로 나온다", async () => {
    expect(await collect(pipe(fromArray([1, 2])))).toEqual([1, 2]);
  });

  it("빈 입력이면 빈 결과가 나온다", async () => {
    expect(await collect(pipe(fromArray<number>([]), map(async (x: number) => x)))).toEqual([]);
  });
});

describe("스트리밍 vs 배치: 처리 순서", () => {
  it("스트리밍: 첫 결과는 다음 항목이 1단계에 들어가기 전에 나온다 (lazy pull)", async () => {
    const log: string[] = [];
    const stream = pipe(
      fromArray([1, 2, 3]),
      map(makeStep("A", log, (x) => x)),
      map(makeStep("B", log, (x) => x)),
    );
    for await (const v of stream) log.push(`out:${v}`);

    expect(log.indexOf("out:1")).toBeLessThan(log.indexOf("A:start:2"));
    expect(log.filter((e) => e.startsWith("out:"))).toEqual(["out:1", "out:2", "out:3"]);
  });

  it("배치: 모든 항목이 1단계를 끝낸 뒤에야 2단계가 시작된다", async () => {
    const log: string[] = [];
    const result = await runBatch(
      [1, 2, 3],
      makeStep("A", log, (x) => x + 1),
      makeStep("B", log, (x) => x * 10),
    );

    expect(result).toEqual([20, 30, 40]);
    const lastAEnd = log.lastIndexOf("A:end:3");
    const firstBStart = log.findIndex((e) => e.startsWith("B:start"));
    expect(lastAEnd).toBeLessThan(firstBStart);
  });
});

describe("엣지 케이스: 중단과 정리", () => {
  it("소비자가 첫 항목만 받고 멈추면, 나머지 항목은 처리되지 않고 소스가 정리된다", async () => {
    const log: string[] = [];
    const stream = pipe(trackedSource([1, 2, 3], log), map(makeStep("A", log, (x) => x)));

    for await (const v of stream) {
      log.push(`out:${v}`);
      break; // `head -1`처럼 하나만 받고 끝
    }

    expect(log).not.toContain("A:start:2");
    expect(log).not.toContain("source:emit:3");
    expect(log).toContain("source:closed");
  });

  it("중간 단계에서 에러가 나면 전체가 그 에러로 실패하고, 이후 항목은 처리되지 않으며 소스가 정리된다", async () => {
    const log: string[] = [];
    const failOn2 = async (x: number) => {
      log.push(`A:start:${x}`);
      if (x === 2) throw new Error("boom");
      return x;
    };

    await expect(collect(pipe(trackedSource([1, 2, 3], log), map(failOn2)))).rejects.toThrow("boom");
    expect(log).not.toContain("A:start:3");
    expect(log).toContain("source:closed");
  });
});
