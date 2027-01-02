#!/usr/bin/env python3
# 每日 fresh-eyes review 开单脚本（由 DSH schedule 调用；不改 DSH 源码）
import json, os, re, sys, urllib.request, datetime

ENV = '/etc/dsh/agent-http.env'
PROMPT = '/opt/sofagent/apps/channel-dsh/station/deploy/daily-fresh-eyes-prompt.txt'
URL = 'http://127.0.0.1:13091/trigger'

def token():
    for line in open(ENV, encoding='utf-8'):
        line = line.strip()
        if line.startswith('AGENT_HTTP_TOKEN_WORKBUDDY='):
            return line.split('=', 1)[1].strip().strip('"').strip("'")
    return ''

def main():
    tok = token()
    if len(tok) < 16:
        print(json.dumps({'ok': False, 'code': 'TOKEN_MISSING'}))
        return 3
    text = open(PROMPT, encoding='utf-8').read().strip()
    day = datetime.datetime.now().strftime('%Y-%m-%d')
    body = json.dumps({'text': text, 'title': '每日 fresh-eyes review', 'request_id': 'daily-fresh-eyes-' + day}, ensure_ascii=False).encode('utf-8')
    req = urllib.request.Request(URL, data=body, headers={'Authorization': 'Bearer ' + tok, 'Content-Type': 'application/json'})
    try:
        with urllib.request.urlopen(req, timeout=20) as r:
            print(r.read().decode('utf-8', 'replace'))
            return 0
    except Exception as e:
        print(json.dumps({'ok': False, 'code': 'TRIGGER_FAILED', 'reason': str(e)[:120]}))
        return 3

if __name__ == '__main__':
    sys.exit(main())
