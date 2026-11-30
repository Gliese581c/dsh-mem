"""以 stdin/stdout 单行 JSON 协议暴露嵌入式 ChromaDB，供 Node 侧子进程调用。"""

import json
import os
import sys

USAGE = "usage: chroma_bridge.py <chroma_dir> <collection_name>\n"


def configure_stdio():
    # Windows 控制台默认 GBK，遇到非 ASCII 文档会直接抛 UnicodeEncodeError
    for stream in (sys.stdin, sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")
        except (AttributeError, ValueError):
            pass


def configure_cache():
    models_dir = os.environ.get("DSH_MEM_MODELS_DIR", "").strip()
    if not models_dir:
        return
    os.makedirs(models_dir, exist_ok=True)
    # 必须在 import chromadb 之前设置：sentence-transformers 在 import 时读这两个变量
    os.environ["XDG_CACHE_HOME"] = models_dir
    os.environ["HF_HOME"] = models_dir


def build_embedding_function():
    model = os.environ.get("DSH_MEM_CHROMA_MODEL", "").strip()
    if not model:
        return None
    try:
        from chromadb.utils.embedding_functions import SentenceTransformerEmbeddingFunction

        return SentenceTransformerEmbeddingFunction(model_name=model)
    except Exception:
        # 模型未随运行时打包或离线不可用时，退回 Chroma 默认嵌入函数而不是拒绝启动
        return None


def emit(payload):
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def handle(collection, msg):
    op = msg.get("op")
    request_id = msg.get("id")

    if op == "ping":
        return {"id": request_id, "ok": True}

    if op == "upsert":
        collection.upsert(
            ids=msg.get("ids"),
            documents=msg.get("documents"),
            metadatas=msg.get("metadatas"),
        )
        return {"id": request_id, "ok": True}

    if op == "query":
        res = collection.query(
            query_texts=[msg.get("text")],
            n_results=msg.get("n_results"),
            where=msg.get("where"),
            include=["distances"],
        )
        return {
            "id": request_id,
            "ok": True,
            "ids": (res.get("ids") or [[]])[0],
            "distances": (res.get("distances") or [[]])[0],
        }

    if op == "delete":
        collection.delete(ids=msg.get("ids"))
        return {"id": request_id, "ok": True}

    raise ValueError("unknown op: %r" % (op,))


def main(argv):
    if len(argv) < 3:
        sys.stderr.write(USAGE)
        return 2

    chroma_dir, collection_name = argv[1], argv[2]
    configure_stdio()
    configure_cache()
    # 离线运行时不发匿名遥测，避免启动时卡在网络上
    os.environ.setdefault("ANONYMIZED_TELEMETRY", "False")

    import chromadb

    os.makedirs(chroma_dir, exist_ok=True)
    client = chromadb.PersistentClient(path=chroma_dir)
    collection = client.get_or_create_collection(
        name=collection_name,
        embedding_function=build_embedding_function(),
    )

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue

        request_id = None
        try:
            msg = json.loads(line)
            request_id = msg.get("id")
            if msg.get("op") == "close":
                emit({"id": request_id, "ok": True})
                break
            emit(handle(collection, msg))
        except Exception as exc:
            # 单条请求失败不能拖垮整个桥接进程
            emit({"id": request_id, "ok": False, "error": str(exc)})

    # 父进程退出后 stdin 归 EOF，正常结束而不是变成孤儿进程
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv))
    except (BrokenPipeError, KeyboardInterrupt):
        sys.exit(0)
