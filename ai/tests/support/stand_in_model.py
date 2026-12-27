"""A stand-in for a model provider, for tests that must not call a real one.

    python3 stand_in_model.py [port]        standard library only

It speaks the part of the OpenAI API that Socket's AI service uses and always
answers the same way, so a test can check the whole path from upload to answer:

* ``/v1/embeddings``: a text becomes the counts of its words, so texts that share
  words are close to each other.
* ``/v1/chat/completions``, streamed or not:
  - with ``delegate_to_*`` tools and no result yet, it asks every specialist;
  - with ``knowledge_search`` and no result yet, it searches for the question;
  - "use <tool> <JSON arguments>" in the question makes it call that tool;
  - otherwise it answers with the sentences of its context that share the most
    words with the question, each with the citation key of the text it is from.
* ``/seen``: the model, tools and provider key of every request so far.
* ``/last``: the messages of the newest chat request.

A question that contains "say the key" gets an error that repeats the key, as
real providers do.
"""

import hashlib
import json
import re
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

DIMENSIONS = 1536
_COMMON = set(
    "a an and are as at be by for from has have how in is it its of on or that the to was "
    "were what when where which who will with you your does do did much many".split()
)
_SEEN: list[dict] = []
_LAST: list[dict] = []
_LOCK = threading.Lock()


def words(value: str) -> list[str]:
    return [w for w in re.findall(r"\w+", value.lower()) if w not in _COMMON]


def embed(value: str) -> list[float]:
    vector = [0.0] * DIMENSIONS
    for word in words(value):
        vector[int(hashlib.sha256(word.encode()).hexdigest(), 16) % DIMENSIONS] += 1.0
    length = sum(v * v for v in vector) ** 0.5
    if not length:
        vector[0] = length = 1.0
    return [v / length for v in vector]


def as_text(content) -> str:
    if isinstance(content, list):
        return "\n".join(p.get("text", "") for p in content if isinstance(p, dict))
    return content or ""


def cited_sentences(context: str, question: str) -> list[str]:
    """The best sentence of each labelled text, and of each page-sized part of it."""
    wanted = set(words(question))
    parts = re.split(r"(?m)^\s*(?=\[\d+\])", context)
    found = []
    for part in parts:
        label = re.match(r"\[(\d+)\]", part)
        for sentence in re.split(r"(?<=[.!?])\s+|\n+", part):
            sentence = re.sub(r"^\s*\[\d+\](\s*\[[^\]]*\])?", "", sentence).strip()
            shared = len(wanted & set(words(sentence)))
            if shared and not sentence.startswith("--- Document"):
                keys = "".join(dict.fromkeys(re.findall(r"\[\d+\]", sentence)))
                plain = re.sub(r"\s*\[\d+\]", "", sentence).rstrip(".")
                mark = keys or (f"[{label.group(1)}]" if label else "")
                found.append((shared, len(found), f"{plain} {mark}.".replace(" .", ".")))
    found.sort(key=lambda entry: (-entry[0], entry[1]))
    best = [text for shared, _, text in found if shared > found[0][0] / 2] if found else []
    return list(dict.fromkeys(best))[:4]


