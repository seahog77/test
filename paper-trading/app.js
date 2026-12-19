const STORAGE_KEY = "kospi-paper-trading-v1";

const els = {
  metaLine: document.getElementById("metaLine"),
  currentDate: document.getElementById("currentDate"),
  dayProgress: document.getElementById("dayProgress"),
  nextDayBtn: document.getElementById("nextDayBtn"),
  resetBtn: document.getElementById("resetBtn"),
  statInitial: document.getElementById("statInitial"),
  statCash: document.getElementById("statCash"),
  statEquity: document.getElementById("statEquity"),
  statTotal: document.getElementById("statTotal"),
  statReturn: document.getElementById("statReturn"),
  statVsKospi: document.getElementById("statVsKospi"),
  searchInput: document.getElementById("searchInput"),
  stockRows: document.getElementById("stockRows"),
  selectedName: document.getElementById("selectedName"),
  selectedMeta: document.getElementById("selectedMeta"),
  priceChart: document.getElementById("priceChart"),
  ohlcBox: document.getElementById("ohlcBox"),
  qtyInput: document.getElementById("qtyInput"),
  maxBuyBtn: document.getElementById("maxBuyBtn"),
  orderPreview: document.getElementById("orderPreview"),
  buyBtn: document.getElementById("buyBtn"),
  sellBtn: document.getElementById("sellBtn"),
  orderMessage: document.getElementById("orderMessage"),
  holdingRows: document.getElementById("holdingRows"),
  tradeRows: document.getElementById("tradeRows"),
  endModal: document.getElementById("endModal"),
  endSummary: document.getElementById("endSummary"),
  endResetBtn: document.getElementById("endResetBtn"),
};

let market = null;
let state = null;
let selectedCode = null;

function won(value) {
  return `${Math.round(value).toLocaleString("ko-KR")}원`;
}

function pct(value) {
  const sign = value > 0 ? "+" : "";
  return `${sign}${value.toFixed(2)}%`;
}

function signedClass(value) {
  if (value > 0) return "up";
  if (value < 0) return "down";
  return "";
}

function stockByCode(code) {
  return market.stocks.find((stock) => stock.code === code);
}

function priceOn(stock, day = state.dayIndex) {
  return stock.close[day];
}

function prevClose(stock, day = state.dayIndex) {
  if (day > 0) return stock.close[day - 1];
  const lookback = stock.lookbackClose || [];
  return lookback.length ? lookback[lookback.length - 1] : stock.close[0];
}

function defaultState() {
  return {
    dayIndex: 0,
    cash: market.meta.initialCash,
    holdings: {},
    trades: [],
    finished: false,
  };
}

function saveState() {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
}

function loadState() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return defaultState();
    const parsed = JSON.parse(raw);
    if (
      typeof parsed.dayIndex !== "number" ||
      parsed.dayIndex < 0 ||
      parsed.dayIndex >= market.dates.length
    ) {
      return defaultState();
    }
    return parsed;
  } catch {
    return defaultState();
  }
}

function holdingsValue() {
  return Object.entries(state.holdings).reduce((sum, [code, pos]) => {
    const stock = stockByCode(code);
    return sum + pos.qty * priceOn(stock);
  }, 0);
}

function totalAsset() {
  return state.cash + holdingsValue();
}

function setMessage(text, isError = false) {
  els.orderMessage.textContent = text;
  els.orderMessage.style.color = isError ? "#e25b4a" : "";
}

function renderStats() {
  const total = totalAsset();
  const ret = ((total - market.meta.initialCash) / market.meta.initialCash) * 100;
  const kospiRet =
    ((market.kospi[state.dayIndex] - market.kospi[0]) / market.kospi[0]) * 100;
  const vs = ret - kospiRet;

  els.currentDate.textContent = market.dates[state.dayIndex];
  els.dayProgress.textContent = `${state.dayIndex + 1} / ${market.dates.length}일`;
  els.statInitial.textContent = won(market.meta.initialCash);
  els.statCash.textContent = won(state.cash);
  els.statEquity.textContent = won(holdingsValue());
  els.statTotal.textContent = won(total);
  els.statReturn.textContent = pct(ret);
  els.statReturn.className = signedClass(ret);
  els.statVsKospi.textContent = pct(vs);
  els.statVsKospi.className = signedClass(vs);
  const lastDay = state.dayIndex >= market.dates.length - 1;
  els.nextDayBtn.disabled = state.finished;
  els.nextDayBtn.textContent = state.finished ? "시즌 종료" : lastDay ? "결과 보기" : "하루 넘기기";
}

