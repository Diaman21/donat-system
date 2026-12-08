import { sql } from 'drizzle-orm';
import { db } from '../db/client.js';
import type { AppContext } from '../context.js';
import { requireOperator } from './start.js';
import { DANGER_EUR, CORRIDOR_MIN_H, IDLE_WARN_H, WITHDRAW_DAYS, smallsLeft } from './interval.js';
import { assessZone, type ZoneVerdict } from './anomaly.js';
import { parsePhoneModel, modelGroup } from './phone-model.js';
import { hhmmMsk, cycleDayMsk } from '../format.js';
import type { PurchaseResultValue } from '../db/schema.js';
import { asDeathReason } from './death.js';
import { ZONES, RULES } from './zones.js';
import { regimeStreak, regimeLines } from './regime.js';
import { fmtRate } from './stats-math.js';
import { loadActivePhones } from './slot-notify.js';
import { phoneSlot } from './slots.js';

// Значок результата. Record, а не тернарник «long ? 💀 : support ? ⚠️ : ✅» —
// тот показал бы новый результат 🔐 verify как успешную покупку.
export const RES_MARK: Record<PurchaseResultValue, string> = {
  done: '✅',
  support: '⚠️',
  long: '💀',
  verify: '🔐',
};

// «/corridor» — отчёт о «зелёном коридоре», пересчитанный ИЗ БАЗЫ.
//
// Зачем отдельная команда. Пороги подсказки (интервал 20 ч, лимит €120 за сутки)
// выведены из данных на 12.09.2026. Данные копятся дальше, и граница может
// сдвинуться. Чтобы её двигали НАБЛЮДЕНИЯ, а не память, отчёт считает расклад
// заново при каждом вызове: сделали серию выше порога без смертей — это видно
// сразу, и меняется одна константа в interval.ts, а не рассуждения в документах.
//
// Отчёт ПАССИВНЫЙ (как /vk и /stats): только факты, без советов «сбавь».
//
// ⚠️ Потрачено = только ✅. ⚠️ support (платёж отклонён) и 💀 long (waiver всплыл
// вместо списания) денег не тратят и в сумму окна не входят.

export interface Att {
  amt: number;
  res: string;
  spent: number; // списано (✅ танки) за 24 ч ДО этой попытки
  gap: number | null; // часов с предыдущей покупки ЛЮБОЙ категории на этом телефоне
  // Контекст для /learn (разрезы и проверка вне выборки). На определения
  // интервала и суммы окна НЕ влияет — они выше, в SQL.
  phoneId: string;
  label: string | null;
  internet: string | null;
  at: string; // время попытки (timestamptz строкой)
}

/**
 * Все танковые попытки с интервалом и суммой окна — ЭТАЛОННОЕ определение.
 *
 * - интервал — от предыдущей покупки ЛЮБОЙ категории (ВК тоже): телефон один;
 * - сумма окна — только ✅ танки за (t − 24 ч, t], кроме самой попытки.
 * Так же считает снимок перед записью в purchase.ts — подсказка и /corridor
 * обязаны видеть одно и то же.
 *
 * ⚠️ Проверочные скрипты и числа для документов — ТОЛЬКО через эту функцию.
 * 06.10.2026 проверка «вручную» посчитала интервал между одними танковыми
 * покупками и «опровергла» верные цифры: у …0166 вышло 148 ч вместо 6.8 ч
 * (танк через 7 ч после ВК). Неверная «поправка» прожила два коммита.
 */
export async function attempts(): Promise<Att[]> {
  const rows = (await db.execute(sql`
    select p.amount::float amt, p.result::text res,
      p.phone_id::text phone_id, ph.label, p.internet, p.purchased_at::text at,
      coalesce((select sum(q.amount) from purchases q
        join purchase_categories cq on cq.id = q.category_id
        where q.phone_id = p.phone_id and q.result = 'done' and q.id <> p.id
          and cq.code = 'game_donate'
          and q.purchased_at >  p.purchased_at - interval '24 hours'
          and q.purchased_at <= p.purchased_at), 0)::float spent,
      extract(epoch from (p.purchased_at - (select max(q.purchased_at) from purchases q
        where q.phone_id = p.phone_id and q.purchased_at < p.purchased_at)))/3600.0 gap
    from purchases p join purchase_categories c on c.id = p.category_id
      join phones ph on ph.id = p.phone_id
    where c.code = 'game_donate'`)) as unknown as {
    amt: number;
    res: string;
    spent: number;
    gap: number | null;
    phone_id: string;
    label: string | null;
    internet: string | null;
    at: string;
  }[];
  return rows.map((r) => ({
    amt: Number(r.amt),
    res: r.res,
    spent: Number(r.spent),
    gap: r.gap == null ? null : Number(r.gap),
    phoneId: r.phone_id,
    label: r.label,
    internet: r.internet,
    at: r.at,
  }));
}

