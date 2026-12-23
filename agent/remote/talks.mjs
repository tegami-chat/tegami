// The requests for one day of one chat, what came back, and the daily counts. Text lives only
// here, in memory, and only until keepMs: a timer deletes it and every read checks the clock too.
// The gateway counts and records for itself: what is here only answers the AI.

import { randomBytes } from 'node:crypto';
import { COMPANY, checkTalk, hasKeys, localDay } from './config.mjs';

const REMEMBER_MS = 24 * 60 * 60_000; // a used number stays refused this long
const REMEMBER_MAX = 500;

export class Talks {
  /**
   * send(msg): to the gateway. record(event, requestId): never given text, a name or a number.
   */
  constructor({ config, now = Date.now, counts = null, send, record }) {
    Object.assign(this, { config, now, send, record });
    this.counts = counts ? { ...counts } : { day: localDay(now()), requests: 0, approvals: 0 };
    this.items = new Map(); // number -> item
  }

  #today() {
    const day = localDay(this.now());
    if (this.counts.day !== day) this.counts = { day, requests: 0, approvals: 0 };
    return this.counts;
  }

  #wake(item) {
    for (const done of item.waiters) done();
    item.waiters.clear();
  }

  /** Puts an item in its end state for its age. */
  #sweep(item) {
    const t = this.now();
    if (item.status === 'waiting' && t - item.askedAt >= this.config.answerMs) {
      item.status = 'expired';
      this.send({ type: 'talk_closed', requestId: item.requestId, reason: 'expired' });
      this.record('expired', item.requestId);
      this.#wake(item);
    }
    if (item.status === 'ready' && t - item.arrivedAt >= this.config.keepMs) {
      item.status = 'expired';
      item.talk = null;
    }
  }

  #timer(item, ms) {
    clearTimeout(item.timer);
    item.timer = setTimeout(() => {
      this.#sweep(item);
      // The clock decides, not the timer: come back if it fired early.
      if (item.status === 'waiting') this.#timer(item, Math.max(10, this.config.answerMs - (this.now() - item.askedAt)));
      if (item.status === 'ready') this.#timer(item, Math.max(10, this.config.keepMs - (this.now() - item.arrivedAt)));
    }, ms);
    item.timer.unref?.();
  }

  #prune() {
    for (const [number, item] of this.items) {
      this.#sweep(item);
      if (this.now() - item.askedAt >= REMEMBER_MS && !['waiting', 'ready'].includes(item.status)) this.items.delete(number);
    }
  }

  /** { status } of a request, or { refused: 'busy' | 'number_used' | 'daily_limit' | 'unavailable' }. */
  request(grantId, number, day) {
    this.#prune();
    const old = this.items.get(number);
    if (old) {
      if (old.grantId !== grantId || old.day !== day || old.status === 'closed') return { refused: 'number_used' };
      return { status: old.status };
    }
    if ([...this.items.values()].some((i) => i.status === 'waiting')) return { refused: 'busy' };
    const counts = this.#today();
    if (counts.requests >= this.config.requestsPerDay || counts.approvals >= this.config.approvalsPerDay) return { refused: 'daily_limit' };
    // Full of numbers still to be remembered: refuse rather than forget one.
    if (this.items.size >= REMEMBER_MAX) return { refused: 'unavailable' };
    const item = { grantId, number, day, requestId: randomBytes(16).toString('hex'), status: 'waiting', askedAt: this.now(), arrivedAt: 0, talk: null, waiters: new Set(), timer: null };
    this.items.set(number, item);
    counts.requests++;
    this.#timer(item, this.config.answerMs);
    const { maxMessages, maxChars, maxTextChars } = this.config;
    this.send({ type: 'talk_request', requestId: item.requestId, number, day, company: COMPANY, limits: { maxMessages, maxChars, maxTextChars } });
    return { status: 'waiting' };
  }

  /** The gateway's answer. Only the request still waiting takes one, and only the first. */
  result(msg) {
    const item = [...this.items.values()].find((i) => i.requestId === msg?.requestId);
    if (!item) return;
    this.#sweep(item);
    if (item.status !== 'waiting') return;
    clearTimeout(item.timer);
    const end = (status) => {
      item.status = status;
      this.#wake(item);
    };
    if (msg.decision === 'deny') return end('denied');
    // A number the owner never gave out.
    if (msg.decision === 'unknown') return end('unknown');
    const talk = msg.decision === 'allow' && hasKeys(msg, ['type', 'requestId', 'decision', 'friend', 'messages', 'excluded']) ? checkTalk(msg, this.config) : null;
    const counts = this.#today();
    if (!talk || counts.approvals >= this.config.approvalsPerDay) return end('failed');
    counts.approvals++;
    item.talk = talk;
    item.arrivedAt = this.now();
    this.#timer(item, this.config.keepMs);
    end('ready');
  }

  /**
   * { status, talk } for this grant's number. Another grant's number and a number never seen give
   * the very same answer. 'gone': the caller's right ended while it waited.
   */
  async get(grantId, number, { signal, alive = () => true } = {}) {
    this.#prune();
    const item = this.items.get(number);
    if (!item || item.grantId !== grantId || item.status === 'closed') return { status: 'unknown' };
    if (item.status === 'waiting' && !signal?.aborted) {
      await new Promise((resolve) => {
        const done = () => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', done);
          item.waiters.delete(done);
          resolve();
        };
        const timer = setTimeout(done, this.config.getWaitMs);
        signal?.addEventListener('abort', done);
        item.waiters.add(done);
      });
    }
    // Checked again after the wait, right before any text leaves.
    if (signal?.aborted || !alive() || item.status === 'closed') return { status: 'gone' };
    this.#sweep(item);
    if (item.status === 'ready') {
      this.record('read', item.requestId);
      return { status: 'ready', day: item.day, talk: item.talk };
    }
    return { status: item.status };
  }

  /** A grant ended: its text goes now. The numbers stay used. */
  drop(grantId) {
    for (const item of this.items.values()) {
      if (item.grantId !== grantId) continue;
      if (item.status === 'waiting') this.send({ type: 'talk_closed', requestId: item.requestId, reason: 'disconnected' });
      clearTimeout(item.timer);
      item.status = 'closed';
      item.talk = null;
      this.#wake(item);
    }
  }
}
