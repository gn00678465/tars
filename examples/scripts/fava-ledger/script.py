# /// script
# requires-python = ">=3.12"
# dependencies = []
#
# [tool.tars]
# name = "fava-ledger"
# summary = "在 beancount fava 新增、更新、刪除待核准交易、用 BQL 查詢、讀某一天的花費與帳戶清單"
# secret = "fava"
# domains = ["host:fava"]
# effects = "external-write"
# dangerous = ["update", "delete"]
# args = "add --source <帳戶> --target <帳戶> --amount <金額> --narration <描述> [--date YYYY-MM-DD | --time RFC3339] [--payee <人>] [--tag <標籤>]... [--meta k=v]... [--key <key>] [--dry-run] | query --bql <BQL> | spending --date YYYY-MM-DD | buy --commodity <商品代號> --units <股數> --price <單價> (--total <扣款總額> | --fee <手續費>) --holdings <持倉帳戶> --settlement <付款帳戶> [--fees-account <費用帳戶>] [--currency TWD] [--symbol <顯示代號>] [--date YYYY-MM-DD] [--narration <描述>] [--key <key>] [--flag * | !] [--write [--dry-run]] | update --id <id> [--key <key>] --source <帳戶> --target <帳戶> --amount <金額> --narration <描述> (--date YYYY-MM-DD | --time RFC3339) [--payee <人>] [--tag <標籤>]... [--meta k=v]... [--dry-run] | delete --id <id> [--key <key>] | accounts"
# outputs = "add、query、spending、update、delete、accounts 成功時 stdout 印一行 JSON：{status: <HTTP 狀態>, body: <fava 回應>}，add 另外多一個 key，同一個 key 已寫入過（fava 回 created: false、不是 dry_run）時再多 existing: true 與 note，表示是同一筆、帳本沒有變；fava 拒絕請求時（結束碼 4）印 {status, code: <錯誤代碼，例如 key_conflict、ambiguous_account、unknown_account、invalid_account_name、not_found、stale、approved、ambiguous_key、ambiguous_entry、write_state_unknown>, message, ...}，另有 field、candidates 時一併帶出，fava 回應最外層有 id、entry（那筆交易目前的樣子）或 pending（write_state_unknown 列出的未完成寫入）時也帶出；fava 回的是平的 {error: <代碼>} 時印 error；fava 出錯（5xx）而回應是 JSON 錯誤時用同樣格式印出，結束碼 1；update、delete 連線中斷、逾時或回應不是 JSON 時不重送，結束碼 1，stderr 寫結果不明。buy 不加 --write 時不連網路、不用金鑰，只印 {entry, gross, fee, total}；加 --write 時經 fava 的 trades 端點寫入待核准交易，印 {status, key, preview: <本機算出的分錄>, body: <fava 回應>}，同一個 key 已寫入過（不是 --dry-run）時也多 existing: true 與 note"
# exit = { 0 = "成功", 1 = "連不上 fava、轉址或服務出錯", 2 = "參數錯", 3 = "沒有金鑰或 fava 網址、金鑰或網址格式不符、token 被拒", 4 = "fava 拒絕這個請求（帳戶不明、key 衝突、403 等），細節在 stdout" }
#
# [tool.tars.cards]
# add = "記帳：{narration} {amount} 元"
# query = "查詢帳本：{bql}"
# spending = "查 {date} 的花費"
# buy = "買進 {commodity} {units} 股 @ {price}"
# update = "更新待核准交易 {key}：{narration} {amount} 元"
# delete = "刪除待核准交易：key {key}，id {id}"
# accounts = "讀帳戶清單"
# ///
import argparse
import http.client
import ipaddress
import json
import os
import re
import secrets
import sys
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone
from decimal import ROUND_HALF_UP, Decimal

DATE_RE = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}")
AMOUNT_RE = re.compile(r"[0-9]+(\.[0-9]{1,2})?")
SAFE_RE = re.compile(r"[A-Za-z0-9\-_/.]+")
TOKEN_RE = re.compile(r"[\x21-\x7e]+")
IDEM_RE = re.compile(r"[0-9a-f]{32}")
ID_RE = re.compile(r"[A-Za-z0-9_-]{1,64}")
TIMEOUT = 20
ERROR_FIELDS = ("error", "code", "message", "field", "candidates")


