# -*- coding: utf-8 -*-
"""코스피 시총 상위 보통주 50개의 최근 1년 일봉을 market.json으로 저장한다."""
from __future__ import annotations

import json
import time
from datetime import datetime
from pathlib import Path

import FinanceDataReader as fdr
import pandas as pd

LOOKBACK_START = "2025-09-01"
START = "2025-12-19"
END = "2026-12-18"
INITIAL_CASH = 100_000_000
OUT = Path(__file__).resolve().parents[1] / "data" / "market.json"


def is_preferred(code: str, name: str) -> bool:
    if not str(code).isdigit() or len(str(code)) != 6:
        return True
    return bool(pd.Series([name]).str.contains(r"우[A-Z]?$", regex=True).iloc[0])


def main() -> None:
    listing = fdr.StockListing("KOSPI")
    common = listing.loc[
        ~listing.apply(lambda r: is_preferred(r["Code"], r["Name"]), axis=1)
    ].sort_values("Marcap", ascending=False).head(50)

    calendar = fdr.DataReader("005930", START, END)
    dates = [d.strftime("%Y-%m-%d") for d in calendar.index]
    index = pd.to_datetime(dates)
    lookback_hist = fdr.DataReader("005930", LOOKBACK_START, START)
    lookback_dates = [
        d.strftime("%Y-%m-%d")
        for d in lookback_hist.index
        if d.strftime("%Y-%m-%d") < START
    ]
    lookback_index = pd.to_datetime(lookback_dates)

    stocks = []
    for row in common.itertuples(index=False):
        full = fdr.DataReader(row.Code, LOOKBACK_START, END).copy()
        full.index = pd.to_datetime(full.index).tz_localize(None)
        hist = full.reindex(index)
        lookback = full.reindex(lookback_index)
        for frame in (hist, lookback):
            for col in ("Open", "High", "Low", "Close"):
                frame[col] = frame[col].ffill().bfill()
            frame["Volume"] = frame["Volume"].fillna(0)
        if hist["Close"].isna().any() or lookback["Close"].isna().any():
            raise RuntimeError(f"가격 결측: {row.Code} {row.Name}")
        stocks.append(
            {
                "code": row.Code,
                "name": row.Name,
                "marketCap": int(row.Marcap),
                "lookbackClose": [int(round(x)) for x in lookback["Close"].tolist()],
                "open": [int(round(x)) for x in hist["Open"].tolist()],
                "high": [int(round(x)) for x in hist["High"].tolist()],
                "low": [int(round(x)) for x in hist["Low"].tolist()],
                "close": [int(round(x)) for x in hist["Close"].tolist()],
                "volume": [int(x) for x in hist["Volume"].tolist()],
            }
        )
        time.sleep(0.05)

    kospi = fdr.DataReader("KS11", START, END)
    kospi.index = pd.to_datetime(kospi.index).tz_localize(None)
    kospi = kospi.reindex(index)
    kospi["Close"] = kospi["Close"].ffill().bfill()

    payload = {
        "meta": {
            "title": "코스피 대표 50 모의투자",
            "start": dates[0],
            "end": dates[-1],
            "days": len(dates),
            "initialCash": INITIAL_CASH,
            "universe": "KOSPI 시가총액 상위 보통주 50",
            "asOf": datetime.now().strftime("%Y-%m-%d"),
            "source": "FinanceDataReader",
            "priceBasis": "일봉 종가",
        },
        "dates": dates,
        "lookbackDates": lookback_dates,
        "kospi": [round(float(x), 2) for x in kospi["Close"].tolist()],
        "stocks": stocks,
    }
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(json.dumps(payload, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    print(f"saved {OUT} stocks={len(stocks)} days={len(dates)}")


if __name__ == "__main__":
    main()
