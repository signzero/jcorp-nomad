#!/usr/bin/env python3
"""Serve one HLS film from a Mac with the board's reply headers switched on one at a time.

    python3 header_server.py FOLDER [port]

FOLDER holds film.mp4 and film.m3u8. Open http://<mac>:8765/ on the phone. The first path
part picks the variant; every media request is written to FOLDER/requests.log with its
range, how much the phone took and whether it hung up early.
"""
import http.server
import os
import re
import socketserver
import sys
import threading
import time

ROOT = os.path.abspath(sys.argv[1])
PORT = int(sys.argv[2]) if len(sys.argv) > 2 else 8765
# clean: a normal web server. The others add what the board sends.
VARIANTS = {
    'clean': set(),
    'type': {'type'},                    # playlist labelled application/octet-stream
    'ranges': {'ranges'},                # "Accept-Ranges: bytes" and "accept-ranges: none"
    'close': {'close'},                  # a new connection for every reply
    'board': {'type', 'ranges', 'close'},
}
ORDER = ['clean', 'board', 'ranges', 'close', 'type']
START = time.time()
LOCK = threading.Lock()
PAGE = '''<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Reply test</title>
<style>body{margin:0;padding:16px;font:18px/1.5 system-ui;background:#14161a;color:#eee}
video{width:50%%;aspect-ratio:16/9;background:#000;display:block}
button{width:100%%;margin:12px 0;padding:16px;border:0;border-radius:10px;background:#f28a2e;font:700 18px system-ui}</style>
<h1>Reply test</h1><p id="msg">Tap Start. It takes about 2 minutes.</p><button id="go">Start</button>
<div id="out"></div><video id="v" muted playsinline></video><script>
const V=%s,v=document.getElementById('v'),m=document.getElementById('msg'),go=document.getElementById('go');
const wait=ms=>new Promise(r=>setTimeout(r,ms));
async function run(name,at,round){const t=performance.now();let bad='';
const s=document.createElement('source');s.src='/'+name+'/'+round+'/film.m3u8'+(at?'#t='+at:'');s.type='application/vnd.apple.mpegurl';
s.onerror=()=>{bad='refused'};v.onloadedmetadata=()=>{if(at&&Math.abs(v.currentTime-at)>3)v.currentTime=at};
v.replaceChildren(s);v.load();v.play().catch(e=>{if(e.name==='NotAllowedError')bad='not allowed'});let r='over 30 s';
while(performance.now()-t<30000){if(bad){r=bad;break}if(!v.seeking&&v.currentTime>at+.15&&v.currentTime<at+30){r=((performance.now()-t)/1000).toFixed(1)+' s';break}await wait(30)}
v.pause();v.replaceChildren();v.load();await wait(1500);return r}
go.onclick=async()=>{go.disabled=true;const out=document.getElementById('out');out.replaceChildren();
for(const name of V){m.textContent='Testing '+name+'. Keep this page open.';const a=await run(name,0,Date.now()),b=await run(name,2400,Date.now());
const p=document.createElement('p');p.textContent=name+': from the start '+a+', from 40 min '+b;out.append(p)}
m.textContent='Finished. Take a screenshot of this page.';go.disabled=false}
</script></html>''' % ORDER


class Handler(http.server.BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'

    def log_message(self, *args):
        pass

    def reply(self, code, headers, close=False):
        self.send_response(code)
        for k, v in headers:
            self.send_header(k, v)
        if close:
            self.send_header('Connection', 'close')   # also ends this connection
        self.end_headers()

    def do_HEAD(self):
        self.do_GET()

    def do_GET(self):
        parts = self.path.split('?')[0].strip('/').split('/')
        if parts == ['']:
            body = PAGE.encode()
            self.reply(200, [('Content-Type', 'text/html; charset=utf-8'), ('Content-Length', str(len(body)))])
            if self.command != 'HEAD':
                self.wfile.write(body)
            return
        if len(parts) != 3 or parts[0] not in VARIANTS or parts[2] not in ('film.mp4', 'film.m3u8'):
            self.reply(404, [('Content-Length', '0')])
            return
        on, name = VARIANTS[parts[0]], parts[2]
        path = os.path.join(ROOT, name)
        size = os.path.getsize(path)
        first, last, code = 0, size - 1, 200
        asked = self.headers.get('Range')
        m = re.match(r'bytes=(\d+)-(\d*)$', asked or '')
        if m:
            first, code = int(m[1]), 206
            if m[2]:
                last = min(int(m[2]), last)
            if first > last:
                self.reply(416, [('Content-Range', 'bytes */%d' % size), ('Content-Length', '0')])
                return
        kind = 'video/mp4'
        if name.endswith('.m3u8'):
            kind = 'application/octet-stream' if 'type' in on else 'application/vnd.apple.mpegurl'
        headers = [('Content-Type', kind), ('Content-Length', str(last - first + 1)),
                   ('Accept-Ranges', 'bytes'), ('Cache-Control', 'public, max-age=3600')]
        if 'ranges' in on:
            headers.append(('accept-ranges', 'none'))
        if m:
            headers.append(('Content-Range', 'bytes %d-%d/%d' % (first, last, size)))
        t0, sent, end = time.time(), 0, 'whole'
        try:
            self.reply(code, headers, 'close' in on)
            if self.command != 'HEAD':
                with open(path, 'rb') as f:
                    f.seek(first)
                    while sent < last - first + 1:
                        block = f.read(min(65536, last - first + 1 - sent))
                        if not block:
                            break
                        self.wfile.write(block)
                        sent += len(block)
        except OSError:
            end, self.close_connection = 'phone hung up', True
        with LOCK, open(os.path.join(ROOT, 'requests.log'), 'a') as log:
            log.write('%8.3f %-6s %-9s %-4s %s sent %d of %d in %.3f s, %s\n' % (
                t0 - START, parts[0], name, self.command, asked, sent, last - first + 1, time.time() - t0, end))


class Server(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    request_queue_size = 64


print('serving %s on port %d' % (ROOT, PORT), flush=True)
Server(('0.0.0.0', PORT), Handler).serve_forever()
