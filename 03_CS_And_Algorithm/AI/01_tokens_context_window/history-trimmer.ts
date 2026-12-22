export type Role = "user" | "assistant";

export type ContentBlock =
    | { type: "text"; text: string }
    | { type: "tool_use"; id: string; name: string; input: unknown }
    | { type: "tool_result"; toolUseId: string; content: string };

export interface Message {
    id: string;
    role: Role;
    content: ContentBlock[];
    pinned?: boolean;      // true면 예산과 무관하게 항상 포함 (예: 핵심 제약 조건)
    tokenCount?: number;   // DB에 캐시된 토큰 수. 있으면 counter를 호출하지 않는다
}

export interface TokenCounter {
    count(message: Message): number; // 실제 구현은 토크나이저/카운트 API, 테스트에선 mock
}

export interface TrimOptions {
    contextWindow: number;   // 모델 윈도우
    maxOutputTokens: number; // 출력 예약 (max_tokens)
    fixedTokens: number;     // system 프롬프트 + tool 정의 등 고정 영역
    safetyMargin: number;    // 추정 오차 대비 여유분
}

export interface TrimResult {
    messages: Message[];  // 보낼 메시지, 원래 시간 순서 유지
    droppedIds: string[]; // 제외된 메시지 id (예산 초과 + 짝이 깨져 보낼 수 없는 메시지)
    usedTokens: number;   // messages의 토큰 합
    budget: number;       // 이력에 쓸 수 있었던 예산
}

/** 사용자 요청이 예산을 넘음 (마지막 묶음 + pinned) → 클라이언트에 413/400으로 돌려줄 에러 */
export class ContextOverflowError extends Error {
    constructor(public readonly required: number, public readonly available: number) {
        super(`컨텍스트 예산 초과: 필요 ${required} 토큰, 사용 가능 ${available} 토큰`);
        this.name = "ContextOverflowError";
    }
}

/** 이력 자체가 잘못됨 (빈 이력, 이번 요청의 tool 짝이 깨짐) → 입력 검증 에러 */
export class InvalidHistoryError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "InvalidHistoryError";
    }
}

/** 옵션만으로 예산이 0 이하 → 사용자 입력과 무관한 서버 설정 버그 */
export class InvalidTrimOptionsError extends Error {
    constructor(public readonly budget: number) {
        super(`이력 예산이 0 이하입니다 (budget=${budget}). contextWindow/maxOutputTokens/fixedTokens/safetyMargin 설정을 확인하세요.`);
        this.name = "InvalidTrimOptionsError";
    }
}

interface Group {
    messages: Message[];
    pendingToolUseIds: Set<string>; // 아직 tool_result를 받지 못한 tool_use id
    orphan: boolean;                // 가리키는 tool_use가 없는 tool_result
}

export function trimHistory(
    history: Message[],      // 오래된 것 → 최신 순. 마지막이 이번 요청의 메시지
    options: TrimOptions,
    counter: TokenCounter,
): TrimResult {
    const budget = options.contextWindow - options.maxOutputTokens - options.fixedTokens - options.safetyMargin;
    if (budget <= 0) throw new InvalidTrimOptionsError(budget);
    if (history.length === 0) throw new InvalidHistoryError("이력이 비어 있습니다.");

    // 1. 묶음 나누기 + 보낼 수 없는(짝이 깨진) 묶음 걸러내기
    const allGroups = groupMessages(history);
    const isValid = (g: Group) => !g.orphan && g.pendingToolUseIds.size === 0;

    // 이번 요청 묶음 = 마지막 메시지가 속한 묶음 (tool_result는 앞선 묶음에 붙으므로 "마지막으로 만든 묶음"과 다를 수 있다)
    const lastMessage = history[history.length - 1];
    const currentGroup = allGroups.find((g) => g.messages.includes(lastMessage))!;
    if (!isValid(currentGroup)) {
        throw new InvalidHistoryError("이번 요청의 tool_use / tool_result 짝이 맞지 않습니다.");
    }
    const groups = allGroups.filter(isValid);

    // 2. 묶음별 토큰 합 (메시지마다 정확히 한 번만 센다)
    const groupTokens = groups.map((g) =>
        g.messages.reduce((sum, msg) => sum + (msg.tokenCount ?? counter.count(msg)), 0),
    );

    // 3. 필수 묶음(이번 요청 + pinned 포함) 합산 후 Overflow 검사
    const selected: boolean[] = groups.map(
        (g) => g === currentGroup || g.messages.some((msg) => msg.pinned),
    );
    let usedTokens = groups.reduce((sum, _, i) => (selected[i] ? sum + groupTokens[i] : sum), 0);

    if (usedTokens > budget) throw new ContextOverflowError(usedTokens, budget);

    // 4. 최신 묶음부터 과거 방향으로 채우기
    for (let i = groups.length - 1; i >= 0; i--) {
        if (selected[i]) continue; // 필수 묶음은 이미 계산됨

        if (usedTokens + groupTokens[i] > budget) break; // 연속성 유지: 건너뛰지 않고 멈춘다
        selected[i] = true;
        usedTokens += groupTokens[i];
    }

    // 5. 선택된 메시지만 원본 순서대로 남긴다 (원본은 변경하지 않음)
    const selectedIds = new Set<string>();
    groups.forEach((g, i) => {
        if (selected[i]) g.messages.forEach((msg) => selectedIds.add(msg.id));
    });

    const messages = history.filter((msg) => selectedIds.has(msg.id));
    const droppedIds = history.filter((msg) => !selectedIds.has(msg.id)).map((msg) => msg.id);

    return { messages, droppedIds, usedTokens, budget };
}

/**
 * tool_use id → 묶음 맵으로 묶음을 나눈다. O(전체 블록 수)
 * - tool_use가 있는 메시지가 새 묶음을 연다.
 * - tool_result가 있는 메시지는 가리키는 tool_use의 묶음에 붙는다
 *   (바로 다음 메시지가 아니어도, 병렬 결과가 여러 메시지로 나뉘어 와도 됨).
 * - 가리키는 tool_use가 없거나, 서로 다른 묶음을 가리키면 orphan 묶음이 된다.
 */
function groupMessages(history: Message[]): Group[] {
    const groups: Group[] = [];
    const groupByToolUseId = new Map<string, Group>();

    for (const msg of history) {
        const resultIds = msg.content.flatMap((b) => (b.type === "tool_result" ? [b.toolUseId] : []));
        const useIds = msg.content.flatMap((b) => (b.type === "tool_use" ? [b.id] : []));

        if (resultIds.length > 0) {
            const targets = new Set(resultIds.map((id) => groupByToolUseId.get(id)));
            const target = targets.size === 1 ? [...targets][0] : undefined;

            if (target && resultIds.every((id) => target.pendingToolUseIds.has(id))) {
                target.messages.push(msg);
                resultIds.forEach((id) => target.pendingToolUseIds.delete(id));
            } else {
                groups.push({ messages: [msg], pendingToolUseIds: new Set(), orphan: true });
            }
            continue;
        }

        const group: Group = { messages: [msg], pendingToolUseIds: new Set(useIds), orphan: false };
        groups.push(group);
        useIds.forEach((id) => groupByToolUseId.set(id, group));
    }

    return groups;
}
