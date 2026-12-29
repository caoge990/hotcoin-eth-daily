// 按用户策略的「简化机械版」回测，全部使用 Hotcoin 自己的 ETHUSDT 永续公开数据。
// 运行：node scripts/backtest.js
// 输出：data/backtest.json
//
// 机械规则（与用户原话的差异会在页面和 README 里写明）：
// 1. 每个北京时间 00:00，用「刚收盘的上一根日线」定方向：
//    阳线 → 多 0.5 ETH + 空 0.3 ETH；阴线 → 空 0.5 ETH + 多 0.3 ETH。
//    先把旧仓按开盘价全部平掉，再按新方向双开（每日重置）。
// 2. 200x 杠杆，收益率按单腿保证金算：收益率 = 价格相对开仓均价的变动 × 200（空头方向相反）。
//    单腿收益率 ≥ 止盈线（100% / 200% / 300%）→ 该腿全平，再按当时价格、同样数量原地重开。
//    单腿收益率 ≤ -100% → 「看情况加仓」按最机械的版本处理：该腿加 0.1 ETH，最多加 N 次（2 或 3 次），
//    加完后不再追加；加仓会重算该腿的持仓均价。
// 3. 不实现「均价相差过大就不重开、等对方止损」这个主观分支，也不做额外止损；
//    因此这是策略的「机械骨架」情景，不是用户实盘的精确复现。
// 4. 每次开仓、平仓、加仓都按 Hotcoin VIP0 吃单费率 0.06% 收手续费。
// 5. 资金费：按 Hotcoin 历史资金费率，每 8 小时按「多头持仓 - 空头持仓」的净敞口结算。
// 6. 全仓强平近似：账户权益 ≤ 持仓名义价值 × 0.3%（200x 档维持保证金率）视为强平。
// 7. 盘中路径：K 线只有开高低收，1 小时 K 线内的先后顺序未知。这里假设上涨K线走「开→低→高→收」，
//    下跌K线走「开→高→低→收」，即先走与收盘方向相反的一侧；结果会与真实盘中路径有偏差。

const fs = require('fs');
const path = require('path');

const API = 'https://api-ct.hotcoin.fit';
const SYMBOL = 'ETHUSDT';
const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, 'data', 'backtest.json');

const LEVERAGE = 200;
const CAPITAL = 1000;
const FEE_RATE = 0.0006; // VIP0 taker 0.06%
const MAINTENANCE_RATE = 0.003; // 200x 档维持保证金率
const ADD_QTY = 0.1;
const DAY_MS = 86400000;
const FUNDING_TIMES = new Set([0, 8, 16].map((h) => h * 3600000)); // UTC 00/08/16 = 北京 08/16/24 点

async function getJson(pathname, timeoutMs = 25000) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(API + pathname, {
      signal: ctl.signal,
      headers: { 'User-Agent': 'hotcoin-eth-daily/1.0 (read-only backtest)', Accept: 'application/json' },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const json = await res.json();
    if (json && json.code !== undefined && Number(json.code) !== 200 && Number(json.code) !== 0) {
      throw new Error(`Hotcoin code=${json.code} msg=${json.msg || ''}`);
    }
    return json;
  } finally {
    clearTimeout(timer);
  }
}

function parseCandles(rows) {
  if (!Array.isArray(rows)) return [];
  return rows
    .map((r) => ({
      t: Number(r[0]),
      l: Number(r[1]),
      h: Number(r[2]),
      o: Number(r[3]),
      c: Number(r[4]),
      amount: Number(r[6]),
    }))
    .filter((c) => [c.t, c.l, c.h, c.o, c.c].every(Number.isFinite))
    .sort((a, b) => a.t - b.t);
}

function beijingDate(ts) {
  return new Date(ts + 8 * 3600 * 1000).toISOString().slice(0, 10);
}
function beijingDateTime(ts) {
  return new Date(ts + 8 * 3600 * 1000).toISOString().slice(0, 16).replace('T', ' ');
}

async function fetchKline(kline, size) {
  const j = await getJson(`/api/v1/perpetual/public/${SYMBOL}/candles?kline=${kline}&size=${size}&klineType=1`);
  return parseCandles(j.data);
}

