#!/usr/bin/env python3
# 保存一份日报：stdin 读正文；写 daily-reports/<YYYY-MM-DD-HHMM>.txt 与 last-daily-report.txt（首行带时间）
import datetime, os, sys
d = datetime.datetime.now().strftime('%Y-%m-%d %H:%M')
stem = datetime.datetime.now().strftime('%Y-%m-%d-%H%M')
body = sys.stdin.read().strip()
if not body:
    print('EMPTY'); sys.exit(3)
root = '/var/lib/sofagent/daily-reports'
os.makedirs(root, exist_ok=True)
out = '日报时间：' + d + '（Asia/Shanghai）\n' + body + '\n'
open(os.path.join(root, stem + '.txt'), 'w', encoding='utf-8').write(out)
open('/var/lib/sofagent/daily-reports/last-daily-report.txt', 'w', encoding='utf-8').write(out)
print('saved ' + stem)