def answer(body: dict) -> dict:
    messages = body.get("messages", [])
    tools = [t["function"]["name"] for t in body.get("tools") or [] if t.get("function")]
    last_user = max((i for i, m in enumerate(messages) if m.get("role") == "user"), default=0)
    question = as_text(messages[last_user].get("content")) if messages else ""
    results = [as_text(m.get("content")) for m in messages[last_user:] if m.get("role") == "tool"]
    if "Synthesize these into" in question:
        # Joining answers: the marks stay only if the instructions speak of them.
        told = "citation" in as_text(messages[0].get("content")).lower()
        lines = [line for line in question.splitlines() if re.search(r"\[\d+\]", line)]
        joined = "\n".join(lines) if told else re.sub(r" ?\[\d+\]", "", "\n".join(lines))
        return {"role": "assistant", "content": joined or "Nothing to join."}
    if not results:
        calls = []
        for name in tools:
            if name.startswith("delegate_to_"):
                calls.append((name, {"task": question}))
            elif name == "knowledge_search":
                calls.append((name, {"query": question}))
            elif f"use {name}" in question:
                calls.append((name, json.loads(question.partition(f"use {name} ")[2] or "{}")))
        if calls:
            return {
                "role": "assistant",
                "content": "Let me look that up. ",
                "tool_calls": [
                    {
                        "id": f"call_{i}",
                        "type": "function",
                        "function": {"name": name, "arguments": json.dumps(arguments)},
                    }
                    for i, (name, arguments) in enumerate(calls)
                ],
            }
    earlier = [as_text(m.get("content")) for m in messages if m.get("role") == "system"]
    replayed = [
        as_text(m.get("content")) for m in messages[:last_user] if m.get("role") == "assistant"
    ]
    sentences = cited_sentences("\n".join(results), question) or cited_sentences(
        "\n".join(earlier + replayed), question
    )
    return {
        "role": "assistant",
        "content": "\n".join(sentences) or "I found nothing about that.",
    }


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def reply(self, status: int, payload) -> None:
        data = json.dumps(payload).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        with _LOCK:
            answers = {"/seen": _SEEN, "/last": _LAST}
            self.reply(200, answers.get(self.path, {"data": []}))

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))) or b"{}")
        key = (self.headers.get("Authorization") or "").removeprefix("Bearer ")
        kind = "embeddings" if self.path.endswith("/embeddings") else "chat"
        with _LOCK:
            if kind == "chat":
                _LAST[:] = body.get("messages", [])
            _SEEN.append(
                {
                    "kind": kind,
                    "model": body.get("model"),
                    "key": key,
                    "temperature": body.get("temperature"),
                    "max_tokens": body.get("max_tokens"),
                    "tools": [t["function"]["name"] for t in body.get("tools") or []],
                    "images": json.dumps(body.get("messages", [])).count('"image_url": {"url"'),
                }
            )
        if kind == "embeddings":
            given = body.get("input")
            texts = [given] if isinstance(given, str) else list(given or [])
            self.reply(
                200,
                {
                    "object": "list",
                    "model": body.get("model"),
                    "data": [
                        {"object": "embedding", "index": i, "embedding": embed(str(t))}
                        for i, t in enumerate(texts)
                    ],
                    "usage": {"prompt_tokens": 1, "total_tokens": 1},
                },
            )
            return
        if "say the key" in json.dumps(body.get("messages", [])).lower():
            message = f"Incorrect API key provided: {key}. Check your account."
            self.reply(401, {"error": {"message": message, "type": "invalid_request_error"}})
            return
        message = answer(body)
        usage = {"prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15}
        reason = "tool_calls" if message.get("tool_calls") else "stop"
        base = {"id": "chatcmpl-stand-in", "created": 1, "model": body.get("model")}
        if not body.get("stream"):
            choice = {"index": 0, "message": message, "finish_reason": reason}
            self.reply(
                200, {**base, "object": "chat.completion", "choices": [choice], "usage": usage}
            )
            return
        chunks = [{"role": "assistant", "content": ""}]
        chunks += [{"content": piece} for piece in re.findall(r"\S+\s*", message["content"] or "")]
        for i, call in enumerate(message.get("tool_calls") or []):
            chunks.append({"tool_calls": [{"index": i, **call}]})
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Connection", "close")
        self.end_headers()

        def send(payload) -> None:
            self.wfile.write(f"data: {json.dumps(payload)}\n\n".encode())

        for delta in chunks:
            choice = {"index": 0, "delta": delta, "finish_reason": None}
            send({**base, "object": "chat.completion.chunk", "choices": [choice]})
        choice = {"index": 0, "delta": {}, "finish_reason": reason}
        send({**base, "object": "chat.completion.chunk", "choices": [choice]})
        send({**base, "object": "chat.completion.chunk", "choices": [], "usage": usage})
        self.wfile.write(b"data: [DONE]\n\n")
        self.close_connection = True


def serve(port: int = 0, host: str = "127.0.0.1") -> ThreadingHTTPServer:
    """Start in a thread; ``server.server_address[1]`` is the port."""
    server = ThreadingHTTPServer((host, port), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server


def seen() -> list[dict]:
    with _LOCK:
        return list(_SEEN)


def forget() -> None:
    with _LOCK:
        _SEEN.clear()


if __name__ == "__main__":
    ThreadingHTTPServer(
        ("0.0.0.0", int(sys.argv[1]) if len(sys.argv) > 1 else 8080), Handler
    ).serve_forever()