async function fetchFundingHistory() {
  const rows = [];
  let total = Infinity;
  for (let page = 1; page <= 12; page++) {
    const j = await getJson(`/api/v1/perpetual/public/${SYMBOL}/fee-rate?page=${page}`);
    const d = j.data || {};
    if (Number.isFinite(Number(d.total))) total = Number(d.total);
    const got = Array.isArray(d.rows) ? d.rows : [];
    if (!got.length) break;
    rows.push(...got);
    if (rows.length >= total || got.length < 100) break;
  }
  return rows
    .map((r) => ({ t: Number(r.timeIndex), rate: Number(r.feeRate) }))
    .filter((f) => Number.isFinite(f.t) && Number.isFinite(f.rate))
    .sort((a, b) => a.t - b.t);
}

function makeFundingMap(rows) {
  const map = new Map();
  for (const r of rows) {
    const key = Math.floor(r.t / 3600000) * 3600000;
    map.set(key, r.rate); // 同一小时以后到的记录为准（同值）
  }
  return map;
}

function makeDayMap(dayCandles) {
  const map = new Map();
  for (const c of dayCandles) map.set(c.t, { o: c.o, c: c.c, h: c.h, l: c.l });
  return map;
}

function simulate(bars, dayMap, fundingMap, opts) {
  const tpPct = opts.tpPct;
  const maxAdds = opts.maxAdds;
  const tpDist = tpPct / 100 / LEVERAGE; // 价格需要相对均价变动多少比例
  const addDist = 1 / LEVERAGE; // -100% 收益率对应的反向价格变动 = 0.5%
  const EPS = 1e-9;
  const RET_EPS = 1e-6;

  const st = {
    balance: CAPITAL,
    long: null,
    short: null,
    addsUsed: { long: 0, short: 0 },
    fees: 0,
    funding: 0,
    resets: 0,
    adds: 0,
    dailyRebalances: 0,
    liquidated: false,
    peakEquity: CAPITAL,
    maxDrawdown: 0,
    maxDrawdownAt: 0,
  };
  const dailyEquity = [];
  let started = false;
  let lastDayStart = null;
  let firstDayStart = null;
  let lastBarTs = null;

  const payFee = (notional) => {
    const fee = notional * FEE_RATE;
    st.balance -= fee;
    st.fees += fee;
  };
  const unrealized = (p) =>
    (st.long ? st.long.qty * (p - st.long.avg) : 0) + (st.short ? st.short.qty * (st.short.avg - p) : 0);
  const equityAt = (p) => st.balance + unrealized(p);
  const returnPct = (side, p) => {
    const pos = st[side];
    if (!pos) return null;
    return side === 'long' ? ((p - pos.avg) / pos.avg) * LEVERAGE * 100 : ((pos.avg - p) / pos.avg) * LEVERAGE * 100;
  };
  const closeLeg = (side, p) => {
    const pos = st[side];
    if (!pos) return 0;
    const qty = pos.qty;
    const pnl = side === 'long' ? qty * (p - pos.avg) : qty * (pos.avg - p);
    st.balance += pnl;
    payFee(qty * p);
    st[side] = null;
    return qty;
  };
  const openLeg = (side, qty, p) => {
    payFee(qty * p);
    st[side] = { qty, avg: p };
  };
  const closeAndReopen = (side, p) => {
    const qty = closeLeg(side, p);
    if (qty > 0) {
      openLeg(side, qty, p);
      st.resets += 1;
    }
  };
  const addToLeg = (side, p) => {
    const pos = st[side];
    if (!pos || st.addsUsed[side] >= maxAdds) return;
    const newQty = pos.qty + ADD_QTY;
    const newAvg = (pos.qty * pos.avg + ADD_QTY * p) / newQty;
    payFee(ADD_QTY * p);
    st[side] = { qty: newQty, avg: newAvg };
    st.addsUsed[side] += 1;
    st.adds += 1;
  };
  const applyFunding = (t, p) => {
    const h = t % DAY_MS;
    if (!FUNDING_TIMES.has(h)) return;
    const rate = fundingMap.get(t);
    if (!Number.isFinite(rate)) return;
    const netQty = (st.long ? st.long.qty : 0) - (st.short ? st.short.qty : 0);
    const cost = rate * netQty * p;
    st.balance -= cost;
    st.funding += cost; // 正数 = 净支付；负数 = 净收到
  };
  const markEquity = (p, t) => {
    const eq = equityAt(p);
    if (eq > st.peakEquity) st.peakEquity = eq;
    const dd = st.peakEquity > 0 ? (st.peakEquity - eq) / st.peakEquity : 0;
    if (dd > st.maxDrawdown) {
      st.maxDrawdown = dd;
      st.maxDrawdownAt = t;
    }
  };
  const checkLiquidation = (p, t) => {
    if (st.liquidated) return true;
    const notional = ((st.long ? st.long.qty : 0) + (st.short ? st.short.qty : 0)) * p;
    const eq = equityAt(p);
    if (eq <= notional * MAINTENANCE_RATE) {
      st.liquidated = true;
      st.balance = Math.max(0, eq - notional * MAINTENANCE_RATE);
      st.long = null;
      st.short = null;
      markEquity(p, t);
      return true;
    }
    return false;
  };
  const dailyRebalance = (bias, p) => {
    closeLeg('long', p);
    closeLeg('short', p);
    st.addsUsed = { long: 0, short: 0 };
    if (bias === 'long') {
      openLeg('long', 0.5, p);
      openLeg('short', 0.3, p);
    } else if (bias === 'short') {
      openLeg('short', 0.5, p);
      openLeg('long', 0.3, p);
    }
    st.dailyRebalances += 1;
  };

  const immediateEvents = (p) => {
    const events = [];
    for (const side of ['long', 'short']) {
      const pos = st[side];
      if (!pos) continue;
      const r = returnPct(side, p);
      if (r >= tpPct - RET_EPS) events.push({ type: 'tp', side, price: p });
      if (r <= -100 + RET_EPS && st.addsUsed[side] < maxAdds) events.push({ type: 'add', side, price: p });
    }
    return events;
  };
  const nextCrossing = (p, pB) => {
    // 返回该段价格路径上最先触发的阈值价；没有则 null
    if (pB > p + EPS) {
      let best = null;
      for (const side of ['long', 'short']) {
        const pos = st[side];
        if (!pos) continue;
        let target = null;
        if (side === 'long') target = pos.avg * (1 + tpDist); // 多单止盈：价格向上
        if (side === 'short' && st.addsUsed.short < maxAdds) target = pos.avg * (1 + addDist); // 空单亏损加仓：价格向上
        if (target !== null && target > p + EPS && target <= pB + EPS) {
          if (best === null || target < best) best = target;
        }
      }
      return best === null ? null : { price: best };
    }
    if (pB < p - EPS) {
      let best = null;
      for (const side of ['long', 'short']) {
        const pos = st[side];
        if (!pos) continue;
        let target = null;
        if (side === 'short') target = pos.avg * (1 - tpDist); // 空单止盈：价格向下
        if (side === 'long' && st.addsUsed.long < maxAdds) target = pos.avg * (1 - addDist); // 多单亏损加仓：价格向下
        if (target !== null && target < p - EPS && target >= pB - EPS) {
          if (best === null || target > best) best = target;
        }
      }
      return best === null ? null : { price: best };
    }
    return null;
  };
  const processEventsAt = (p) => {
    let guard = 0;
    while (guard++ < 100) {
      const events = immediateEvents(p);
      if (!events.length) break;
      const ev = events[0];
      if (ev.type === 'tp') closeAndReopen(ev.side, p);
      else addToLeg(ev.side, p);
      if (checkLiquidation(p, lastBarTs)) return;
    }
  };
  const processSegment = (pA, pB) => {
    let p = pA;
    processEventsAt(p);
    if (st.liquidated) return;
    let guard = 0;
    while (guard++ < 200) {
      const cross = nextCrossing(p, pB);
      if (!cross) break;
      p = cross.price;
      processEventsAt(p);
      if (st.liquidated) return;
      if (Math.abs(p - pB) < EPS) break;
    }
  };

  for (const bar of bars) {
    if (bar.t % 1000 !== 0) continue;
    const isDayStart = bar.t % DAY_MS === 16 * 3600000;
    lastBarTs = bar.t;
    if (isDayStart) {
      if (!started) {
        started = true;
        firstDayStart = bar.t;
        lastDayStart = bar.t;
        const bias = dayBias(bar.t, dayMap);
        applyFunding(bar.t, bar.o);
        dailyRebalance(bias, bar.o);
      } else {
        // 先按交易日开盘价（等于上一根收盘价）给上一个交易日收尾
        const eqBefore = equityAt(bar.o);
        dailyEquity.push({ t: lastDayStart, date: beijingDate(lastDayStart), equity: eqBefore });
        markEquity(bar.o, bar.t);
        checkLiquidation(bar.o, bar.t);
        if (st.liquidated) break;
        applyFunding(bar.t, bar.o);
        const bias = dayBias(bar.t, dayMap);
        if (bias === null) {
          // 上一根日线收平（极罕见）：当天空仓，不加方向
        }
        dailyRebalance(bias, bar.o);
        lastDayStart = bar.t;
      }
    }
    if (!started) continue;
    const { o, h, l, c } = bar;
    // 日内路径假设
    if (c >= o) {
      processSegment(o, l);
      if (!st.liquidated) processSegment(l, h);
      if (!st.liquidated) processSegment(h, c);
    } else {
      processSegment(o, h);
      if (!st.liquidated) processSegment(h, l);
      if (!st.liquidated) processSegment(l, c);
    }
    if (st.liquidated) break;
    checkLiquidation(c, bar.t + 3600000);
    if (st.liquidated) break;
    markEquity(c, bar.t + 3600000);
  }
  if (started && !st.liquidated) {
    const lastBar = bars[bars.length - 1];
    if (lastBar) {
      const eq = equityAt(lastBar.c);
      dailyEquity.push({ t: lastDayStart, date: beijingDate(lastDayStart), equity: eq });
      markEquity(lastBar.c, lastBar.t + 3600000);
    }
  } else if (started && st.liquidated && lastBarTs !== null) {
    // 已记录强平后的净值
  }
  const finalEquity = st.liquidated ? st.balance : equityAt(bars[bars.length - 1].c);
  if (st.liquidated && lastDayStart !== null) {
    dailyEquity.push({ t: lastDayStart, date: beijingDate(lastDayStart), equity: finalEquity });
  }
  // 为避免重复，按日期去重保留最后一个
  const byDate = new Map();
  for (const d of dailyEquity) byDate.set(d.date, d);
  const curve = Array.from(byDate.values()).sort((a, b) => a.t - b.t);
  const grossPnl = finalEquity - CAPITAL + st.fees + st.funding;

  return {
    tpPct,
    maxAdds,
    startEquity: CAPITAL,
    endEquity: finalEquity,
    returnPct: (finalEquity / CAPITAL - 1) * 100,
    grossPnl,
    maxDrawdownPct: st.maxDrawdown * 100,
    maxDrawdownAt: st.maxDrawdownAt ? beijingDate(st.maxDrawdownAt) : null,
    feesPaid: st.fees,
    fundingPaid: st.funding,
    takeProfitResets: st.resets,
    adds: st.adds,
    dailyRebalances: st.dailyRebalances,
    liquidated: st.liquidated,
    startAt: firstDayStart,
    endAt: bars[bars.length - 1] ? bars[bars.length - 1].t + 3600000 : null,
    startDate: firstDayStart ? beijingDate(firstDayStart) : null,
    endDate: bars[bars.length - 1] ? beijingDate(bars[bars.length - 1].t) : null,
    equityCurve: curve.map((d) => ({ date: d.date, equity: Number(d.equity.toFixed(2)) })),
  };
}