const pct = (d: number, n: number) => (n ? `${((d / n) * 100).toFixed(1)}%` : '—');

// «1 случай · 2 случая · 5 случаев»
function cases(n: number): string {
  const last = n % 10;
  const tens = n % 100;
  if (tens >= 11 && tens <= 14) return `${n} случаев`;
  if (last === 1) return `${n} случай`;
  if (last >= 2 && last <= 4) return `${n} случая`;
  return `${n} случаев`;
}

// «1 покупка · 2 покупки · 5 покупок»
function buys(n: number): string {
  const last = n % 10;
  const tens = n % 100;
  if (tens >= 11 && tens <= 14) return `${n} покупок`;
  if (last === 1) return `${n} покупка`;
  if (last >= 2 && last <= 4) return `${n} покупки`;
  return `${n} покупок`;
}

/**
 * «Что можно прямо сейчас» — по каждому активному телефону: день цикла,
 * сколько списано за скользящие сутки, сколько ещё влезает, когда снимется
 * ограничение. Идёт и в `/corridor`, и в ежедневную сводку группы: утром
 * это ответ на вопрос «что делать сегодня» одним взглядом.
 */
export async function phonesNowLines(): Promise<string[]> {
  const now = new Date();
  const live = (await db.execute(sql`
    select ph.id::text id, ph.imei_last4 imei, ph.label,
      coalesce((select sum(q.amount) from purchases q
        join purchase_categories cq on cq.id = q.category_id
        where q.phone_id = ph.id and q.result = 'done' and cq.code = 'game_donate'
          and q.purchased_at > now() - interval '24 hours'), 0)::float spent,
      (select max(q.purchased_at) from purchases q where q.phone_id = ph.id) last_at,
      (select min(q.purchased_at) from purchases q where q.phone_id = ph.id) first_at
    from phones ph where ph.status = 'active' order by ph.connected_at`)) as unknown as {
    id: string;
    imei: string;
    label: string | null;
    spent: number;
    last_at: string | null;
    first_at: string | null;
  }[];

  if (live.length === 0) return ['📱 Активных телефонов нет.'];
  // «Лучше с» (12.11.2026) — то же определение, что в «☎️ Телефоны» и подсказке.
  const slotBy = new Map((await loadActivePhones()).map((p) => [p.id, phoneSlot(p, now)]));

  const out = ['📱 Телефоны сейчас'];
  for (const p of live) {
    const spent = Number(p.spent);
    const n = smallsLeft(spent);
    const free = p.last_at
      ? new Date(new Date(p.last_at).getTime() + CORRIDOR_MIN_H * 3600 * 1000)
      : null;
    // Прошедшие сутки цикла — в той же нумерации, что алерт «‼️ ВЫВОД БЮДЖЕТА»
    // в этой же сводке (день первой покупки = 0, вывод — когда прошло 14).
    // Иначе рядом стояли бы «12-й день» и «день 13/14» про один телефон.
    const passed = p.first_at ? cycleDayMsk(p.first_at, now) - 1 : null;
    const dayTxt = passed != null ? `прошло ${passed} из ${WITHDRAW_DAYS} дн · ` : 'ещё не начат · ';
    const better = slotBy.get(p.id)?.bigBetterAt;
    const betterTxt = better && better > now ? ` · 👌 лучше с ${hhmmMsk(better)}` : '';
    const freeTxt = (free && free > now ? `без ограничений с ${hhmmMsk(free)}` : 'ограничений нет') + betterTxt;
    // Три состояния, чтобы не писать «€205 из €120» и не повторять «лимит» дважды.
    const budget =
      spent >= DANGER_EUR
        ? `€${spent} — лимит €${DANGER_EUR} превышен`
        : n > 0
          ? `€${spent} из €${DANGER_EUR} · ещё ${n}×€30`
          : `€${spent} из €${DANGER_EUR} · лимит выбран`;
    out.push(
      `   …${p.imei}${p.label ? ` «${p.label}»` : ''}\n` +
        `      ${dayTxt}${budget} · ${freeTxt}`,
    );
  }
  return out;
}

