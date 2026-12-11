#!/usr/bin/env python3
# duck.ai 传输 worker（python + curl_cffi，常驻进程 + Session 连接复用）
# stdin:  每行一个 JSON {id, url, headers, body, timeout?, impersonate?, proxy?}
# stdout: ① 一行元数据 {"id","status","contentType","headers"}
#         ② 原始响应字节流
#         ③ 一行 __END_<id>__
# 失败：一行 {"id","error"}
# 进程常驻：同一 (impersonate, proxy) 复用 curl_cffi.Session，省掉每请求 TLS 重新握手。
import json
import sys


def _force_utf8() -> None:
    # 管道 stdin 在无 PYTHONUTF8 的 zh-CN 机器上默认 gbk，会把 UTF-8 中文请求体解码坏（BUG：JSON 解析失败）。
    for stream in (sys.stdin, sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")  # type: ignore[union-attr]
        except Exception:  # noqa: BLE001
            pass


def write(data: bytes) -> None:
    sys.stdout.buffer.write(data)
    sys.stdout.buffer.flush()


def fail(rid, message: str) -> None:
    write((json.dumps({"id": rid, "error": message[:600]}, ensure_ascii=False) + "\n").encode("utf-8"))


def _body_text(value) -> str:
    # Node 侧契约是字符串；防御 JSON 往返把对象/数组原样带过来的情况（第十轮）。
    if isinstance(value, str):
        return value
    if value is None:
        return ""
    try:
        return json.dumps(value, ensure_ascii=False)
    except Exception:  # noqa: BLE001
        return str(value)


def main() -> None:
    _force_utf8()
    try:
        from curl_cffi import requests as creq
    except Exception as exc:  # noqa: BLE001
        fail(None, f"curl_cffi 未安装或无法加载：{exc}（pip install curl_cffi）")
        return

    session = None
    sess_key = None

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except Exception as exc:  # noqa: BLE001
            fail(None, f"请求不是合法 JSON：{exc}")
            continue

        # 合法 JSON 但不是对象（[]、"x"、5）时 req.get 会 AttributeError 崩掉整个常驻 worker。
        if not isinstance(req, dict):
            fail(None, "请求 JSON 必须是对象")
            continue

        meta_sent = False
        resp = None
        rid = None
        try:
            rid = req.get("id")
            impersonate = req.get("impersonate", "chrome142")
            proxy = req.get("proxy") or None
            timeout = req.get("timeout", 300)
            method = str(req.get("method") or "POST").upper()
            url = req.get("url")
            if not url or not isinstance(url, str):
                raise ValueError("请求缺少合法 url")
            key = (impersonate, proxy)
            if session is None or sess_key != key:
                if session is not None:
                    try:
                        session.close()
                    except Exception:  # noqa: BLE001
                        pass
                session = creq.Session(impersonate=impersonate, proxy=proxy, timeout=timeout)
                sess_key = key
            # Session 按 (impersonate, proxy) 复用，而同一条代理线路上会跑**不同账号**：
            # 上一个账号响应里 Set-Cookie 留下的 cookie 会被下一个账号的请求带上（串号）。
            # 每次请求前清空 cookie jar；TLS/HTTP2 连接与指纹照旧复用，省下的握手一点没多花。
            try:
                session.cookies.clear()
            except Exception:  # noqa: BLE001
                pass
            resp = session.request(
                method,
                url,
                headers=req.get("headers", {}),
                # body 协议只收字符串：对象/数组经 JSON 往返还原成 dict/list 后，
                # curl_cffi 会把 dict 表单编码（语义改变）、list 直接异常 —— 统一回 JSON 文本（第十轮）。
                data=None if method in ("GET", "HEAD") else _body_text(req.get("body", "")),
                # (连接超时, 读超时)：早先只传一个标量，curl_cffi 把它同时当连接与读超时，
                # 于是代理端口不通时要干等满 180 秒才失败；连接段给 15 秒足够（本机代理）。
                timeout=(min(15, timeout), timeout),
                stream=True,
            )
            meta = {
                "id": rid,
                "status": resp.status_code,
                "contentType": resp.headers.get("content-type", ""),
                # curl_cffi 已自动解压正文：剔除 content-encoding / content-length，
                # 否则头说 gzip、字节是明文（或 length 与实际字节数不符）——按头处理字节的调用方会拿到坏数据（第十轮）。
                "headers": {
                    k: v for k, v in resp.headers.items()
                    if k.lower() not in ("content-encoding", "content-length")
                },
            }
            write((json.dumps(meta, ensure_ascii=False) + "\n").encode("utf-8"))
            meta_sent = True
            for chunk in resp.iter_content(chunk_size=4096):
                if chunk:
                    write(chunk)
            write(f"\n__END_{rid}__\n".encode("utf-8"))
            try:
                resp.close()
            except Exception:  # noqa: BLE001
                pass
        except Exception as exc:  # noqa: BLE001
            if meta_sent:
                # 元数据和部分正文已经写出：必须补 SSE 错误帧 + END，否则 JS 侧把错误 JSON 当正文，
                # 且一直挂到 raw-idle 60s 才关流。
                # ① 前导 "\n"：最后写出的 chunk 可能停在一行中间（"data: {..." 无换行），
                #    不先终结残行，注入帧会拼进残行 → SSE 解析失败整帧丢弃 → 客户端拿到
                #    截断却标记完整的 200，错误彻底丢失（第十轮）。
                # ② 读超时给 504：早先恒 502 —— meta.error 路径有 timedOut 分类，帧路径没有，
                #    读超时被网关当「不可重试的上游错误」而非 504 upstream（第十轮对齐）。
                text = str(exc)
                timed_out = bool(getattr(exc, "timeout", False)) or "timed out" in text.lower() or "timeout" in text.lower()
                payload = {
                    "action": "error",
                    "status": 504 if timed_out else 502,
                    "type": "ERR_UPSTREAM_TIMEOUT" if timed_out else "ERR_UPSTREAM",
                    "message": text[:600],
                }
                write(b"\ndata: " + json.dumps(payload, ensure_ascii=False).encode("utf-8") + b"\n\n")
                write(f"\n__END_{rid}__\n".encode("utf-8"))
            else:
                fail(rid, str(exc))
            # 连接可能已损坏：仅在流阶段（meta 已发出 = 正文读到一半断掉）或连接类错误时丢弃 session。
            # 429 等握手前的干净失败（HTTP 状态本身不触发异常）与 DNS 类错误可以保留会话 ——
            # 早先无条件 close()，限流常态下每次都重新 TLS 握手（600–1000ms），白白丢掉复用（第十轮）。
            text = str(exc).lower()
            connectionish = meta_sent or any(word in text for word in ("reset", "proxy", "ssl", "handshake", "closed"))
            if connectionish:
                try:
                    if resp is not None:
                        resp.close()
                except Exception:  # noqa: BLE001
                    pass
                try:
                    if session is not None:
                        session.close()
                except Exception:  # noqa: BLE001
                    pass
                session = None
                sess_key = None


if __name__ == "__main__":
    main()
