import json
import unittest
from unittest.mock import patch
import rolling as r


class SwitchTests(unittest.TestCase):
    def setUp(self):
        self.data = dict(ok=True, db='up', engines=dict.fromkeys(r.REQUIRED, 'ready'))

    def test_retired_engines_not_required(self):
        self.assertNotIn('nid-server-copy', r.REQUIRED)
        self.assertIn('nid-server-report', r.REQUIRED)
        self.assertFalse(any(name.startswith('land-') for name in r.REQUIRED))

    def test_reject_partial_start(self):
        self.assertTrue(r.healthy(self.data))
        for value in ['starting', 'error', None]:
            self.data['engines']['bdris-apply'] = value
            self.assertFalse(r.healthy(self.data))
        del self.data['engines']['bdris-apply']
        self.assertFalse(r.healthy(self.data))

    def test_check_actual_slot(self):
        reply = 'HTTP/2 200\nx-abc-slot: green\n\n' + json.dumps(self.data)
        with patch.object(r, 'output', return_value=reply):
            self.assertTrue(r.check('green', True))
            self.assertFalse(r.check('blue', True))

    def test_poll_routing(self):
        self.assertIn('default 127.0.0.1:3003', r.route('green', 'blue'))
        self.assertIn('(?:blue)?[0-9a-f]{48}', r.route('green', 'blue'))
        self.assertNotIn(':3002', r.route('green'))

    def test_classification(self):
        self.assertEqual(r.deploy_kind(['README.md', 'ops/github-hook.md']), 'docs')
        self.assertEqual(r.deploy_kind(['docs/note.md','frontend/login.html',
                         'frontend/css/app.css','frontend/js/app.js']), 'static')
        for name in ['backend/server.js','database/migration.sql','engines/x/index.js',
                     'frontend/js/manual-sign-order.js','frontend/js/abc-unlock.js',
                     'frontend/bd-geo.json','frontend/fonts/font.ttf','deploy.sh','other']:
            self.assertEqual(r.deploy_kind(['frontend/login.html',name]), 'rolling', name)

    def test_fast_deploy_checks_before_recording_without_restart(self):
        with patch.object(r,'ROUTE') as conf, patch.object(r,'STATE') as state, \
             patch.object(r,'output',return_value='new'), patch.object(r,'record') as save, \
             patch.object(r,'active',side_effect=lambda slot: slot=='green'), \
             patch.object(r,'changed_paths',return_value=['frontend/login.html']), \
             patch.object(r,'verify_static') as verify, patch.object(r,'system') as system, \
             patch.object(r,'check',side_effect=[False,True]), patch.object(r,'reload_route') as switch:
            conf.read_text.return_value = r.route('green')
            state.read_text.return_value = 'old'
            with self.assertRaises(RuntimeError):
                r.deploy()
            save.assert_not_called()
            r.deploy()
            save.assert_called_once_with('new')
            verify.assert_called_with(['frontend/login.html'])
            system.assert_not_called()
            switch.assert_not_called()

    def test_candidate_failure_never_stops_active(self):
        with patch.object(r, 'ROUTE') as conf, patch.object(r, 'STATE') as state, \
             patch.object(r, 'output', return_value='new'), patch.object(r, 'hold'), \
             patch.object(r, 'active', side_effect=lambda s: s=='blue'), \
             patch.object(r, 'changed_paths', return_value=['backend/server.js']), \
             patch.object(r, 'prepare'), patch.object(r, 'system') as system, \
             patch.object(r, 'ready', side_effect=RuntimeError), patch.object(r,'reload_route') as switch:
            conf.read_text.return_value = r.route('blue')
            state.read_text.return_value = 'old'
            with self.assertRaises(RuntimeError):
                r.deploy()
            switch.assert_not_called()
            self.assertEqual([c.args for c in system.call_args_list],[('start','green'),('stop','green')])


if __name__ == '__main__':
    unittest.main()