/**
 * Нарушения протокола за последние `hours` часов: покупки в опасной клетке
 * (интервал < 20 ч И сумма за 24 ч ≥ €120). Подсказка после покупки
 * предупреждает в моменте, а этот блок показывает картину постфактум —
 * чтобы отсутствие человека у бота не означало отсутствие контроля.
 */
export async function violationsLines(hours = 24): Promise<string[]> {
  const rows = (await db.execute(sql`
    with att as (
      select p.phone_id, p.purchased_at, p.amount::float amt, p.result::text res,
        coalesce((select sum(q.amount) from purchases q
          join purchase_categories cq on cq.id = q.category_id
          where q.phone_id = p.phone_id and q.result = 'done' and q.id <> p.id
            and cq.code = 'game_donate'
            and q.purchased_at >  p.purchased_at - interval '24 hours'
            and q.purchased_at <= p.purchased_at), 0)::float spent,
        extract(epoch from (p.purchased_at - (select max(q.purchased_at) from purchases q
          where q.phone_id = p.phone_id and q.purchased_at < p.purchased_at)))/3600.0 gap
      from purchases p join purchase_categories c on c.id = p.category_id
      where c.code = 'game_donate'
        and p.purchased_at > now() - (${hours} || ' hours')::interval
    )
    select ph.imei_last4 imei, ph.label, a.amt, a.spent, a.gap, a.res,
      to_char(a.purchased_at at time zone 'Europe/Moscow','HH24:MI') at
    from att a join phones ph on ph.id = a.phone_id
    where a.gap is not null and a.gap < ${CORRIDOR_MIN_H} and a.spent + a.amt >= ${DANGER_EUR}
    order by a.purchased_at`)) as unknown as {
    imei: string;
    label: string | null;
    amt: number;
    spent: number;
    gap: number;
    res: string;
    at: string;
  }[];

  if (rows.length === 0) return [];
  const out = [`⚠️ Протокол нарушен (${rows.length}) — опасная клетка расклада:`];
  for (const r of rows) {
    const mark = RES_MARK[r.res as PurchaseResultValue] ?? '❔';
    out.push(
      `   ${mark} ${r.at} …${r.imei}${r.label ? ` «${r.label}»` : ''}: ` +
        `€${Number(r.spent)} + €${Number(r.amt)} = €${Number(r.spent) + Number(r.amt)} ` +
        `через ${Number(r.gap).toFixed(1)} ч`,
    );
  }
  // Статистику клетки СЧИТАЕМ, а не пишем числом: зашитое «8 из 13» уже
  // разошлось с данными за сутки. Одна лишняя строка запроса дешевле, чем
  // отчёт, который тихо врёт.
  const cell = (await db.execute(sql`
    with att as (
      select p.result::text res, p.amount::float amt,
        coalesce((select sum(q.amount) from purchases q
          join purchase_categories cq on cq.id = q.category_id
          where q.phone_id = p.phone_id and q.result = 'done' and q.id <> p.id
            and cq.code = 'game_donate'
            and q.purchased_at >  p.purchased_at - interval '24 hours'
            and q.purchased_at <= p.purchased_at), 0)::float spent,
        extract(epoch from (p.purchased_at - (select max(q.purchased_at) from purchases q
          where q.phone_id = p.phone_id and q.purchased_at < p.purchased_at)))/3600.0 gap
      from purchases p join purchase_categories c on c.id = p.category_id
      where c.code = 'game_donate'
    )
    select count(*)::int n, count(*) filter (where res = 'long')::int d
    from att
    where gap is not null and gap < ${CORRIDOR_MIN_H} and spent + amt >= ${DANGER_EUR}
  `)) as unknown as { n: number; d: number }[];
  const cn = cell[0]?.n ?? 0;
  const cd = cell[0]?.d ?? 0;
  if (cn > 0) {
    out.push(`   (в этой клетке исторически ${cd} смертей на ${cn} попыток — ${((cd / cn) * 100).toFixed(0)}%)`);
  }
  return out;
}

