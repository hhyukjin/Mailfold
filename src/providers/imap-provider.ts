/**
 * MailProvider의 IMAP 구현 (Gmail과 일반 IMAP 공통).
 *
 * 1단계는 읽기 전용입니다. 모든 폴더는 readOnly(EXAMINE)로 열고, 본문은 BODY.PEEK로 가져오므로
 * 읽음 표시(\Seen)가 바뀌지 않습니다.
 */
import type { FetchMessageObject, ImapFlow, MessageAddressObject } from "imapflow";
import { simpleParser, type AddressObject } from "mailparser";
import type { AccountConfig } from "../config/accounts.js";
import { notFoundError, uidValidityChangedError } from "../core/errors.js";
import type { Filter } from "../core/filter.js";
import { encodeMessageRef } from "../core/message-ref.js";
import type { DetailOptions, MailProvider, SummaryOptions } from "../core/ports.js";
import type { AccountInfo, Address, FolderSearchResult, FolderWithCounts, MessageDetail, MessageSummary } from "../core/types.js";
import type { ConnectionPool } from "../infra/connection-pool.js";
import { classifyFolders } from "./folders.js";
import { compileSearch } from "./search-compiler.js";
import { chunk, toSequenceSet } from "./uid-batches.js";

export interface ImapProviderOptions {
  /** 폴더 목록 캐시 시간 (기본 60초) */
  folderCacheMs?: number;
  /** header를 한 번에 가져오는 UID 수 (기본 250) */
  batchSize?: number;
  now?: () => number;
}

const SUBJECT_MAX = 200;

export class ImapProvider implements MailProvider {
  readonly account: AccountInfo;
  private folderCache?: { at: number; folders: FolderWithCounts[] };
  private readonly folderCacheMs: number;
  private readonly batchSize: number;
  private readonly now: () => number;

  constructor(
    private readonly config: AccountConfig,
    private readonly pool: ConnectionPool,
    opts: ImapProviderOptions = {},
  ) {
    this.account = {
      id: config.id,
      ...(config.alias ? { alias: config.alias } : {}),
      provider: config.provider,
      providerLabel: config.providerLabel,
      strategy: config.strategy,
      email: config.email,
    };
    this.folderCacheMs = opts.folderCacheMs ?? 60_000;
    this.batchSize = opts.batchSize ?? 250;
    this.now = opts.now ?? Date.now;
  }

  async listFolders(opts: { withCounts?: boolean } = {}): Promise<FolderWithCounts[]> {
    const withCounts = opts.withCounts ?? false;
    const cached = this.folderCache;
    if (!withCounts && cached && this.now() - cached.at < this.folderCacheMs) return cached.folders;

    const folders = await this.pool.run(this.config, async (c) => {
      const list = await c.list(withCounts ? { statusQuery: { messages: true, unseen: true } } : {});
      const classified = classifyFolders(list);
      return classified.map((f, i) => ({
        ...f,
        ...(withCounts ? { messages: list[i]?.status?.messages, unseen: list[i]?.status?.unseen } : {}),
      }));
    });
    this.folderCache = { at: this.now(), folders };
    return folders;
  }

  async search(folder: string, filter: Filter): Promise<FolderSearchResult> {
    const query = compileSearch(filter, this.config.strategy);
    return this.withFolder(folder, async (c, uidValidity) => {
      const found = await c.search(query, { uid: true });
      const uids = (Array.isArray(found) ? found : []).sort((a, b) => a - b);
      return { account: this.config.id, folder, uidValidity, uids };
    });
  }

  async fetchSummaries(folder: string, uidValidity: string, uids: number[], opts: SummaryOptions = {}): Promise<MessageSummary[]> {
    if (uids.length === 0) return [];
    const gmail = this.config.strategy === "gmail";
    return this.withFolder(folder, async (c, current) => {
      if (current !== uidValidity) throw uidValidityChangedError(this.config.id, folder);
      const out: MessageSummary[] = [];
      for (const part of chunk(uids, opts.batchSize ?? this.batchSize)) {
        const query = { uid: true, flags: true, envelope: true, internalDate: true, size: true, ...(gmail ? { labels: true, emailId: true } : {}) };
        for await (const m of c.fetch(toSequenceSet(part), query, { uid: true })) {
          out.push(this.toSummary(folder, current, m));
        }
      }
      return out;
    });
  }

