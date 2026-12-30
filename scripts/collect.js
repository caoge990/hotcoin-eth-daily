// 采集 Hotcoin ETHUSDT 永续的公开行情快照，累积「持仓量/资金费」历史。
// 用法：node scripts/collect.js [--force]
// 只读公开接口，不需要任何 API Key，也不涉及下单。
const fs = require('fs');
const path = require('path');

const API = 'https://api-ct.hotcoin.fit';
const SYMBOL = 'ETHUSDT';
const ROOT = path.resolve(__dirname, '..');
const DATA = path.join(ROOT, 'data');
const HISTORY_FILE = path.join(DATA, 'history.json');
const SNAPSHOT_FILE = path.join(DATA, 'snapshot.json');
const FORCE = process.argv.includes('--force');
const MIN_GAP_MS = 3 * 3600 * 1000; // 定时任务每 4 小时一次；3 小时内重复运行不追加

async function getJson(pathname, timeoutMs = 20000) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(API + pathname, {
      signal: ctl.signal,
      headers: { 'User-Agent': 'hotcoin-eth-daily/1.0 (read-only)', Accept: 'application/json' },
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
  // Hotcoin 永续 K 线字段顺序：[时间, 最低, 最高, 开盘, 收盘, 成交量(张), 成交额(USDT)]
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

function parseFunding(rows) {
  if (!Array.isArray(rows)) return [];
  return rows
    .map((r) => ({ t: Number(r.timeIndex), rate: Number(r.feeRate) }))
    .filter((f) => Number.isFinite(f.t) && Number.isFinite(f.rate))
    .sort((a, b) => a.t - b.t);
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJson(file, value, pretty = false) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, pretty ? 2 : 0));
}

function beijingDate(ts) {
  return new Date(ts + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

async function main() {
  const [premiumRes, contractsRes, dayRes, h4Res, h1Res, fundingRes] = await Promise.all([
    getJson(`/api/v1/perpetual/public/${SYMBOL}/premiumIndex`),
    getJson('/api/v1/perpetual/public/contracts'),
    getJson(`/api/v1/perpetual/public/${SYMBOL}/candles?kline=day&size=40&klineType=1`),
    getJson(`/api/v1/perpetual/public/${SYMBOL}/candles?kline=4hour&size=450&klineType=1`),
    getJson(`/api/v1/perpetual/public/${SYMBOL}/candles?kline=1hour&size=240&klineType=1`),
    getJson(`/api/v1/perpetual/public/${SYMBOL}/fee-rate`),
  ]);

  const premium = premiumRes.data || {};
  const list = Array.isArray(contractsRes.data) ? contractsRes.data : [];
  const eth = list.find(
    (c) => String(c.baseCurrency).toLowerCase() === 'eth' && String(c.targetCurrency).toLowerCase() === 'usdt',
  );
  if (!eth) throw new Error('contracts 接口里没有找到 ETH/USDT 永续');

  // 全网恐惧贪婪指数（alternative.me 日度数据，外部情绪参考）
  let fearGreed = [];
  try {
    const fngRes = await fetch('https://api.alternative.me/fng/?limit=8', {
      headers: { 'User-Agent': 'hotcoin-eth-daily/1.1 (read-only)', Accept: 'application/json' },
      signal: AbortSignal.timeout(15000),
    });
    if (fngRes.ok) {
      const fngJson = await fngRes.json();
      fearGreed = (Array.isArray(fngJson.data) ? fngJson.data : [])
        .map((r) => ({
          t: Number(r.timestamp) * 1000,
          value: Number(r.value),
          label: String(r.value_classification || ''),
        }))
        .filter((x) => Number.isFinite(x.t) && Number.isFinite(x.value))
        .sort((a, b) => a.t - b.t);
    }
  } catch (e) {
    console.warn('[collect] fear & greed fetch failed:', e && e.message ? e.message : e);
  }

  const daily = parseCandles(dayRes.data);
  const fourHour = parseCandles(h4Res.data);
  const hourly = parseCandles(h1Res.data);
  const fundingHistory = parseFunding(fundingRes.data && fundingRes.data.rows);
  const fetchedAt = Date.now();

  const hasOi = Number.isFinite(Number(eth.longOpenInterest)) && Number(eth.longOpenInterest) > 0;
  const price = Number(premium.lastPrice || eth.lastPrice);
  const record = {
    t: fetchedAt,
    date: beijingDate(fetchedAt),
    price,
    mark: Number(premium.markPrice || eth.indexPrice || price),
    index: Number(premium.indexPrice || price),
    funding: Number(premium.lastFeeRate ?? eth.fundingRate ?? 0),
    nextFunding: Number(premium.estimateFeeRate ?? eth.nextFundingRate ?? 0),
    nextFundingAt: Number(eth.nextFundingRateTimestamp || premium.liquidationTime || 0),
    longOiEth: hasOi ? Number(eth.longOpenInterest) : null,
    shortOiEth: hasOi ? Number(eth.shortOpenInterest) : null,
    longOiUsd: hasOi ? Number(eth.longOpenInterestUsd) : null,
    shortOiUsd: hasOi ? Number(eth.shortOpenInterestUsd) : null,
    oiUsd: hasOi ? Number(eth.openInterestUsd) : null,
    totalContracts: Number(premium.totalPosition || 0) || null,
    volume24Usd: Number(eth.targetVolume || 0) || null,
    high24: Number(eth.high || 0) || null,
    low24: Number(eth.low || 0) || null,
  };

  const history = readJson(HISTORY_FILE, []);
  const last = history.length ? history[history.length - 1] : null;
  let appended = false;
  if (FORCE || !last || fetchedAt - Number(last.t) >= MIN_GAP_MS) {
    history.push(record);
    appended = true;
  }
  const cutoff = fetchedAt - 400 * 86400 * 1000;
  const trimmed = history.filter((r) => Number(r.t) >= cutoff);
  writeJson(HISTORY_FILE, trimmed);

  const snapshot = {
    updatedAt: fetchedAt,
    source: API,
    note: 'Hotcoin 永续公开接口只读快照；页面会优先实时读取官方接口，失败时回退到本快照。',
    quote: record,
    contract: {
      maxLever: 200,
      unitAmount: Number(eth.unitAmount || 0.01),
      minTradeUnit: Number(eth.minTradeUnit || 1),
      fundingIntervalMinutes: Number(eth.fundingIntervalMinutes || 480),
    },
    candles: { day: daily, h4: fourHour, h1: hourly },
    fundingHistory,
    fearGreed,
  };
  writeJson(SNAPSHOT_FILE, snapshot);

  console.log(
    `[collect] ${new Date(fetchedAt).toISOString()} price=${price} funding=${record.funding} ` +
      `longOI=${record.longOiEth} shortOI=${record.shortOiEth} history=${trimmed.length} appended=${appended}`,
  );
}

main().catch((err) => {
  console.error('[collect] failed:', err && err.stack ? err.stack : err);
  process.exitCode = 1;
});
