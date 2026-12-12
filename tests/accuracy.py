"""在 Linux 上对照内核读数及本地已知字节数，验证排行不会重复计数。"""
import json
import os
import socket
import subprocess
import sys
import time
from pathlib import Path


def sample():
    start = time.monotonic()
    worker.stdin.write('10\n')
    worker.stdin.flush()
    data = json.loads(worker.stdout.readline())
    return data, (start + time.monotonic()) / 2


def mine(data, key):
    return next(row for row in data[key] if os.getpid() in row['pids'])


def pair():
    sender = socket.create_connection(listener.getsockname())
    receiver, _ = listener.accept()
    return sender, receiver


def transfer(a, b, blocks):
    for _ in range(blocks):
        a.sendall(bytes(16384))
        assert len(b.recv(16384, socket.MSG_WAITALL)) == 16384


with subprocess.Popen([sys.argv[1]], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                      text=True) as worker, socket.socket() as listener:
    listener.bind(('127.0.0.1', 0))
    listener.listen()
    name = '测)试"\\'
    Path('/proc/self/comm').write_text(name)
    sender, receiver = pair()
    alias = sender.dup()
    other, peer = pair()
    transfer(other, peer, 64)
    first, start = sample()
    assert not first['cpuReady'] and not first['networkReady']
    other.close()
    peer.close()
    transfer(sender, receiver, 32)
    mark = time.process_time()
    while time.process_time() - mark < 0.35:
        pass
    cpu = time.process_time() - mark
    time.sleep(0.8)
    second, end = sample()
    elapsed = end - start
    proc = mine(second, 'cpu')
    assert proc['name'] == name and abs(proc['cpuUsage'] * elapsed / 100 - cpu) < 0.05
    net = mine(second, 'network')
    for direction in ('uploadRate', 'downloadRate'):
        # 采样时钟与管道往返时间不同，允许 5% 的采样边界误差。
        assert abs(net[direction] * elapsed / 524288 - 1) < 0.05, net
    matches = 0
    for item in second['memory']:
        rss = sum(int(Path(f'/proc/{pid}/statm').read_text().split()[1])
                  for pid in item['pids'] if Path(f'/proc/{pid}/statm').exists())
        if item['memoryBytes'] == rss * os.sysconf('SC_PAGE_SIZE'):
            matches += 1
    assert matches >= 5, f'只有 {matches} 组与内核 RSS 一致'
    assert not any(os.getpid() in r['pids'] for r in sample()[0]['network'])
    print('CPU、RSS、单向 TCP、连接关闭、重复描述符及特殊进程名通过', proc['cpuUsage'], net, elapsed)
    worker.stdin.close()
    assert worker.wait(timeout=2) == 0