/**
 * Телефоны, которые простаивают: активны, но давно без закупки.
 *
 * Блок появляется, ТОЛЬКО когда есть такие — иначе станет фоном.
 * Логика та же, что у «Протокол нарушен»: сводка должна кричать о том,
 * что требует действия, а не перечислять всё подряд.
 *
 * ⚠️ Слот нельзя накопить. У телефона 14 дней жизни и один слот в сутки:
 * день без закупки сгорает насовсем. Замер 06.10.2026: за три недели
 * использовано 33 суточных слота из 65 — половина окна ушла впустую.
 */
export async function idleLines(): Promise<string[]> {
  const rows = (await db.execute(sql`
    select ph.imei_last4 imei, ph.label,
      round(extract(epoch from (now() - max(p.purchased_at)))/3600.0)::int idle_h,
      min(p.purchased_at) first_at,
      count(*) filter (where p.result = 'done' and p.amount >= 30)::int battles,
      count(*)::int cnt
    from phones ph join purchases p on p.phone_id = ph.id
    where ph.status = 'active'
    group by ph.id, ph.imei_last4, ph.label
    having extract(epoch from (now() - max(p.purchased_at)))/3600.0 >= ${IDLE_WARN_H}
    order by 3 desc`)) as unknown as {
    imei: string;
    label: string | null;
    idle_h: number;
    first_at: string;
    battles: number;
    cnt: number;
  }[];
  if (rows.length === 0) return [];

  const out = [`⏰ Простаивают (${rows.length}) — слот горит:`];
  for (const r of rows) {
    // Прошедшие сутки — общим хелпером и в нумерации сводки: раньше здесь был
    // round() по часам, и телефон показывался «день 9», пока соседний блок
    // писал «день 8». До вывода остаётся WITHDRAW_DAYS − прошедшие.
    const passed = cycleDayMsk(r.first_at) - 1;
    const left = Math.max(0, WITHDRAW_DAYS - passed);
    // Телефон без боевых покупок на N-й день — это застрявший разогрев,
    // а не просто пауза: у него ещё и не начался заработок.
    const why =
      Number(r.battles) === 0
        ? `разогрев не продолжен (${buys(Number(r.cnt))}, боевых нет)`
        : `прошло ${passed} из ${WITHDRAW_DAYS} дн, до вывода ${left} дн`;
    out.push(`   …${r.imei}${r.label ? ` «${r.label}»` : ''}: ${r.idle_h} ч без закупки · ${why}`);
  }
  out.push(`   Пауза дольше ${IDLE_WARN_H} ч безопасна, но за 14 дней влезет 7 покупок вместо 12.`);
  return out;
}

/**
 * Сколько «случайных экспериментов» накоплено ЗА каждой границей и что они
 * говорят. Это ответ на вопрос «может, мы слишком осторожны?»: если в зоне
 * за границей набралось много наблюдений и ни одной смерти — границу пора
 * обсуждать. Порог достаточности и оценка риска — в `anomaly.ts`.
 */
export async function boundaryEvidence(): Promise<
  { key: string; label: string; v: ZoneVerdict }[]
> {
  // С 07.10.2026 — через эталонную attempts() и общие зоны из zones.ts.
  // Раньше здесь был собственный SQL на каждую зону: второе определение
  // интервала, которое могло разойтись с /corridor и подсказкой.
  const att = (await attempts()).filter((a) => a.gap != null) as (Att & { gap: number })[];
  return ZONES.map((z) => {
    const inZone = att.filter((a) => z.test(a));
    const d = inZone.filter((a) => a.res === 'long').length;
    return { key: z.key, label: z.label, v: assessZone(inZone.length, d) };
  });
}

/**
 * Блок для ежедневной сводки: появляется, ТОЛЬКО когда какая-то граница
 * накопила достаточно чистых наблюдений. В остальные дни молчит —
 * иначе превратится в фон, который перестают читать.
 */
export async function boundaryShiftLines(): Promise<string[]> {
  const ready = (await boundaryEvidence()).filter((z) => z.v.enough);
  if (ready.length === 0) return [];
  const out = ['📈 Граница может сдвинуться — накопились данные:'];
  for (const z of ready) out.push(`   • ${z.label}: ${z.v.verdict}`);
  out.push('   Полный расклад — /corridor. Порог меняется вручную, бот сам не двигает.');
  return out;
}

