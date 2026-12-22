"""Private UTF-8 JSON Lines pipe to Herness. Only local MiniLM assets are read."""
import json
import os
import sys
from pathlib import Path

# Keep BLAS and tokenizer workers from multiplying the two ONNX CPU threads.
for name in ("OMP_NUM_THREADS", "OPENBLAS_NUM_THREADS", "VECLIB_MAXIMUM_THREADS", "MKL_NUM_THREADS"):
    os.environ[name] = "1"
os.environ["TOKENIZERS_PARALLELISM"] = "false"


def offline(event, _):
    if event in ("socket.connect", "socket.getaddrinfo", "socket.sendto", "socket.bind"):
        raise PermissionError("Offline worker")


sys.addaudithook(offline)


class Encoder:
    def __init__(self, path):
        import numpy as np
        import onnxruntime as rt
        from tokenizers import Tokenizer

        self.np = np
        rt.disable_telemetry_events()
        options = rt.SessionOptions()
        options.intra_op_num_threads = 2
        options.inter_op_num_threads = 1
        options.execution_mode = rt.ExecutionMode.ORT_SEQUENTIAL
        options.add_session_config_entry("session.intra_op.allow_spinning", "0")
        options.log_severity_level = 4
        self.model = rt.InferenceSession(
            str(path / "model.onnx"), sess_options=options, providers=["CPUExecutionProvider"]
        )
        self.tokenizer = Tokenizer.from_file(str(path / "tokenizer.json"))
        self.tokenizer.no_padding()
        self.tokenizer.enable_truncation(max_length=128)
        self.pad = self.tokenizer.token_to_id("<pad>")

    def encode(self, texts):
        np = self.np
        # The trained window is 128 tokens. Include overflow, even for long
        # messages, so a decision in the last paragraph remains represented.
        chunks = []
        for index, text in enumerate(texts):
            first = self.tokenizer.encode(text)
            chunks.append((index, first.ids))
            chunks.extend((index, part.ids) for part in first.overflowing)
        chunks.sort(key=lambda pair: len(pair[1]))
        vectors = np.zeros((len(texts), 384), dtype=np.float32)
        for start in range(0, len(chunks), 8):
            batch = chunks[start:start + 8]
            width = len(batch[-1][1])
            ids = np.full((len(batch), width), self.pad, dtype=np.int64)
            mask = np.zeros_like(ids)
            for i, (_, tokens) in enumerate(batch):
                ids[i, :len(tokens)] = tokens
                mask[i, :len(tokens)] = 1
            hidden, = self.model.run(["last_hidden_state"], {
                "input_ids": ids, "attention_mask": mask, "token_type_ids": np.zeros_like(ids)
            })
            # Masked token mean followed by L2 normalization. The common token
            # denominator cancels, including across chunks of different sizes.
            sums = np.einsum("bsh,bs->bh", hidden, mask.astype(np.float32))
            for i, (index, _) in enumerate(batch):
                vectors[index] += sums[i]
        norms = np.linalg.norm(vectors, axis=1, keepdims=True)
        if not np.all(np.isfinite(norms) & (norms > 0)):
            raise ValueError("Invalid output")
        return np.round((vectors / norms).astype(np.float64), decimals=6).tolist()


def respond(value):
    print(json.dumps(value, separators=(",", ":"), allow_nan=False, ensure_ascii=False), flush=True)


def serve():
    try:
        encoder = Encoder(Path(sys.argv[1]))
    except Exception:
        encoder = None
    for line in sys.stdin.buffer:
        try:
            texts = json.loads(line.decode("utf-8"))["texts"]
            if (not isinstance(texts, list) or len(texts) > 16
                    or any(not isinstance(text, str) or len(text) > 2400 for text in texts)):
                raise ValueError
        except (ValueError, KeyError, TypeError, RecursionError):
            respond({"error": "Некорректный запрос к локальной модели."})
            continue
        if encoder is None:
            respond({"error": "Не удалось загрузить локальную модель."})
            continue
        try:
            respond({"vectors": encoder.encode(texts)})
        except Exception:
            respond({"error": "Не удалось обработать текст локальной моделью."})


if __name__ == "__main__":
    serve()