def die(msg: str, code: int) -> None:
    print(msg, file=sys.stderr)
    sys.exit(code)


LAN_NETS = tuple(ipaddress.ip_network(n) for n in ("127.0.0.1/32", "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"))


def is_lan_ip(host: str | None) -> bool:
    """只收 IPv4 字面值：主機名稱要靠 DNS，換了指向就連到別處。"""
    try:
        ip = ipaddress.IPv4Address(host or "")
    except ValueError:
        return False
    return any(ip in net for net in LAN_NETS)


def load_secret() -> tuple[str, str]:
    """金鑰是 TARS_SECRET 的 token 字串；網址是 tars 從 config.toml 的 [hosts] fava 放進 TARS_URL_FAVA 的值（含帳本路徑）。兩者都不印。"""
    raw = os.environ.get("TARS_SECRET")
    if raw is None or not raw.strip():
        die("沒有金鑰：請執行 tars secret set fava", 3)
    key = raw.strip()
    if not TOKEN_RE.fullmatch(key):
        die("金鑰格式不符：要是 fava 的 token 字串（不含空白與控制字元的 ASCII）", 3)
    url = os.environ.get("TARS_URL_FAVA", "")
    if not url:
        die("沒有 fava 網址：tars 沒有給 TARS_URL_FAVA，請使用者在 config.toml 的 [hosts] 登記 fava", 3)
    bad_url = "TARS_URL_FAVA 格式不符：要是 http 或 https 網址，有主機、不含帳號密碼、? 與 #；請使用者檢查 config.toml 的 [hosts] fava"
    try:
        u = urllib.parse.urlsplit(url)
        u.port  # port 不是數字或超出範圍時丟 ValueError
        bad = (not TOKEN_RE.fullmatch(url) or not u.hostname or u.username is not None
               or u.password is not None or u.query or u.fragment
               or any(not 1 <= len(label) <= 63 for label in u.hostname.split(".")))
    except ValueError:
        bad = True
    if bad:
        die(bad_url, 3)
    if u.scheme == "http":
        if not is_lan_ip(u.hostname):
            die("TARS_URL_FAVA 不安全：http 只能連 127.0.0.1 或區網 IP（10.x、172.16–31.x、192.168.x），其他請用 https", 3)
    elif u.scheme != "https":
        die(bad_url, 3)
    if u.path in ("", "/"):
        print("提醒：fava 網址沒有帳本名稱那一段（例如 /beancount），fava 可能回 403", file=sys.stderr)
    return url.rstrip("/"), key


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


OPENER = urllib.request.build_opener(NoRedirect)


def parse_json(raw: bytes) -> dict | None:
    try:
        v = json.loads(raw)
    except (ValueError, RecursionError):
        return None
    return v if isinstance(v, dict) else {"data": v}


def error_out(status: int, payload: dict) -> dict:
    out = {"status": status}
    src = payload.get("error") if isinstance(payload.get("error"), dict) else payload
    for k in ERROR_FIELDS:
        if k in src:
            out[k] = src[k]
    # fava 的 _error() 把這三個放在最外層，不在 error 裡：那筆交易目前的 id 與文字，以及結果不明的寫入
    for k in ("id", "entry", "pending"):
        if k in payload:
            out[k] = payload[k]
    return out


