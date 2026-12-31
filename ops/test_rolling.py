import json
import unittest
from unittest.mock import patch
import rolling as r


class SwitchTests(unittest.TestCase):
    def setUp(self):
        self.data = dict(ok=True, db='up', engines=dict.fromkeys(r.REQUIRED, 'ready'))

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

    def test_candidate_failure_never_stops_active(self):
        with patch.object(r, 'ROUTE') as conf, patch.object(r, 'STATE') as state, \
             patch.object(r, 'output', return_value='new'), patch.object(r, 'hold'), \
             patch.object(r, 'active', side_effect=lambda s: s=='blue'), \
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
