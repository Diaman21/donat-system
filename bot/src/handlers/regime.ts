import { ddmmOf, mskIsoOfDate } from '../format.js';
import { SMALL_EUR } from './interval.js';

// 🚨 «Смена режима» — крупные покупки умирают подряд, хотя протокол соблюдён.
// Чистая логика, без базы.
//
// Добавлено 09.12.2026. С 19.11 ни одна покупка от €30 не прошла: 8 попыток —
// 8 💀, все по правилам коридора (интервалы 24–68 ч, пустое окно, Wi-Fi и
// мобильный, €30 и €100, разные модели, партии аккаунтов и карты). Первая
// боевая до этого убила 1 телефон из 53, с 20.11 — 6 из 6. Сводка молчала:
// правила следят за темпом и суммой, а смерти были «по правилам». Владелец
// узнал, только когда зашёл сам.
//
// Это не правило и не совет «сбавь темп»: тревога говорит, что правила
// коридора сейчас исход не предсказывают и тратить следующий телефон надо
// после обсуждения. Порог — подряд, а не доля: при обычном риске (единицы
// процентов на покупку) три чистые смерти подряд случайно почти не бывают.

/** Сколько крупных подряд, умерших ПО ПРАВИЛАМ, поднимают тревогу. */
export const REGIME_STREAK = 3;

export interface RegimeAtt {
  amt: number;
  res: string;
  at: string;
}

export interface Regime {
  /** Крупных подряд с 💀/🔐 в конце истории (⚠️ не прерывает и не считается). */
  streak: number;
  /** Из них — по правилам коридора. */
  clean: number;
  /** Первая попытка серии. */
  since: string | null;
  /** Последняя ✅ крупная перед серией; null — не было. */
  lastOkAt: string | null;
}

const BAD: Record<string, boolean> = { long: true, verify: true };

/**
 * Серия неудач среди крупных (от €30) попыток в конце истории.
 * @param isClean соблюдены ли правила коридора (zones.ts RULES) у попытки.
 */
export function regimeStreak<T extends RegimeAtt>(atts: T[], isClean: (a: T) => boolean): Regime {
  const big = atts.filter((a) => a.amt >= SMALL_EUR).sort((x, y) => Date.parse(x.at) - Date.parse(y.at));
  const r: Regime = { streak: 0, clean: 0, since: null, lastOkAt: null };
  for (let i = big.length - 1; i >= 0; i--) {
    const a = big[i]!;
    if (a.res === 'done') {
      r.lastOkAt = a.at;
      break;
    }
    if (!BAD[a.res]) continue; // ⚠️ support — телефон жив, серию не рвёт и не удлиняет
    r.streak++;
    if (isClean(a)) r.clean++;
    r.since = a.at;
  }
  return r;
}

const ddmm = (at: string) => ddmmOf(mskIsoOfDate(at));

/** Строки тревоги для сводки и /corridor; пусто — тревоги нет. */
export function regimeLines(r: Regime): string[] {
  if (r.clean < REGIME_STREAK) return [];
  return [
    `🚨 Смена режима: ${r.streak} крупных подряд — 💀/🔐, из них по правилам коридора ${r.clean} (с ${ddmm(r.since!)})`,
    `   Последняя ✅ крупная — ${r.lastOkAt ? ddmm(r.lastOkAt) : 'не было'}.`,
    '   Правила коридора сейчас исход не предсказывают: прежде чем тратить',
    '   следующий телефон на крупную покупку — обсудить.',
  ];
}