def request(method: str, url: str, token: str, body: dict | None = None, hint_409: str | None = None,
            resend_unsure: bool = True) -> tuple[int, dict]:
    """回傳 (狀態, JSON)。503 用同一個內容重試一次；連線錯誤也重試，除非 resend_unsure 是 False。"""
    data = None if body is None else json.dumps(body).encode()
    headers = {"Authorization": f"Bearer {token}"}
    if data is not None:
        headers["Content-Type"] = "application/json"
    last = "連不上 fava"
    for attempt in range(2):
        req = urllib.request.Request(url, data=data, headers=headers, method=method)
        try:
            with OPENER.open(req, timeout=TIMEOUT) as resp:
                parsed = parse_json(resp.read())
                status = resp.status
        except urllib.error.HTTPError as e:
            try:
                payload = parse_json(e.read()) or {}
            except (OSError, http.client.HTTPException):
                payload = {}
            if e.code == 503 and attempt == 0:
                last = "fava 忙碌（503）"
                continue
            if 300 <= e.code < 400:
                die(f"fava 轉址了（{e.code}），不跟隨：請使用者檢查 config.toml 的 [hosts] fava", 1)
            if e.code == 401:
                die("token 被拒（401）：請使用者執行 tars secret set fava 重設 token", 3)
            if 400 <= e.code < 500:
                out = error_out(e.code, payload)
                print(json.dumps(out, ensure_ascii=False))
                if e.code == 409 and out.get("code") == "key_conflict" and hint_409:
                    print(hint_409, file=sys.stderr)
                sys.exit(4)
            if isinstance(payload.get("error"), dict):
                print(json.dumps(error_out(e.code, payload), ensure_ascii=False))
            die(f"fava 出錯（{e.code}）", 1)
        except (urllib.error.URLError, http.client.HTTPException, OSError, ValueError) as e:
            if not resend_unsure:
                # 請求可能已經寫入：重送 delete 會得到 not_found 或 stale，被誤讀成「沒有這筆」
                die(f"結果不明（{type(e).__name__}）：可能已經改了，先用 query 查那一筆再決定", 1)
            last = f"連不上 fava：{type(e).__name__}"
            continue
        if parsed is None:
            if not resend_unsure:
                # 回應壞了不代表沒寫入，例如 proxy 換掉了 fava 的 200
                die(f"結果不明（fava 回應不是 JSON：{status}）：可能已經寫入，先用 query 查那一筆再決定", 1)
            die(f"fava 回應不是 JSON（{status}）", 1)
        return status, parsed
    die(last, 1)
    raise AssertionError  # 不會到這裡


def today_taipei() -> str:
    return datetime.now(timezone(timedelta(hours=8))).strftime("%Y-%m-%d")


def valid_date(s: str) -> bool:
    if not DATE_RE.fullmatch(s):
        return False
    try:
        datetime.strptime(s, "%Y-%m-%d")
    except ValueError:
        return False
    return True


def nonblank(name: str, value: str | None) -> None:
    if value is not None and not value.strip():
        die(f"{name} 不能是空的", 2)


def txn_fields(a: argparse.Namespace) -> dict:
    """add 與 update 共用的欄位檢查。回傳 body 裡日期與 key 以外的欄位；有 --time 時含 time。"""
    for name, v in (("--source", a.source), ("--target", a.target)):
        nonblank(name, v)
    check_text("--narration", a.narration)
    check_text("--payee", a.payee)
    if a.date and a.time:
        die("--date 與 --time 只能給一個", 2)
    if not AMOUNT_RE.fullmatch(a.amount) or float(a.amount) <= 0:
        die("--amount 要是正數，最多兩位小數", 2)
    if a.date and not valid_date(a.date):
        die("--date 要是存在的日期，格式 YYYY-MM-DD", 2)
    if a.time:
        try:
            t = datetime.fromisoformat(a.time)
        except ValueError:
            t = None
        if t is None or t.tzinfo is None or "T" not in a.time:
            die("--time 要是 RFC 3339 且帶時區，例如 2026-09-25T07:00:00+08:00", 2)
    if any(not SAFE_RE.fullmatch(t) for t in a.tag):
        die("--tag 只能用英數字與 - _ / .", 2)
    meta = {}
    for item in a.meta:
        k, sep, v = item.partition("=")
        if not sep or not k.strip():
            die("--meta 格式是 key=value", 2)
        check_text(f"--meta {k} 的值", v)
        meta[k] = v
    body: dict = {
        "source": a.source,
        "target": a.target,
        "amount": a.amount,
        "narration": a.narration,
    }
    if a.time:
        body["time"] = a.time
    if a.payee:
        body["payee"] = a.payee
    if a.tag:
        body["tags"] = a.tag
    if meta:
        body["meta"] = meta
    if a.dry_run:
        body["dry_run"] = True
    return body