/** Итоги по моделям телефонов — модель разбирается из текстовой метки. */
export async function modelLines(): Promise<string[]> {
  const rows = (await db.execute(sql`
    select ph.label, ph.death_reason dr,
      coalesce((select sum(p.amount) from purchases p
        where p.phone_id = ph.id and p.result = 'done'), 0)::float eur
    from phones ph where ph.status = 'dead'`)) as unknown as {
    label: string | null;
    dr: string | null;
    eur: number;
  }[];
  if (rows.length === 0) return [];

  const agg = new Map<string, { n: number; eur: number; err: number; ver: number }>();
  for (const r of rows) {
    const key = parsePhoneModel(r.label).name ?? '(модель не распознана)';
    const a = agg.get(key) ?? { n: 0, eur: 0, err: 0, ver: 0 };
    a.n++;
    a.eur += Number(r.eur);
    const dr = asDeathReason(r.dr);
    if (dr === 'error') a.err++;
    if (dr === 'verify') a.ver++;
    agg.set(key, a);
  }

  const out = ['📱 Итог цикла по моделям (завершённые)'];
  const sorted = [...agg.entries()].sort((a, b) => b[1].eur / b[1].n - a[1].eur / a[1].n);
  for (const [m, a] of sorted.slice(0, 10)) {
    out.push(
      `   ${m}: ${a.n} шт · средний €${Math.round(a.eur / a.n)}` + (a.err ? ` · 💀 ${a.err}` : '') +
        (a.ver ? ` · 🔐 ${a.ver}` : ''),
    );
  }
  out.push('   ⚠️ По 1–3 телефона на модель — это наблюдения, а не закон.');
  return out;
}

/**
 * 🚨 «Смена режима» (09.12.2026): крупные умирают подряд по правилам коридора.
 * Пусто, пока серии нет. Чистая часть и пороги — regime.ts.
 */
export async function regimeAlarmLines(all?: Att[]): Promise<string[]> {
  const atts = all ?? (await attempts());
  const isClean = (a: Att) =>
    a.gap == null ||
    !RULES.some((r) => r.violates({ ...a, gap: a.gap! }, modelGroup(parsePhoneModel(a.label)) === 'pro'));
  return regimeLines(regimeStreak(atts, isClean));
}