function renderStocks() {
  const query = els.searchInput.value.trim().toLowerCase();
  const rows = market.stocks
    .filter((stock) => {
      if (!query) return true;
      return stock.name.toLowerCase().includes(query) || stock.code.includes(query);
    })
    .map((stock) => {
      const close = priceOn(stock);
      const prev = prevClose(stock);
      const change = prev === 0 ? 0 : ((close - prev) / prev) * 100;
      const held = state.holdings[stock.code]?.qty || 0;
      const active = stock.code === selectedCode ? "active" : "";
      return `<tr class="${active}" data-code="${stock.code}">
        <td>${stock.name}<br /><span class="muted">${stock.code}</span></td>
        <td>${close.toLocaleString("ko-KR")}</td>
        <td class="${signedClass(change)}">${pct(change)}</td>
        <td>${held ? held.toLocaleString("ko-KR") : "-"}</td>
      </tr>`;
    })
    .join("");
  els.stockRows.innerHTML = rows || `<tr><td colspan="4">검색 결과가 없습니다.</td></tr>`;
}

function drawChart(stock) {
  const canvas = els.priceChart;
  const ctx = canvas.getContext("2d");
  const ratio = window.devicePixelRatio || 1;
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  canvas.width = Math.floor(width * ratio);
  canvas.height = Math.floor(height * ratio);
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  ctx.clearRect(0, 0, width, height);

  if (!stock) {
    ctx.fillStyle = "#9aab96";
    ctx.font = "14px IBM Plex Sans KR";
    ctx.fillText("종목을 선택하면 지금까지의 종가 흐름이 그려집니다.", 20, 36);
    return;
  }

  const lookback = stock.lookbackClose || [];
  const series = lookback.concat(stock.close.slice(0, state.dayIndex + 1));
  const min = Math.min(...series);
  const max = Math.max(...series);
  const pad = 18;
  const span = Math.max(max - min, 1);
  const startX =
    pad + (lookback.length / Math.max(series.length - 1, 1)) * (width - pad * 2);

  ctx.strokeStyle = "#2d392c";
  ctx.beginPath();
  ctx.moveTo(pad, height - pad);
  ctx.lineTo(width - pad, height - pad);
  ctx.stroke();

  if (lookback.length) {
    ctx.strokeStyle = "rgba(215, 181, 109, 0.35)";
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(startX, pad);
    ctx.lineTo(startX, height - pad);
    ctx.stroke();
    ctx.setLineDash([]);
  }

  ctx.beginPath();
  series.forEach((price, i) => {
    const x = pad + (i / Math.max(series.length - 1, 1)) * (width - pad * 2);
    const y = pad + (1 - (price - min) / span) * (height - pad * 2);
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  });
  ctx.strokeStyle = series[series.length - 1] >= series[0] ? "#e25b4a" : "#4d8fe8";
  ctx.lineWidth = 2;
  ctx.stroke();

  const last = series[series.length - 1];
  const lastX = width - pad;
  const lastY = pad + (1 - (last - min) / span) * (height - pad * 2);
  ctx.fillStyle = ctx.strokeStyle;
  ctx.beginPath();
  ctx.arc(lastX, lastY, 4, 0, Math.PI * 2);
  ctx.fill();
}

