// TradeMind AI - Background Service Worker
const API = 'https://morningstar.zo.space/api';
const DHAN_TOKEN = '[REDACTED — LOAD FROM SECRET MANAGER]';

let cache = { signals: [], accuracy: null, lastFetch: 0 };

chrome.runtime.onMessage.addListener((msg, _, reply) => {
  if (msg.type === 'GET_DATA') reply(cache);
  if (msg.type === 'REFRESH') refreshData().then(reply);
  if (msg.type === 'TRADE') placeOrder(msg.symbol, msg.signal, msg.qty).then(reply);
  return true;
});

async function refreshData() {
  try {
    const res = await fetch(`${API}/backtest/llm-accuracy?symbols=RELIANCE,INFY,TCS&start=2024-01-01&end=2025-04-01`);
    const data = await res.json();
    cache = { signals: data.recentTrades || [], accuracy: data.summary || {}, lastFetch: Date.now() };
    chrome.runtime.sendMessage({ type: 'DATA_UPDATED', data: cache });
    return { success: true, ...cache };
  } catch(e) { return { success: false, error: e.message }; }
}

async function placeOrder(symbol, signal, qty) {
  try {
    const res = await fetch(`${API}/dhan/papertrade?symbol=${symbol}&signal=${signal}&quantity=${qty}`, { method: 'POST' });
    return await res.json();
  } catch(e) { return { error: e.message }; }
}

setInterval(refreshData, 60000);
refreshData();
console.log('TradeMind AI: Background service active');