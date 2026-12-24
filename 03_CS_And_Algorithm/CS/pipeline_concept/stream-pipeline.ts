// 스트리밍 파이프라인 vs 배치 파이프라인
// 아래 시그니처는 그대로 두고, 각 함수의 본문을 구현하세요.

/** 단계(Stage): 입력 스트림을 받아 출력 스트림을 돌려주는 함수 */
export type Stage<In, Out> = (input: AsyncIterable<In>) => AsyncIterable<Out>;

/** 배열을 스트림(소스)으로 바꾼다. */
export async function* fromArray<T>(items: T[]): AsyncGenerator<T> {
  for (const item of items) {
    yield item;
  }
}

/** 항목 1개를 처리하는 비동기 함수를 Stage로 감싼다. */
export function map<In, Out>(fn: (item: In) => Promise<Out>): Stage<In, Out> {
  return async function* (input: AsyncIterable<In>) {
    for await (const item of input) {
      yield await fn(item)
    }
  }
}

/** 소스 → stage1 → stage2 → ... 순서로 연결한 최종 스트림을 반환한다. */
export function pipe<A>(source: AsyncIterable<A>): AsyncIterable<A>;

export function pipe<A, B>(source: AsyncIterable<A>, s1: Stage<A, B>): AsyncIterable<B>;

export function pipe<A, B, C>(
  source: AsyncIterable<A>,
  s1: Stage<A, B>,
  s2: Stage<B, C>,
): AsyncIterable<C>;

export function pipe<A, B, C, D>(
  source: AsyncIterable<A>,
  s1: Stage<A, B>,
  s2: Stage<B, C>,
  s3: Stage<C, D>,
): AsyncIterable<D>;

export function pipe(
  source: AsyncIterable<unknown>,
  ...stages: Stage<any, any>[]
): AsyncIterable<unknown> {
  return stages.reduce((prev, cur) => cur(prev), source);
}

/** 비교용 배치 방식: 모든 항목이 step1을 끝낸 뒤에야 step2를 시작한다. */
export async function runBatch(
  items: unknown[],
  ...steps: Array<(item: any) => Promise<any>>
): Promise<unknown[]> {
  let current = items; // 지금 단계에 들어갈 배열

  for (const step of steps) { // 바깥 루프: 단계
    const next: unknown[] = [] // 이번 단계 결과를 모을 배열

    for (const item of current) { // 안쪽 루프: 항목
      const res = await step(item);
      next.push(res);
    }

    current = next;
  }

  return current;
}
