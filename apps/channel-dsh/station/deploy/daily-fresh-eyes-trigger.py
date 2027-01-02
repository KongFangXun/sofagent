#!/usr/bin/env python3
# 每日 fresh-eyes review 开单脚本（由 DSH schedule 调用；不改 DSH 代码）
# PR 模式（档位 1）：一票跨六仓与「一票=一仓=一 PR」冲突 → 改为每仓一票，title 带 [仓:xxx] 供桥 resolveTargetRepo 解析。
# request_id = daily-fresh-eyes-<repo>-<YYYY-MM-DD>（防重幂等）。
import datetime, json, sys, urllib.request

ENV = '/etc/dsh/agent-http.env'
URL = 'http://127.0.0.1:13091/trigger'
# 六仓 → 单仓 prompt 模板（与六仓拆单同步引入；文件名同构 daily-fresh-eyes-prompt-<repo>.txt）
REPOS = ['sofagent', 'sofagent-s1a', 'sofagent-seal', 'sofagent-s1m', 'sofagent-ratchet', 'sofagent-fdeing']
TAGS = {
    'sofagent': '主仓', 'sofagent-s1a': 's1a', 'sofagent-seal': 'seal',
    'sofagent-s1m': 's1m', 'sofagent-ratchet': 'ratchet', 'sofagent-fdeing': 'fdeing',
}
PROMPT_DIR = '/opt/station'


def prompt_path(repo):
    return f'{PROMPT_DIR}/daily-fresh-eyes-prompt-{repo}.txt'


def token():
    for line in open(ENV, encoding='utf-8'):
        line = line.strip()
        if line.startswith('AGENT_HTTP_TOKEN_WORKBUDDY='):
            return line.split('=', 1)[1].strip().strip('"').strip("'")
    return ''


def trigger_one(tok, repo, day):
    pp = prompt_path(repo)
    try:
        text = open(pp, encoding='utf-8').read().strip()
    except FileNotFoundError:
        return {'repo': repo, 'ok': False, 'code': 'PROMPT_MISSING', 'path': pp}
    title = f'[仓:{TAGS[repo]}] 每日 fresh-eyes review {day}'
    body = json.dumps({
        'text': text, 'title': title,
        'request_id': f'daily-fresh-eyes-{repo}-{day}',
    }, ensure_ascii=False).encode('utf-8')
    req = urllib.request.Request(URL, data=body, headers={'Authorization': 'Bearer ' + tok, 'Content-Type': 'application/json'})
    try:
        with urllib.request.urlopen(req, timeout=20) as r:
            return {'repo': repo, 'ok': True, 'resp': r.read().decode('utf-8', 'replace')[:160]}
    except Exception as e:
        return {'repo': repo, 'ok': False, 'code': 'TRIGGER_FAILED', 'reason': str(e)[:120]}


def main():
    tok = token()
    if len(tok) < 16:
        print(json.dumps({'ok': False, 'code': 'TOKEN_MISSING'}))
        return 3
    day = datetime.datetime.now().strftime('%Y-%m-%d')
    results = [trigger_one(tok, repo, day) for repo in REPOS]
    ok_n = sum(1 for r in results if r['ok'])
    print(json.dumps({'ok': ok_n == len(REPOS), 'triggered': ok_n, 'total': len(REPOS), 'results': results}, ensure_ascii=False))
    return 0 if ok_n == len(REPOS) else 3


if __name__ == '__main__':
    sys.exit(main())
