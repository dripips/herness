"""Offline smoke tests for the shipped multilingual model and Rust pipe contract.

Run .tools/graph-bundles/mac/bin/python3.13 -I -B tests/embedding_worker.py -v
or use the equivalent bundled python.exe on Windows.
"""
import json
import math
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

WORKER = (Path(__file__).resolve().parents[1] / "src-tauri/src/embedding_worker.py").read_text(
    encoding="utf-8"
)
MODEL = Path(sys.prefix) / "models" / "semantic"


def dot(a, b):
    return sum(x * y for x, y in zip(a, b))


def request(*texts):
    return json.dumps({"texts": texts}, ensure_ascii=False).encode("utf-8")


class EmbeddedModel(unittest.TestCase):
    def exchange(self, lines, model=MODEL):
        with tempfile.TemporaryDirectory() as work:
            env = {"HOME": work, "USERPROFILE": work, "TEMP": work, "TMP": work,
                   "TMPDIR": work, "LANG": "en_US.UTF-8"}
            for key in ("SYSTEMROOT", "WINDIR", "SystemDrive"):
                if key in os.environ:
                    env[key] = os.environ[key]
            result = subprocess.run(
                [sys.executable, "-I", "-B", "-X", "utf8", "-u", "-c", WORKER, str(model)],
                input=b"\n".join(lines) + b"\n", capture_output=True,
                timeout=60, cwd=work, env=env,
            )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn(b"DO_NOT_ECHO", result.stdout + result.stderr)
        replies = [json.loads(row) for row in result.stdout.splitlines()]
        self.assertEqual(len(replies), len(lines))
        for body in replies:
            if "vectors" not in body:
                self.assertEqual(list(body), ["error"])
                continue
            for vector in body["vectors"]:
                self.assertEqual(len(vector), 384)
                self.assertTrue(all(math.isfinite(x) and round(x, 6) == x for x in vector))
                self.assertAlmostEqual(dot(vector, vector), 1.0, places=5)
        return replies

    def test_semantics_order_and_batch(self):
        queries = [
            "с карты дважды сняли деньги",
            "повторная оплата заказа",
            "исправление цвета строки навигации",
            "Двойное списание при оплате",
            "Customer was charged twice for one order.",
            "function reservePayment(orderId: string) { return order.reserve(orderId) }",
        ]
        rows = self.exchange([request(q) for q in queries] + [request(*queries)])
        vectors = [row["vectors"][0] for row in rows[:-1]]
        batch = rows[-1]["vectors"]
        self.assertEqual(len(batch), len(queries))
        for single, together in zip(vectors, batch):
            # Dynamic int8 activation quantization also depends on the other
            # sequences in a batch. Tiny differences are normal.
            self.assertGreater(dot(single, together), 0.96)
        payment, ui, duplicate, english, _ = [dot(vectors[0], v) for v in vectors[1:]]
        self.assertGreater(payment, 0.36)
        self.assertGreater(payment, ui + 0.20)
        self.assertGreater(duplicate, ui + 0.25)
        self.assertGreater(english, ui + 0.25)
        print(f"\nCosine · payment {payment:.4f}, unrelated {ui:.4f}, "
              f"duplicate {duplicate:.4f}, English {english:.4f}")

    def test_overflow_windows_and_capacity(self):
        shared = "Описание задачи. " * 56
        a = shared + "Нажатие на кнопку дважды привело к повторному списанию. " * 19
        b = shared + "Дизайнер меняет фон, цвета и стили боковой панели. " * 19
        full = ["Код задачи № " + str(i) for i in range(16)]
        rows = self.exchange([request(a, b), request("я" * 2400), request(*full), request()])
        first, second = rows[0]["vectors"]
        self.assertLess(dot(first, second), 0.95)
        self.assertEqual(len(rows[1]["vectors"]), 1)
        self.assertEqual(len(rows[2]["vectors"]), 16)
        self.assertEqual(rows[3], {"vectors": []})

    def test_invalid_queries_are_redacted_and_do_not_end_stream(self):
        invalid = [b'{"DO_NOT_ECHO":', b'{"texts":"DO_NOT_ECHO"}', b'\xff', b'{}',
                   request(*(["DO_NOT_ECHO"] * 17)), request("DO_NOT_ECHO" + "я" * 2400),
                   request(129, None)]
        rows = self.exchange(invalid + [request("проверить продолжение")])
        for response in rows[:-1]:
            self.assertIn("error", response)
        self.assertEqual(len(rows[-1]["vectors"]), 1)

    def test_missing_model(self):
        rows = self.exchange([request("DO_NOT_ECHO")], MODEL / "missing")
        self.assertIn("error", rows[0])


if __name__ == "__main__":
    unittest.main()
