(function () {
  'use strict';

  const API = 'https://api-ct.hotcoin.fit';
  const SYMBOL = 'ETHUSDT';
  const LEVERAGE = 200;
  const DAY_MS = 86400000;
  const SLOTS = [
    { label: '凌晨', range: '00–04' },
    { label: '清晨', range: '04–08' },
    { label: '上午', range: '08–12' },
    { label: '午后', range: '12–16' },
    { label: '傍晚', range: '16–20' },
    { label: '夜间', range: '20–24' },
  ];
  const SLOT_HISTORY_DAYS = 60;

  const state = {
    quote: null,
    meta: { maxLever: LEVERAGE, unitAmount: 0.01, fundingIntervalMinutes: 480 },
    candles: { day: [], h4: [], h1: [] },
    fundingHistory: [],
    history: [],
    backtest: null,
    selected: null,
    snapshotAt: 0,
    live: false,
    liveAttempted: false,
    lastLiveAt: 0,
    lastSlowAt: 0,
  };

  const $ = (id) => document.getElementById(id);

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  function num(v, d) {
    const n = Number(v);
    if (!Number.isFinite(n)) return '--';
    return n.toLocaleString('en-US', { minimumFractionDigits: d == null ? 2 : d, maximumFractionDigits: d == null ? 2 : d });
  }
  function fmtPrice(v) {
    const n = Number(v);
    return Number.isFinite(n) ? '$' + num(n, 2) : '--';
  }
  function signedPct(v, d) {
    let n = Number(v);
    if (!Number.isFinite(n)) return '--';
    const digits = d == null ? 2 : d;
    if (Math.abs(n) < 0.5 * Math.pow(10, -digits)) n = 0;
    const sign = n > 0 ? '+' : n < 0 ? '−' : '';
    return sign + Math.abs(n).toFixed(digits) + '%';
  }
  function plainPct(v, d) {
    const n = Number(v);
    if (!Number.isFinite(n)) return '--';
    return n.toFixed(d == null ? 2 : d) + '%';
  }
  function signedMoney(v) {
    const n = Number(v);
    if (!Number.isFinite(n)) return '--';
    const sign = n > 0 ? '+' : n < 0 ? '−' : '';
    return sign + num(Math.abs(n), 2) + ' USDT';
  }
  function fmtUsd(v) {
    const n = Number(v);
    return Number.isFinite(n) ? num(n, 2) + ' USDT' : '--';
  }
  function fmtCompactUsd(v) {
    const n = Number(v);
    if (!Number.isFinite(n)) return '--';
    if (Math.abs(n) >= 1e8) return (n / 1e8).toFixed(2) + ' 亿 USDT';
    if (Math.abs(n) >= 1e4) return (n / 1e4).toFixed(1) + ' 万 USDT';
    return num(n, 0) + ' USDT';
  }
  function cstDate(ts) {
    return new Date(Number(ts) + 8 * 3600000).toISOString().slice(0, 10);
  }
  function cstTime(ts) {
    return new Date(Number(ts) + 8 * 3600000).toISOString().slice(11, 19);
  }
  function cstDateTime(ts) {
    if (!ts) return '--';
    return new Date(Number(ts) + 8 * 3600000).toISOString().slice(0, 16).replace('T', ' ');
  }
  // Hotcoin 永续 K 线字段顺序：[时间, 最低, 最高, 开盘, 收盘, 成交量(张), 成交额(USDT)]
  function parseCandleRows(rows) {
    if (!Array.isArray(rows)) return [];
    return rows
      .map((r) => ({
        t: Number(r[0]),
        l: Number(r[1]),
        h: Number(r[2]),
        o: Number(r[3]),
        c: Number(r[4]),
        v: Number(r[5]),
        amount: Number(r[6]),
      }))
      .filter((c) => [c.t, c.l, c.h, c.o, c.c].every(Number.isFinite))
      .sort((a, b) => a.t - b.t);
  }
  function parseFundingRows(rows) {
    if (!Array.isArray(rows)) return [];
    return rows
      .map((r) => ({ t: Number(r.timeIndex != null ? r.timeIndex : r.t), rate: Number(r.feeRate != null ? r.feeRate : r.rate) }))
      .filter((f) => Number.isFinite(f.t) && Number.isFinite(f.rate))
      .sort((a, b) => a.t - b.t);
  }
  function extractEth(list) {
    if (!Array.isArray(list)) return null;
    return (
      list.find(
        (c) =>
          String(c.baseCurrency).toLowerCase() === 'eth' &&
          String(c.targetCurrency).toLowerCase() === 'usdt' &&
          (!c.productType || String(c.productType).toLowerCase() === 'perpetual'),
      ) || null
    );
  }

  async function fetchJson(url, timeoutMs) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs || 15000);
    try {
      const res = await fetch(url, { signal: ctl.signal, cache: 'no-store' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const json = await res.json();
      if (json && json.code !== undefined && Number(json.code) !== 200 && Number(json.code) !== 0) {
        throw new Error('API code=' + json.code + ' ' + (json.msg || ''));
      }
      return json;
    } finally {
      clearTimeout(timer);
    }
  }

  async function loadSnapshot() {
    const s = await fetchJson('data/snapshot.json?ts=' + Date.now());
    state.snapshotAt = Number(s.updatedAt || 0);
    if (s.quote) {
      state.quote = {
        price: Number(s.quote.price),
        mark: Number(s.quote.mark),
        index: Number(s.quote.index),
        funding: Number(s.quote.funding),
        nextFunding: Number(s.quote.nextFunding),
        nextFundingAt: Number(s.quote.nextFundingAt || 0),
        longOiEth: s.quote.longOiEth == null ? null : Number(s.quote.longOiEth),
        shortOiEth: s.quote.shortOiEth == null ? null : Number(s.quote.shortOiEth),
        longOiUsd: s.quote.longOiUsd == null ? null : Number(s.quote.longOiUsd),
        shortOiUsd: s.quote.shortOiUsd == null ? null : Number(s.quote.shortOiUsd),
        oiUsd: s.quote.oiUsd == null ? null : Number(s.quote.oiUsd),
        totalContracts: s.quote.totalContracts == null ? null : Number(s.quote.totalContracts),
        volume24Usd: s.quote.volume24Usd == null ? null : Number(s.quote.volume24Usd),
        high24: s.quote.high24 == null ? null : Number(s.quote.high24),
        low24: s.quote.low24 == null ? null : Number(s.quote.low24),
        fetchedAt: Number(s.quote.t || state.snapshotAt),
      };
    }
    if (s.contract) {
      state.meta = {
        maxLever: Number(s.contract.maxLever || LEVERAGE),
        unitAmount: Number(s.contract.unitAmount || 0.01),
        fundingIntervalMinutes: Number(s.contract.fundingIntervalMinutes || 480),
      };
    }
    if (s.candles) {
      state.candles = {
        day: Array.isArray(s.candles.day) ? s.candles.day : [],
        h4: Array.isArray(s.candles.h4) ? s.candles.h4 : [],
        h1: Array.isArray(s.candles.h1) ? s.candles.h1 : [],
      };
    }
    if (Array.isArray(s.fundingHistory)) state.fundingHistory = parseFundingRows(s.fundingHistory);
  }

  async function loadHistory() {
    try {
      const data = await fetchJson('data/history.json?ts=' + Date.now());
      if (Array.isArray(data)) {
        state.history = data.slice().sort((a, b) => Number(a.t) - Number(b.t));
        renderAll();
      }
    } catch (e) {
      console.warn('history load failed', e);
    }
  }
  async function loadBacktest() {
    try {
      const data = await fetchJson('data/backtest.json?ts=' + Date.now());
      state.backtest = data;
      if (!state.selected) state.selected = data.defaultScenario || (data.scenarios && data.scenarios[0] && data.scenarios[0].id);
      renderStrategy();
    } catch (e) {
      console.warn('backtest load failed', e);
    }
  }

  async function refreshCore() {
    const base = API + '/api/v1/perpetual/public/' + SYMBOL;
    const results = await Promise.allSettled([
      fetchJson(base + '/premiumIndex', 12000),
      fetchJson(base + '/candles?kline=day&size=40&klineType=1', 12000),
      fetchJson(base + '/candles?kline=4hour&size=450&klineType=1', 15000),
      fetchJson(base + '/candles?kline=1hour&size=240&klineType=1', 12000),
    ]);
    const [premR, dayR, h4R, h1R] = results;
    let ok = false;
    if (premR.status === 'fulfilled' && premR.value && premR.value.data) {
      const p = premR.value.data;
      const q = state.quote || {};
      const price = Number(p.lastPrice);
      if (Number.isFinite(price) && price > 0) {
        q.price = price;
        if (Number.isFinite(Number(p.markPrice))) q.mark = Number(p.markPrice);
        if (Number.isFinite(Number(p.indexPrice))) q.index = Number(p.indexPrice);
        if (Number.isFinite(Number(p.lastFeeRate))) q.funding = Number(p.lastFeeRate);
        if (Number.isFinite(Number(p.estimateFeeRate))) q.nextFunding = Number(p.estimateFeeRate);
        if (Number.isFinite(Number(p.totalPosition))) q.totalContracts = Number(p.totalPosition);
        q.fetchedAt = Number(p.time || Date.now());
        state.quote = q;
        ok = true;
      }
    }
    if (dayR.status === 'fulfilled') {
      const c = parseCandleRows(dayR.value.data);
      if (c.length) state.candles.day = c;
    }
    if (h4R.status === 'fulfilled') {
      const c = parseCandleRows(h4R.value.data);
      if (c.length) state.candles.h4 = c;
    }
    if (h1R.status === 'fulfilled') {
      const c = parseCandleRows(h1R.value.data);
      if (c.length) state.candles.h1 = c;
    }
    state.liveAttempted = true;
    if (ok) {
      state.live = true;
      state.lastLiveAt = Date.now();
    } else {
      state.live = false;
    }
    renderAll();
  }

  async function refreshSlow() {
    const base = API + '/api/v1/perpetual/public/' + SYMBOL;
    const results = await Promise.allSettled([
      fetchJson(API + '/api/v1/perpetual/public/contracts', 30000),
      fetchJson(base + '/fee-rate', 15000),
    ]);
    const [cR, fR] = results;
    let changed = false;
    if (cR.status === 'fulfilled') {
      const eth = extractEth(cR.value && cR.value.data);
      if (eth) {
        const q = state.quote || {};
        const toNum = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);
        q.longOiEth = toNum(eth.longOpenInterest);
        q.shortOiEth = toNum(eth.shortOpenInterest);
        q.longOiUsd = toNum(eth.longOpenInterestUsd);
        q.shortOiUsd = toNum(eth.shortOpenInterestUsd);
        q.oiUsd = toNum(eth.openInterestUsd);
        if (toNum(eth.fundingRate) != null) q.funding = toNum(eth.fundingRate);
        if (toNum(eth.nextFundingRate) != null) q.nextFunding = toNum(eth.nextFundingRate);
        if (toNum(eth.nextFundingRateTimestamp)) q.nextFundingAt = toNum(eth.nextFundingRateTimestamp);
        if (toNum(eth.targetVolume) != null) q.volume24Usd = toNum(eth.targetVolume);
        if (toNum(eth.high) != null) q.high24 = toNum(eth.high);
        if (toNum(eth.low) != null) q.low24 = toNum(eth.low);
        if (!q.price && toNum(eth.lastPrice) != null) q.price = toNum(eth.lastPrice);
        const unit = toNum(eth.unitAmount);
        if (unit) state.meta.unitAmount = unit;
        const fi = toNum(eth.fundingIntervalMinutes);
        if (fi) state.meta.fundingIntervalMinutes = fi;
        state.quote = q;
        state.lastSlowAt = Date.now();
        changed = true;
      }
    }
    if (fR.status === 'fulfilled') {
      const rows = parseFundingRows(fR.value && fR.value.data && fR.value.data.rows);
      if (rows.length) {
        state.fundingHistory = rows;
        state.lastSlowAt = Date.now();
        changed = true;
      }
    }
    if (changed) renderAll();
  }

  // ---------- 计算 ----------
  function getTodayContext() {
    const days = state.candles.day || [];
    if (!days.length) return null;
    const now = Date.now();
    const today = cstDate(now);
    let idx = -1;
    for (let i = days.length - 1; i >= 0; i--) {
      if (cstDate(days[i].t) === today) {
        idx = i;
        break;
      }
    }
    const current = idx >= 0 ? days[idx] : days[days.length - 1];
    const prev = idx >= 0 ? days[idx - 1] || null : days[days.length - 2] || null;
    const isToday = idx >= 0;
    const price = state.quote && Number.isFinite(state.quote.price) ? state.quote.price : current.c;
    const open = current.o;
    const close = price;
    const high = Math.max(current.h, price);
    const low = Math.min(current.l, price);
    const chgPct = ((close - open) / open) * 100;
    const ampPct = ((high - low) / open) * 100;
    const bodyPct = ((close - open) / open) * 100;
    const range = high - low;
    const bodyRatio = range > 0 ? Math.abs(close - open) / range : 0;
    const dir = close > open ? '阳线' : close < open ? '阴线' : '平盘';
    const tone = close > open ? 'bull' : close < open ? 'bear' : 'neutral';
    let prevDir = null;
    if (prev) {
      prevDir = prev.c > prev.o ? '阳线' : prev.c < prev.o ? '阴线' : '平盘';
    }
    return { now, today, current, prev, isToday, price, open, close, high, low, chgPct, ampPct, bodyPct, bodyRatio, dir, tone, prevDir };
  }

  function byDateH4() {
    const map = new Map();
    for (const b of state.candles.h4 || []) {
      const d = cstDate(b.t);
      const cstMs = ((b.t + 8 * 3600000) % DAY_MS + DAY_MS) % DAY_MS;
      const idx = Math.floor(cstMs / (4 * 3600000));
      if (idx < 0 || idx > 5) continue;
      if (!map.has(d)) map.set(d, new Array(6).fill(null));
      map.get(d)[idx] = b;
    }
    return map;
  }

  function computeSessions() {
    const map = byDateH4();
    if (!map.size) return null;
    const now = Date.now();
    const today = cstDate(now);
    const days = Array.from(map.keys()).sort();
    const histDates = days.filter((d) => d < today);
    const histRecent = histDates.slice(-SLOT_HISTORY_DAYS);
    const stats = SLOTS.map((s, i) => ({ ...s, i, rets: [], amps: [], vols: [], up: 0 }));
    const highCount = new Array(6).fill(0);
    const lowCount = new Array(6).fill(0);
    let completeDays = 0;
    for (const d of histRecent) {
      const bars = map.get(d) || [];
      const present = bars.filter(Boolean);
      const dayTotal = present.reduce((a, b) => a + (Number(b.amount) || 0), 0) || 1;
      for (let i = 0; i < 6; i++) {
        const b = bars[i];
        if (!b) continue;
        const ret = ((b.c - b.o) / b.o) * 100;
        const amp = ((b.h - b.l) / b.o) * 100;
        const vol = ((Number(b.amount) || 0) / dayTotal) * 100;
        stats[i].rets.push(ret);
        stats[i].amps.push(amp);
        stats[i].vols.push(vol);
        if (ret > 0) stats[i].up += 1;
      }
      if (present.length === 6) {
        completeDays += 1;
        let hi = 0;
        let lo = 0;
        for (let i = 1; i < 6; i++) {
          if (bars[i].h > bars[hi].h) hi = i;
          if (bars[i].l < bars[lo].l) lo = i;
        }
        highCount[hi] += 1;
        lowCount[lo] += 1;
      }
    }
    const statRows = stats.map((s) => ({
      label: s.label,
      range: s.range,
      n: s.rets.length,
      avgRet: s.rets.length ? s.rets.reduce((a, b) => a + b, 0) / s.rets.length : null,
      upRate: s.rets.length ? (s.up / s.rets.length) * 100 : null,
      avgAmp: s.amps.length ? s.amps.reduce((a, b) => a + b, 0) / s.amps.length : null,
      avgVol: s.vols.length ? s.vols.reduce((a, b) => a + b, 0) / s.vols.length : null,
    }));
    const pickTop = (counts) => {
      if (!completeDays) return null;
      let best = 0;
      for (let i = 1; i < 6; i++) if (counts[i] > counts[best]) best = i;
      return { idx: best, label: SLOTS[best].label, range: SLOTS[best].range, pct: (counts[best] / completeDays) * 100, count: counts[best] };
    };
    const todayBars = map.get(today) || [];
    const todaySlots = SLOTS.map((s, i) => {
      const b = todayBars[i];
      if (!b) return { ...s, i, empty: true };
      return {
        ...s,
        i,
        empty: false,
        ret: ((b.c - b.o) / b.o) * 100,
        amp: ((b.h - b.l) / b.o) * 100,
        amount: Number(b.amount) || 0,
      };
    });
    const cstMs = ((now + 8 * 3600000) % DAY_MS + DAY_MS) % DAY_MS;
    const currentSlot = Math.floor(cstMs / (4 * 3600000));
    const todayRows = todaySlots;
    const heatDates = histDates.slice(-6).concat(map.has(today) ? [today] : []);
    const heatRows = heatDates.map((d) => {
      const bars = map.get(d) || [];
      return {
        date: d,
        isToday: d === today,
        cells: SLOTS.map((s, i) => {
          const b = bars[i];
          if (!b) return { empty: true };
          return { ret: ((b.c - b.o) / b.o) * 100, amp: ((b.h - b.l) / b.o) * 100 };
        }),
      };
    });
    return {
      map,
      today,
      currentSlot,
      histCount: histRecent.length,
      completeDays,
      statRows,
      todayRows,
      heatRows,
      highTop: pickTop(highCount),
      lowTop: pickTop(lowCount),
    };
  }

  function emaLast(values, period) {
    if (!values.length) return null;
    const k = 2 / (period + 1);
    let e = values[0];
    for (let i = 1; i < values.length; i++) e = values[i] * k + e * (1 - k);
    return e;
  }

  function computeTrend() {
    const h1 = state.candles.h1 || [];
    if (h1.length < 50) return null;
    const closes = h1.map((c) => c.c);
    const e20 = emaLast(closes, 20);
    const e50 = emaLast(closes, 50);
    const price = state.quote && Number.isFinite(state.quote.price) ? state.quote.price : closes[closes.length - 1];
    let tone = 'neutral';
    let label = '短线走平/交错';
    if (price > e20 && e20 > e50) {
      tone = 'bull';
      label = '短线偏强（多头排列）';
    } else if (price < e20 && e20 < e50) {
      tone = 'bear';
      label = '短线偏弱（空头排列）';
    }
    return { e20, e50, price, tone, label };
  }

  function computeVolumePace() {
    const map = byDateH4();
    if (!map.size) return null;
    const today = cstDate(Date.now());
    const days = Array.from(map.keys()).sort();
    const completed = days.filter((d) => d < today).slice(-7);
    const sums = completed
      .map((d) => (map.get(d) || []).filter(Boolean).reduce((a, b) => a + (Number(b.amount) || 0), 0))
      .filter((v) => v > 0);
    if (!sums.length) return null;
    const avg = sums.reduce((a, b) => a + b, 0) / sums.length;
    const todayAmt = (map.get(today) || []).filter(Boolean).reduce((a, b) => a + (Number(b.amount) || 0), 0);
    const todayStart = new Date(today + 'T00:00:00+08:00').getTime();
    const elapsedFrac = Math.min(1, Math.max(0.01, (Date.now() - todayStart) / DAY_MS));
    const progress = (todayAmt / avg) * 100;
    const pace = (todayAmt / avg) / elapsedFrac;
    const label = pace > 1.15 ? '放量' : pace < 0.85 ? '缩量' : '量能正常';
    return { todayAmt, avg, progress, elapsedPct: elapsedFrac * 100, pace, label, samples: sums.length };
  }

  function computeOiChange() {
    const q = state.quote;
    const hist = state.history || [];
    if (!q || !hist.length) return null;
    const oiNow = Number(q.longOiEth) + Number(q.shortOiEth);
    if (!Number.isFinite(oiNow) || oiNow <= 0) return null;
    const target = Date.now() - 24 * 3600000;
    let best = null;
    let bestDiff = Infinity;
    for (const h of hist) {
      const diff = Math.abs(Number(h.t) - target);
      if (diff < bestDiff) {
        best = h;
        bestDiff = diff;
      }
    }
    if (!best || bestDiff > 6 * 3600000) return null;
    const oldOi = Number(best.longOiEth) + Number(best.shortOiEth);
    if (!Number.isFinite(oldOi) || oldOi <= 0) return null;
    const dOI = ((oiNow - oldOi) / oldOi) * 100;
    const dP = ((q.price - Number(best.price)) / Number(best.price)) * 100;
    let tone = 'neutral';
    let label = '变化不大';
    if (dOI > 1 && dP > 0) {
      tone = 'bull';
      label = '价涨仓增：多头增仓';
    } else if (dOI > 1 && dP < 0) {
      tone = 'bear';
      label = '价跌仓增：空头增仓';
    } else if (dOI < -1 && dP > 0) {
      tone = 'neutral';
      label = '价涨仓减：空头回补，持续性要看新多';
    } else if (dOI < -1 && dP < 0) {
      tone = 'neutral';
      label = '价跌仓减：多头离场，动能减弱';
    }
    return { oldAt: Number(best.t), oldPrice: Number(best.price), dOI, dP, tone, label };
  }

  // ---------- 渲染：顶部状态 ----------
  function renderStatus() {
    const chip = $('liveChip');
    const banner = $('fallbackBanner');
    if (!chip || !banner) return;
    if (state.live) {
      chip.className = 'status-chip is-live';
      chip.innerHTML = '<i></i>实时';
      banner.hidden = true;
    } else if (state.liveAttempted) {
      chip.className = 'status-chip is-snapshot';
      chip.innerHTML = '<i></i>本地快照';
      banner.hidden = false;
      banner.innerHTML =
        '实时接口暂时不可用，当前显示最近一次成功获取的数据（' +
        cstDateTime(state.lastLiveAt || state.snapshotAt || Date.now()) +
        '）。页面每 45 秒会自动重试官方接口。';
    } else {
      chip.className = 'status-chip is-loading';
      chip.innerHTML = '<i></i>连接中';
      banner.hidden = true;
    }
  }

  function renderHero() {
    const q = state.quote;
    const ctx = getTodayContext();
    if (!q) {
      ['price', 'statOpen', 'statHigh', 'statLow', 'statVol24', 'markPrice', 'indexPrice', 'updateAt'].forEach((id) => {
        const el = $(id);
        if (el) el.textContent = '--';
      });
      const chg = $('todayChg');
      if (chg) chg.textContent = '--';
      return;
    }
    $('price').textContent = fmtPrice(q.price);
    const chgEl = $('todayChg');
    if (ctx) {
      chgEl.textContent = '今日 ' + signedPct(ctx.chgPct);
      chgEl.className = 'chg-pill ' + (ctx.chgPct > 0 ? 'up' : ctx.chgPct < 0 ? 'down' : 'flat');
      $('statOpen').textContent = fmtPrice(ctx.open);
      $('statHigh').textContent = fmtPrice(ctx.high);
      $('statLow').textContent = fmtPrice(ctx.low);
    } else {
      chgEl.textContent = '--';
      chgEl.className = 'chg-pill';
      ['statOpen', 'statHigh', 'statLow'].forEach((id) => ($(id).textContent = '--'));
    }
    $('statVol24').textContent = fmtCompactUsd(q.volume24Usd);
    $('markPrice').textContent = fmtPrice(q.mark);
    $('indexPrice').textContent = fmtPrice(q.index);
    $('updateAt').textContent = cstTime(state.lastLiveAt || state.snapshotAt || q.fetchedAt || Date.now());
  }

  // ---------- 渲染：日线规则 ----------
  function renderRule() {
    const el = $('ruleBody');
    if (!el) return;
    const ctx = getTodayContext();
    if (!ctx) {
      el.innerHTML = '<p class="loading">日线数据加载中…</p>';
      return;
    }
    const isBull = ctx.dir === '阳线';
    const isBear = ctx.dir === '阴线';
    const tone = ctx.tone;
    let ordersHtml = '';
    if (isBull) {
      ordersHtml =
        '<div class="order-tag long"><span>主仓做多</span><b>0.5 ETH</b></div>' +
        '<div class="order-tag short"><span>对冲做空</span><b>0.3 ETH</b></div>';
    } else if (isBear) {
      ordersHtml =
        '<div class="order-tag short"><span>主仓做空</span><b>0.5 ETH</b></div>' +
        '<div class="order-tag long"><span>对冲做多</span><b>0.3 ETH</b></div>';
    } else {
      ordersHtml = '<div class="order-tag flat"><span>平盘，按你的规则不新开方向</span><b>观望</b></div>';
    }
    const prevLine = ctx.prev
      ? '上一根已收盘日线：<b>' + esc(ctx.prevDir) + '</b>（' + signedPct(((ctx.prev.c - ctx.prev.o) / ctx.prev.o) * 100) + '）'
      : '';
    const marginMain = (0.5 * ctx.price) / LEVERAGE;
    const marginHedge = (0.3 * ctx.price) / LEVERAGE;
    el.innerHTML =
      '<div class="rule-banner ' +
      tone +
      '">' +
      '<div class="rule-line"><span class="tag-soft">' +
      (ctx.isToday ? '今日日线 · 进行中' : '最新日线') +
      '</span><strong>' +
      esc(ctx.dir) +
      '</strong><span class="rule-chg ' +
      (ctx.chgPct > 0 ? 'up' : ctx.chgPct < 0 ? 'down' : 'flat') +
      '">' +
      signedPct(ctx.chgPct) +
      '</span></div>' +
      '<div class="rule-orders">' +
      ordersHtml +
      '</div>' +
      '</div>' +
      '<div class="ohlc-grid">' +
      '<div><span>今日开盘</span><b>' +
      fmtPrice(ctx.open) +
      '</b></div>' +
      '<div><span>今日最高</span><b>' +
      fmtPrice(ctx.high) +
      '</b></div>' +
      '<div><span>今日最低</span><b>' +
      fmtPrice(ctx.low) +
      '</b></div>' +
      '<div><span>现价</span><b>' +
      fmtPrice(ctx.close) +
      '</b></div>' +
      '</div>' +
      '<div class="rule-meta">' +
      '<span>日线实体占振幅 <b>' +
      plainPct(ctx.bodyRatio * 100, 0) +
      '</b></span><span>今日振幅 <b>' +
      plainPct(ctx.ampPct, 2) +
      '</b></span><span>200x 参考保证金：0.5 ETH ≈ ' +
      fmtPrice(marginMain) +
      '，0.3 ETH ≈ ' +
      fmtPrice(marginHedge) +
      '</span>' +
      '</div>' +
      (prevLine ? '<p class="rule-prev">' + prevLine + '</p>' : '') +
      '<p class="rule-note">日线还没收盘，现在的阳线/阴线随时可能翻面。按你的规则，阳线定“主多 + 对冲空”，阴线反过来；回测里为了可计算，用的是<b>上一根已收盘日线</b>来决定新一天的方向。</p>';
  }

  // ---------- 渲染：分时段 ----------
  function slotRowHtml(slot, maxAbs, currentSlot, isToday) {
    if (slot.empty) {
      return (
        '<div class="slot-row is-empty' +
        (isToday && slot.i === currentSlot ? ' is-current' : '') +
        '">' +
        '<div class="slot-name"><b>' +
        slot.label +
        '</b><span>' +
        slot.range +
        '</span></div>' +
        '<div class="slot-bar"><span class="slot-zero"></span></div>' +
        '<div class="slot-val"><b class="flat">—</b><span>未到</span></div>' +
        '</div>'
      );
    }
    const ret = slot.ret;
    const pct = maxAbs > 0 ? Math.min(50, (Math.abs(ret) / maxAbs) * 50) : 0;
    const tone = ret > 0 ? 'up' : ret < 0 ? 'down' : 'flat';
    const fillStyle = ret >= 0 ? 'left:50%;width:' + pct + '%' : 'right:50%;width:' + pct + '%';
    const isCurrent = isToday && slot.i === currentSlot;
    return (
      '<div class="slot-row' +
      (isCurrent ? ' is-current' : '') +
      '">' +
      '<div class="slot-name"><b>' +
      slot.label +
      '</b><span>' +
      slot.range +
      '</span>' +
      (isCurrent ? '<em>进行中</em>' : '') +
      '</div>' +
      '<div class="slot-bar"><span class="slot-zero"></span><i class="' +
      tone +
      '" style="' +
      fillStyle +
      '"></i></div>' +
      '<div class="slot-val"><b class="' +
      tone +
      '">' +
      signedPct(ret) +
      '</b><span>振幅 ' +
      plainPct(slot.amp, 2) +
      '</span></div>' +
      '</div>'
    );
  }

  function renderSessions() {
    const el = $('sessionsBody');
    if (!el) return;
    const s = computeSessions();
    if (!s) {
      el.innerHTML = '<p class="loading">4 小时 K 线加载中…</p>';
      return;
    }
    const presentToday = s.todayRows.filter((x) => !x.empty);
    const maxAbs = Math.max(0.5, ...presentToday.map((x) => Math.abs(x.ret)));
    const todayHtml = s.todayRows.map((r) => slotRowHtml(r, maxAbs, s.currentSlot, true)).join('');

    const heatHeader =
      '<div class="heat-row heat-head"><div class="heat-date">日期</div>' +
      SLOTS.map((slot) => '<div class="heat-cell">' + slot.range.replace('–', '<br>') + '</div>').join('') +
      '</div>';
    const heatRows = s.heatRows
      .map((row) => {
        const cells = row.cells
          .map((c, i) => {
            if (c.empty) return '<div class="heat-cell flat" title="未到">—</div>';
            const mag = Math.min(1, Math.abs(c.ret) / 1.2);
            let lvl = 1;
            if (mag > 0.7) lvl = 4;
            else if (mag > 0.45) lvl = 3;
            else if (mag > 0.2) lvl = 2;
            const cls = c.ret > 0 ? 'up-' + lvl : c.ret < 0 ? 'down-' + lvl : 'flat';
            const title = row.date + ' ' + SLOTS[i].range + '：' + signedPct(c.ret) + '，振幅 ' + plainPct(c.amp);
            return '<div class="heat-cell ' + cls + '" title="' + esc(title) + '">' + signedPct(c.ret, 2) + '</div>';
          })
          .join('');
        const label = row.isToday ? '今日' : row.date.slice(5);
        return '<div class="heat-row' + (row.isToday ? ' is-today' : '') + '"><div class="heat-date">' + label + '</div>' + cells + '</div>';
      })
      .join('');

    const statsRows = s.statRows
      .map(
        (r) =>
          '<tr><td><b>' +
          r.label +
          '</b><span class="cell-sub">' +
          r.range +
          '</span></td><td class="' +
          (r.avgRet > 0 ? 'up' : r.avgRet < 0 ? 'down' : 'flat') +
          '">' +
          (r.avgRet == null ? '—' : signedPct(r.avgRet)) +
          '</td><td>' +
          (r.upRate == null ? '—' : plainPct(r.upRate, 0)) +
          '</td><td>' +
          (r.avgAmp == null ? '—' : plainPct(r.avgAmp, 2)) +
          '</td><td>' +
          (r.avgVol == null ? '—' : plainPct(r.avgVol, 1)) +
          '</td></tr>',
      )
      .join('');
    const insight =
      s.completeDays > 0 && s.highTop && s.lowTop
        ? '过去 ' +
          s.completeDays +
          ' 个完整交易日里，日内最高点最常出现在 <b>' +
          s.highTop.label +
          '（' +
          s.highTop.range +
          '，' +
          plainPct(s.highTop.pct, 0) +
          '）</b>，最低点最常出现在 <b>' +
          s.lowTop.label +
          '（' +
          s.lowTop.range +
          '，' +
          plainPct(s.lowTop.pct, 0) +
          '）</b>。这是历史时段规律，不是明天的保证。'
        : '历史样本还不够，时段规律会在数据积累后显示。';
    el.innerHTML =
      '<div class="subhead"><h3>今日节奏</h3><span class="sub-note">' +
      s.today +
      ' · 北京时间</span></div>' +
      '<div class="slot-list">' +
      todayHtml +
      '</div>' +
      '<p class="legend-line"><span class="dot up"></span>涨（绿） <span class="dot down"></span>跌（红） · 柱子从中间向两边表示该时段涨跌幅，当前时段可能还没走完。</p>' +
      '<h3 class="chart-title">近 7 个交易日 · 时段热力图</h3>' +
      '<div class="heatmap">' +
      heatHeader +
      heatRows +
      '</div>' +
      '<h3 class="chart-title">过去 ' +
      s.histCount +
      ' 个交易日 · 同时段统计</h3>' +
      '<div class="table-wrap"><table class="stats-table"><thead><tr><th>时段</th><th>平均涨跌</th><th>上涨概率</th><th>平均振幅</th><th>成交占比</th></tr></thead><tbody>' +
      statsRows +
      '</tbody></table></div>' +
      '<p class="insight-box">' +
      insight +
      '</p>' +
      '<p class="helper-line">平均涨跌只是这 ' +
      s.histCount +
      ' 天同一时段的算术平均；上涨概率 = 上涨时段数 ÷ 统计天数。振幅 =（最高 − 最低）÷ 开盘。成交占比 = 该时段成交额 ÷ 当日 6 个时段成交额合计。</p>';
  }

  // ---------- 渲染：多空体检 ----------
  function evidenceHtml(items) {
    return (
      '<ul class="evidence">' +
      items
        .map(
          (it) =>
            '<li class="evidence-item ' +
            it.tone +
            '">' +
            '<span class="ev-dot"></span>' +
            '<div class="ev-body"><div class="ev-head"><b>' +
            it.name +
            '</b><em class="ev-tag">' +
            it.tag +
            '</em></div><p>' +
            it.text +
            '</p></div></li>',
        )
        .join('') +
      '</ul>'
    );
  }

  function renderPower() {
    const el = $('powerBody');
    if (!el) return;
    const ctx = getTodayContext();
    const q = state.quote;
    if (!ctx || !q) {
      el.innerHTML = '<p class="loading">多空数据加载中…</p>';
      return;
    }
    const items = [];
    // 1. 日线主信号
    items.push({
      name: '日线方向（主规则）',
      tone: ctx.tone,
      tag: ctx.isToday ? '进行中日线' : '最新日线',
      core: true,
      text:
        '今日开盘 ' +
        fmtPrice(ctx.open) +
        ' → 现价 ' +
        fmtPrice(ctx.close) +
        '，目前是 <b>' +
        ctx.dir +
        '</b>（' +
        signedPct(ctx.chgPct) +
        '）。按你定的规则，' +
        (ctx.dir === '阳线' ? '多头是主方向，空头仓位只做对冲。' : ctx.dir === '阴线' ? '空头是主方向，多头仓位只做对冲。' : '多空打平，先观察。'),
    });
    // 2. 日线实体
    let bodyTone = 'neutral';
    let bodyTag = '信号弱';
    let bodyText = '';
    if (ctx.bodyRatio >= 0.6) {
      bodyTone = ctx.tone;
      bodyTag = '实体饱满';
      bodyText = '日线实体占今日振幅 ' + plainPct(ctx.bodyRatio * 100, 0) + '，方向比较干脆；上影线或下影线不长，说明盘中分歧不算大。';
    } else if (ctx.bodyRatio >= 0.3) {
      bodyTone = ctx.tone;
      bodyTag = '信号中等';
      bodyText = '日线实体占今日振幅 ' + plainPct(ctx.bodyRatio * 100, 0) + '，有一定方向感，但影线也不短，追单要留余地。';
    } else {
      bodyTone = 'neutral';
      bodyTag = '十字/长影';
      bodyText = '日线实体只占今日振幅 ' + plainPct(ctx.bodyRatio * 100, 0) + '，像十字星或长影线，多空分歧大，方向信号偏弱。';
    }
    items.push({ name: '日线实体强度', tone: bodyTone, tag: bodyTag, text: bodyText });
    // 3. 1 小时结构
    const trend = computeTrend();
    if (trend) {
      const above = trend.price > trend.e20;
      items.push({
        name: '1 小时短线结构',
        tone: trend.tone,
        tag: trend.tone === 'bull' ? '偏多' : trend.tone === 'bear' ? '偏空' : '中性',
        text:
          '现价 ' +
          fmtPrice(trend.price) +
          (above ? ' 高于 ' : ' 低于 ') +
          '20 小时均线 ' +
          fmtPrice(trend.e20) +
          '，20 小时均线' +
          (trend.e20 > trend.e50 ? '在' : '低于') +
          ' 50 小时均线 ' +
          fmtPrice(trend.e50) +
          '，' +
          trend.label +
          '。它比日线灵敏，但更容易被短线噪音带着走。',
      });
    } else {
      items.push({ name: '1 小时短线结构', tone: 'neutral', tag: '样本不足', text: '1 小时 K 线数量不够，暂时算不出均线结构。' });
    }
    // 4. 资金费率
    const fr = q.funding;
    let frTone = 'neutral';
    let frTag = '中性';
    let frText = '';
    if (Number.isFinite(fr)) {
      const frPct = fr * 100;
      const extreme = Math.abs(fr) >= 0.0003;
      if (fr > 0.00001) {
        frTone = 'bull';
        frTag = extreme ? '偏多但拥挤' : '温和偏多';
        frText = '本期资金费率 ' + frPct.toFixed(4) + '%（年化约 ' + (fr * 3 * 365 * 100).toFixed(1) + '%）。正数代表多头付钱给空头，说明多头更愿意付费持仓；' + (extreme ? '费率偏高，多头拥挤，回撤风险也要防。' : '情绪略偏多，但不算极端。');
      } else if (fr < -0.00001) {
        frTone = 'bear';
        frTag = extreme ? '偏空但拥挤' : '温和偏空';
        frText = '本期资金费率 ' + frPct.toFixed(4) + '%（年化约 ' + (fr * 3 * 365 * 100).toFixed(1) + '%）。负数代表空头付钱给多头，说明空头更愿意付费持仓；' + (extreme ? '费率偏低，空头拥挤，反弹风险也要防。' : '情绪略偏空，但不算极端。');
      } else {
        frText = '本期资金费率接近 0，多空谁也不愿多付钱，情绪比较均衡。';
      }
    } else {
      frText = '资金费率数据暂缺。';
    }
    items.push({ name: '资金费率情绪', tone: frTone, tag: frTag, text: frText });
    // 5. 多空持仓比
    const longOi = Number(q.longOiEth);
    const shortOi = Number(q.shortOiEth);
    if (Number.isFinite(longOi) && Number.isFinite(shortOi) && longOi > 0 && shortOi > 0) {
      const ratio = longOi / shortOi;
      const rTone = ratio > 1.05 ? 'bull' : ratio < 0.95 ? 'bear' : 'neutral';
      const rTag = ratio > 1.05 ? '多头持仓更多' : ratio < 0.95 ? '空头持仓更多' : '多空接近';
      items.push({
        name: '多空持仓比',
        tone: rTone,
        tag: rTag,
        text:
          'Hotcoin 公开接口显示：多头持仓 ' +
          num(longOi, 1) +
          ' ETH，空头持仓 ' +
          num(shortOi, 1) +
          ' ETH，多 / 空 = ' +
          ratio.toFixed(2) +
          '。比值大于 1 表示多头持仓更多，小于 1 表示空头持仓更多；但大户常用空单对冲现货，空头持仓多不等于一定会跌。',
      });
    } else {
      items.push({ name: '多空持仓比', tone: 'neutral', tag: '数据缺失', text: '多空持仓数据暂时缺失，无法计算。' });
    }
    // 6. 成交量
    const vol = computeVolumePace();
    if (vol) {
      items.push({
        name: '成交量',
        tone: 'neutral',
        tag: vol.label,
        text:
          '今日（北京时间）成交额约 ' +
          fmtCompactUsd(vol.todayAmt) +
          '，约为近 ' +
          vol.samples +
          ' 日全天均值的 ' +
          plainPct(vol.progress, 0) +
          '，而时间已过去 ' +
          plainPct(vol.elapsedPct, 0) +
          '。按时间折算属于「' +
          vol.label +
          '」；放量代表分歧/参与度增加，不单独代表涨跌方向。',
      });
    } else {
      items.push({ name: '成交量', tone: 'neutral', tag: '数据不足', text: '成交额历史样本不足，暂时算不出量能进度。' });
    }
    // 7. 持仓量变化（来自本页每 4 小时快照）
    const oi = computeOiChange();
    if (oi) {
      items.push({
        name: '持仓量变化（约 24h）',
        tone: oi.tone,
        tag: oi.label.split('：')[0],
        text:
          '持仓量（多头 + 空头，ETH 计）较 ' +
          cstDateTime(oi.oldAt) +
          ' 约变化 ' +
          signedPct(oi.dOI) +
          '，同期价格 ' +
          signedPct(oi.dP) +
          '。' +
          oi.label +
          '。持仓量是用本页定时快照与 24 小时前对比，样本还短时会不显示。',
      });
    } else {
      items.push({
        name: '持仓量变化（约 24h）',
        tone: 'neutral',
        tag: '样本积累中',
        text: '24 小时持仓量对比需要本页积累至少约 24 小时的历史快照；定时任务每 4 小时记录一次，暂时还没有可比数据。',
      });
    }
    const supporting = items.filter((i) => !i.core);
    const bull = supporting.filter((i) => i.tone === 'bull').length;
    const bear = supporting.filter((i) => i.tone === 'bear').length;
    const neutral = supporting.filter((i) => i.tone === 'neutral').length;
    const mainLabel = ctx.tone === 'bull' ? '多头占上风' : ctx.tone === 'bear' ? '空头占上风' : '多空拉锯';
    const sub =
      '辅助证据：偏多 ' +
      bull +
      ' 项 · 偏空 ' +
      bear +
      ' 项 · 中性 ' +
      neutral +
      ' 项。' +
      (ctx.isToday ? '日线仍在进行中，收盘前方向可能翻转。' : '');
    el.innerHTML =
      '<div class="verdict ' +
      ctx.tone +
      '">' +
      '<div class="verdict-label">日线主规则：' +
      ctx.dir +
      '</div>' +
      '<div class="verdict-main">' +
      mainLabel +
      '</div>' +
      '<div class="verdict-sub">' +
      sub +
      '</div>' +
      '</div>' +
      evidenceHtml(items) +
      '<p class="helper-line">交易所不会公布谁在控盘，这里的「占上风」是价格、资金费率、持仓与成交的合起来看，不是预测，也不是交易信号。主规则只看日线阴阳；辅助项只是让你知道这个日线信号背后是“顺风”还是“逆风”。</p>';
  }

  // ---------- 渲染：资金费率 ----------
  function sparkSvg(hist) {
    const rows = (hist || []).slice(-100);
    if (rows.length < 2) return '<svg viewBox="0 0 340 80" class="spark-svg" role="img" aria-label="资金费率历史"></svg>';
    const w = 340;
    const h = 80;
    const padL = 8;
    const padR = 8;
    const padT = 10;
    const padB = 14;
    const vals = rows.map((r) => r.rate);
    let min = Math.min(...vals, 0);
    let max = Math.max(...vals, 0);
    if (max - min < 1e-7) {
      max += 1e-5;
      min -= 1e-5;
    }
    const x = (i) => padL + (i / (rows.length - 1)) * (w - padL - padR);
    const y = (v) => padT + (1 - (v - min) / (max - min)) * (h - padT - padB);
    const path = rows.map((r, i) => (i ? 'L' : 'M') + x(i).toFixed(1) + ',' + y(r.rate).toFixed(1)).join(' ');
    const zeroY = y(0).toFixed(1);
    const last = rows[rows.length - 1];
    return (
      '<svg viewBox="0 0 340 80" class="spark-svg" role="img" aria-label="近 ' +
      rows.length +
      ' 期资金费率走势">' +
      '<line x1="' +
      padL +
      '" y1="' +
      zeroY +
      '" x2="' +
      (w - padR) +
      '" y2="' +
      zeroY +
      '" stroke="var(--line-strong)" stroke-dasharray="3 4" stroke-width="1"/>' +
      '<path d="' +
      path +
      '" fill="none" stroke="var(--amber)" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>' +
      '<circle cx="' +
      x(rows.length - 1).toFixed(1) +
      '" cy="' +
      y(last.rate).toFixed(1) +
      '" r="3" fill="var(--amber)"/>' +
      '</svg>'
    );
  }

  function renderFunding() {
    const el = $('fundingBody');
    if (!el) return;
    const q = state.quote;
    if (!q) {
      el.innerHTML = '<p class="loading">资金费率加载中…</p>';
      return;
    }
    const hist = state.fundingHistory || [];
    const cur = Number(q.funding);
    const next = Number(q.nextFunding);
    const curPct = Number.isFinite(cur) ? cur * 100 : null;
    const nextPct = Number.isFinite(next) ? next * 100 : null;
    const min = hist.length ? Math.min(...hist.map((x) => x.rate)) : null;
    const max = hist.length ? Math.max(...hist.map((x) => x.rate)) : null;
    const curTone = cur > 0.00001 ? 'up' : cur < -0.00001 ? 'down' : 'flat';
    el.innerHTML =
      '<div class="funding-grid">' +
      '<div class="fund-stat main"><span>本期费率</span><b class="' +
      curTone +
      '">' +
      (curPct == null ? '--' : curPct.toFixed(4) + '%') +
      '</b><small>年化约 ' +
      (Number.isFinite(cur) ? (cur * 3 * 365 * 100).toFixed(1) + '%' : '--') +
      '</small></div>' +
      '<div class="fund-stat"><span>预计下期</span><b>' +
      (nextPct == null ? '--' : nextPct.toFixed(4) + '%') +
      '</b><small>年化约 ' +
      (Number.isFinite(next) ? (next * 3 * 365 * 100).toFixed(1) + '%' : '--') +
      '</small></div>' +
      '<div class="fund-stat"><span>下次结算倒计时</span><b id="fundingCountdown">--</b><small>' +
      cstDateTime(q.nextFundingAt) +
      ' 北京时间</small></div>' +
      '</div>' +
      '<div class="spark-wrap">' +
      sparkSvg(hist) +
      '<div class="spark-caption">近 ' +
      hist.length +
      ' 期走势（每 8 小时一期）' +
      (hist.length ? ' · 最低 ' + (min * 100).toFixed(4) + '% · 最高 ' + (max * 100).toFixed(4) + '%' : '') +
      '</div></div>' +
      '<p class="fund-explain"><b>怎么理解：</b>资金费率为正，多头付钱给空头；为负，空头付钱给多头。它反映多空谁更愿意付费持仓：持续为正通常说明多头情绪更热，持续为负说明空头更热；但极端高/低也可能是拥挤的反向信号。Hotcoin 每 8 小时结算一次（北京时间约 00:00 / 08:00 / 16:00），费率会变，不是固定收益。</p>';
    tickCountdown();
  }

  // ---------- 渲染：策略回测 ----------
  function scenarioLabel(s) {
    if (s.id === 'daily_only') return '每日只换仓（对照）';
    return s.tpPct + '% 止盈 · 加 ' + s.maxAdds + ' 次';
  }
  function equitySvg(points, finalEquity) {
    if (!points || points.length < 2) {
      return '<p class="loading">权益曲线数据不足</p>';
    }
    const w = 360;
    const h = 168;
    const padL = 44;
    const padR = 10;
    const padT = 14;
    const padB = 24;
    const vals = points.map((p) => Number(p.equity));
    const min = 0;
    let max = Math.max(1100, ...vals) * 1.06;
    const n = points.length;
    const x = (i) => padL + (i / (n - 1)) * (w - padL - padR);
    const y = (v) => padT + (1 - (v - min) / (max - min)) * (h - padT - padB);
    const path = points.map((p, i) => (i ? 'L' : 'M') + x(i).toFixed(1) + ',' + y(Number(p.equity)).toFixed(1)).join(' ');
    const area = path + ' L ' + x(n - 1).toFixed(1) + ',' + y(min).toFixed(1) + ' L ' + x(0).toFixed(1) + ',' + y(min).toFixed(1) + ' Z';
    const color = finalEquity >= 1000 ? 'var(--green)' : 'var(--red)';
    const y1000 = y(1000).toFixed(1);
    const lastVal = vals[vals.length - 1];
    return (
      '<svg viewBox="0 0 ' +
      w +
      ' ' +
      h +
      '" class="equity-svg" role="img" aria-label="账户权益曲线">' +
      '<line x1="' +
      padL +
      '" y1="' +
      y1000 +
      '" x2="' +
      (w - padR) +
      '" y2="' +
      y1000 +
      '" stroke="var(--line-strong)" stroke-dasharray="4 4" stroke-width="1"/>' +
      '<path d="' +
      area +
      '" fill="' +
      color +
      '" opacity="0.08"/>' +
      '<path d="' +
      path +
      '" fill="none" stroke="' +
      color +
      '" stroke-width="2.2" stroke-linejoin="round" stroke-linecap="round"/>' +
      '<text x="' +
      (padL - 6) +
      '" y="' +
      (Number(y1000) + 4) +
      '" text-anchor="end" class="chart-text">1000</text>' +
      '<text x="' +
      (padL - 6) +
      '" y="' +
      (y(max) + 4) +
      '" text-anchor="end" class="chart-text">' +
      Math.round(max).toLocaleString('en-US') +
      '</text>' +
      '<text x="' +
      padL +
      '" y="' +
      (h - 6) +
      '" class="chart-text">' +
      points[0].date.slice(5) +
      '</text>' +
      '<text x="' +
      (w - padR) +
      '" y="' +
      (h - 6) +
      '" text-anchor="end" class="chart-text">' +
      points[n - 1].date.slice(5) +
      '</text>' +
      '<circle cx="' +
      x(n - 1).toFixed(1) +
      '" cy="' +
      y(lastVal).toFixed(1) +
      '" r="3" fill="' +
      color +
      '"/>' +
      '</svg>'
    );
  }

  function renderStrategy() {
    const el = $('strategyBody');
    if (!el) return;
    const bt = state.backtest;
    if (!bt) {
      el.innerHTML = '<p class="loading">回测数据加载中…</p>';
      return;
    }
    const all = bt.scenarios ? bt.scenarios.slice() : [];
    if (bt.benchmarks && bt.benchmarks.dailyOnly) all.push(bt.benchmarks.dailyOnly);
    let selected = all.find((s) => s.id === state.selected) || bt.scenarios.find((s) => s.id === bt.defaultScenario) || all[0];
    if (!selected) {
      el.innerHTML = '<p class="loading">回测数据为空</p>';
      return;
    }
    const chips = all
      .map(
        (s) =>
          '<button type="button" class="scenario-chip' +
          (s.id === selected.id ? ' is-active' : '') +
          '" data-id="' +
          esc(s.id) +
          '">' +
          esc(scenarioLabel(s)) +
          '</button>',
      )
      .join('');
    const metric = (label, value, cls) =>
      '<div class="metric"><span>' + label + '</span><b class="' + (cls || '') + '">' + value + '</b></div>';
    const fundingTxt = selected.fundingPaid >= 0 ? '支付 ' + fmtUsd(selected.fundingPaid) : '收到 ' + fmtUsd(Math.abs(selected.fundingPaid));
    const metrics =
      metric('期末权益', fmtUsd(selected.endEquity), selected.endEquity >= 1000 ? 'up' : 'down') +
      metric('区间收益', signedPct(selected.returnPct), selected.returnPct >= 0 ? 'up' : 'down') +
      metric('最大回撤', plainPct(selected.maxDrawdownPct), 'down') +
      metric('手续费合计', fmtUsd(selected.feesPaid)) +
      metric('毛利（未扣费）', signedMoney(selected.grossPnl), selected.grossPnl >= 0 ? 'up' : 'down') +
      metric('资金费净额', fundingTxt) +
      metric('止盈重开次数', String(selected.takeProfitResets || 0)) +
      metric('加仓次数', String(selected.adds || 0));
    const rows = all
      .map(
        (s) =>
          '<tr class="' +
          (s.id === selected.id ? 'is-selected' : '') +
          '"><td><b>' +
          esc(s.id === 'daily_only' ? '每日只换仓' : s.tpPct + '% · 加' + s.maxAdds + '次') +
          '</b>' +
          (s.liquidated ? '<span class="liq-tag">强平</span>' : '') +
          '</td><td class="' +
          (s.endEquity >= 1000 ? 'up' : 'down') +
          '">' +
          num(s.endEquity, 0) +
          '</td><td class="' +
          (s.returnPct >= 0 ? 'up' : 'down') +
          '">' +
          signedPct(s.returnPct) +
          '</td><td>' +
          plainPct(s.maxDrawdownPct) +
          '</td><td>' +
          num(s.feesPaid, 0) +
          '</td></tr>',
      )
      .join('');
    const def = bt.scenarios.find((s) => s.id === bt.defaultScenario) || selected;
    const bench = bt.benchmarks && bt.benchmarks.dailyOnly;
    let insight = '';
    if (def) {
      const curve = def.equityCurve || [];
      const liquidatedAt = curve.length ? curve[curve.length - 1].date : def.endDate;
      if (def.liquidated) {
        insight +=
          '<p><b>主情景（100% 止盈 · 最多加 3 次）</b>：' +
          esc(def.startDate || '') +
          ' 开始，按机械规则持续执行，约在 ' +
          esc(liquidatedAt || '') +
          ' 被强平，权益从 1000 USDT 归零。期间手续费合计约 <b>' +
          num(def.feesPaid, 0) +
          ' USDT</b>，而毛利（未扣费）约 ' +
          signedMoney(def.grossPnl) +
          '。也就是说，拖垮账户的主要不是行情本身，而是高频触发的手续费。</p>';
      } else {
        insight +=
          '<p><b>主情景（100% 止盈 · 最多加 3 次）</b>：' +
          esc(def.startDate || '') +
          ' 至 ' +
          esc(def.endDate || '') +
          '，期末权益 <b>' +
          fmtUsd(def.endEquity) +
          '</b>（' +
          signedPct(def.returnPct) +
          '），最大回撤 ' +
          plainPct(def.maxDrawdownPct) +
          '；手续费合计约 <b>' +
          num(def.feesPaid, 0) +
          ' USDT</b>，毛利（未扣费）约 ' +
          signedMoney(def.grossPnl) +
          '。</p>';
      }
    }
    if (bench) {
      insight +=
        '<p><b>对照：每日只换仓、不做盘中触发</b>：期末权益 ' +
        fmtUsd(bench.endEquity) +
        '（' +
        signedPct(bench.returnPct) +
        '），手续费约 ' +
        num(bench.feesPaid, 0) +
        ' USDT，毛利约 ' +
        signedMoney(bench.grossPnl) +
        '。这说明在这段时间里，日线追涨杀跌本身和每日换仓手续费也是一笔明显拖累。</p>';
    }
    if (bt.precisionCheck) {
      insight +=
        '<p><b>精度复核</b>：同样的 100% 止盈 + 3 次加仓规则，用 ' +
        esc(bt.precisionCheck.kline || '15min') +
        ' K 线只看 ' +
        esc(bt.precisionCheck.period || '') +
        '，期末权益 ' +
        fmtUsd(bt.precisionCheck.endEquity) +
        '（' +
        signedPct(bt.precisionCheck.returnPct) +
        '）。和 1 小时 K 线的粗算会有差别，说明“盘中先触发哪一个”的假设对结果有影响。</p>';
    }
    const A = bt.assumptions || {};
    const assumptionList = [
      ['回测区间', (def && def.startDate ? def.startDate + ' ~ ' + (def.endDate || '') : '') + '（1 小时 K 线，' + (bt.dataRange && bt.dataRange.bars1h ? bt.dataRange.bars1h : '') + ' 根）'],
      ['方向规则', A.direction],
      ['止盈重开', A.takeProfit],
      ['亏损加仓', A.addRule],
      ['手续费', A.feeMode],
      ['资金费', A.funding],
      ['强平近似', '全仓权益 ≤ 持仓名义价值 × 0.3%（200x 档维持保证金率）视为强平'],
      ['盘中路径', A.intrabarPath],
      ['没有建模的部分', A.notModeled],
      ['数据来源', bt.source],
    ]
      .filter((x) => x[1])
      .map((x) => '<li><b>' + esc(x[0]) + '：</b>' + esc(x[1]) + '</li>')
      .join('');
    el.innerHTML =
      '<div class="rule-recap">' +
      '<div class="recap-title">先把你的规则翻译成机械步骤</div>' +
      '<ol>' +
      '<li><b>看日线：</b>阳线 → 多 0.5 ETH + 空 0.3 ETH；阴线 → 空 0.5 ETH + 多 0.3 ETH。200x、全仓，账户 1000 USDT。</li>' +
      '<li><b>止盈那一边：</b>单腿收益率达到止盈线（100% / 200% / 300% 分别测算）就平掉，再按同样的数量和当时价格原地开回来。</li>' +
      '<li><b>亏钱那一边：</b>收益率 ≤ −100% 时加 0.1 ETH，最多加 2 或 3 次，加完后不再追加；每次加仓会重算这一腿的均价。</li>' +
      '<li><b>回测中的每日重置：</b>北京时间 00:00，用刚收盘的上一根日线定方向，先把旧仓全平再按 0.5 / 0.3 双开；这是为了能统一计算做的假设。</li>' +
      '</ol>' +
      '</div>' +
      '<div class="scenario-chips">' +
      chips +
      '</div>' +
      '<div class="chart-card"><div class="chart-head"><span>账户权益曲线</span><span class="chart-legend"><i></i>' + esc(scenarioLabel(selected)) + '</span></div>' +
      equitySvg(selected.equityCurve, selected.endEquity) +
      '</div>' +
      '<div class="metric-grid">' +
      metrics +
      '</div>' +
      '<h3 class="chart-title">不同档位对比</h3>' +
      '<div class="table-wrap"><table class="stats-table compare-table"><thead><tr><th>档位</th><th>期末权益</th><th>区间收益</th><th>最大回撤</th><th>手续费</th></tr></thead><tbody>' +
      rows +
      '</tbody></table></div>' +
      '<div class="insight-box strategy-insight">' +
      insight +
      '</div>' +
      '<details class="assumptions"><summary>查看回测口径与假设（很重要）</summary><ul>' +
      assumptionList +
      '</ul></details>' +
      '<p class="disclaimer-mini">回测只用于理解规则特性，不代表未来收益，也不等于你的实盘结果。你原规则里的“均价相差过大就不重开、等另一方止损后再双开”和“看情况加仓”属于主观判断，本回测没有建模。真实交易还有滑点、盘口深度、强平引擎差异等。拿真钱之前，请先用极小仓位或模拟盘验证。</p>';
    el.querySelectorAll('.scenario-chip').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.selected = btn.getAttribute('data-id');
        renderStrategy();
      });
    });
  }

  // ---------- 倒计时 ----------
  function tickCountdown() {
    const el = document.getElementById('fundingCountdown');
    if (!el) return;
    const target = state.quote && Number(state.quote.nextFundingAt);
    if (!target) {
      el.textContent = '--';
      return;
    }
    const ms = target - Date.now();
    if (ms <= 0) {
      el.textContent = '结算中';
      return;
    }
    const hh = Math.floor(ms / 3600000);
    const mm = Math.floor((ms % 3600000) / 60000);
    const ss = Math.floor((ms % 60000) / 1000);
    el.textContent = String(hh).padStart(2, '0') + ':' + String(mm).padStart(2, '0') + ':' + String(ss).padStart(2, '0');
  }

  function renderAll() {
    renderStatus();
    renderHero();
    renderRule();
    renderSessions();
    renderPower();
    renderFunding();
    renderStrategy();
    tickCountdown();
  }

  async function init() {
    try {
      await loadSnapshot();
    } catch (e) {
      console.warn('snapshot load failed', e);
    }
    renderAll();
    refreshCore().catch((e) => console.warn('core refresh failed', e));
    refreshSlow().catch((e) => console.warn('slow refresh failed', e));
    loadHistory();
    loadBacktest();
    setInterval(() => {
      if (!document.hidden) refreshCore().catch((e) => console.warn('core refresh failed', e));
    }, 45000);
    setInterval(() => {
      if (!document.hidden) refreshSlow().catch((e) => console.warn('slow refresh failed', e));
    }, 10 * 60 * 1000);
    setInterval(tickCountdown, 1000);
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) {
        refreshCore().catch((e) => console.warn('core refresh failed', e));
        if (Date.now() - (state.lastSlowAt || 0) > 10 * 60 * 1000) refreshSlow().catch((e) => console.warn('slow refresh failed', e));
      }
    });
  }

  init();
})();