  async fetchDetail(folder: string, uidValidity: string, uid: number, opts: DetailOptions): Promise<MessageDetail> {
    const gmail = this.config.strategy === "gmail";
    return this.withFolder(folder, async (c, current) => {
      if (current !== uidValidity) throw uidValidityChangedError(this.config.id, folder);
      const m = await c.fetchOne(
        String(uid),
        { uid: true, flags: true, envelope: true, internalDate: true, size: true, source: true, ...(gmail ? { labels: true, emailId: true } : {}) },
        { uid: true },
      );
      if (!m || !m.source) throw notFoundError(`[${this.config.id}] 메일을 찾을 수 없습니다 (이미 옮겨졌거나 지워졌을 수 있습니다).`, "다시 검색해 주세요.");
      const summary = this.toSummary(folder, current, m);
      const parsed = await simpleParser(m.source, { skipImageLinks: true, skipTextToHtml: true });
      const rawText = (parsed.text ?? htmlToText(typeof parsed.html === "string" ? parsed.html : "")).trim();
      const truncated = rawText.length > opts.maxChars;
      const listUnsub = parsed.headers.get("list-unsubscribe");
      return {
        ...summary,
        to: addresses(parsed.to),
        cc: addresses(parsed.cc),
        text: truncated ? rawText.slice(0, opts.maxChars) : rawText,
        truncated,
        attachments: parsed.attachments.map((a) => ({
          filename: a.filename ?? "(이름 없음)",
          size: a.size,
          contentType: a.contentType,
        })),
        ...(listUnsub ? { listUnsubscribe: headerText(listUnsub) } : {}),
        ...(opts.includeHeaders
          ? {
              headers: Object.fromEntries(
                [...parsed.headers.entries()]
                  .filter(([k]) => !/^(received|dkim-signature|arc-|x-google-smtp-source|authentication-results)/i.test(k))
                  .map(([k, v]) => [k, headerText(v).slice(0, 500)]),
              ),
            }
          : {}),
      };
    });
  }

  async close(): Promise<void> {
    // 연결은 pool이 관리합니다.
  }

  /** 폴더를 읽기 전용(EXAMINE)으로 열고 fn을 실행합니다. */
  private withFolder<T>(folder: string, fn: (c: ImapFlow, uidValidity: string) => Promise<T>): Promise<T> {
    return this.pool.run(this.config, async (c) => {
      let lock;
      try {
        lock = await c.getMailboxLock(folder, { readOnly: true });
      } catch (e) {
        const err = e as { responseText?: string; code?: string };
        if (err.code === "NotFound" || /nonexistent|not exist|no such/i.test(err.responseText ?? "")) {
          throw notFoundError(`[${this.config.id}] "${folder}" 폴더가 없습니다.`);
        }
        throw e;
      }
      try {
        const mb = c.mailbox;
        const uidValidity = mb ? String(mb.uidValidity) : "0";
        return await fn(c, uidValidity);
      } finally {
        lock.release();
      }
    });
  }

  private toSummary(folder: string, uidValidity: string, m: FetchMessageObject): MessageSummary {
    const env = m.envelope;
    const from = env?.from?.[0];
    const date = m.internalDate ? new Date(m.internalDate) : env?.date ? new Date(env.date) : undefined;
    const flags = m.flags ?? new Set<string>();
    const subject = (env?.subject ?? "").replace(/\s+/g, " ").trim();
    return {
      id: encodeMessageRef({ account: this.config.id, mailbox: folder, uidValidity, uid: m.uid }),
      account: this.config.id,
      folder,
      date: date && !Number.isNaN(date.getTime()) ? date.toISOString() : "",
      from: toAddress(from),
      subject: subject.length > SUBJECT_MAX ? `${subject.slice(0, SUBJECT_MAX)}…` : subject,
      size: m.size ?? 0,
      unread: !flags.has("\\Seen"),
      flagged: flags.has("\\Flagged"),
      ...(m.labels ? { labels: [...m.labels] } : {}),
      ...(m.emailId ? { gmailMessageId: m.emailId } : {}),
    };
  }
}

function toAddress(a?: MessageAddressObject): Address {
  if (!a) return { address: "" };
  return { ...(a.name ? { name: a.name } : {}), address: (a.address ?? "").toLowerCase() };
}

function addresses(v: AddressObject | AddressObject[] | undefined): Address[] {
  const list = Array.isArray(v) ? v : v ? [v] : [];
  return list.flatMap((o) => o.value).map((x) => ({ ...(x.name ? { name: x.name } : {}), address: (x.address ?? "").toLowerCase() }));
}

function headerText(v: unknown): string {
  if (typeof v === "string") return v;
  if (v && typeof v === "object") {
    const o = v as { text?: string; value?: unknown };
    if (typeof o.text === "string") return o.text;
    return JSON.stringify(o);
  }
  return String(v ?? "");
}

/** 아주 단순한 HTML → 텍스트 (text/plain이 없는 메일용) */
export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|tr|li|h\d)>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n");
}
