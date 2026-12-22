"""Larger integration test against the actual local worker. No accounts or API keys."""
import json
import os
from pathlib import Path
import tempfile
import subprocess
import sys
import time

worker = (Path(__file__).resolve().parents[1] / 'src-tauri/src/graph_worker.py').read_bytes()
with tempfile.TemporaryDirectory() as base:
    folder = Path(base)
    totals = []
    for project in range(1, 5):
        root = folder / f'project{project}'
        cache = folder / f'cache{project}'
        root.mkdir()
        cache.mkdir()
        for i in range(253 if project == 4 else 1):
            (root / f'module_{i}.py').write_text(''.join(f'def fn_{project}_{i}_{j}():\n    return {j}\n\n' for j in range(100)))
        env = {k:v for k,v in os.environ.items() if k in ['SYSTEMROOT','WINDIR','TEMP','TMP','TMPDIR','LANG']}
        env.update(HOME=str(cache), USERPROFILE=str(cache))
        start=time.monotonic()
        result=subprocess.run([sys.executable,'-I','-B','-X','utf8','-',root,cache],cwd=cache,env=env,input=worker,capture_output=True,timeout=200)
        assert result.returncode==0,result.stdout
        data=json.loads((cache/'graph.json').read_text())
        assert data['skipped']==0,data['skipped']
        totals.append(len(data['nodes']))
        print(project, 'files', data['files'], 'nodes', totals[-1], 'edges',len(data['edges']), 'elapsed', round(time.monotonic()-start,2),flush=True)
    assert min(totals)>0 and totals[3]>25000