function renderSelected() {
  const stock = selectedCode ? stockByCode(selectedCode) : null;
  if (!stock) {
    els.selectedName.textContent = "종목을 선택하세요";
    els.selectedMeta.textContent = "왼쪽 목록에서 종목을 고르면 차트와 주문이 열립니다.";
    els.ohlcBox.innerHTML = "";
    drawChart(null);
    updatePreview();
    return;
  }

  const i = state.dayIndex;
  const close = stock.close[i];
  const prev = prevClose(stock, i);
  const change = ((close - prev) / prev) * 100;
  els.selectedName.textContent = `${stock.name} (${stock.code})`;
  els.selectedMeta.innerHTML = `종가 ${close.toLocaleString("ko-KR")}원 · <span class="${signedClass(change)}">${pct(change)}</span>`;
  els.ohlcBox.innerHTML = `
    <div><span>시가</span><strong>${stock.open[i].toLocaleString("ko-KR")}</strong></div>
    <div><span>고가</span><strong>${stock.high[i].toLocaleString("ko-KR")}</strong></div>
    <div><span>저가</span><strong>${stock.low[i].toLocaleString("ko-KR")}</strong></div>
    <div><span>거래량</span><strong>${stock.volume[i].toLocaleString("ko-KR")}</strong></div>
  `;
  drawChart(stock);
  updatePreview();
}

function renderHoldings() {
  const entries = Object.entries(state.holdings);
  if (!entries.length) {
    els.holdingRows.innerHTML = `<tr><td colspan="5">보유 종목이 없습니다.</td></tr>`;
    return;
  }
  els.holdingRows.innerHTML = entries
    .map(([code, pos]) => {
      const stock = stockByCode(code);
      const value = pos.qty * priceOn(stock);
      const pnl = value - pos.qty * pos.avgPrice;
      const pnlPct = (pnl / (pos.qty * pos.avgPrice)) * 100;
      return `<tr data-code="${code}">
        <td>${stock.name}</td>
        <td>${pos.qty.toLocaleString("ko-KR")}</td>
        <td>${Math.round(pos.avgPrice).toLocaleString("ko-KR")}</td>
        <td>${Math.round(value).toLocaleString("ko-KR")}</td>
        <td class="${signedClass(pnl)}">${Math.round(pnl).toLocaleString("ko-KR")} (${pct(pnlPct)})</td>
      </tr>`;
    })
    .join("");
}

function renderTrades() {
  if (!state.trades.length) {
    els.tradeRows.innerHTML = `<tr><td colspan="5">아직 매매가 없습니다.</td></tr>`;
    return;
  }
  els.tradeRows.innerHTML = state.trades
    .slice()
    .reverse()
    .slice(0, 40)
    .map((trade) => {
      const sideClass = trade.side === "buy" ? "up" : "down";
      const sideLabel = trade.side === "buy" ? "매수" : "매도";
      return `<tr>
        <td>${trade.date}</td>
        <td class="${sideClass}">${sideLabel}</td>
        <td>${trade.name}</td>
        <td>${trade.qty.toLocaleString("ko-KR")}</td>
        <td>${Math.round(trade.amount).toLocaleString("ko-KR")}</td>
      </tr>`;
    })
    .join("");
}

function updatePreview() {
  const stock = selectedCode ? stockByCode(selectedCode) : null;
  const qty = Number(els.qtyInput.value);
  if (!stock || !Number.isInteger(qty) || qty <= 0) {
    els.orderPreview.textContent = "수량과 종목을 확인하세요.";
    return;
  }
  const amount = qty * priceOn(stock);
  els.orderPreview.textContent = `${stock.name} ${qty.toLocaleString("ko-KR")}주 · ${won(amount)}`;
}

function renderAll() {
  renderStats();
  renderStocks();
  renderSelected();
  renderHoldings();
  renderTrades();
  if (state.finished) showEndModal();
}

function currentQty() {
  return Number(els.qtyInput.value);
}

function buy() {
  const stock = selectedCode ? stockByCode(selectedCode) : null;
  const qty = currentQty();
  if (!stock) return setMessage("먼저 종목을 선택하세요.", true);
  if (!Number.isInteger(qty) || qty <= 0) return setMessage("수량은 1주 이상 정수여야 합니다.", true);
  const price = priceOn(stock);
  const amount = qty * price;
  if (amount > state.cash) return setMessage("현금이 부족합니다.", true);

  const prev = state.holdings[stock.code] || { qty: 0, avgPrice: 0 };
  const nextQty = prev.qty + qty;
  const avgPrice = (prev.qty * prev.avgPrice + amount) / nextQty;
  state.holdings[stock.code] = { qty: nextQty, avgPrice };
  state.cash -= amount;
  state.trades.push({
    date: market.dates[state.dayIndex],
    side: "buy",
    code: stock.code,
    name: stock.name,
    qty,
    price,
    amount,
  });
  saveState();
  setMessage(`${stock.name} ${qty}주를 매수했습니다.`);
  renderAll();
}

