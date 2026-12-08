import { test } from 'node:test';
import assert from 'node:assert/strict';
import { regimeStreak, regimeLines, REGIME_STREAK } from './regime.js';

type A = { amt: number; res: string; at: string; clean?: boolean };
const at = (iso: string) => `${iso}T12:00:00+03:00`;
const a = (iso: string, amt: number, res: string, clean = true): A => ({ amt, res, at: at(iso), clean });
const clean = (x: A) => x.clean !== false;

// КОНТРОЛЬНАЯ ТОЧКА: 18–29.11.2026 — последняя ✅ крупная 18.11, затем 8 💀 подряд
// по правилам, а разогрев €2 между ними проходил.
test('реальная серия 19–29.11: 8 крупных подряд — 💀, тревога, €2 не мешают', () => {
  const atts = [
    a('2026-11-18', 100, 'done'),
    a('2026-11-19', 30, 'long'),
    a('2026-11-19', 30, 'long'),
    a('2026-11-20', 2, 'done'),
    a('2026-11-20', 30, 'long'),
    a('2026-11-22', 100, 'long'),
    a('2026-11-23', 100, 'long'),
    a('2026-11-24', 2, 'done'),
    a('2026-11-25', 30, 'long'),
    a('2026-11-27', 100, 'long'),
    a('2026-11-29', 100, 'long'),
  ];
  const r = regimeStreak(atts, clean);
  assert.deepEqual([r.streak, r.clean, r.since, r.lastOkAt], [8, 8, at('2026-11-19'), at('2026-11-18')]);
  const lines = regimeLines(r);
  assert.ok(lines[0]?.startsWith('🚨 Смена режима: 8 крупных подряд'), lines[0]);
  assert.ok(lines[0]?.includes('с 19.11'));
  assert.ok(lines[1]?.includes('18.11'));
});

test('✅ крупная рвёт серию; ⚠️ не рвёт и не считается', () => {
  const r = regimeStreak(
    [a('2026-11-01', 100, 'long'), a('2026-11-02', 100, 'done'), a('2026-11-03', 100, 'long'), a('2026-11-04', 100, 'support'), a('2026-11-05', 30, 'verify')],
    clean,
  );
  assert.deepEqual([r.streak, r.clean, r.lastOkAt], [2, 2, at('2026-11-02')]);
});

test('смерти с нарушением правил тревогу не поднимают — они объяснимы', () => {
  const atts = [a('2026-11-01', 100, 'done'), ...Array.from({ length: REGIME_STREAK }, (_, i) => a(`2026-11-0${i + 2}`, 30, 'long', false))];
  const r = regimeStreak(atts, clean);
  assert.equal(r.streak, REGIME_STREAK);
  assert.equal(r.clean, 0);
  assert.deepEqual(regimeLines(r), []);
});

test('порог: на одну меньше — молчим, ровно порог — тревога; ✅ не было — так и сказано', () => {
  const n = (k: number) => Array.from({ length: k }, (_, i) => a(`2026-11-1${i}`, 100, 'long'));
  assert.deepEqual(regimeLines(regimeStreak(n(REGIME_STREAK - 1), clean)), []);
  const lines = regimeLines(regimeStreak(n(REGIME_STREAK), clean));
  assert.equal(lines.length, 4);
  assert.ok(lines[1]?.includes('не было'));
  assert.deepEqual(regimeLines(regimeStreak([], clean)), []);
});