def build_add(a: argparse.Namespace) -> tuple[str, str, dict | None, dict]:
    body = txn_fields(a)
    day = a.date or (a.time[:10] if a.time else today_taipei())
    # 沒給 --key 時用 tars 的去重鍵：上一次結果不明而重送時是同一個鍵，fava 只寫一次
    idem = os.environ.get("TARS_IDEMPOTENCY_KEY", "")
    key = a.key or (idem if IDEM_RE.fullmatch(idem) else f"{day}-{a.amount}-{secrets.token_hex(3)}")
    if not SAFE_RE.fullmatch(key):
        die("--key 只能用英數字與 - _ / .", 2)
    body["key"] = key
    if not a.time:
        body["date"] = day
    return "POST", "/extension/AgentApi/transactions", body, {"key": key}


def locate(a: argparse.Namespace) -> dict:
    """update 與 delete 用來找那一筆：id 必填（fava 缺 id 回 422），key 有給才帶，fava 用它交叉檢查。"""
    if a.id is None:
        die("要帶 --id：先用 query 執行 SELECT DISTINCT id, entry 讀出那一筆的 id", 2)
    if not ID_RE.fullmatch(a.id):
        die("--id 只能用英數字與 - _，最多 64 字", 2)
    out = {"id": a.id}
    if a.key is not None:
        if not SAFE_RE.fullmatch(a.key):
            die("--key 只能用英數字與 - _ / .", 2)
        out["key"] = a.key
    return out


def build_update(a: argparse.Namespace) -> tuple[str, str, dict | None, dict]:
    # fava 整筆取代：沒帶日期會被改成今天，所以不預設
    if not (a.date or a.time) or (a.date is not None and a.time is not None):
        die("update 要帶 --date 或 --time，恰好一個（照原交易填回）", 2)
    target = locate(a)
    body = txn_fields(a)
    if a.date:
        body["date"] = a.date
    return "POST", "/extension/AgentApi/update", body | target, {}


def build_delete(a: argparse.Namespace) -> tuple[str, str, dict | None, dict]:
    return "POST", "/extension/AgentApi/delete", locate(a), {}


def build_accounts(a: argparse.Namespace) -> tuple[str, str, dict | None, dict]:
    return "POST", "/extension/AgentApi/accounts", {}, {}


BQL_STATEMENTS = ("SELECT", "BALANCES", "JOURNAL", "PRINT")
BQL_FIRST_WORD_RE = re.compile(r"([A-Za-z]+)(?![A-Za-z0-9_.])")
BQL_LINE_START = frozenset("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz()'\"")
BQL_ONLY = "--bql 只允許單一的唯讀查詢（SELECT、BALANCES、JOURNAL、PRINT）"


def check_bql(bql: str) -> str | None:
    """不合格時回傳原因。fava 把整段字串交給 beanquery shell 的 onecmd，點指令（.output 等）會在伺服器上寫檔。"""
    s = bql.strip()
    if not s:
        return "--bql 不能是空的"
    # 規則 4：NUL 與其他 C0 控制字元（換行與 Tab 除外）
    if any(ord(c) < 0x20 and c not in "\n\t" for c in bql):
        return f"{BQL_ONLY}：不能含控制字元"
    # 規則 1：單一敘述，只允許最後一個非空白字元是一個分號
    body = s[:-1] if s.endswith(";") else s
    if ";" in body:
        return f"{BQL_ONLY}：不能有多個敘述（分號只能放在最後）"
    # 規則 2：開頭關鍵字白名單
    m = BQL_FIRST_WORD_RE.match(s)
    if m is None or m.group(1).upper() not in BQL_STATEMENTS:
        return f"{BQL_ONLY}：開頭要是其中一個關鍵字"
    # 規則 3：每一行的第一個非空白字元要是英文字母、括號或引號（擋 .output 之類的點指令與相似字元）
    for line in bql.splitlines():
        t = line.strip()
        if t and t[0] not in BQL_LINE_START:
            return f"{BQL_ONLY}：每一行要以英文字母、括號或引號開頭，不能是點指令"
    return None


