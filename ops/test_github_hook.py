import hashlib
import hmac
import json
import tempfile
import unittest
from pathlib import Path
import github_hook as hook


class PushTest(unittest.TestCase):
    def test_only_signed_main_push(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            marker = root / 'pending'
            def send(event='push', key=b'test', **fields):
                data = {'repository':{'full_name':hook.REPO, 'id':1413496542},
                        'ref':'refs/heads/main', **fields}
                raw = json.dumps(data).encode()
                sig = 'sha256=' + hmac.new(key, raw, hashlib.sha256).hexdigest()
                return hook.receive(raw, sig, event, b'test', root)
            self.assertEqual(send(key=b'wrong'), 403)
            self.assertEqual(send(repository={'id':0}), 403)
            self.assertEqual(send('ping'), 204)
            self.assertEqual(send(ref='refs/heads/dev'), 204)
            self.assertEqual(send(deleted=True), 204)
            self.assertFalse(marker.exists())
            self.assertEqual(send(), 202)
            marker.unlink()
            self.assertEqual(send(), 204)
            self.assertFalse(marker.exists())
            self.assertEqual(send(after='second'), 202)
            self.assertTrue(marker.exists())


if __name__ == '__main__':
    unittest.main()
