"""Receive signed GitHub notifications. Never run code or fetch a URL from a payload."""
import hashlib
import hmac
import json
import os
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

REPO = 'allinone52944-oss/Abc-Authentic-final-'
LIMIT = 25 * 1024 * 1024


def receive(body, signature, event, key, state):
    digest = 'sha256=' + hmac.new(key, body, hashlib.sha256).hexdigest()
    if not key or not hmac.compare_digest(digest.encode(), signature.encode()):
        return 403
    try:
        payload = json.loads(body)
        repo = payload.get('repository', {})
        if repo.get('id') != 1413496542 or repo.get('full_name') != REPO:
            return 403
        if event != 'push' or payload.get('ref') != 'refs/heads/main' or payload.get('deleted'):
            return 204
    except (ValueError, AttributeError, RecursionError):
        return 400
    recent = state / 'recent'
    seen = recent.read_text().splitlines() if recent.exists() else []
    if digest in seen:
        return 204
    # systemd.path keeps a pending push queued while the deployment is running.
    (state / 'pending').touch()
    recent.write_text('\n'.join(seen[-255:] + [digest]))
    print('Queued signed main push', flush=True)
    return 202


class Handler(BaseHTTPRequestHandler):
    timeout = 8

    def do_POST(self):
        if self.path != '/hooks/github/deploy':
            return self.send_error(404)
        try:
            size = int(self.headers.get('Content-Length', '-1'))
        except ValueError:
            return self.send_error(400)
        if not 0 < size <= LIMIT or self.headers.get('Transfer-Encoding'):
            return self.send_error(413)
        body = self.rfile.read(size)
        result = receive(body, self.headers.get('X-Hub-Signature-256', ''),
                         self.headers.get('X-GitHub-Event', ''), self.server.key, self.server.state)
        self.send_response(result)
        self.send_header('Cache-Control', 'no-store')
        self.send_header('Content-Length', '0')
        self.end_headers()

    def log_message(self, fmt, *args):
        pass


if __name__ == '__main__':
    with HTTPServer(('127.0.0.1', 3188), Handler) as server:
        server.key = (Path(os.environ['CREDENTIALS_DIRECTORY']) / 'secret').read_bytes().strip()
        if len(server.key) < 32:
            raise ValueError('Invalid webhook secret')
        server.state = Path(os.environ['STATE_DIRECTORY'])
        server.serve_forever()
