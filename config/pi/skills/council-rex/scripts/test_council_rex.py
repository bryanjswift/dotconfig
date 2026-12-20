"""Offline checks. From the skill directory, run python3 scripts/test_council_rex.py."""

import json
from pathlib import Path
import runpy
import unittest


runner = runpy.run_path(str(Path(__file__).with_name('council-rex.py')))


class CouncilTests(unittest.TestCase):
    """Check the public IDs and the boundary between seats without launching pi."""

    def test_association_from_session_id_alone(self):
        parent = 'work.A-1.council-rex.0123456789abcdef.3'
        council = runner['council_id'](parent)
        self.assertNotEqual(council, runner['council_id'](parent))
        for seat in ('1', '3', '10'):
            member = runner['member_id'](council, seat)
            coordinator, kind, invocation, number = member.rsplit('.', 3)
            self.assertEqual((coordinator, kind, number), (parent, 'council-rex', seat))
            self.assertRegex(invocation, r'^[a-f0-9]{16}$')
            self.assertEqual(member.rsplit('.', 1)[0], council)

    def test_missing_coordinator_cannot_create_unrelated_sessions(self):
        with self.assertRaises(ValueError):
            runner['council_id']('')

    def test_only_other_answers_and_facts_are_passed_on(self):
        answers = {'ZA1': 'third argument', 'BC1': 'own reply', 'AD1': 'first argument'}
        prompt = runner['follow_up'](answers, 'BC1', 'corrected size')
        self.assertNotIn('own reply', prompt)
        self.assertNotIn('BC1', prompt)
        self.assertLess(prompt.index('AD1\nfirst argument'), prompt.index('ZA1\nthird argument'))
        self.assertIn('corrected size', prompt)

    def test_wrong_session_cannot_supply_an_answer(self):
        events = [dict(type='session', id='wrong')]
        with self.assertRaisesRegex(ValueError, 'unexpected pi session'):
            runner['collect'](map(json.dumps, events), 'expected', 'sample/model')

    def test_only_settled_complete_answers_count(self):
        header = dict(type='session', id='seat')
        message = dict(role='assistant', provider='sample', model='model',
                       content=[dict(type='text', text='answer')], stopReason='stop',
                       usage=dict(input=1, output=2, cacheRead=0, cacheWrite=0, totalTokens=3))
        final = dict(type='message_end', message=message)
        settled = dict(type='agent_settled', aborted=False)
        events = [header, final, settled]
        result = runner['collect'](map(json.dumps, events), 'seat', 'sample/model')
        self.assertEqual(result['answer'], 'answer')
        for incomplete in ([header, final], [header, final, dict(settled, aborted=True)],
                           [header, dict(final, message=dict(message, stopReason='length')), settled]):
            with self.assertRaisesRegex(ValueError, 'no completed answer'):
                runner['collect'](map(json.dumps, incomplete), 'seat', 'sample/model')


if __name__ == '__main__':
    unittest.main()