def build_query(a: argparse.Namespace) -> tuple[str, str, dict | None, dict]:
    nonblank("--bql", a.bql)
    reason = check_bql(a.bql)
    if reason is not None:
        die(reason, 2)
    qs = urllib.parse.urlencode({"query_string": a.bql})
    return "GET", f"/api/query?{qs}", None, {}


def build_spending(a: argparse.Namespace) -> tuple[str, str, dict | None, dict]:
    if not valid_date(a.date):
        die("--date 要是存在的日期，格式 YYYY-MM-DD", 2)
    return "POST", "/extension/AgentApi/spending", {"date": a.date}, {}


ACCOUNT_RE = re.compile(r"[A-Z][A-Za-z0-9\-]*(:[A-Z0-9][A-Za-z0-9\-]*)+")
COMMODITY_RE = re.compile(r"[A-Z][A-Z0-9'._\-]{0,22}[A-Z0-9]")
CURRENCY_RE = re.compile(r"[A-Z][A-Z0-9'._\-]{0,22}[A-Z0-9]")
TEXT_FORBIDDEN = ("Cc", "Cf", "Cs", "Co", "Zl", "Zp")
MAX_TEXT = 200


def to_decimal(name: str, s: str, places: int, allow_zero: bool = False, int_digits: int = 15) -> Decimal:
    if not re.fullmatch(r"[0-9]+(\.[0-9]+)?", s):
        die(f"{name} 要是非負數字", 2)
    if len(s.split(".")[0].lstrip("0") or "0") > int_digits:
        die(f"{name} 整數部分最多 {int_digits} 位", 2)
    d = Decimal(s)
    if d != d.quantize(Decimal(1).scaleb(-places)):
        die(f"{name} 最多 {places} 位小數", 2)
    if d == 0 and not allow_zero:
        die(f"{name} 要大於 0", 2)
    return d


def fmt(d: Decimal) -> str:
    s = format(d, "f")
    return s.rstrip("0").rstrip(".") if "." in s else s


def check_text(name: str, value: str | None) -> None:
    """給 beancount 引號字串用的文字：不空、不含引號與反斜線、不含控制字元與方向字元。"""
    if value is None:
        return
    if not value.strip() or len(value) > MAX_TEXT:
        die(f"{name} 不能是空的，也不能超過 {MAX_TEXT} 字", 2)
    if any(c in '"\\' or unicodedata.category(c) in TEXT_FORBIDDEN for c in value):
        die(f"{name} 不能含雙引號、反斜線、換行、控制字元或方向、零寬字元", 2)


