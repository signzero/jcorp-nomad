#!/usr/bin/env python3
"""Pass requests through to the board and write down both sides' headers.

    python3 relay.py BOARD_ADDRESS LOG_FILE [port] [--drop name,name] [--set "name: value"]

Open http://<mac>:8766/<any page on the board>. --drop removes headers from the board's
replies and --set adds one, to find which of them a player objects to. Bodies are untouched.
"""
import argparse
import socket
import socketserver
import threading
import time

ap = argparse.ArgumentParser()
ap.add_argument('board')
ap.add_argument('log')
ap.add_argument('port', nargs='?', type=int, default=8766)
ap.add_argument('--drop', default='')
ap.add_argument('--set', action='append', default=[])
opt = ap.parse_args()
DROP = {h.strip().lower() for h in opt.drop.split(',') if h.strip()}
START, LOCK, COUNT = time.time(), threading.Lock(), [0]


def read_head(sock):
    data = b''
    while b'\r\n\r\n' not in data:
        got = sock.recv(8192)
        if not got:
            return None, b''
        data += got
        if len(data) > 65536:
            raise OSError('headers too long')
    head, rest = data.split(b'\r\n\r\n', 1)
    return head.decode('latin1').split('\r\n'), rest


class Relay(socketserver.BaseRequestHandler):
    def handle(self):
        with LOCK:
            COUNT[0] += 1
            number = COUNT[0]
        t0, sent, note, asked, answer = time.time(), 0, 'whole', [], []
        t_head = t0
        phone, board = self.request, None
        phone.settimeout(60)
        try:
            asked, extra = read_head(phone)
            if not asked:
                return
            t0 = time.time()
            # the board answers one request per connection, so keep it that way here
            forward = [h for h in asked if not h.lower().startswith(('connection:', 'host:'))]
            forward += ['Host: ' + opt.board, 'Connection: close']
            board = socket.create_connection((opt.board, 80), timeout=10)
            board.settimeout(60)
            board.sendall('\r\n'.join(forward).encode('latin1') + b'\r\n\r\n' + extra)
            answer, body = read_head(board)
            t_head = time.time()
            if not answer:
                note = 'board closed without an answer'
                return
            out = [answer[0]] + [h for h in answer[1:] if h.split(':')[0].strip().lower() not in DROP] + opt.set
            phone.sendall('\r\n'.join(out).encode('latin1') + b'\r\n\r\n')
            while True:
                note = 'phone hung up'
                phone.sendall(body)
                sent += len(body)
                note = 'board broke off'
                body = board.recv(65536)
                if not body:
                    break
            length = next((int(h.split(':')[1]) for h in answer if h.lower().startswith('content-length:')), None)
            note = 'whole' if length in (None, sent) else 'short: %d of %d' % (sent, length)
        except OSError as e:
            note += ' (%s)' % e
        finally:
            if board:
                board.close()
            if asked:
                with LOCK, open(opt.log, 'a') as log:
                    log.write('#%d at %.3f, answer after %.3f s, finished after %.3f s, %d bytes, %s\n' % (
                        number, t0 - START, t_head - t0, time.time() - t0, sent, note))
                    log.write(''.join('  > %s\n' % h for h in asked) + ''.join('  < %s\n' % h for h in answer) + '\n')


class Server(socketserver.ThreadingTCPServer):
    daemon_threads = True
    allow_reuse_address = True
    request_queue_size = 64


print('relaying port %d to %s, dropping %s, adding %s' % (opt.port, opt.board, sorted(DROP), opt.set), flush=True)
Server(('0.0.0.0', opt.port), Relay).serve_forever()
