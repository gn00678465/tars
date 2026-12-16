# /// script
# requires-python = ">=3.12"
# dependencies = []
#
# [tool.tars]
# name = "stock-quote"
# summary = "從 FinMind 讀台股與美股最近一個交易日的收盤價與日期（唯讀，不寫檔）"
# secret = "finmind"
# domains = ["api.finmindtrade.com"]
# effects = "read-only"
# args = "--id <代號,代號>（數字開頭是台股，其餘是美股；最多 20 個）"
# outputs = "stdout 印一行 JSON：{quotes: [{id, market, currency, close, date, dataset}], missing: [{id, reason}]}。date 是那筆收盤價的交易日，不是今天。reason 是 no_data（期間內沒有資料）、quota（FinMind 額度用完，之後的代號沒有查）或 request_failed: <短訊息>"
# exit = { 0 = "沒有請求失敗，missing 只可能有 no_data", 1 = "有代號是 request_failed 或 quota，仍印那行 JSON", 2 = "參數錯", 3 = "沒有金鑰" }
# ///
import argparse, datetime, http.client, json, math, os, re, sys, urllib.error, urllib.parse, urllib.request

API = "https://api.finmindtrade.com/api/v4/data"
ID = re.compile(r"^[0-9A-Za-z._-]{1,12}$")
DATE = re.compile(r"^\d{4}-\d{2}-\d{2}$", re.ASCII)
MAX_IDS = 20
LOOKBACK_DAYS = 14
# Taiwan has no daylight saving time, so a fixed offset needs no tz database in the sandbox.
TAIPEI = datetime.timezone(datetime.timedelta(hours=8))
# US prices use Close, not Adj_Close: the ledger's cost is not adjusted for dividends or splits.
MARKETS = {
    "tw": ("TaiwanStockPrice", "close", "TWD"),
    "us": ("USStockPrice", "Close", "USD"),
}


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    # A redirect would carry the Authorization header to whatever host it names.
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


class Quota(Exception):
    pass


def parse_ids(p: argparse.ArgumentParser, values: list[str]) -> list[str]:
    ids: list[str] = []
    for value in values:
        for piece in value.split(","):
            code = piece.strip().upper()
            if not ID.match(code):
                p.error(f"代號格式不對：{piece.strip()!r}")
            if code not in ids:
                ids.append(code)
    if len(ids) > MAX_IDS:
        p.error(f"最多 {MAX_IDS} 個代號，收到 {len(ids)} 個")
    return ids


def fetch(opener, key: str, dataset: str, code: str, start: str):
    query = urllib.parse.urlencode({"dataset": dataset, "data_id": code, "start_date": start})
    req = urllib.request.Request(f"{API}?{query}", headers={"Authorization": f"Bearer {key}"})
    try:
        with opener.open(req, timeout=5) as r:
            body = json.load(r)
    except urllib.error.HTTPError as e:
        if e.code == 402:
            raise Quota() from None
        raise RuntimeError(f"HTTP {e.code}") from None
    except (urllib.error.URLError, http.client.HTTPException, OSError) as e:
        raise RuntimeError(str(getattr(e, "reason", e)) or type(e).__name__) from None
    except ValueError:
        raise RuntimeError("回應不是 JSON") from None
    if not isinstance(body, dict):
        raise RuntimeError("回應格式不對")
    if body.get("status") == 402:
        raise Quota()
    if body.get("status") != 200 or not isinstance(body.get("data"), list):
        raise RuntimeError(f"FinMind status {body.get('status')!r}")
    return body["data"]


def latest(rows: list, field: str):
    """The row with the latest date and a positive, finite close; the API's order is not relied on."""
    best = None
    for row in rows:
        if not isinstance(row, dict):
            continue
        date, close = row.get("date"), row.get(field)
        # Only an ISO date sorts correctly as a string; anything else (a lone surrogate included,
        # which print cannot encode) is not a usable row.
        if not isinstance(date, str) or not DATE.match(date):
            continue
        if isinstance(close, bool) or not isinstance(close, (int, float)):
            continue
        # json accepts NaN, Infinity and 1e999, and an integer too large for a float; none is a price.
        try:
            value = float(close)
        except OverflowError:
            continue
        if not math.isfinite(value) or value <= 0:
            continue
        if best is None or date > best[0]:
            best = (date, value)
    return best


def main() -> int:
    p = argparse.ArgumentParser(prog="stock-quote")
    p.add_argument("--id", action="append", required=True, help="代號，用逗號分隔")
    ids = parse_ids(p, p.parse_args().id)

    key = (os.environ.get("TARS_SECRET") or "").strip()
    if not key:
        print("沒有金鑰：請使用者執行 tars secret set finmind", file=sys.stderr)
        return 3

    start = (datetime.datetime.now(TAIPEI).date() - datetime.timedelta(days=LOOKBACK_DAYS)).isoformat()
    opener = urllib.request.build_opener(_NoRedirect)
    quotes: list[dict] = []
    missing: list[dict] = []
    failed = False
    for i, code in enumerate(ids):
        market = "tw" if code[0].isdigit() else "us"
        dataset, field, currency = MARKETS[market]
        try:
            rows = fetch(opener, key, dataset, code, start)
        except Quota:
            # Once the quota is spent every further request would also be refused.
            missing += [{"id": rest, "reason": "quota"} for rest in ids[i:]]
            failed = True
            break
        except RuntimeError as e:
            message = str(e).replace(key, "<key>")[:120]
            missing.append({"id": code, "reason": f"request_failed: {message}"})
            failed = True
            continue
        found = latest(rows, field)
        if found is None:
            missing.append({"id": code, "reason": "no_data"})
            continue
        date, close = found
        quotes.append(
            {"id": code, "market": market, "currency": currency, "close": close, "date": date, "dataset": dataset}
        )
    print(json.dumps({"quotes": quotes, "missing": missing}, ensure_ascii=False, allow_nan=False))
    return 1 if failed else 0


sys.exit(main())