def run_buy(a: argparse.Namespace) -> int:
    """算出買進股票的分錄。加 --write 時，才經 fava 的 trades 端點寫入待核准交易。"""
    if (a.total is None) == (a.fee is None):
        die("--total 與 --fee 要擇一給", 2)
    if not CURRENCY_RE.fullmatch(a.currency):
        die("--currency 格式不符，例如 TWD", 2)
    if not COMMODITY_RE.fullmatch(a.commodity) or a.commodity == a.currency:
        die("--commodity 格式不符，例如 TW00631L，且不能和 --currency 相同", 2)
    for name, v in (("--holdings", a.holdings), ("--settlement", a.settlement), ("--fees-account", a.fees_account)):
        if not ACCOUNT_RE.fullmatch(v):
            die(f"{name} 要是帳戶全名，例如 Assets:Broker:Holdings", 2)
    if not a.holdings.startswith("Assets:"):
        die("--holdings 要在 Assets 底下", 2)
    if not a.fees_account.startswith("Expenses:"):
        die("--fees-account 要在 Expenses 底下", 2)
    if not re.fullmatch(r"[1-9][0-9]{0,11}", a.units):
        die("--units 要是正整數，最多 12 位", 2)
    if len({a.holdings, a.settlement, a.fees_account}) != 3:
        die("--holdings、--settlement、--fees-account 要是三個不同的帳戶", 2)
    for name, v in (("--symbol", a.symbol), ("--narration", a.narration), ("--date", a.date), ("--key", a.key)):
        if v is not None and not v.strip():
            die(f"{name} 不能是空的", 2)
    check_text("--symbol", a.symbol)
    check_text("--narration", a.narration)
    units = Decimal(a.units)
    price = to_decimal("--price", a.price, 4, int_digits=9)
    exact = units * price
    gross = exact.quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
    if gross != exact:
        die("股數乘單價超過兩位小數，成本與扣款無法精確相加為零；請確認單價與股數", 2)
    if gross >= Decimal(10) ** 15:
        die("股款太大", 2)
    if a.total is not None:
        total = to_decimal("--total", a.total, 2, int_digits=15)
        fee = total - gross
        if fee < 0:
            die("--total 小於股款，手續費不能是負的", 2)
    else:
        fee = to_decimal("--fee", a.fee, 2, allow_zero=True, int_digits=14)
        total = gross + fee
    day = a.date or today_taipei()
    if not valid_date(day):
        die("--date 要是存在的日期，格式 YYYY-MM-DD", 2)
    idem = os.environ.get("TARS_IDEMPOTENCY_KEY", "")
    from_idem = not a.key and IDEM_RE.fullmatch(idem) is not None  # --key 優先；格式不符退回舊的隨機 key
    key = a.key or (idem if from_idem else f"{day}-{a.commodity}-{a.units}-{secrets.token_hex(3)}")
    if not SAFE_RE.fullmatch(key):
        die("--key 只能用英數字與 - _ / .", 2)
    symbol = a.symbol or a.commodity
    narration = a.narration or f"買進 {symbol} {int(units):,} 股 @{fmt(price)}"
    check_text("narration", narration)
    cur = a.currency
    rows = [
        (a.holdings, f"{fmt(units)} {a.commodity} {{{fmt(price)} {cur}, {day}}}"),
        (a.fees_account, f"{fmt(fee)} {cur}") if fee > 0 else None,
        (a.settlement, f"{fmt(-total)} {cur}"),
    ]
    rows = [r for r in rows if r]
    width = max(len(acct) for acct, _ in rows)
    lines = [f'{day} {a.flag} "{narration}"']
    lines += [f"  {acct.ljust(width)}  {amt}" for acct, amt in rows]
    out: dict = {"entry": "\n".join(lines), "gross": fmt(gross), "fee": fmt(fee), "total": fmt(total)}
    if not a.write:
        print(json.dumps(out, ensure_ascii=False))
        return 0
    body: dict = {
        "date": day,
        "source": a.settlement,
        "holdings": a.holdings,
        "commodity": a.commodity,
        "units": a.units,
        "price": a.price,
        "currency": cur,
        "narration": narration,
        "key": key,
    }
    body["total" if a.total is not None else "fee"] = a.total if a.total is not None else a.fee
    if fee > 0:
        body["fees_account"] = a.fees_account
    if a.dry_run:
        body["dry_run"] = True
    url, token = load_secret()
    hint = (f"這個 key 是 tars 的去重鍵，可能是同一筆交易跨日重送（日期不同）：不要換 key 重送，先用 query 查 links 有沒有 ik-{key}"
            if from_idem else None)
    status, resp = request("POST", f"{url}/extension/AgentApi/trades", token, body, hint_409=hint)
    result: dict = {"status": status, "key": key}
    if resp.get("created") is False and not a.dry_run:
        result |= {"existing": True, "note": "同一個 key 已經寫入過，這是同一筆交易，帳本沒有變"}
    print(json.dumps({**result, "preview": out["entry"], "body": resp}, ensure_ascii=False))
    return 0


