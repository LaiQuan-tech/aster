#!/usr/bin/env python3
"""
LINE 官方帳號收檔 → NAS 備份：NAS 這一端的同步程式（2026-12-04）。

只往外連（NAS 不必對外開放）：問 aster 有哪些新檔 → 下載 → 比對 sha256 → 存到備份根目錄 → 回報已收到。
雲端那份在回報收到、過保留天數後由 aster 自己刪。

只用 Python 3 內建模組（3.8 以上），不必 pip 安裝任何東西。設定擇一：
  1. 同目錄放 line_nas_sync.ini（範本見 line_nas_sync.example.ini）
  2. 環境變數 LINE_SYNC_API_URL／LINE_SYNC_TOKEN／LINE_SYNC_DEST
設定檔權限請設成只有自己能讀（chmod 600），裡面有同步 token。

用法：
  python3 line_nas_sync.py            同步一輪（排程每 10 分鐘跑一次）
  python3 line_nas_sync.py --dry-run  只列出會下載哪些檔，不下載、不回報
"""
import configparser
import hashlib
import json
import os
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path, PurePosixPath

HERE = Path(__file__).resolve().parent
BATCH = 50
MAX_ROUNDS = 20  # 一次最多拉 1000 個檔；剩下的下一輪再拉
TIMEOUT = 120


def log(msg):
    print(time.strftime("%Y-%m-%d %H:%M:%S"), msg, flush=True)


def load_config():
    cfg = {
        "api_url": os.environ.get("LINE_SYNC_API_URL", ""),
        "token": os.environ.get("LINE_SYNC_TOKEN", ""),
        "dest": os.environ.get("LINE_SYNC_DEST", ""),
    }
    ini = HERE / "line_nas_sync.ini"
    if ini.exists():
        parser = configparser.ConfigParser()
        parser.read(ini, encoding="utf-8")
        section = parser["sync"] if parser.has_section("sync") else {}
        for key in cfg:
            if not cfg[key] and section.get(key):
                cfg[key] = section.get(key).strip()
    missing = [k for k, v in cfg.items() if not v]
    if missing:
        sys.exit("缺設定：" + "、".join(missing) + "（見 line_nas_sync.example.ini）")
    if not cfg["token"].isascii() or " " in cfg["token"]:
        sys.exit("token 格式不對：要填 openssl rand -hex 32 產生的那串英數字（跟 Vercel 的 LINE_FILES_SYNC_TOKEN 同一串）")
    cfg["api_url"] = cfg["api_url"].rstrip("/")
    cfg["dest"] = Path(cfg["dest"]).resolve()
    if not cfg["dest"].is_dir():
        sys.exit(f"備份根目錄不存在：{cfg['dest']}")
    return cfg


def api(cfg, method, path, body=None):
    data = json.dumps(body).encode("utf-8") if body is not None else None
    req = urllib.request.Request(cfg["api_url"] + path, data=data, method=method)
    req.add_header("Authorization", "Bearer " + cfg["token"])
    req.add_header("User-Agent", "line-nas-sync/1")
    if data is not None:
        req.add_header("Content-Type", "application/json")
    with urllib.request.urlopen(req, timeout=TIMEOUT) as res:
        return json.loads(res.read().decode("utf-8"))


def safe_target(dest, nas_path):
    """nas_path 是 aster 算的相對路徑；再擋一次絕對路徑與 ..，確保只會寫在備份根目錄底下。"""
    rel = PurePosixPath(nas_path)
    if rel.is_absolute() or any(part in ("", ".", "..") for part in rel.parts):
        raise ValueError(f"不安全的路徑：{nas_path}")
    target = dest.joinpath(*rel.parts).resolve()
    if dest not in target.parents:
        raise ValueError(f"路徑跑出備份根目錄：{nas_path}")
    return target


