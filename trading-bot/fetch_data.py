"""Download 4h OHLCV candles (public, no keys) to data/<SYMBOL>_4h.csv."""
import csv, json, sys, time, urllib.request
from pathlib import Path

URL = "https://data-api.binance.vision/api/v3/klines?symbol={s}&interval=4h&startTime={t}&limit=1000"

def fetch(symbol, start_ms=1502942400000):  # 2017-08-17, first Binance candle
    rows, t = [], start_ms
    while True:
        with urllib.request.urlopen(URL.format(s=symbol, t=t), timeout=30) as r:
            batch = json.load(r)
        if not batch:
            break
        rows += [[b[0], *b[1:6]] for b in batch]
        t = batch[-1][0] + 1
        if len(batch) < 1000:
            break
        time.sleep(0.2)
    out = Path(__file__).parent / "data" / f"{symbol}_4h.csv"
    with out.open("w", newline="") as f:
        w = csv.writer(f); w.writerow(["ts", "open", "high", "low", "close", "volume"]); w.writerows(rows)
    print(symbol, len(rows), "candles ->", out)

if __name__ == "__main__":
    for s in sys.argv[1:] or ["BTCUSDT", "ETHUSDT"]:
        fetch(s)
