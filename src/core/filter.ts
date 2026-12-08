import { z } from "zod";
import { validationError } from "./errors.js";

/**
 * 검색·통계·(2단계) 대량 작업에 공통으로 쓰는 조건.
 *
 * - 모든 조건은 AND, 배열 안은 OR 입니다.
 * - 자유 문장이 아니라 구조화된 JSON이라 server가 검증하고, 계획(plan)에 그대로 저장해 재현할 수 있습니다.
 * - 날짜는 메일 서버 도착 날짜(INTERNALDATE) 기준이며, IMAP 규칙상 시각은 무시하고 날짜만 봅니다.
 */
const DateString = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "YYYY-MM-DD 형식이어야 합니다");
const NonEmpty = z.string().trim().min(1);

export const FilterSchema = z
  .object({
    accounts: z.array(NonEmpty).min(1).max(20).optional().describe("계정 ID 또는 별칭. 없으면 모든 계정"),
    scope: z
      .enum(["default", "inbox", "all"])
      .optional()
      .describe("default: Gmail=전체보관함, 네이버=받은메일함+분류 폴더 / inbox: 받은메일함 중심 / all: 보낸메일·스팸 포함 (휴지통은 항상 제외)"),
    folders: z.array(NonEmpty).min(1).max(50).optional().describe("특정 폴더 경로만 (scope보다 우선). accounts를 하나만 지정해야 합니다 (INBOX만은 여러 계정에 함께 가능)"),
    from: z.array(NonEmpty).min(1).max(50).optional().describe("보낸 사람 주소나 이름의 일부. 여러 개면 OR"),
    fromDomain: z.array(NonEmpty).min(1).max(50).optional().describe('보낸 사람 도메인. 예: "coupang.com". 여러 개면 OR'),
    subjectContains: NonEmpty.optional(),
    textContains: NonEmpty.optional().describe("본문 검색. 메일 서버가 처리하며 느릴 수 있습니다"),
    after: DateString.optional().describe("이 날짜 이후(이 날짜 포함)"),
    before: DateString.optional().describe("이 날짜 이전(이 날짜 미포함)"),
    unread: z.boolean().optional(),
    flagged: z.boolean().optional().describe("별표(Gmail)/중요 표시"),
    largerThan: z.number().int().positive().optional().describe("bytes"),
    gmailQuery: NonEmpty.optional().describe('Gmail 전용 검색 문법 (X-GM-RAW). 예: "category:promotions older_than:1y". Gmail이 아닌 계정에는 쓸 수 없습니다'),
  })
  .strict();

export type Filter = z.infer<typeof FilterSchema>;

/** 정규화: 소문자 도메인, 앞의 @ 제거, 중복 제거. 날짜 범위 검사. */
export function normalizeFilter(input: unknown): Filter {
  const parsed = FilterSchema.safeParse(input ?? {});
  if (!parsed.success) {
    const detail = parsed.error.issues.map((i) => `${i.path.join(".") || "(filter)"}: ${i.message}`).join("; ");
    throw validationError(`검색 조건이 올바르지 않습니다: ${detail}`);
  }
  const f = { ...parsed.data };
  const uniq = (xs?: string[]) => (xs ? [...new Set(xs.map((x) => x.trim()))] : undefined);
  if (f.accounts) f.accounts = uniq(f.accounts);
  if (f.folders) f.folders = uniq(f.folders);
  if (f.from) f.from = uniq(f.from);
  if (f.fromDomain) f.fromDomain = uniq(f.fromDomain.map((d) => d.toLowerCase().replace(/^@+/, "")));
  if (f.after && f.before && f.after >= f.before) {
    throw validationError(`after(${f.after})는 before(${f.before})보다 앞선 날짜여야 합니다.`);
  }
  for (const d of [f.after, f.before]) {
    if (d && Number.isNaN(Date.parse(`${d}T00:00:00Z`))) throw validationError(`없는 날짜입니다: ${d}`);
  }
  return f;
}

/** 조건이 하나도 없는지 (계정·범위 지정만 있는 경우 포함). 2단계 대량 작업에서 거부 기준으로 씁니다. */
export function hasNoCriteria(f: Filter): boolean {
  const { accounts: _a, scope: _s, folders: _f, ...criteria } = f;
  return Object.values(criteria).every((v) => v === undefined);
}
