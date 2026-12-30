(function () {
  'use strict';

  const API = 'https://api-ct.hotcoin.fit';
  const SYMBOL = 'ETHUSDT';
  const DAY_MS = 86400000;
  const FNG_URL = 'https://api.alternative.me/fng/?limit=8';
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
    meta: { unitAmount: 0.01, fundingIntervalMinutes: 480 },
    candles: { h4: [], h1: [] },
    fundingHistory: [],
    history: [],
    fearGreed: [],
    flowRecent: null,
    snapshotAt: 0,
    live: false,
    liveAttempted: false,
    lastLiveAt: 0,
    lastH1At: 0,
    lastH4At: 0,
    lastContractsAt: 0,
    lastFundingAt: 0,
    lastFngAt: 0,
    lastHistoryAt: 0,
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
  function fmtSignedPrice(v) {
    const n = Number(v);
    if (!Number.isFinite(n)) return '--';
    const sign = n > 0 ? '+' : n < 0 ? '−' : '';
    return sign + '$' + Math.abs(n).toFixed(2);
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
  function cstShort(ts) {
    return new Date(Number(ts) + 8 * 3600000).toISOString().slice(5, 16).replace('T', ' ');
  }
  function clamp(v, lo, hi) {
    return Math.min(hi, Math.max(lo, v));
  }
  function toneClass(t) {
    return t === 'bull' ? 'up' : t === 'bear' ? 'down' : 'flat';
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
  function parseFngArray(arr) {
    if (!Array.isArray(arr)) return [];
    return arr
      .map((r) => ({
        t: Number(r.t != null ? r.t : Number(r.timestamp) * 1000),
        value: Number(r.value),
        label: String(r.label || r.value_classification || ''),
      }))
      .filter((x) => Number.isFinite(x.t) && Number.isFinite(x.value))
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
        fetchedAt: Number(s.quote.t || state.snapshotAt),
      };
    }
    if (s.contract) {
      state.meta = {
        unitAmount: Number(s.contract.unitAmount || 0.01),
        fundingIntervalMinutes: Number(s.contract.fundingIntervalMinutes || 480),
      };
    }
    if (s.candles) {
      state.candles = {
        h4: Array.isArray(s.candles.h4) ? s.candles.h4 : [],
        h1: Array.isArray(s.candles.h1) ? s.candles.h1 : [],
      };
    }
    if (Array.isArray(s.fundingHistory)) state.fundingHistory = parseFundingRows(s.fundingHistory);
    if (Array.isArray(s.fearGreed)) state.fearGreed = parseFngArray(s.fearGreed);
  }

  // ---------- 实时数据刷新 ----------
  function parseFills(rows) {
    const list = rows
      .map((r) => ({ p: Number(r[0]), v: Number(r[1]), dir: String(r[2]), t: Number(r[3]) }))
      .filter((x) => Number.isFinite(x.p) && Number.isFinite(x.v) && Number.isFinite(x.t));
    if (!list.length) return null;
    const buyContracts = list.filter((x) => x.dir === 'long').reduce((a, x) => a + x.v, 0);
    const sellContracts = list.filter((x) => x.dir === 'short').reduce((a, x) => a + x.v, 0);
    const unit = Number(state.meta.unitAmount) || 0.01;
    const total = buyContracts + sellContracts;
    const times = list.map((x) => x.t);
    return {
      fetchedAt: Date.now(),
      rows: list.length,
      spanSec: Math.max(0, (Math.max(...times) - Math.min(...times)) / 1000),
      buyEth: buyContracts * unit,
      sellEth: sellContracts * unit,
      buyShare: total > 0 ? buyContracts / total : null,
    };
  }

  async function refreshQuoteAndFills() {
    const base = API + '/api/v1/perpetual/public/' + SYMBOL;
    const results = await Promise.allSettled([
      fetchJson(base + '/premiumIndex', 12000),
      fetchJson(base + '/fills', 12000),
    ]);
    const [pR, fR] = results;
    let ok = false;
    if (pR.status === 'fulfilled' && pR.value && pR.value.data) {
      const p = pR.value.data;
      const q = state.quote || {};
      const price = Number(p.lastPrice);
      if (Number.isFinite(price) && price > 0) {
        q.price = price;
        if (Number.isFinite(Number(p.markPrice))) q.mark = Number(p.markPrice);
        if (Number.isFinite(Number(p.indexPrice))) q.index = Number(p.indexPrice);
        if (Number.isFinite(Number(p.lastFeeRate))) q.funding = Number(p.lastFeeRate);
        if (Number.isFinite(Number(p.estimateFeeRate))) q.nextFunding = Number(p.estimateFeeRate);
        if (Number.isFinite(Number(p.liquidationTime))) q.nextFundingAt = Number(p.liquidationTime);
        if (Number.isFinite(Number(p.totalPosition))) q.totalContracts = Number(p.totalPosition);
        q.fetchedAt = Number(p.time || Date.now());
        state.quote = q;
        ok = true;
      }
    }
    if (fR.status === 'fulfilled' && fR.value && Array.isArray(fR.value.data)) {
      const flow = parseFills(fR.value.data);
      if (flow) state.flowRecent = flow;
    }
    state.liveAttempted = true;
    state.live = ok;
    if (ok) state.lastLiveAt = Date.now();
    renderDynamic();
  }

  async function refreshH1() {
    state.lastH1At = Date.now();
    try {
      const j = await fetchJson(API + '/api/v1/perpetual/public/' + SYMBOL + '/candles?kline=1hour&size=240&klineType=1', 15000);
      const c = parseCandleRows(j.data);
      if (c.length) {
        state.candles.h1 = c;
        renderDynamic();
      }
    } catch (e) {
      console.warn('1h candles failed', e);
    }
  }
  async function refreshH4() {
    state.lastH4At = Date.now();
    try {
      const j = await fetchJson(API + '/api/v1/perpetual/public/' + SYMBOL + '/candles?kline=4hour&size=450&klineType=1', 18000);
      const c = parseCandleRows(j.data);
      if (c.length) {
        state.candles.h4 = c;
        renderSessions();
        renderDynamic();
      }
    } catch (e) {
      console.warn('4h candles failed', e);
    }
  }
  async function refreshContracts() {
    state.lastContractsAt = Date.now();
    try {
      const j = await fetchJson(API + '/api/v1/perpetual/public/contracts', 30000);
      const eth = extractEth(j.data);
      if (!eth) return;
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
      if (!q.price && toNum(eth.lastPrice) != null) q.price = toNum(eth.lastPrice);
      const unit = toNum(eth.unitAmount);
      if (unit) state.meta.unitAmount = unit;
      const fi = toNum(eth.fundingIntervalMinutes);
      if (fi) state.meta.fundingIntervalMinutes = fi;
      state.quote = q;
      renderLeverage();
      renderDynamic();
    } catch (e) {
      console.warn('contracts failed', e);
    }
  }
  async function refreshFunding() {
    state.lastFundingAt = Date.now();
    try {
      const j = await fetchJson(API + '/api/v1/perpetual/public/' + SYMBOL + '/fee-rate', 15000);
      const rows = parseFundingRows(j.data && j.data.rows);
      if (rows.length) {
        state.fundingHistory = rows;
        renderDynamic();
      }
    } catch (e) {
      console.warn('funding history failed', e);
    }
  }
  async function refreshFng() {
    state.lastFngAt = Date.now();
    try {
      const j = await fetchJson(FNG_URL, 15000);
      const rows = parseFngArray(j.data);
      if (rows.length) {
        state.fearGreed = rows;
        renderDynamic();
      }
    } catch (e) {
      console.warn('fear & greed failed', e);
    }
  }
  async function refreshHistory() {
    state.lastHistoryAt = Date.now();
    try {
      const data = await fetchJson('data/history.json?ts=' + Date.now());
      if (Array.isArray(data)) {
        state.history = data.slice().sort((a, b) => Number(a.t) - Number(b.t));
        renderDynamic();
        renderLeverage();
      }
    } catch (e) {
      console.warn('history load failed', e);
    }
  }

  // ---------- 指标计算 ----------
  function emaSeries(values, period) {
    if (!values.length) return [];
    const k = 2 / (period + 1);
    let e = values[0];
    const out = [e];
    for (let i = 1; i < values.length; i++) {
      e = values[i] * k + e * (1 - k);
      out.push(e);
    }
    return out;
  }
  function rsiWilder(closes, period) {
    const p = period || 14;
    if (closes.length <= p) return null;
    let gain = 0;
    let loss = 0;
    for (let i = 1; i <= p; i++) {
      const d = closes[i] - closes[i - 1];
      if (d >= 0) gain += d;
      else loss -= d;
    }
    let avgG = gain / p;
    let avgL = loss / p;
    for (let i = p + 1; i < closes.length; i++) {
      const d = closes[i] - closes[i - 1];
      avgG = (avgG * (p - 1) + Math.max(d, 0)) / p;
      avgL = (avgL * (p - 1) + Math.max(-d, 0)) / p;
    }
    if (avgL === 0) return 100;
    if (avgG === 0) return 0;
    return 100 - 100 / (1 + avgG / avgL);
  }
  function rsiLabel(r) {
    if (!Number.isFinite(r)) return '数据不足';
    if (r >= 70) return '超买';
    if (r <= 30) return '超卖';
    if (r >= 60) return '偏强';
    if (r <= 40) return '偏弱';
    return '中性';
  }
  function rsiTone(r) {
    if (!Number.isFinite(r)) return 'neutral';
    if (r >= 55) return 'bull';
    if (r <= 45) return 'bear';
    return 'neutral';
  }
  function trendInfo(price, e20, e50) {
    const c1 = price > e20;
    const c2 = e20 > e50;
    const c3 = price > e50;
    const n = (c1 ? 1 : 0) + (c2 ? 1 : 0) + (c3 ? 1 : 0);
    let tone = 'mixed';
    let label = '均线交错';
    if (n === 3) {
      tone = 'bull';
      label = '多头排列';
    } else if (n === 0) {
      tone = 'bear';
      label = '空头排列';
    } else if (n === 2) {
      label = '短线偏多（结构待确认）';
    } else if (n === 1) {
      label = '短线偏空（结构待确认）';
    }
    return { price, e20, e50, c1, c2, c3, n, tone, label, scoreFrac: n / 3 };
  }
  function trendTag(t) {
    if (!t) return { text: '数据不足', tone: 'neutral' };
    if (t.n === 3) return { text: '偏多', tone: 'bull' };
    if (t.n === 0) return { text: '偏空', tone: 'bear' };
    if (t.n === 2) return { text: '偏多待确认', tone: 'bull' };
    return { text: '偏空待确认', tone: 'bear' };
  }

  function computeMarket() {
    const h1 = state.candles.h1 || [];
    const h4 = state.candles.h4 || [];
    if (h1.length < 50) return null;
    const fallbackPrice = h1[h1.length - 1].c;
    const price = state.quote && Number.isFinite(Number(state.quote.price)) && Number(state.quote.price) > 0 ? Number(state.quote.price) : fallbackPrice;
    const closes1 = h1.map((b) => b.c);
    const closes4 = h4.map((b) => b.c);
    const e1_20 = emaSeries(closes1, 20);
    const e1_50 = emaSeries(closes1, 50);
    const t1 = trendInfo(price, e1_20[e1_20.length - 1], e1_50[e1_50.length - 1]);
    let t4 = null;
    let e4_20 = null;
    let e4_50 = null;
    if (h4.length >= 50) {
      const a = emaSeries(closes4, 20);
      const b = emaSeries(closes4, 50);
      e4_20 = a[a.length - 1];
      e4_50 = b[b.length - 1];
      t4 = trendInfo(price, e4_20, e4_50);
    }
    const rsi1 = rsiWilder(closes1, 14);
    const rsi4 = h4.length > 14 ? rsiWilder(closes4, 14) : null;

    const now = Date.now();
    const target = now - 24 * 3600000;
    const bars24 = h1.filter((b) => b.t >= target);
    const hi24 = Math.max(price, ...bars24.map((b) => b.h));
    const lo24 = Math.min(price, ...bars24.map((b) => b.l));
    const vol24 = bars24.reduce((a, b) => a + (Number(b.amount) || 0), 0);
    let ref = null;
    for (const b of h1) if (b.t <= target) ref = b;
    const chg24 = ref && ref.c ? ((price / ref.c - 1) * 100) : null;
    const rangePos = hi24 > lo24 ? clamp(((price - lo24) / (hi24 - lo24)) * 100, 0, 100) : 50;
    const amp24 = lo24 > 0 ? ((hi24 - lo24) / lo24) * 100 : null;
    const recent = h1.slice(-14);
    const avgAmp1h = recent.length ? recent.reduce((a, b) => a + ((b.h - b.l) / b.c) * 100, 0) / recent.length : null;

    return { h1, h4, price, e1_20, e1_50, t1, t4, rsi1, rsi4, hi24, lo24, vol24, chg24, refPrice: ref ? ref.c : null, rangePos, amp24, avgAmp1h };
  }

  function computeFunding() {
    const q = state.quote;
    const rows = state.fundingHistory || [];
    const cur = q && Number.isFinite(Number(q.funding)) ? Number(q.funding) : null;
    const next = q && Number.isFinite(Number(q.nextFunding)) ? Number(q.nextFunding) : null;
    const rates = rows.map((r) => r.rate);
    const rank = cur != null && rates.length ? (rates.filter((x) => x <= cur).length / rates.length) * 100 : null;
    const mean = rates.length ? rates.reduce((a, b) => a + b, 0) / rates.length : null;
    const sd = rates.length ? Math.sqrt(rates.reduce((a, b) => a + Math.pow(b - mean, 2), 0) / rates.length) : null;
    const perDay = 1440 / (Number(state.meta.fundingIntervalMinutes) || 480);
    const annual = cur != null ? cur * perDay * 365 * 100 : null;
    let tone = 'neutral';
    let tag = '数据加载中';
    let text = '资金费率数据加载中…';
    if (cur != null) {
      const nearZero = Math.abs(cur) < 0.00001;
      const positive = cur > 0.00001;
      if (nearZero) {
        tone = 'neutral';
        tag = '接近零';
      } else if (positive) {
        tone = 'bull';
        tag = rank != null && rank >= 90 ? '多头偏热' : '温和偏多';
      } else {
        tone = 'bear';
        tag = rank != null && rank <= 10 ? '空头偏热' : '偏空';
      }
      const dirText =
        cur > 0
          ? '正数：多头付钱给空头，说明多头更愿意付费持仓'
          : cur < 0
            ? '负数：空头付钱给多头，说明空头更愿意付费持仓'
            : '接近零：多空付费意愿基本均衡';
      text =
        '本期 ' +
        (cur * 100).toFixed(4) +
        '%（年化约 ' +
        annual.toFixed(1) +
        '%）' +
        (rank != null ? '，处于近 ' + rows.length + ' 期资金费率分位 ' + rank.toFixed(0) + '%' : '') +
        '。' +
        dirText +
        '。' +
        (positive && rank != null && rank >= 90 ? '读数偏热，追多要防冲高回落和资金成本反噬。' : positive ? '杠杆情绪偏暖，但还不算极端。' : cur < 0 && rank != null && rank <= 10 ? '空头偏拥挤，急跌后也要防短线反抽。' : '');
    }
    return { cur, next, annual, rank, mean, sd, rows, tone, tag, text };
  }

  function computeLongShort() {
    const q = state.quote;
    const longOi = q ? Number(q.longOiEth) : NaN;
    const shortOi = q ? Number(q.shortOiEth) : NaN;
    if (!Number.isFinite(longOi) || !Number.isFinite(shortOi) || longOi <= 0 || shortOi <= 0) return null;
    const total = longOi + shortOi;
    const ratio = longOi / shortOi;
    let tone = 'neutral';
    let tag = '接近均衡';
    if (ratio > 1.05) {
      tone = 'bull';
      tag = '多头持仓更多';
    } else if (ratio < 0.95) {
      tone = 'bear';
      tag = '空头持仓更多';
    }
    return { longOi, shortOi, total, ratio, longShare: (longOi / total) * 100, shortShare: (shortOi / total) * 100, tone, tag };
  }

  function computeOiRegime() {
    const q = state.quote;
    const hist = state.history || [];
    if (!q || !hist.length) return null;
    const longOi = Number(q.longOiEth);
    const shortOi = Number(q.shortOiEth);
    const oiNow = longOi + shortOi;
    if (!Number.isFinite(oiNow) || oiNow <= 0) return null;
    const now = Date.now();
    const target = now - 24 * 3600000;
    let best = null;
    let bestDiff = Infinity;
    for (const h of hist) {
      const diff = Math.abs(Number(h.t) - target);
      if (diff < bestDiff) {
        best = h;
        bestDiff = diff;
      }
    }
    if (!best || bestDiff > 8 * 3600000) return null;
    const oldOi = Number(best.longOiEth) + Number(best.shortOiEth);
    if (!Number.isFinite(oldOi) || oldOi <= 0) return null;
    const dOI = ((oiNow - oldOi) / oldOi) * 100;
    const dP = ((Number(q.price) - Number(best.price)) / Number(best.price)) * 100;
    let tone = 'neutral';
    let frac = 0.5;
    let label = '持仓变化不大';
    if (dOI > 1 && dP > 0) {
      tone = 'bull';
      frac = 1;
      label = '价涨仓增：多头增仓';
    } else if (dOI > 1 && dP < 0) {
      tone = 'bear';
      frac = 0;
      label = '价跌仓增：空头增仓';
    } else if (dOI < -1 && dP > 0) {
      tone = 'neutral';
      frac = 0.6;
      label = '价涨仓减：空头回补为主';
    } else if (dOI < -1 && dP < 0) {
      tone = 'neutral';
      frac = 0.4;
      label = '价跌仓减：多头离场为主';
    } else if (dP > 0.5) {
      tone = 'neutral';
      frac = 0.5;
      label = '价涨仓平：新增资金有限';
    } else if (dP < -0.5) {
      tone = 'neutral';
      frac = 0.5;
      label = '价跌仓平：多头未恐慌离场';
    }
    return { oldAt: Number(best.t), oldPrice: Number(best.price), dOI, dP, tone, scoreFrac: frac, label, hoursAgo: (now - Number(best.t)) / 3600000, oiNow };
  }

  function computeFlowRecent() {
    const f = state.flowRecent;
    if (!f || !Number.isFinite(f.buyShare)) return null;
    const share = f.buyShare;
    let tone = 'neutral';
    let tag = '买卖均衡';
    if (share > 0.55) {
      tone = 'bull';
      tag = '主动买盘偏强';
    } else if (share < 0.45) {
      tone = 'bear';
      tag = '主动卖盘偏强';
    }
    return { ...f, tone, tag };
  }

  function byDateH4() {
    const map = new Map();
    for (const b of state.candles.h4 || []) {
      const d = cstDate(b.t);
      const cstMs = (((b.t + 8 * 3600000) % DAY_MS) + DAY_MS) % DAY_MS;
      const idx = Math.floor(cstMs / (4 * 3600000));
      if (idx < 0 || idx > 5) continue;
      if (!map.has(d)) map.set(d, new Array(6).fill(null));
      map.get(d)[idx] = b;
    }
    return map;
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
    const pace = todayAmt / avg / elapsedFrac;
    const label = pace > 1.15 ? '放量' : pace < 0.85 ? '缩量' : '量能正常';
    return { todayAmt, avg, progress, elapsedPct: elapsedFrac * 100, pace, label, samples: sums.length };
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
      return { ...s, i, empty: false, ret: ((b.c - b.o) / b.o) * 100, amp: ((b.h - b.l) / b.o) * 100, amount: Number(b.amount) || 0 };
    });
    const cstMs = (((now + 8 * 3600000) % DAY_MS) + DAY_MS) % DAY_MS;
    const currentSlot = Math.floor(cstMs / (4 * 3600000));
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
    return { map, today, currentSlot, histCount: histRecent.length, completeDays, statRows, todayRows: todaySlots, heatRows, highTop: pickTop(highCount), lowTop: pickTop(lowCount) };
  }

  function translateFng(label, value) {
    const key = String(label || '').toLowerCase();
    const map = { 'extreme fear': '极度恐惧', fear: '恐惧', neutral: '中性', greed: '贪婪', 'extreme greed': '极度贪婪' };
    if (map[key]) return map[key];
    if (value <= 24) return '极度恐惧';
    if (value <= 44) return '恐惧';
    if (value <= 55) return '中性';
    if (value <= 75) return '贪婪';
    return '极度贪婪';
  }
  function computeFng() {
    const rows = state.fearGreed || [];
    if (!rows.length) return null;
    const cur = rows[rows.length - 1];
    const prev = rows.length > 1 ? rows[rows.length - 2] : null;
    return {
      cur,
      prev,
      diff: prev ? cur.value - prev.value : null,
      label: translateFng(cur.label, cur.value),
      rawLabel: cur.label,
      history: rows.slice(-8),
    };
  }

  function computeSentiment(market, funding, oiRegime, flow) {
    if (!market) return null;
    const rsiScore = (r) => (r == null ? 0.5 : clamp((r - 45) / 20, 0, 1));
    const t1Score = ((market.t1 ? market.t1.scoreFrac : 0.5) || 0) * 15;
    const t4Score = ((market.t4 ? market.t4.scoreFrac : 0.5) ?? 0.5) * 20;
    const r1 = rsiScore(market.rsi1) * 7.5;
    const r4 = rsiScore(market.rsi4) * 7.5;
    const posScore = (market.rangePos / 100) * 10;
    const fundScore = (funding && funding.rank != null ? funding.rank / 100 : 0.5) * 15;
    const oiScore = (oiRegime ? oiRegime.scoreFrac : 0.5) * 15;
    const flowScore = (flow && Number.isFinite(flow.buyShare) ? flow.buyShare : 0.5) * 10;
    const total = t1Score + t4Score + r1 + r4 + posScore + fundScore + oiScore + flowScore;
    const score = Math.round(clamp(total, 0, 100));
    let label = '中性 / 分歧';
    let tone = 'neutral';
    if (score >= 80) {
      label = '过热（极度偏多）';
      tone = 'bull';
    } else if (score >= 65) {
      label = '偏暖（偏多）';
      tone = 'bull';
    } else if (score >= 55) {
      label = '温和偏多';
      tone = 'bull';
    } else if (score <= 20) {
      label = '冰点（极度偏冷）';
      tone = 'bear';
    } else if (score <= 35) {
      label = '偏冷（偏空）';
      tone = 'bear';
    } else if (score <= 45) {
      label = '温和偏空';
      tone = 'bear';
    }
    const components = [
      { label: '1小时结构', weight: 15, score: t1Score, reading: market.t1 ? market.t1.label : '--' },
      { label: '4小时结构', weight: 20, score: t4Score, reading: market.t4 ? market.t4.label : '数据不足（按中性）' },
      { label: 'RSI 动量', weight: 15, score: r1 + r4, reading: '1h ' + (market.rsi1 == null ? '--' : market.rsi1.toFixed(1)) + ' / 4h ' + (market.rsi4 == null ? '--' : market.rsi4.toFixed(1)) },
      { label: '24h价格位置', weight: 10, score: posScore, reading: market.rangePos.toFixed(0) + '% 分位' },
      { label: '资金费率分位', weight: 15, score: fundScore, reading: funding && funding.rank != null ? '近' + funding.rows.length + '期分位 ' + funding.rank.toFixed(0) + '%' : '数据加载中（按中性）' },
      { label: '持仓量变化', weight: 15, score: oiScore, reading: oiRegime ? oiRegime.label : '样本不足（按中性）' },
      { label: '瞬时主动买卖', weight: 10, score: flowScore, reading: flow && flow.buyShare != null ? '主动买 ' + (flow.buyShare * 100).toFixed(0) + '%' : '数据加载中（按中性）' },
    ];
    return { score, label, tone, components };
  }

  function computeTempDiff(sentiment, fng) {
    if (!sentiment) return { label: '数据加载中', text: '盘面情绪数据加载中。' };
    const score = sentiment.score;
    const fv = fng ? fng.cur.value : null;
    const inside = score >= 58 ? 'warm' : score <= 42 ? 'cold' : 'neutral';
    const outside = fv == null ? 'unknown' : fv <= 40 ? 'cold' : fv >= 60 ? 'warm' : 'neutral';
    if (inside === 'warm' && outside === 'cold') {
      return { label: '内暖外冷 · 情绪分歧', text: 'Hotcoin 场内情绪偏暖，但全网恐惧贪婪指数处于恐惧区：局部买盘和整体情绪并不同步，反弹还没有得到广泛确认，分歧较大。' };
    }
    if (inside === 'cold' && outside === 'warm') {
      return { label: '内冷外热 · 情绪分歧', text: 'Hotcoin 场内情绪偏冷，但全网恐惧贪婪指数偏乐观：外部热度没有传导到本地盘面，不宜把外部乐观直接当买点。' };
    }
    if (inside === 'warm' && outside === 'warm') {
      return { label: '内外共振偏暖', text: '场内情绪与全网恐贪指数同时偏暖，乐观情绪比较一致；但一致偏热也会带来追高与拥挤风险。' };
    }
    if (inside === 'cold' && outside === 'cold') {
      return { label: '内外共振偏冷', text: '场内与全网情绪同时偏冷。极端悲观既可能酝酿技术反弹，也可能继续下跌；不要只因为“大家恐惧”就抄底，先等价格结构站稳。' };
    }
    if (fv == null) return { label: '外部情绪加载中', text: '全网恐惧贪婪指数暂时没有读到，先看 Hotcoin 场内情绪。' };
    return { label: '情绪温差不大', text: '场内与全网情绪没有形成明显共振，当前更像是分歧或中性阶段。' };
  }

  function computeLevels(market) {
    if (!market) return [];
    return [
      { label: '24h高', value: market.hi24 },
      { label: '1h EMA20', value: market.t1.e20 },
      { label: '4h EMA20', value: market.t4 ? market.t4.e20 : null },
      { label: '24h低', value: market.lo24 },
    ]
      .filter((x) => Number.isFinite(x.value))
      .sort((a, b) => b.value - a.value)
      .map((x) => ({ ...x, side: x.value > market.price ? '上方' : x.value < market.price ? '下方' : '当前' }));
  }

  function buildAdvice(m) {
    if (!m) return null;
    const funding = computeFunding();
    const ls = computeLongShort();
    const oi = computeOiRegime();
    const flow = computeFlowRecent();
    const vol = computeVolumePace();
    const fng = computeFng();
    const sent = computeSentiment(m, funding, oi, flow);
    const temp = computeTempDiff(sent, fng);
    const score = sent.score;
    const pos = m.rangePos;
    const nearHigh = pos >= 80;
    const nearLow = pos <= 20;
    const rsi1 = m.rsi1;
    const t4 = m.t4;
    const t1 = m.t1;

    let headline = '情绪中性，等待更清晰的信号';
    let tone = 'neutral';
    if (score >= 60 && nearHigh) {
      headline = '短线偏强，但已靠近24小时高位';
      tone = 'bull';
    } else if (score >= 60) {
      headline = '盘面偏暖，多头略占上风';
      tone = 'bull';
    } else if (score <= 40 && nearLow) {
      headline = '短线偏弱，已接近24小时低位';
      tone = 'bear';
    } else if (score <= 40) {
      headline = '盘面偏冷，空头略占上风';
      tone = 'bear';
    } else if (t4 && t1 && t4.tone !== t1.tone) {
      headline = '多空信号分歧，市场在找方向';
    }
    const subline =
      '场内情绪 ' +
      score +
      '/100（' +
      sent.label +
      '） · 全网恐贪 ' +
      (fng ? fng.cur.value + '（' + fng.label + '）' : '加载中') +
      ' · 24h区间位置 ' +
      pos.toFixed(0) +
      '%';

    const items = [];
    // 1. 趋势与位置
    let trendText;
    if (t4 && t4.tone === 'bull') {
      if (nearHigh) {
        trendText =
          '4小时结构仍是多头排列，但现价处在近24小时区间的 ' +
          pos.toFixed(0) +
          '% 位置' +
          (rsi1 != null ? '、1小时RSI约 ' + rsi1.toFixed(0) : '') +
          '，短线偏强也偏拥挤。追高的性价比不高；更稳的观察是等回踩1小时20均线（' +
          fmtPrice(t1.e20) +
          '）附近能否止跌。若跌回该均线下方，短线先按转弱看待。';
      } else {
        trendText =
          '4小时结构偏多，价格处在24小时区间中位附近。回踩1小时20均线（' +
          fmtPrice(t1.e20) +
          '）不破时，可观察多头承接；跌回均线下方则短线转弱。';
      }
    } else if (t4 && t4.tone === 'bear') {
      if (nearLow) {
        trendText =
          '4小时结构偏空，但价格已在24小时低位附近' +
          (rsi1 != null ? '、1小时RSI约 ' + rsi1.toFixed(0) : '') +
          '，继续追空的性价比不高。等反弹到1小时20均线（' +
          fmtPrice(t1.e20) +
          '）或前高附近，再看是否滞涨、空头是否重新占优。';
      } else {
        trendText =
          '4小时结构偏空，反弹到1小时20均线（' +
          fmtPrice(t1.e20) +
          '）附近若遇阻，可观察空头是否重新掌握主动；站回均线上方则短线转强。';
      }
    } else {
      trendText = '1小时与4小时方向没有形成一致，短线还在震荡；没有同向趋势之前，观望或小仓试错比追涨杀跌更划算。';
    }
    items.push({ title: '趋势与位置', text: trendText });

    // 2. 情绪温差
    let tempText;
    if (temp.label.indexOf('内暖外冷') === 0) {
      tempText =
        'Hotcoin 场内情绪 ' +
        score +
        ' 分偏暖，但全网恐惧贪婪指数只有 ' +
        (fng ? fng.cur.value + '（' + fng.label + '）' : '—') +
        '，属于“内暖外冷”。这说明反弹更多是局部买盘或空头回补，整体情绪还没有转暖；仓位宜轻，不要因为盘中拉涨就当成全面反转。';
    } else if (temp.label.indexOf('内冷外热') === 0) {
      tempText =
        'Hotcoin 场内情绪偏冷，但全网恐贪指数偏暖（' +
        (fng ? fng.cur.value : '—') +
        '）。内外情绪背离，外部热度不能单独当买点，仍要等本地价格结构确认。';
    } else if (temp.label.indexOf('内外共振偏冷') === 0) {
      tempText = '场内与全网同时偏冷/恐惧。极端悲观既可能酝酿技术反弹，也可能继续下跌；不要只因为“大家恐惧”就抄底，先等价格结构站稳。';
    } else if (temp.label.indexOf('内外共振偏暖') === 0) {
      tempText = '场内与全网同时偏暖/贪婪，乐观情绪比较一致；但一致偏热也意味着追高和拥挤风险，需要留意冲高回落。';
    } else {
      tempText = '场内与全网情绪没有形成明显共振，分歧阶段更适合轻仓观察，不要只凭单一指标下注。';
    }
    items.push({ title: '情绪温差', text: tempText });

    // 3. 杠杆与资金
    let fundText = '';
    if (funding.cur != null) {
      fundText =
        '资金费率约 ' +
        (funding.cur * 100).toFixed(4) +
        '%/8小时（年化约 ' +
        funding.annual.toFixed(1) +
        '%）' +
        (funding.rank != null ? '，处于近' + funding.rows.length + '期资金费率分位 ' + funding.rank.toFixed(0) + '%' : '') +
        '。';
      if (funding.cur > 0 && funding.rank != null && funding.rank >= 90) {
        fundText += '多头付费意愿处于高位，杠杆偏热，追多要防冲高回落和资金成本反噬。';
      } else if (funding.cur > 0) {
        fundText += '多头在付费但不算极端，做多要记得把资金成本算进去。';
      } else if (funding.cur < 0) {
        fundText += '空头在付费，空头持仓更拥挤；急跌后也要防短线反抽。';
      } else {
        fundText += '费率接近零，多空情绪相对均衡。';
      }
    } else {
      fundText = '资金费率数据加载中。';
    }
    if (oi) {
      fundText +=
        ' 24小时持仓量约 ' +
        signedPct(oi.dOI) +
        '、同期价格 ' +
        signedPct(oi.dP) +
        '，' +
        oi.label +
        '。';
    } else {
      fundText += ' 持仓量历史样本还不够，暂时无法看24小时变化。';
    }
    if (ls) {
      fundText +=
        ' 多空持仓比 ' +
        ls.ratio.toFixed(2) +
        '，' +
        ls.tag +
        '（其中可能包含对冲盘，不能单独当方向信号）。';
    }
    items.push({ title: '杠杆与资金', text: fundText });

    // 4. 风险提醒
    items.push({
      title: '风险提醒',
      text: '以上是当前盘面的条件化提示，不是交易指令，也不构成投资建议。高杠杆下，方向看对也可能因为波动、手续费和资金费率亏钱；如果参与，先用小仓位、设好止损，不要用200x去赌几个点的波动。',
    });

    return { headline, tone, subline, items, levels: computeLevels(m), score, sentiment: sent, temp, fng };
  }

  // ---------- 渲染工具 ----------
  function tileHtml(label, tone, tag, value, note) {
    const cls = tone === 'bull' ? 'up' : tone === 'bear' ? 'down' : 'flat';
    return (
      '<div class="tile"><div class="tile-head"><span>' +
      label +
      '</span>' +
      (tag ? '<em class="tile-tag ' + cls + '">' + tag + '</em>' : '') +
      '</div><div class="tile-value">' +
      value +
      '</div><p class="tile-note">' +
      (note || '') +
      '</p></div>'
    );
  }
  function evidenceHtml(items) {
    return (
      '<ul class="evidence">' +
      items
        .map(
          (it) =>
            '<li class="evidence-item ' +
            it.tone +
            '"><span class="ev-dot"></span><div class="ev-body"><div class="ev-head"><b>' +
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
      ' 期资金费率走势"><line x1="' +
      padL +
      '" y1="' +
      zeroY +
      '" x2="' +
      (w - padR) +
      '" y2="' +
      zeroY +
      '" stroke="var(--line-strong)" stroke-dasharray="3 4" stroke-width="1"/><path d="' +
      path +
      '" fill="none" stroke="var(--amber)" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/><circle cx="' +
      x(rows.length - 1).toFixed(1) +
      '" cy="' +
      y(last.rate).toFixed(1) +
      '" r="3" fill="var(--amber)"/></svg>'
    );
  }
  function fngSvg(rows) {
    if (!rows || rows.length < 2) return '';
    const w = 300;
    const h = 52;
    const padL = 4;
    const padR = 4;
    const padT = 8;
    const padB = 8;
    const x = (i) => padL + (i / (rows.length - 1)) * (w - padL - padR);
    const y = (v) => padT + (1 - v / 100) * (h - padT - padB);
    const path = rows.map((r, i) => (i ? 'L' : 'M') + x(i).toFixed(1) + ',' + y(r.value).toFixed(1)).join(' ');
    const area = path + ' L ' + x(rows.length - 1).toFixed(1) + ',' + y(0).toFixed(1) + ' L ' + x(0).toFixed(1) + ',' + y(0).toFixed(1) + ' Z';
    return (
      '<svg viewBox="0 0 ' +
      w +
      ' ' +
      h +
      '" class="fng-svg" role="img" aria-label="近7日恐惧贪婪指数"><line x1="' +
      padL +
      '" y1="' +
      y(50).toFixed(1) +
      '" x2="' +
      (w - padR) +
      '" y2="' +
      y(50).toFixed(1) +
      '" stroke="var(--line-strong)" stroke-dasharray="3 4" stroke-width="1"/><path d="' +
      area +
      '" fill="var(--amber)" opacity="0.12"/><path d="' +
      path +
      '" fill="none" stroke="var(--amber)" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round"/>' +
      rows.map((r, i) => '<circle cx="' + x(i).toFixed(1) + '" cy="' + y(r.value).toFixed(1) + '" r="2.2" fill="var(--amber)"/>').join('') +
      '</svg>'
    );
  }

  // ---------- 渲染：状态、概览 ----------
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
        '）。页面每 20 秒会自动重试官方接口。';
    } else {
      chip.className = 'status-chip is-loading';
      chip.innerHTML = '<i></i>连接中';
      banner.hidden = true;
    }
  }

  function renderHero() {
    const q = state.quote;
    const m = computeMarket();
    if (!q) {
      ['price', 'statHigh', 'statLow', 'statVol24', 'statFunding', 'markPrice', 'indexPrice', 'basisPrice', 'updateAt'].forEach((id) => {
        const el = $(id);
        if (el) el.textContent = '--';
      });
      const chg = $('todayChg');
      if (chg) chg.textContent = '--';
    } else {
      $('price').textContent = fmtPrice(q.price);
      const chgEl = $('todayChg');
      if (m && m.chg24 != null) {
        chgEl.textContent = '24h ' + signedPct(m.chg24);
        chgEl.className = 'chg-pill ' + (m.chg24 > 0 ? 'up' : m.chg24 < 0 ? 'down' : 'flat');
      } else {
        chgEl.textContent = '--';
        chgEl.className = 'chg-pill';
      }
      $('statHigh').textContent = m ? fmtPrice(m.hi24) : '--';
      $('statLow').textContent = m ? fmtPrice(m.lo24) : '--';
      $('statVol24').textContent = m ? fmtCompactUsd(m.vol24) : '--';
      $('statFunding').textContent = Number.isFinite(Number(q.funding)) ? (Number(q.funding) * 100).toFixed(4) + '%' : '--';
      $('markPrice').textContent = fmtPrice(q.mark);
      $('indexPrice').textContent = fmtPrice(q.index);
      const basis = Number.isFinite(Number(q.mark)) && Number.isFinite(Number(q.index)) ? Number(q.mark) - Number(q.index) : null;
      $('basisPrice').textContent = fmtSignedPrice(basis);
      $('updateAt').textContent = cstTime(state.lastLiveAt || state.snapshotAt || q.fetchedAt || Date.now());
    }

    const brief = $('heroBrief');
    if (!brief) return;
    const funding = computeFunding();
    const oi = computeOiRegime();
    const flow = computeFlowRecent();
    const sent = computeSentiment(m, funding, oi, flow);
    const fng = computeFng();
    const pills = [];
    const addPill = (label, value, tone) => {
      const cls = tone === 'bull' ? 'up' : tone === 'bear' ? 'down' : 'neutral';
      pills.push('<span class="brief-pill"><i class="bdot ' + cls + '"></i>' + label + ' <b>' + value + '</b></span>');
    };
    if (m) {
      if (m.t4) {
        const tt = trendTag(m.t4);
        addPill('4h结构', tt.text, tt.tone);
      }
      const tt1 = trendTag(m.t1);
      addPill('1h结构', tt1.text, tt1.tone);
      addPill('24h位置', m.rangePos.toFixed(0) + '%', m.rangePos >= 70 ? 'bull' : m.rangePos <= 30 ? 'bear' : 'neutral');
    }
    if (sent) addPill('场内情绪', sent.score + ' · ' + sent.label, sent.tone);
    if (fng) {
      const ft = fng.cur.value <= 40 ? 'bear' : fng.cur.value >= 60 ? 'bull' : 'neutral';
      addPill('全网恐贪', fng.cur.value + ' · ' + fng.label, ft);
    }
    brief.innerHTML = pills.length ? pills.join('') : '<span class="brief-pill"><i class="bdot neutral"></i>盘面数据加载中…</span>';
  }

  // ---------- 渲染：实时盘面 ----------
  function priceChartSvg(m) {
    const h1 = m.h1;
    const n = Math.min(48, h1.length);
    const start = h1.length - n;
    const bars = h1.slice(start);
    const ema20 = m.e1_20.slice(start);
    const ema50 = m.e1_50.slice(start);
    const w = 360;
    const h = 190;
    const padL = 42;
    const padR = 10;
    const padT = 12;
    const padB = 22;
    const vals = bars.map((b) => b.c).concat(ema20, ema50).filter(Number.isFinite);
    const min = Math.min(...vals);
    const max = Math.max(...vals);
    const pad = (max - min) * 0.08 || Math.max(1, max * 0.005);
    const lo = min - pad;
    const hi = max + pad;
    const x = (i) => padL + (i / (n - 1 || 1)) * (w - padL - padR);
    const y = (v) => padT + (1 - (v - lo) / (hi - lo)) * (h - padT - padB);
    const pricePath = bars.map((b, i) => (i ? 'L' : 'M') + x(i).toFixed(1) + ',' + y(b.c).toFixed(1)).join(' ');
    const emaPath = (arr) => arr.map((v, i) => (i ? 'L' : 'M') + x(i).toFixed(1) + ',' + y(v).toFixed(1)).join(' ');
    const area = pricePath + ' L ' + x(n - 1).toFixed(1) + ',' + y(lo).toFixed(1) + ' L ' + x(0).toFixed(1) + ',' + y(lo).toFixed(1) + ' Z';
    const gridVals = [max, (max + min) / 2, min];
    return (
      '<svg viewBox="0 0 ' +
      w +
      ' ' +
      h +
      '" class="price-chart" role="img" aria-label="近48小时价格与均线">' +
      gridVals
        .map(
          (v) =>
            '<line x1="' +
            padL +
            '" y1="' +
            y(v).toFixed(1) +
            '" x2="' +
            (w - padR) +
            '" y2="' +
            y(v).toFixed(1) +
            '" stroke="var(--line-soft)" stroke-width="1"/><text x="' +
            (padL - 4) +
            '" y="' +
            (y(v) + 3).toFixed(1) +
            '" text-anchor="end" class="chart-text">$' +
            Math.round(v) +
            '</text>',
        )
        .join('') +
      '<path d="' +
      area +
      '" fill="var(--ink)" opacity="0.04"/>' +
      '<path d="' +
      emaPath(ema50) +
      '" fill="none" stroke="var(--green)" stroke-width="1.4" stroke-linejoin="round"/>' +
      '<path d="' +
      emaPath(ema20) +
      '" fill="none" stroke="var(--amber)" stroke-width="1.4" stroke-linejoin="round"/>' +
      '<path d="' +
      pricePath +
      '" fill="none" stroke="var(--ink)" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>' +
      '<circle cx="' +
      x(n - 1).toFixed(1) +
      '" cy="' +
      y(bars[n - 1].c).toFixed(1) +
      '" r="3" fill="var(--ink)"/>' +
      '<text x="' +
      padL +
      '" y="' +
      (h - 6) +
      '" class="chart-text">' +
      cstShort(bars[0].t) +
      '</text><text x="' +
      (w - padR) +
      '" y="' +
      (h - 6) +
      '" text-anchor="end" class="chart-text">' +
      cstShort(bars[n - 1].t) +
      '</text></svg>'
    );
  }

  function renderMarket() {
    const el = $('marketBody');
    if (!el) return;
    const m = computeMarket();
    if (!m) {
      el.innerHTML = '<p class="loading">1 小时 K 线加载中…</p>';
      return;
    }
    const vol = computeVolumePace();
    const flow = computeFlowRecent();
    const rangeHtml =
      '<div class="range-box"><div class="range-head"><span>24h 低 <b>' +
      fmtPrice(m.lo24) +
      '</b></span><span>现价位置 <b>' +
      m.rangePos.toFixed(0) +
      '%</b></span><span>24h 高 <b>' +
      fmtPrice(m.hi24) +
      '</b></span></div><div class="range-track"><i class="range-marker" style="left:' +
      m.rangePos.toFixed(1) +
      '%"></i></div><p class="range-note">现价 ' +
      fmtPrice(m.price) +
      '，距24h高点 ' +
      plainPct(((m.hi24 - m.price) / m.price) * 100, 2) +
      '、距24h低点 ' +
      plainPct(((m.price - m.lo24) / m.lo24) * 100, 2) +
      '；区间位置越高，说明现价越靠近近期上沿。</p></div>';
    const chartHtml =
      '<div class="chart-card"><div class="chart-head"><span>近 48 小时价格结构（1小时K线）</span><span class="chart-legend3"><span><i class="legend-dot price"></i>价格</span><span><i class="legend-dot ema20"></i>EMA20</span><span><i class="legend-dot ema50"></i>EMA50</span></span></div>' +
      priceChartSvg(m) +
      '</div>';

    const t1 = m.t1;
    const t4 = m.t4;
    const tt1 = trendTag(t1);
    const tt4 = trendTag(t4);
    const tiles = [];
    tiles.push(
      tileHtml(
        '1小时结构',
        tt1.tone,
        tt1.text,
        fmtPrice(m.price),
        'EMA20 ' + fmtPrice(t1.e20) + ' · EMA50 ' + fmtPrice(t1.e50),
      ),
    );
    tiles.push(
      tileHtml(
        '4小时结构',
        tt4.tone,
        tt4.text,
        t4 ? 'EMA20 ' + fmtPrice(t4.e20) : '--',
        t4 ? 'EMA50 ' + fmtPrice(t4.e50) + ' · ' + t4.label : '4小时均线数据不足',
      ),
    );
    let rsiTag = '中性';
    let rsiTone = 'neutral';
    if (m.rsi1 != null) {
      if (m.rsi1 >= 70) {
        rsiTag = '1h超买';
        rsiTone = 'bull';
      } else if (m.rsi1 <= 30) {
        rsiTag = '1h超卖';
        rsiTone = 'bear';
      } else if (m.rsi1 >= 55) {
        rsiTag = '1h偏强';
        rsiTone = 'bull';
      } else if (m.rsi1 <= 45) {
        rsiTag = '1h偏弱';
        rsiTone = 'bear';
      }
    }
    tiles.push(
      tileHtml(
        'RSI(14)',
        rsiTone,
        rsiTag,
        '1h ' + (m.rsi1 == null ? '--' : m.rsi1.toFixed(1)) + ' / 4h ' + (m.rsi4 == null ? '--' : m.rsi4.toFixed(1)),
        '70以上偏超买，30以下偏超卖；4小时：' + rsiLabel(m.rsi4),
      ),
    );
    tiles.push(
      tileHtml(
        '量能',
        'neutral',
        vol ? vol.label : '加载中',
        vol ? fmtCompactUsd(vol.todayAmt) : '--',
        vol
          ? '今日成交额约为近 ' + vol.samples + ' 日全天均值的 ' + plainPct(vol.progress, 0) + '，时间已过 ' + plainPct(vol.elapsedPct, 0) + '；按时间折算：' + vol.label + '。'
          : '今日成交额数据加载中',
      ),
    );
    tiles.push(
      tileHtml(
        '主动买卖（瞬时）',
        flow ? flow.tone : 'neutral',
        flow ? flow.tag : '加载中',
        flow && flow.buyShare != null ? '买 ' + (flow.buyShare * 100).toFixed(0) + '% / 卖 ' + ((1 - flow.buyShare) * 100).toFixed(0) + '%' : '--',
        flow
          ? '最近 ' + flow.rows + ' 笔成交（约 ' + flow.spanSec.toFixed(0) + ' 秒）：主动买 ' + flow.buyEth.toFixed(1) + ' ETH / 主动卖 ' + flow.sellEth.toFixed(1) + ' ETH；样本很短，只作瞬时脉搏。'
          : '正在读取最近逐笔成交',
      ),
    );
    tiles.push(
      tileHtml(
        '波动',
        'neutral',
        m.amp24 == null ? '加载中' : '24h振幅 ' + plainPct(m.amp24, 2),
        m.avgAmp1h == null ? '--' : '1h平均 ' + plainPct(m.avgAmp1h, 2),
        '近14根1小时K线平均振幅；24h区间 ' + fmtPrice(m.lo24) + ' – ' + fmtPrice(m.hi24),
      ),
    );

    el.innerHTML =
      rangeHtml +
      chartHtml +
      '<div class="tile-grid">' +
      tiles.join('') +
      '</div>' +
      '<p class="helper-line">结构看现价与1小时/4小时EMA20、EMA50的相对位置；RSI高于70偏超买、低于30偏超卖；主动买卖来自 Hotcoin 最近返回的逐笔成交，只有十几秒样本，只作瞬时脉搏；量能按今日进度与近7日均值对比。</p>';
  }

  // ---------- 渲染：市场情绪 ----------
  function renderSentiment() {
    const el = $('sentimentBody');
    if (!el) return;
    const m = computeMarket();
    if (!m) {
      el.innerHTML = '<p class="loading">市场情绪数据加载中…</p>';
      return;
    }
    const funding = computeFunding();
    const ls = computeLongShort();
    const oi = computeOiRegime();
    const flow = computeFlowRecent();
    const vol = computeVolumePace();
    const fng = computeFng();
    const sent = computeSentiment(m, funding, oi, flow);
    const temp = computeTempDiff(sent, fng);
    const fngTone = fng ? (fng.cur.value <= 40 ? 'bear' : fng.cur.value >= 60 ? 'bull' : 'neutral') : 'neutral';

    const fngMeta = fng
      ? '昨日 ' +
        (fng.prev ? fng.prev.value : '--') +
        ' → 今日 ' +
        fng.cur.value +
        (fng.diff != null ? '（' + (fng.diff > 0 ? '+' : fng.diff < 0 ? '−' : '') + Math.abs(fng.diff) + ' 分）' : '') +
        ' · 近' +
        fng.history.length +
        '日 ' +
        Math.min(...fng.history.map((x) => x.value)) +
        '–' +
        Math.max(...fng.history.map((x) => x.value))
      : '全网恐慌贪婪指数加载中';

    const html =
      '<div class="sentiment-grid">' +
      '<div class="gauge-card"><div class="gauge-label">Hotcoin 场内情绪</div><div class="gauge-value"><b class="' +
      toneClass(sent.tone) +
      '">' +
      sent.score +
      '</b><span>/100</span></div><div class="gauge-state ' +
      toneClass(sent.tone) +
      '">' +
      sent.label +
      '</div><div class="gauge-track"><i class="gauge-marker" style="left:' +
      sent.score.toFixed(1) +
      '%"></i></div><div class="gauge-ends"><span>冰点 0</span><span>中性 50</span><span>过热 100</span></div></div>' +
      '<div class="gauge-card"><div class="gauge-label">全网恐惧贪婪指数 <span class="gauge-src">alternative.me</span></div><div class="gauge-value"><b class="' +
      toneClass(fngTone) +
      '">' +
      (fng ? fng.cur.value : '--') +
      '</b><span>/100</span></div><div class="gauge-state ' +
      toneClass(fngTone) +
      '">' +
      (fng ? fng.label : '加载中') +
      '</div><div class="gauge-track fng-track"><i class="gauge-marker" style="left:' +
      (fng ? fng.cur.value : 0) +
      '%"></i></div><div class="gauge-ends"><span>极度恐惧 0</span><span>中性 50</span><span>极度贪婪 100</span></div>' +
      fngSvg(fng ? fng.history : []) +
      '<div class="spark-caption">' +
      fngMeta +
      '</div></div></div>' +
      '<div class="temp-diff"><b>' +
      temp.label +
      '</b> ' +
      temp.text +
      '</div>' +
      evidenceHtml([
        {
          name: '资金费率',
          tone: funding.tone,
          tag: funding.tag,
          text: funding.text,
        },
        ls
          ? {
              name: '多空持仓比',
              tone: ls.tone,
              tag: ls.tag,
              text:
                '多头持仓 ' +
                num(ls.longOi, 1) +
                ' ETH，空头持仓 ' +
                num(ls.shortOi, 1) +
                ' ETH，多空比 ' +
                ls.ratio.toFixed(2) +
                '（多头占 ' +
                ls.longShare.toFixed(1) +
                '%，空头占 ' +
                ls.shortShare.toFixed(1) +
                '%）。比值大于 1 表示多头持仓更多，小于 1 表示空头持仓更多；大户常用空单对冲现货，空头持仓多不等于一定会跌。',
            }
          : { name: '多空持仓比', tone: 'neutral', tag: '加载中', text: '正在读取 Hotcoin 多空持仓数据…' },
        oi
          ? {
              name: '持仓量变化（约 24h）',
              tone: oi.tone,
              tag: oi.label.split('：')[0],
              text:
                '对比 ' +
                cstDateTime(oi.oldAt) +
                ' 的快照（约 ' +
                oi.hoursAgo.toFixed(1) +
                ' 小时前）：多头 + 空头持仓量变化 ' +
                signedPct(oi.dOI) +
                '，同期价格 ' +
                signedPct(oi.dP) +
                '。' +
                oi.label +
                '。持仓量是用本页每 4 小时记录一次的公开数据快照对比的。',
            }
          : { name: '持仓量变化（约 24h）', tone: 'neutral', tag: '样本积累中', text: '需要本页积累至少约 24 小时的历史快照；目前还没有可比样本。' },
        flow
          ? {
              name: '瞬时主动买卖',
              tone: flow.tone,
              tag: flow.tag,
              text:
                '最近 ' +
                flow.rows +
                ' 笔成交（约 ' +
                flow.spanSec.toFixed(0) +
                ' 秒）：主动买入 ' +
                flow.buyEth.toFixed(1) +
                ' ETH，主动卖出 ' +
                flow.sellEth.toFixed(1) +
                ' ETH，主动买占比 ' +
                (flow.buyShare * 100).toFixed(1) +
                '%。样本很短，只代表这十几秒的成交方向，不代表全天资金流向。',
            }
          : { name: '瞬时主动买卖', tone: 'neutral', tag: '加载中', text: '正在读取 Hotcoin 最近逐笔成交…' },
        {
          name: '成交量',
          tone: 'neutral',
          tag: vol ? vol.label : '数据不足',
          text: vol
            ? '今日（北京时间）成交额约 ' +
              fmtCompactUsd(vol.todayAmt) +
              '，约为近 ' +
              vol.samples +
              ' 日全天均值的 ' +
              plainPct(vol.progress, 0) +
              '，而时间已过去 ' +
              plainPct(vol.elapsedPct, 0) +
              '。按时间折算属于「' +
              vol.label +
              '」；放量代表分歧和参与度增加，不单独代表涨跌方向。'
            : '成交额历史样本不足，暂时算不出量能进度。',
        },
      ]) +
      '<details class="assumptions"><summary>场内情绪分怎么算（0–100）</summary>' +
      '<div class="table-wrap"><table class="stats-table breakdown-table"><thead><tr><th>分项</th><th>权重</th><th>得分</th><th>读数</th></tr></thead><tbody>' +
      sent.components
        .map(
          (c) =>
            '<tr><td>' +
            c.label +
            '</td><td>' +
            c.weight +
            '</td><td>' +
            c.score.toFixed(1) +
            '</td><td>' +
            c.reading +
            '</td></tr>',
        )
        .join('') +
      '</tbody></table></div>' +
      '<p class="helper-line">分数越高越偏多/偏热，越低越偏空/偏冷；它是描述当下盘面温度的指标，不是涨跌预测。全网恐惧贪婪指数由 alternative.me 提供，不计入这个场內分数。' +
      fngMeta +
      '。</p></details>' +
      '<p class="helper-line">交易所不会公开谁在控盘。这里的情绪来自公开的价格结构、资金费率、持仓量、逐笔主动成交和外部恐惧贪婪指数；“极度恐惧”或“极度贪婪”都可能持续，也可能反转，不能单独当进出场信号。</p>';
    el.innerHTML = html;
  }

  // ---------- 渲染：建议 ----------
  function renderAdvice() {
    const el = $('adviceBody');
    if (!el) return;
    const m = computeMarket();
    if (!m) {
      el.innerHTML = '<p class="loading">盘面建议生成中…</p>';
      return;
    }
    const advice = buildAdvice(m);
    if (!advice) {
      el.innerHTML = '<p class="loading">盘面建议生成中…</p>';
      return;
    }
    el.innerHTML =
      '<div class="verdict advice-banner ' +
      advice.tone +
      '"><div class="verdict-label">当前盘面一句话</div><div class="verdict-main">' +
      advice.headline +
      '</div><div class="verdict-sub">' +
      advice.subline +
      '</div></div>' +
      '<ul class="advice-list">' +
      advice.items
        .map((it) => '<li class="advice-item"><div class="advice-title">' + it.title + '</div><p>' + it.text + '</p></li>')
        .join('') +
      '</ul>' +
      '<div class="level-wrap"><div class="level-label">关键观察位（现价 ' +
      fmtPrice(m.price) +
      '）</div><div class="level-row">' +
      advice.levels
        .map(
          (x) =>
            '<span class="level-chip ' +
            (x.side === '上方' ? 'above' : x.side === '下方' ? 'below' : 'here') +
            '"><em>' +
            x.label +
            '</em><b>' +
            fmtPrice(x.value) +
            '</b><span>' +
            x.side +
            '</span></span>',
        )
        .join('') +
      '</div></div>' +
      '<p class="disclaimer-mini">这些建议由当前盘面和情绪指标自动组合而成，只能作为观察和风险提示，不是交易指令，也不是投资建议。盘面变化很快，任何指标都可能失效；请用自己的风险承受能力做决定。</p>';
  }

  // ---------- 渲染：资金与杠杆 ----------
  function renderFunding() {
    const el = $('fundingBlock');
    if (!el) return;
    const q = state.quote;
    if (!q) {
      el.innerHTML = '<p class="loading">资金费率加载中…</p>';
      return;
    }
    const f = computeFunding();
    const hist = state.fundingHistory || [];
    const min = hist.length ? Math.min(...hist.map((x) => x.rate)) : null;
    const max = hist.length ? Math.max(...hist.map((x) => x.rate)) : null;
    const curTone = f.tone === 'bull' ? 'up' : f.tone === 'bear' ? 'down' : 'flat';
    el.innerHTML =
      '<div class="funding-grid">' +
      '<div class="fund-stat main"><span>本期费率</span><b class="' +
      curTone +
      '">' +
      (f.cur == null ? '--' : (f.cur * 100).toFixed(4) + '%') +
      '</b><small>年化约 ' +
      (f.annual == null ? '--' : f.annual.toFixed(1) + '%') +
      '</small></div>' +
      '<div class="fund-stat"><span>预计下期</span><b>' +
      (f.next == null ? '--' : (f.next * 100).toFixed(4) + '%') +
      '</b><small>年化约 ' +
      (f.next == null ? '--' : (f.next * 3 * 365 * 100).toFixed(1) + '%') +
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
      '<p class="fund-explain"><b>怎么理解：</b>资金费率为正，多头付钱给空头；为负，空头付钱给多头。它反映多空谁更愿意付费持仓：持续为正通常说明多头情绪更热，持续为负说明空头更热；但极端高/低也可能代表拥挤。Hotcoin 每 8 小时结算一次（北京时间约 00:00 / 08:00 / 16:00），费率会变，不是固定收益。</p>';
    tickCountdown();
  }

  function renderLeverage() {
    const el = $('leverageBlock');
    if (!el) return;
    const q = state.quote;
    const ls = computeLongShort();
    const oi = computeOiRegime();
    if (!q || !ls) {
      el.innerHTML = '<p class="loading">持仓数据加载中…</p>';
      return;
    }
    const tiles = [];
    tiles.push(tileHtml('多空持仓比', ls.tone, ls.tag, ls.ratio.toFixed(2), '多 / 空，按 ETH 计；多空持仓数据来自 /contracts。'));
    tiles.push(tileHtml('总持仓量（双边合计）', 'neutral', '', num(ls.total, 1) + ' ETH', '名义价值约 ' + fmtCompactUsd(q.oiUsd) + '；与 /public 的 totalPosition 口径不同。'));
    tiles.push(
      tileHtml(
        '持仓量变化（约24h）',
        oi ? oi.tone : 'neutral',
        oi ? oi.label.split('：')[0] : '样本积累中',
        oi ? signedPct(oi.dOI) : '--',
        oi ? '同期价格 ' + signedPct(oi.dP) + '，对比 ' + oi.hoursAgo.toFixed(1) + ' 小时前的快照' : '需要至少约 24 小时快照样本',
      ),
    );
    tiles.push(tileHtml('多头占比', 'bull', ls.longShare.toFixed(1) + '%', num(ls.longOi, 1) + ' ETH', '多头未平仓合约（以 ETH 计）'));
    tiles.push(tileHtml('空头占比', 'bear', ls.shortShare.toFixed(1) + '%', num(ls.shortOi, 1) + ' ETH', '空头未平仓合约（以 ETH 计）'));
    tiles.push(tileHtml('数据更新', 'neutral', '', '约每10分钟', '持仓量和多空比来自 Hotcoin 合约列表，非逐笔实时。'));
    el.innerHTML =
      '<div class="ls-head"><span>多头持仓 <b>' +
      num(ls.longOi, 1) +
      ' ETH</b></span><span>空头持仓 <b>' +
      num(ls.shortOi, 1) +
      ' ETH</b></span></div>' +
      '<div class="ls-bar"><div class="ls-fill long" style="width:' +
      ls.longShare.toFixed(2) +
      '%"></div><div class="ls-fill short" style="width:' +
      ls.shortShare.toFixed(2) +
      '%"></div></div>' +
      '<div class="ls-legend"><span><i class="dot up"></i>多头 ' +
      ls.longShare.toFixed(1) +
      '%</span><span><i class="dot down"></i>空头 ' +
      ls.shortShare.toFixed(1) +
      '%</span></div>' +
      '<div class="tile-grid">' +
      tiles.join('') +
      '</div>' +
      '<p class="helper-line">注意：Hotcoin 公开接口存在两种持仓口径，/public 的 totalPosition 是合约张数（1 张 = 0.01 ETH），/contracts 的 longOpenInterest / shortOpenInterest 以 ETH 计；本页的多空比和变化统一使用后者。多空比可能包含对冲盘，不能简单理解为“空头多就会跌”。</p>';
  }

  // ---------- 渲染：时段 ----------
  function slotRowHtml(slot, maxAbs, currentSlot, isToday) {
    if (slot.empty) {
      return (
        '<div class="slot-row is-empty' +
        (isToday && slot.i === currentSlot ? ' is-current' : '') +
        '"><div class="slot-name"><b>' +
        slot.label +
        '</b><span>' +
        slot.range +
        '</span></div><div class="slot-bar"><span class="slot-zero"></span></div><div class="slot-val"><b class="flat">—</b><span>未到</span></div></div>'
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
      '"><div class="slot-name"><b>' +
      slot.label +
      '</b><span>' +
      slot.range +
      '</span>' +
      (isCurrent ? '<em>进行中</em>' : '') +
      '</div><div class="slot-bar"><span class="slot-zero"></span><i class="' +
      tone +
      '" style="' +
      fillStyle +
      '"></i></div><div class="slot-val"><b class="' +
      tone +
      '">' +
      signedPct(ret) +
      '</b><span>振幅 ' +
      plainPct(slot.amp, 2) +
      '</span></div></div>'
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

  // ---------- 倒计时与渲染入口 ----------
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

  function renderDynamic() {
    renderStatus();
    renderHero();
    renderMarket();
    renderSentiment();
    renderFunding();
    renderAdvice();
    tickCountdown();
  }
  function renderAll() {
    renderDynamic();
    renderLeverage();
    renderSessions();
  }

  async function tick() {
    const now = Date.now();
    const jobs = [refreshQuoteAndFills()];
    if (now - state.lastH1At >= 60 * 1000) jobs.push(refreshH1());
    if (now - state.lastH4At >= 5 * 60 * 1000) jobs.push(refreshH4());
    if (now - state.lastContractsAt >= 10 * 60 * 1000) jobs.push(refreshContracts());
    if (now - state.lastFundingAt >= 10 * 60 * 1000) jobs.push(refreshFunding());
    if (now - state.lastFngAt >= 30 * 60 * 1000) jobs.push(refreshFng());
    if (now - state.lastHistoryAt >= 10 * 60 * 1000) jobs.push(refreshHistory());
    await Promise.allSettled(jobs);
  }

  async function init() {
    try {
      await loadSnapshot();
    } catch (e) {
      console.warn('snapshot load failed', e);
    }
    renderAll();
    tick().catch((e) => console.warn('initial refresh failed', e));
    setInterval(() => {
      if (!document.hidden) tick().catch((e) => console.warn('tick failed', e));
    }, 20000);
    setInterval(tickCountdown, 1000);
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) tick().catch((e) => console.warn('tick failed', e));
    });
  }

  init();
})();