export async function showCorridor(ctx: AppContext): Promise<void> {
  if (!(await requireOperator(ctx))) return;

  const all = await attempts();
  const att = all.filter((a) => a.gap != null); // у первой покупки телефона интервала нет
  const lines: string[] = [`🟢 Зелёный коридор — пересчёт по данным`, ''];
  const regime = await regimeAlarmLines(all);
  if (regime.length) lines.push(...regime, '');

  // ---------- 1. Расклад «интервал × сумма» ----------
  const cell = (shortGap: boolean, over: boolean) =>
    att.filter(
      (a) =>
        (a.gap! < CORRIDOR_MIN_H) === shortGap && (a.spent + a.amt >= DANGER_EUR) === over,
    );
  const row = (label: string, shortGap: boolean) => {
    const lo = cell(shortGap, false);
    const hi = cell(shortGap, true);
    const ld = lo.filter((a) => a.res === 'long').length;
    const hd = hi.filter((a) => a.res === 'long').length;
    return (
      `${label}\n` +
      `   < €${DANGER_EUR}:  ${String(lo.length).padStart(3)} поп · ${ld} 💀 · ${fmtRate(ld, lo.length)}\n` +
      `   ≥ €${DANGER_EUR}:  ${String(hi.length).padStart(3)} поп · ${hd} 💀 · ${fmtRate(hd, hi.length)}`
    );
  };
  lines.push(
    `📊 Интервал × сумма за 24 ч (танки, ${att.length} попыток; в скобках — 95% диапазон)`,
    row(`⏱ интервал < ${CORRIDOR_MIN_H} ч`, true),
    row(`⏱ интервал ≥ ${CORRIDOR_MIN_H} ч`, false),
  );
  // 🔐 «проверка данных» (с 06.10.2026) в расклад НАМЕРЕННО не входит: это
  // другое событие, не waiver 💀, и смешивать их — портить обе картины.
  // Но и терять из вида нельзя, поэтому — отдельной строкой. Разбор того,
  // что ей предшествует, имеет смысл с 3–5 случаев, не раньше.
  const ver = all.filter((a) => a.res === 'verify').length;
  if (ver > 0) {
    lines.push(`   🔐 проверка данных: ${ver} — в расклад не входит, учитывается отдельно`);
  }
  lines.push('');

  // ---------- 2. Перебор порогов ----------
  lines.push('💶 Где граница по деньгам (перебор порогов)');
  let best = { t: 0, lift: -1, hiD: 0, hiN: 0, loD: 0, loN: 0 };
  for (const t of [90, 100, 105, 120, 130, 140]) {
    const lo = att.filter((a) => a.spent + a.amt < t);
    const hi = att.filter((a) => a.spent + a.amt >= t);
    if (hi.length < 3 || lo.length < 3) continue;
    const ld = lo.filter((a) => a.res === 'long').length;
    const hd = hi.filter((a) => a.res === 'long').length;
    const lift = (hd / hi.length) * 100 - (ld / lo.length) * 100;
    lines.push(
      `   €${String(t).padEnd(3)} · ниже ${ld}/${lo.length} = ${pct(ld, lo.length).padStart(5)} · выше ${hd}/${hi.length} = ${pct(hd, hi.length)}`,
    );
    if (lift > best.lift) best = { t, lift, hiD: hd, hiN: hi.length, loD: ld, loN: lo.length };
  }
  lines.push(`   ➡️ резче всего разделяет €${best.t}`, '');

  // ---------- 3. Белое пятно ----------
  const gapZone = att.filter((a) => {
    const total = a.spent + a.amt;
    return total > 105 && total < DANGER_EUR;
  });
  lines.push(
    `🕳 Неизученная зона €106–€${DANGER_EUR - 1}: наблюдений ${gapZone.length}` +
      (gapZone.length ? ` (💀 ${gapZone.filter((a) => a.res === 'long').length})` : ' — граница здесь не уточнена'),
    '',
  );

  // ---------- 4. Тридцатки подряд ----------
  const st = (await db.execute(sql`
    with t as (
      select p.result::text res,
        (select count(*) from purchases q join purchase_categories cq on cq.id = q.category_id
          where q.phone_id = p.phone_id and cq.code = 'game_donate' and q.amount = 30
            and q.purchased_at >  p.purchased_at - interval '24 hours'
            and q.purchased_at <= p.purchased_at)::int n30
      from purchases p join purchase_categories c on c.id = p.category_id
      where c.code = 'game_donate' and p.amount = 30
    )
    select n30, count(*)::int cases, count(*) filter (where res='long')::int deaths
    from t group by n30 order by n30`)) as unknown as {
    n30: number;
    cases: number;
    deaths: number;
  }[];
  lines.push('🧱 Тридцатки в окне 24 ч');
  for (const r of st)
    lines.push(`   ${r.n30}×€30 · ${cases(r.cases).padStart(11)} · ${r.deaths} 💀`);
  lines.push('');

  // ---------- 5. Накопленные доказательства за границами ----------
  lines.push('🧪 Что накоплено ЗА границами (случайные эксперименты)');
  for (const z of await boundaryEvidence()) lines.push(`   ${z.label}\n      ${z.v.verdict}`);
  lines.push('');

  // ---------- 6. Модели ----------
  lines.push(...(await modelLines()), '');

  // ---------- 7. Что можно прямо сейчас ----------
  lines.push(...(await phonesNowLines()));
  const idle = await idleLines();
  if (idle.length > 0) lines.push("", ...idle);

  lines.push(
    '',
    `ℹ️ Правило подсказки: можно, если интервал ≥ ${CORRIDOR_MIN_H} ч ИЛИ сумма за 24 ч < €${DANGER_EUR}.`,
    'Если данные выше порога накопятся без смертей — порог сдвигаем.',
  );

  // Отчёт растёт вместе с числом моделей и зон. Telegram молча отклонит
  // сообщение длиннее 4096 символов, поэтому режем сами и говорим об этом
  // вслух — молчаливая потеря хвоста хуже, чем видимая обрезка.
  const text = lines.join('\n');
  const LIMIT = 4000;
  await ctx.reply(
    text.length <= LIMIT
      ? text
      : `${text.slice(0, LIMIT)}\n\n… отчёт обрезан (${text.length} символов при лимите 4096).`,
  );
}