function dayBias(dayStartTs, dayMap) {
  const prev = dayMap.get(dayStartTs - DAY_MS);
  if (!prev) return null;
  return prev.c > prev.o ? 'long' : prev.c < prev.o ? 'short' : null;
}

function normalizeBars(bars) {
  // 以毫秒时间戳输出，去重排序
  const seen = new Set();
  return bars
    .filter((b) => {
      if (seen.has(b.t)) return false;
      seen.add(b.t);
      return true;
    })
    .sort((a, b) => a.t - b.t);
}

async function main() {
  const now = Date.now();
  const [dayCandles, h1raw, m15raw, fundingRows] = await Promise.all([
    fetchKline('day', 400),
    fetchKline('1hour', 2000),
    fetchKline('15min', 2000),
    fetchFundingHistory(),
  ]);
  const dayMap = makeDayMap(dayCandles);
  const fundingMap = makeFundingMap(fundingRows);
  const h1 = normalizeBars(h1raw).filter((b) => b.t + 3600000 <= now);
  const m15 = normalizeBars(m15raw).filter((b) => b.t + 900000 <= now);

  const combos = [];
  for (const tpPct of [100, 200, 300]) {
    for (const maxAdds of [2, 3]) combos.push({ tpPct, maxAdds });
  }
  const scenarios = combos.map((o) => {
    const r = simulate(h1, dayMap, fundingMap, { tpPct: o.tpPct, maxAdds: o.maxAdds });
    return { id: `tp${o.tpPct}_add${o.maxAdds}`, ...r };
  });
  // 对照：完全不做盘中触发，只每天按上一根日线换仓，用来分离「方向规则本身」和「盘中触发的成本」
  const dailyOnly = {
    id: 'daily_only',
    ...simulate(h1, dayMap, fundingMap, { tpPct: Infinity, maxAdds: 0 }),
  };

  // 用 15 分钟 K 线对默认情景做近 20 天复核（1 小时内路径假设的精度检查）
  let precisionCheck = null;
  try {
    const r15 = simulate(m15, dayMap, fundingMap, { tpPct: 100, maxAdds: 3 });
    precisionCheck = {
      kline: '15min',
      period: `${r15.startDate} ~ ${r15.endDate}`,
      endEquity: Number(r15.endEquity.toFixed(2)),
      returnPct: Number(r15.returnPct.toFixed(2)),
      feesPaid: Number(r15.feesPaid.toFixed(2)),
      maxDrawdownPct: Number(r15.maxDrawdownPct.toFixed(2)),
      liquidated: r15.liquidated,
    };
  } catch (e) {
    console.error('precision check failed:', e.message);
  }

  const defaultScenario = scenarios.find((s) => s.id === 'tp100_add3');
  const result = {
    generatedAt: now,
    source: `${API} ETHUSDT 永续公开 K 线与资金费率历史`,
    assumptions: {
      capital: CAPITAL,
      leverage: LEVERAGE,
      feeMode: 'VIP0 吃单 0.06%，每次开/平/加仓都收',
      funding: '按 Hotcoin 历史资金费率每 8 小时对净敞口结算',
      maintenanceRate: MAINTENANCE_RATE,
      direction: '每个北京时间 00:00 用刚收盘的上一根日线定方向，旧仓全平后按 0.5/0.3 双开（每日重置）',
      addRule: '单腿收益率 ≤ -100% 时该腿加 0.1 ETH，最多 2 或 3 次，加完不追加；加仓重算均价',
      takeProfit: '单腿收益率达到所选止盈线（100%/200%/300%）时全平并按同样数量原地重开',
      intrabarPath: '1小时K线：阳线按 开→低→高→收，阴线按 开→高→低→收 推演盘中触发顺序',
      notModeled: '未实现“均价相差过大就不重开、等对方止损后再双开”的主观分支，也未实现额外止损',
    },
    dataRange: {
      kline1h: h1.length ? `${beijingDateTime(h1[0].t)} ~ ${beijingDateTime(h1[h1.length - 1].t + 3600000)}（北京时间）` : null,
      kline15m: m15.length ? `${beijingDateTime(m15[0].t)} ~ ${beijingDateTime(m15[m15.length - 1].t + 900000)}（北京时间）` : null,
      bars1h: h1.length,
      bars15m: m15.length,
      fundingRows: fundingRows.length,
      fundingRange: fundingRows.length
        ? `${beijingDateTime(fundingRows[0].t)} ~ ${beijingDateTime(fundingRows[fundingRows.length - 1].t)}`
        : null,
    },
    defaultScenario: 'tp100_add3',
    defaultResult: defaultScenario,
    precisionCheck,
    scenarios,
    benchmarks: { dailyOnly },
    generatedAtText: beijingDateTime(now),
  };
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(result));

  console.log(`[backtest] 1h period ${result.dataRange.kline1h}, bars=${h1.length}`);
  for (const s of scenarios) {
    console.log(
      `${s.id}: end=${s.endEquity.toFixed(2)} return=${s.returnPct.toFixed(2)}% maxDD=${s.maxDrawdownPct.toFixed(2)}% ` +
        `fees=${s.feesPaid.toFixed(2)} funding=${s.fundingPaid.toFixed(2)} tpResets=${s.takeProfitResets} adds=${s.adds} liq=${s.liquidated}`,
    );
  }
  if (precisionCheck) {
    console.log(
      `[precision 15m] ${precisionCheck.period}: end=${precisionCheck.endEquity} return=${precisionCheck.returnPct}% fees=${precisionCheck.feesPaid} maxDD=${precisionCheck.maxDrawdownPct}% liq=${precisionCheck.liquidated}`,
    );
  }
  console.log(
    `[benchmark daily_only] end=${dailyOnly.endEquity.toFixed(2)} return=${dailyOnly.returnPct.toFixed(2)}% ` +
      `gross=${dailyOnly.grossPnl.toFixed(2)} fees=${dailyOnly.feesPaid.toFixed(2)} funding=${dailyOnly.fundingPaid.toFixed(2)} ` +
      `maxDD=${dailyOnly.maxDrawdownPct.toFixed(2)}% liq=${dailyOnly.liquidated}`,
  );
  for (const s of scenarios) {
    console.log(`  grossPnl ${s.id} = ${s.grossPnl.toFixed(2)}`);
  }
}

main().catch((err) => {
  console.error('[backtest] failed:', err && err.stack ? err.stack : err);
  process.exitCode = 1;
});
