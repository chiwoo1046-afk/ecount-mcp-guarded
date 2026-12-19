/**
 * 저장 확인 대기열과 작업 기록
 *
 * 저장 도구는 바로 저장하지 않고 여기에 "확인 대기"를 만든다.
 * ecount_confirm_save(토큰)를 불러야 실제로 저장된다.
 * 모든 미리보기·저장·취소는 stateDir/audit-YYYYMM.jsonl 에 한 줄씩 남는다.
 * (인증키·세션ID는 기록하지 않는다)
 */

import { randomBytes } from 'node:crypto';
import { appendFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { SaveKind } from './rules.js';

export interface PendingSave {
  token: string;
  kind: SaveKind;
  account: string;
  rows: Record<string, unknown>[];
  warnings: string[];
  createdAt: number;
  expiresAt: number;
  /** 실제 저장 실행 */
  execute: () => Promise<unknown>;
}

export interface AuditEvent {
  event: 'preview' | 'rejected' | 'saved' | 'partial' | 'save_failed' | 'failed' | 'cancelled' | 'expired';
  token?: string;
  kind?: SaveKind;
  account?: string;
  server?: 'test' | 'prod';
  rowCount?: number;
  rows?: Record<string, unknown>[];
  warnings?: string[];
  errors?: string[];
  result?: unknown;
  message?: string;
}

export class AuditLog {
  constructor(
    private readonly dir: string,
    private readonly server: 'test' | 'prod'
  ) {}

  get path(): string {
    const ym = new Date().toISOString().slice(0, 7).replace('-', '');
    return join(this.dir, `audit-${ym}.jsonl`);
  }

  async write(e: AuditEvent): Promise<void> {
    const line = JSON.stringify({ ts: new Date().toISOString(), server: this.server, ...e });
    try {
      await mkdir(this.dir, { recursive: true });
      await appendFile(this.path, line + '\n', 'utf-8');
    } catch {
      // 기록 실패가 MCP 응답을 막지 않게 한다. stderr로만 알린다.
      process.stderr.write(`[ecount-mcp] 작업 기록 저장 실패: ${this.path}\n`);
    }
  }
}

export class PendingStore {
  private items = new Map<string, PendingSave>();

  constructor(private readonly ttlMs: number) {}

  /** 헷갈리지 않는 글자만 쓴 6자리 토큰 */
  private newToken(): string {
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let t = '';
    do {
      const bytes = randomBytes(6);
      t = [...bytes].map((b) => alphabet[b % alphabet.length]).join('');
    } while (this.items.has(t));
    return t;
  }

  add(p: Omit<PendingSave, 'token' | 'createdAt' | 'expiresAt'>, now = Date.now()): PendingSave {
    const item: PendingSave = {
      ...p,
      token: this.newToken(),
      createdAt: now,
      expiresAt: now + this.ttlMs,
    };
    this.items.set(item.token, item);
    return item;
  }

  /** 꺼내면서 지운다 (같은 토큰으로 두 번 저장되지 않게) */
  take(token: string, now = Date.now()): PendingSave | 'expired' | undefined {
    const key = token.trim().toUpperCase();
    const item = this.items.get(key);
    if (!item) return undefined;
    this.items.delete(key);
    if (now > item.expiresAt) return 'expired';
    return item;
  }

  cancel(token: string): PendingSave | undefined {
    const key = token.trim().toUpperCase();
    const item = this.items.get(key);
    if (item) this.items.delete(key);
    return item;
  }

  list(now = Date.now()): PendingSave[] {
    for (const [k, v] of this.items) {
      if (now > v.expiresAt) this.items.delete(k);
    }
    return [...this.items.values()];
  }
}