def sha256_of(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def download(url, part_path):
    h = hashlib.sha256()
    req = urllib.request.Request(url, headers={"User-Agent": "line-nas-sync/1"})
    with urllib.request.urlopen(req, timeout=TIMEOUT) as res, open(part_path, "wb") as out:
        for chunk in iter(lambda: res.read(1024 * 1024), b""):
            h.update(chunk)
            out.write(chunk)
    return h.hexdigest()


def sync_one(cfg, item):
    target = safe_target(cfg["dest"], item["nasPath"])
    expected = (item.get("sha256") or "").lower()
    if target.exists():
        if sha256_of(target) == expected:
            return target, "已存在"
        # 同一路徑已有別的內容（同一秒、同一人、同檔名）：檔名後加 id 前 8 碼，不覆蓋。
        target = target.with_name(f"{target.stem}_{item['id'][:8]}{target.suffix}")
        if target.exists() and sha256_of(target) == expected:
            return target, "已存在"
    target.parent.mkdir(parents=True, exist_ok=True)
    part = target.with_name(target.name + ".part")
    try:
        got = download(item["downloadUrl"], part)
        if got != expected:
            raise ValueError(f"sha256 不符（雲端 {expected[:12]}…，下載 {got[:12]}…）")
        os.replace(part, target)
    finally:
        if part.exists():
            part.unlink()
    return target, "已下載"


def main():
    dry_run = "--dry-run" in sys.argv
    cfg = load_config()
    lock = cfg["dest"] / ".line_nas_sync.lock"
    try:
        fd = os.open(lock, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
        os.write(fd, str(os.getpid()).encode())
        os.close(fd)
    except FileExistsError:
        # 上一輪還在跑（或當掉留下鎖）：鎖超過 2 小時就當作殘留、清掉。
        if time.time() - lock.stat().st_mtime > 7200:
            lock.unlink()
            log("清掉殘留的鎖，下一輪再跑")
        else:
            log("上一輪還在跑，這輪跳過")
        return 0
    errors = 0
    done = 0
    seen = set()
    try:
        for _ in range(MAX_ROUNDS):
            res = api(cfg, "GET", f"/line-files/sync/pending?limit={BATCH}")
            files = [f for f in res.get("files", []) if f["id"] not in seen]
            if res.get("retried") or res.get("purged"):
                log(f"雲端：補下載 {res.get('retried', 0)} 個、清掉 {res.get('purged', 0)} 個已備份的雲端檔")
            if not files:
                break
            for item in files:
                seen.add(item["id"])
                if dry_run:
                    log(f"[dry-run] {item['nasPath']}（{item.get('sizeBytes')} bytes）")
                    continue
                try:
                    target, how = sync_one(cfg, item)
                    api(cfg, "POST", f"/line-files/sync/{item['id']}/ack", {"sha256": item["sha256"]})
                    done += 1
                    log(f"{how}：{target.relative_to(cfg['dest'])}")
                except (urllib.error.URLError, OSError, ValueError) as e:
                    errors += 1
                    log(f"失敗：{item['nasPath']}：{e}")
            if dry_run:
                break
    except urllib.error.HTTPError as e:
        body = e.read().decode("utf-8", "replace")
        log(f"aster 回 {e.code}：{body[:200]}")
        if e.code == 401:
            # 兩邊 token 對照（只印長度與 sha256 前 8 碼，不印 token 本身）
            mine = hashlib.sha256(cfg["token"].encode()).hexdigest()[:8]
            log(f"這台的 token：長度 {len(cfg['token'])}、指紋 {mine}")
            try:
                server = json.loads(body)
                log(f"伺服器的 token：長度 {server.get('expectedLength')}、指紋 {server.get('expectedFingerprint')}")
            except ValueError:
                pass
            log("長度或指紋不一樣 ＝ 兩邊不是同一串（或 Vercel 還沒用新值重新部署）")
        return 1
    except urllib.error.URLError as e:
        log(f"連不到 aster：{e.reason}")
        return 1
    finally:
        if lock.exists():
            lock.unlink()
    if done or errors:
        log(f"完成：{done} 個，失敗 {errors} 個（失敗的下一輪會再試）")
    return 1 if errors else 0


if __name__ == "__main__":
    sys.exit(main())
