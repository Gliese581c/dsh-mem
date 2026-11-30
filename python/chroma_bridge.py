"""以 stdin/stdout 单行 JSON 协议暴露嵌入式 ChromaDB，供 Node 侧子进程调用。"""

import json
import os
import sys
from pathlib import Path

USAGE = "usage: chroma_bridge.py <chroma_dir> <collection_name>\n"

# chromadb 默认嵌入函数 ONNXMiniLM_L6_V2 的模型名，也是其缓存目录的最后一段
MODEL_NAME = "all-MiniLM-L6-v2"


def configure_stdio():
    # Windows 控制台默认 GBK，遇到非 ASCII 文档会直接抛 UnicodeEncodeError
    for stream in (sys.stdin, sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")
        except (AttributeError, ValueError):
            pass


def configure_cache():
    # chromadb 把模型写死在 ~/.cache/chroma/onnx_models/<model>，运行时预置的缓存要指到这儿来
    cache_dir = os.environ.get("DSH_MEM_CHROMA_CACHE_DIR", "").strip() or os.environ.get(
        "DSH_MEM_MODELS_DIR", ""
    ).strip()
    if not cache_dir:
        return
    root = Path(cache_dir)
    # 约定 cache_dir 是 chroma-cache/，其下 all-MiniLM-L6-v2/ 与 chromadb 的默认结构逐层一致；
    # 调用方直接给模型目录（已含 onnx/）也认
    model_dir = root if (root / "onnx").is_dir() else root / MODEL_NAME
    try:
        from chromadb.utils.embedding_functions.onnx_mini_lm_l6_v2 import ONNXMiniLM_L6_V2

        ONNXMiniLM_L6_V2.DOWNLOAD_PATH = model_dir
    except Exception as exc:
        # 未来版本换了类路径时不拒绝启动，退回 chromadb 自己的默认缓存位置
        sys.stderr.write("chroma bridge: cannot redirect the model cache: %s\n" % (exc,))


def warm_embedding_function(collection):
    # 空集合上 query 可能直接返回空结果，所以直接调默认嵌入函数，把下载/加载/校验跑完
    embed = getattr(collection, "_embedding_function", None)
    if not callable(embed):
        raise RuntimeError("collection has no embedding function to warm")
    embed(["warmup"])


def emit(payload):
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def handle(collection, msg):
    op = msg.get("op")
    request_id = msg.get("id")

    if op == "ping":
        if msg.get("warm"):
            warm_embedding_function(collection)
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
    # 不传 embedding_function：完全用 chromadb 的默认 ONNX 机制，缓存位置由 configure_cache 定
    collection = client.get_or_create_collection(name=collection_name)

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
