"""Integration tests with the actual bundled Graphify runtime.

Run .tools/graph-bundles/mac/bin/python3.13 -I -B tests/graph_worker.py
"""
import json
import os
from pathlib import Path, PureWindowsPath
import subprocess
import sys
import tempfile
import unittest

WORKER = (Path(__file__).resolve().parents[1] / "src-tauri/src/graph_worker.py").read_bytes()


class GraphWorker(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        home = Path(tmp.name).resolve()
        self.root = home / "Проект с пробелами"
        self.root.mkdir()
        self.out = home / "graph-data"
        self.out.mkdir()
        self.env = {
            "HOME": str(self.out), "USERPROFILE": str(self.out),
            "LANG": "en_US.UTF-8", "TEMP": str(self.out), "TMP": str(self.out),
            "TMPDIR": str(self.out), "GRAPHIFY_OUT": str(self.root / ".bad-output"),
        }
        if "SYSTEMROOT" in os.environ:
            self.env["SYSTEMROOT"] = os.environ["SYSTEMROOT"]

    def put(self, name, text):
        path = self.root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")
        return path

    def scan(self, cached=False, output=None):
        output = output or self.out
        cmd = [sys.executable, "-I", "-B", "-X", "utf8", "-", self.root, output]
        p = subprocess.run(cmd, input=WORKER, cwd=self.out, env=self.env,
                           capture_output=True, timeout=30)
        self.assertEqual(p.returncode, 0, (p.stdout, p.stderr))
        self.assertEqual(json.loads(p.stdout)["cached"], cached)
        text = (output / "graph.json").read_text(encoding="utf-8")
        self.assertNotIn(str(self.root), text)
        self.graph = json.loads(text)
        self.assertEqual(self.graph["version"], "0.9.61")
        nodes = self.graph["nodes"]
        self.by_id = {n["id"]: n for n in nodes}
        self.files = {n["file"] for n in nodes}
        self.assertEqual(len(nodes), len(self.by_id))
        self.assertEqual(self.graph["files"], len(self.files))
        for key in ("source", "target"):
            self.assertTrue(all(e[key] in self.by_id for e in self.graph["edges"]))

    def preview(self, file, line, *, denied=False, snapshot=None):
        cmd = [sys.executable, "-I", "-B", "-X", "utf8", "-", self.root, self.out,
               "--snippet", file, str(line), snapshot or self.graph["source_hash"]]
        p = subprocess.run(cmd, input=WORKER, cwd=self.out, env=self.env,
                           capture_output=True, timeout=30)
        reply = json.loads(p.stdout)
        if denied:
            self.assertEqual(set(reply), {"error"})
            self.assertNotIn(b"DO_NOT_SHOW", p.stdout + p.stderr)
        else:
            self.assertEqual(p.returncode, 0, (reply, p.stderr))
            self.assertEqual(set(reply), {"start", "end", "text"})
        return reply

    def test_preview_centers_source_and_limits_unicode(self):
        lines = [f"# Строка {i}" for i in range(1, 16)]
        lines[6] = "def charge_order():"
        lines[7] = "    return 'Оплачено ✅'"
        self.put("src/pay.py", "\n".join(lines))
        self.put("long.py", "def oversized(): return '" + "я" * 1000 + "'\n")
        self.scan()
        self.assertIn(("charge_order()", 7), {(n["label"], n["line"]) for n in self.by_id.values()})
        self.assertEqual(self.preview("src/pay.py", 7),
                         {"start": 3, "end": 11, "text": "\n".join(lines[2:11])})
        long = self.preview("long.py", 1)
        self.assertEqual(len(long["text"]), 800)
        self.assertTrue(long["text"].endswith("…"))
        self.assertNotIn("Оплачено", (self.out / "graph.json").read_text(encoding="utf-8"))
        self.assertNotIn("Оплачено", (self.out / "manifest.json").read_text(encoding="utf-8"))

    def test_preview_rechecks_live_rules_contents_and_paths(self):
        file = "src/pay.py"
        path = self.put(file, "def pay(): return 'DO_NOT_SHOW'\n")
        self.scan()
        for rule, pattern in [(".gitignore", "/src/"), ("src/.graphifyignore", "/pay.py")]:
            ignore = self.put(rule, pattern + "\n")
            self.preview(file, 1, denied=True)
            ignore.unlink()
        self.preview(file, 1, denied=True, snapshot="0" * 64)
        self.preview("../pay.py", 1, denied=True)
        self.preview(str(path), 1, denied=True)
        self.preview(file, 50, denied=True)
        other = self.put("other.py", "def invisible(): return 'DO_NOT_SHOW'\n")
        self.preview("other.py", 1, denied=True)
        if os.name == "posix":
            outside = self.root.parent / "outside"
            path.parent.rename(outside)
            path.parent.symlink_to(outside, target_is_directory=True)
            self.preview(file, 1, denied=True)
            path.parent.unlink()
            outside.rename(path.parent)
            other.unlink()
            other.hardlink_to(path)
            self.preview(file, 1, denied=True)
            other.unlink()
            path.rename(other)
            path.symlink_to(other)
            self.preview(file, 1, denied=True)
            path.unlink()
            other.rename(path)
        stamp = path.stat()
        self.put(file, "def get(): return 'DO_NOT_SHOW'\n")
        os.utime(path, ns=(stamp.st_atime_ns, stamp.st_mtime_ns))
        self.assertEqual(self.preview(file, 1, denied=True)["error"], "stale")
        self.put(file, "def pay(): pass\n" + "#" * (768 * 1024))
        self.preview(file, 1, denied=True)

    def test_preview_refuses_credentials_and_nontext_even_if_indexed(self):
        self.put("login.py", "def login():\n    return 'Bearer DO_NOT_SHOW'\n")
        self.put("binary.py", "def sample(): pass\n# \x02DO_NOT_SHOW\n")
        self.scan()
        self.assertEqual(self.files, {"login.py", "binary.py"})
        self.preview("login.py", 1, denied=True)
        self.preview("binary.py", 1, denied=True)

    def test_graphify_real_relations_and_clean_project(self):
        self.put("service.py", "def charge():\n    return True\n")
        self.put("checkout.py", "from service import charge\n\ndef place_order():\n    return charge()\n")
        self.put("frontend/index.ts", "import {render} from './app';\nexport function start(){render()}")
        self.put("frontend/app.ts", "export function render(){}")
        self.put("program.rs", "fn checkout() {}\nfn main(){checkout();}")
        self.put("README.md", "# Оплата\n[FAQ](faq.md)\n")
        self.put("faq.md", "# Вопросы\n")
        before = {p: p.stat().st_mtime_ns for p in self.root.rglob("*")}
        self.scan()
        self.assertEqual(self.graph["files"], 7)
        self.assertEqual(self.graph["skipped"], 0)
        links = {(self.by_id[e["source"]]["file"], e["relation"], self.by_id[e["target"]]["file"])
                 for e in self.graph["edges"]}
        self.assertIn(("README.md", "references", "faq.md"), links)
        self.assertIn(("frontend/index.ts", "imports_from", "frontend/app.ts"), links)
        self.assertIn(("checkout.py", "imports_from", "service.py"), links)
        labels = {(v["label"], v["line"]) for v in self.by_id.values()}
        self.assertIn(("place_order()", 3), labels)
        self.assertIn(("Оплата", 1), labels)
        self.assertIn(("checkout()", 1), labels)
        self.assertEqual(before, {p: p.stat().st_mtime_ns for p in self.root.rglob("*")})

    def test_cache_edit_rename_ignore_delete_and_recover_corruption(self):
        self.put("fixed.py", "def fixed(): pass")
        changing = self.put("dynamic.py", "def first(): pass")
        self.scan()
        graph_path = self.out / "graph.json"
        mtime = graph_path.stat().st_mtime_ns
        cache = self.out / "graphify-out/cache/ast"
        entries = {p: p.stat().st_mtime_ns for p in cache.rglob("*.json")}
        self.assertEqual(len(entries), 2)
        self.scan(cached=True)
        self.assertEqual(graph_path.stat().st_mtime_ns, mtime)
        previous = changing.stat()
        self.put("dynamic.py", "def fresh(): pass")
        os.utime(changing, ns=(previous.st_atime_ns, previous.st_mtime_ns))
        self.scan()
        labels = [n["label"] for n in self.by_id.values()]
        self.assertIn("fresh()", labels)
        self.assertNotIn("first()", labels)
        unchanged = [p for p, stamp in entries.items() if p.exists() and p.stat().st_mtime_ns == stamp]
        self.assertEqual(len(unchanged), 1)
        changing.rename(self.root / "different.py")
        self.scan()
        self.assertEqual(self.files, {"different.py", "fixed.py"})
        self.put(".graphifyignore", "different.py\n")
        self.scan()
        self.assertEqual(self.files, {"fixed.py"})
        graph_path.write_bytes(b"bad")
        self.scan()
        self.assertEqual(self.files, {"fixed.py"})
        (self.root / "fixed.py").unlink()
        self.scan()
        self.assertEqual(self.files, set())
        self.assertEqual(self.graph["edges"], [])
        self.assertEqual(list(cache.rglob("*.json")), [])

    def test_exclusions_limits_and_no_code_execution(self):
        self.put("control.py", "raise RuntimeError('must never run')\ndef visible(): pass\n")
        self.put(".gitignore", "/root.py\n*.ignored.py\n")
        self.put("src/.gitignore", "/nested.py\n")
        self.put("src/.graphifyignore", "**/except*.py\n!except_keep.py\n")
        self.put("src/except_keep.py", "def included(): pass")
        self.put("src/root.py", "def in_subdirectory(): pass")
        for path in ["root.py", "src/nested.py", "src/internal/except.py", "a.ignored.py",
                     ".env.py", ".git/db.py", "vendor/sql.ts", "src/node_modules/dep.js",
                     "dist/web.ts", "target/main.rs", "secrets/index.ts", "secret.py",
                     ".tools/parser.js", "generated/cc.py", "bundle.min.js", "secrets.md",
                     ".env", "credentials.json", "api_key.ts"]:
            self.put(path, "def excluded(): pass")
        self.put("mistake.py", "api_key = 'test-material-1234'\ndef excluded(): pass")
        self.put("big.py", "x" * (768 * 1024 + 1))
        self.put("binary.py", "\0\0\0")
        outside = self.root.parent / "outside.py"
        outside.write_text("def external(): pass\n")
        if os.name == "posix":
            (self.root / "soft.py").symlink_to(outside)
            (self.root / "hard.py").hardlink_to(outside)
            (self.root / "parent").symlink_to(self.root.parent, target_is_directory=True)
            (self.root / "loop").symlink_to(self.root, target_is_directory=True)
        self.scan()
        self.assertEqual(self.files, {"control.py", "src/except_keep.py", "src/root.py"})
        self.assertGreaterEqual(self.graph["skipped"], 3)
        self.assertFalse((self.root / ".bad-output").exists())
        for data in self.out.rglob("*.json"):
            self.assertNotIn("test-material-1234", data.read_text(encoding="utf-8"))
            self.assertNotIn("excluded()", data.read_text(encoding="utf-8"))

    def test_refuse_project_output(self):
        bad = self.root / "not-allowed"
        p = subprocess.run([sys.executable, "-I", "-B", "-X", "utf8", "-", self.root, bad],
                           input=WORKER, cwd=self.out, env=self.env, capture_output=True, timeout=30)
        self.assertNotEqual(p.returncode, 0)
        self.assertFalse(bad.exists())

    def test_windows_canonical_paths(self):
        source = {"__name__": "graph_worker"}
        exec(WORKER, source)
        normalize = source["comparison_path"]
        for extended, normal in (
            ("//?/C:/Users/Test/Lib.py", "c:/users/test/lib.py"),
            ("//?/UNC/dev/share/src/run.js", "//dev/share/src/run.js"),
        ):
            self.assertEqual(normalize(PureWindowsPath(extended)), PureWindowsPath(normal))


if __name__ == "__main__":
    unittest.main()