def main() -> int:
    p = argparse.ArgumentParser(prog="fava-ledger", allow_abbrev=False)
    sub = p.add_subparsers(dest="cmd", required=True)

    add = sub.add_parser("add", help="新增一筆待核准交易", allow_abbrev=False)
    add.add_argument("--source", required=True)
    add.add_argument("--target", required=True)
    add.add_argument("--amount", required=True)
    add.add_argument("--narration", required=True)
    add.add_argument("--date")
    add.add_argument("--time")
    add.add_argument("--payee")
    add.add_argument("--tag", action="append", default=[])
    add.add_argument("--meta", action="append", default=[])
    add.add_argument("--key")
    add.add_argument("--dry-run", action="store_true")

    q = sub.add_parser("query", help="執行 BQL 查詢", allow_abbrev=False)
    q.add_argument("--bql", required=True)

    s = sub.add_parser("spending", help="讀某一天的花費", allow_abbrev=False)
    s.add_argument("--date", required=True)

    b = sub.add_parser("buy", help="買進股票：算出分錄文字；加 --write 才寫入 fava", allow_abbrev=False)
    b.add_argument("--commodity", required=True)
    b.add_argument("--units", required=True)
    b.add_argument("--price", required=True)
    b.add_argument("--total")
    b.add_argument("--fee")
    b.add_argument("--holdings", required=True)
    b.add_argument("--settlement", required=True)
    b.add_argument("--fees-account", default="Expenses:Investing:Fees")
    b.add_argument("--currency", default="TWD")
    b.add_argument("--symbol")
    b.add_argument("--date")
    b.add_argument("--narration")
    b.add_argument("--key")
    b.add_argument("--flag", choices=["*", "!"], default="*")
    b.add_argument("--write", action="store_true", help="經 fava 的 trades 端點寫入待核准交易")
    b.add_argument("--dry-run", action="store_true", help="與 --write 併用：只預覽，不寫入")

    u = sub.add_parser("update", help="整筆取代一筆待核准交易：沒改的欄位照原交易填回", allow_abbrev=False)
    u.add_argument("--id")
    u.add_argument("--key")
    u.add_argument("--source", required=True)
    u.add_argument("--target", required=True)
    u.add_argument("--amount", required=True)
    u.add_argument("--narration", required=True)
    u.add_argument("--date")
    u.add_argument("--time")
    u.add_argument("--payee")
    u.add_argument("--tag", action="append", default=[])
    u.add_argument("--meta", action="append", default=[])
    u.add_argument("--dry-run", action="store_true")

    d = sub.add_parser("delete", help="刪除一筆待核准交易", allow_abbrev=False)
    d.add_argument("--id")
    d.add_argument("--key")

    sub.add_parser("accounts", help="讀開著的帳戶清單，含中文名稱與沒有交易的帳戶", allow_abbrev=False)

    a = p.parse_args()
    if a.cmd == "buy":
        if a.dry_run and not a.write:
            die("--dry-run 要和 --write 併用", 2)
        return run_buy(a)
    # 先驗參數，再讀金鑰：參數錯一律是 2，不被「沒有金鑰」蓋掉
    builders = {"add": build_add, "query": build_query, "spending": build_spending,
                "update": build_update, "delete": build_delete, "accounts": build_accounts}
    method, path, body, extra = builders[a.cmd](a)
    url, token = load_secret()
    from_idem = a.cmd == "add" and not a.key and extra.get("key") == os.environ.get("TARS_IDEMPOTENCY_KEY")
    hint = (f"這個 key 是 tars 的去重鍵，可能是同一筆交易跨日重送（日期不同）：不要換 key 重送，先用 query 查 links 有沒有 ik-{extra['key']}"
            if from_idem else None)
    status, resp = request(method, url + path, token, body, hint_409=hint,
                           resend_unsure=a.cmd not in ("update", "delete"))
    if a.cmd == "add" and resp.get("created") is False and not a.dry_run:
        extra = {**extra, "existing": True, "note": "同一個 key 已經寫入過，這是同一筆交易，帳本沒有變"}
    print(json.dumps({"status": status, **extra, "body": resp}, ensure_ascii=False))
    return 0


sys.exit(main())
