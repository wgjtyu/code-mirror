import json, os, glob

root = os.path.expanduser('~/.pi/agent/sessions')
stats = []
for path in glob.glob(os.path.join(root, '*', '*.jsonl')):
    if 'subagent-artifacts' in path:
        continue
    err_by_tool = {}
    first_user = ''
    first_ts = ''
    with open(path, errors='replace') as fp:
        for line in fp:
            try:
                d = json.loads(line)
            except Exception:
                continue
            if d.get('type') == 'session':
                continue
            if not first_ts and d.get('timestamp'):
                first_ts = d['timestamp'][:16]
            if d.get('type') != 'message':
                continue
            msg = d.get('message') or {}
            role = msg.get('role')
            if role == 'user' and not first_user:
                c = msg.get('content')
                if isinstance(c, list):
                    for x in c:
                        if isinstance(x, dict) and x.get('type') == 'text':
                            first_user = x.get('text', '')[:70].replace('\n', ' ')
                            break
                elif isinstance(c, str):
                    first_user = c[:70]
            elif role == 'toolResult' and msg.get('isError'):
                tool = msg.get('toolName') or '?'
                err_by_tool[tool] = err_by_tool.get(tool, 0) + 1
    if sum(err_by_tool.values()) >= 3:
        proj = os.path.basename(os.path.dirname(path))[:45]
        stats.append((sum(err_by_tool.values()), err_by_tool, os.path.basename(path)[:45], proj, first_ts, first_user))

stats.sort(reverse=True)
print(f"{'errs':>4}  by-tool                                   file | project | ts | first-user")
for total, eb, fname, proj, ts, fu in stats[:20]:
    print(f"{total:>4}  {str(eb)[:40]:40}  {fname} | {proj} | {ts} | {fu[:40]}")
print('sessions with >=3 errors:', len(stats))