function sell() {
  const stock = selectedCode ? stockByCode(selectedCode) : null;
  const qty = currentQty();
  if (!stock) return setMessage("먼저 종목을 선택하세요.", true);
  if (!Number.isInteger(qty) || qty <= 0) return setMessage("수량은 1주 이상 정수여야 합니다.", true);
  const pos = state.holdings[stock.code];
  if (!pos || pos.qty < qty) return setMessage("보유 수량이 부족합니다.", true);

  const price = priceOn(stock);
  const amount = qty * price;
  pos.qty -= qty;
  if (pos.qty === 0) delete state.holdings[stock.code];
  state.cash += amount;
  state.trades.push({
    date: market.dates[state.dayIndex],
    side: "sell",
    code: stock.code,
    name: stock.name,
    qty,
    price,
    amount,
  });
  saveState();
  setMessage(`${stock.name} ${qty}주를 매도했습니다.`);
  renderAll();
}

function nextDay() {
  if (state.finished) return;
  if (state.dayIndex >= market.dates.length - 1) {
    state.finished = true;
    saveState();
    renderAll();
    return;
  }
  state.dayIndex += 1;
  saveState();
  setMessage(`${market.dates[state.dayIndex]} 종가가 반영되었습니다.`);
  renderAll();
}

function resetGame() {
  state = defaultState();
  selectedCode = market.stocks[0].code;
  els.searchInput.value = "";
  els.qtyInput.value = "1";
  saveState();
  els.endModal.classList.add("hidden");
  setMessage("새 시즌을 시작했습니다. 투자 자금은 1억 원입니다.");
  renderAll();
}

function showEndModal() {
  const total = totalAsset();
  const ret = ((total - market.meta.initialCash) / market.meta.initialCash) * 100;
  const kospiRet =
    ((market.kospi[state.dayIndex] - market.kospi[0]) / market.kospi[0]) * 100;
  els.endSummary.textContent = `최종 자산 ${won(total)}, 수익률 ${pct(ret)}. 같은 기간 코스피는 ${pct(kospiRet)}입니다.`;
  els.endModal.classList.remove("hidden");
}

function bindEvents() {
  els.nextDayBtn.addEventListener("click", nextDay);
  els.resetBtn.addEventListener("click", resetGame);
  els.endResetBtn.addEventListener("click", resetGame);
  els.buyBtn.addEventListener("click", buy);
  els.sellBtn.addEventListener("click", sell);
  els.searchInput.addEventListener("input", renderStocks);
  els.qtyInput.addEventListener("input", updatePreview);
  els.maxBuyBtn.addEventListener("click", () => {
    const stock = selectedCode ? stockByCode(selectedCode) : null;
    if (!stock) return;
    const qty = Math.floor(state.cash / priceOn(stock));
    els.qtyInput.value = String(Math.max(qty, 1));
    updatePreview();
  });
  document.querySelectorAll("[data-qty]").forEach((btn) => {
    btn.addEventListener("click", () => {
      els.qtyInput.value = btn.dataset.qty;
      updatePreview();
    });
  });
  els.stockRows.addEventListener("click", (event) => {
    const row = event.target.closest("tr[data-code]");
    if (!row) return;
    selectedCode = row.dataset.code;
    renderStocks();
    renderSelected();
  });
  els.holdingRows.addEventListener("click", (event) => {
    const row = event.target.closest("tr[data-code]");
    if (!row) return;
    selectedCode = row.dataset.code;
    renderStocks();
    renderSelected();
  });
  window.addEventListener("resize", () => renderSelected());
}

async function boot() {
  const response = await fetch("./data/market.json");
  market = await response.json();
  state = loadState();
  selectedCode = market.stocks[0].code;
  els.metaLine.textContent = `${market.meta.start} ~ ${market.meta.end} · ${market.meta.universe} · 시작 자금 ${won(market.meta.initialCash)}`;
  bindEvents();
  renderAll();
}

boot().catch((error) => {
  document.body.innerHTML = `<p style="padding:24px">시세 데이터를 불러오지 못했습니다. ${error}</p>`;
});
