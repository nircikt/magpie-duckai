#!/usr/bin/env python3
# duck.ai 传输 worker（python + curl_cffi）
# stdin:  每行一个 JSON {id, url, headers, body, timeout?, impersonate?, proxy?}
# stdout: ① 一行元数据 {"id","status","contentType","headers"}
#         ② 原始响应字节流
#         ③ 一行 __END_<id>__
# 失败：一行 {"id","error"}
import json
import sys


def write(data: bytes) -> None:
    sys.stdout.buffer.write(data)
    sys.stdout.buffer.flush()


def fail(rid, message: str) -> None:
    write((json.dumps({"id": rid, "error": message[:600]}, ensure_ascii=False) + "\n").encode("utf-8"))


def main() -> None:
    try:
        from curl_cffi import requests as creq
    except Exception as exc:  # noqa: BLE001
        fail(None, f"curl_cffi 未安装或无法加载：{exc}（pip install curl_cffi）")
        return

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except Exception as exc:  # noqa: BLE001
            fail(None, f"请求不是合法 JSON：{exc}")
            continue

        rid = req.get("id")
        try:
            resp = creq.post(
                req["url"],
                headers=req.get("headers", {}),
                data=req.get("body", ""),
                impersonate=req.get("impersonate", "chrome136"),
                timeout=req.get("timeout", 300),
                stream=True,
                proxy=req.get("proxy") or None,
            )
            meta = {
                "id": rid,
                "status": resp.status_code,
                "contentType": resp.headers.get("content-type", ""),
                "headers": dict(resp.headers),
            }
            write((json.dumps(meta, ensure_ascii=False) + "\n").encode("utf-8"))
            for chunk in resp.iter_content(chunk_size=4096):
                if chunk:
                    write(chunk)
            write(f"\n__END_{rid}__\n".encode("utf-8"))
        except Exception as exc:  # noqa: BLE001
            fail(rid, str(exc))


if __name__ == "__main__":
    main()
