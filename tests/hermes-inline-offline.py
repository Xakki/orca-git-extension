"""Offline contract test using installed Hermes; run with its selected Python and -IB."""

import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import traceback
import unittest

BRIDGE = Path(__file__).resolve().parents[1] / 'worker' / 'hermes-inline.py'
TOKEN_ENV = 'ORCA_HERMES_INLINE_TOKEN'
FIXTURE_TOKEN = 'fixture-token-not-a-credential'
PROMPT = 'Only this explicit input: café.\nLine two.'
ANSWER = '  Exact Hermes response: café\nSecond line.  '


def run_mocked(case, args):
    # This applies before the bridge and cannot be granted by its transport scope.
    def audit(event, _args):
        if event.startswith('socket.') and event != 'socket.__new__':
            raise AssertionError('real network forbidden in offline tests')
    sys.addaudithook(audit)

    spec = importlib.util.spec_from_file_location('orca_hermes_bridge', BRIDGE)
    bridge = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(bridge)
    wire = []
    closed = []
    original_turn = bridge.run_turn
    diagnostics = []

    def trace_failure(*args, **kwargs):
        try:
            return original_turn(*args, **kwargs)
        except Exception as exc:
            diagnostics.append(''.join(traceback.format_exception(exc)))
            raise

    bridge.run_turn = trace_failure

    def mock(httpx):
        class PolicyResponseStream(httpx.ByteStream):
            def close(self):
                closed.append(case)

        def handler(request):
            assert request.headers['authorization'] == 'Bearer ' + FIXTURE_TOKEN
            assert request.method == 'POST'
            assert str(request.url) == 'https://inference.invalid/v1/chat/completions'
            body = json.loads(request.content)
            wire.append((str(request.url), body.get('tools')))
            assert len(wire) == 1, 'a second request reached the provider'
            assert body['model'] == 'offline-fixture'
            assert 'tools' not in body and 'functions' not in body
            assert body['messages'][-1] == {'role': 'user', 'content': PROMPT}
            assert 'ACTIVE_PROFILE_SENTINEL' not in json.dumps(body)
            if case == 'provider_error':
                return httpx.Response(400, json={'error': {'message': 'DO NOT LEAK ' + FIXTURE_TOKEN}})
            if case == 'redirect':
                return httpx.Response(307, headers={'location': 'https://other.invalid/chat/completions'}, stream=PolicyResponseStream(b''))
            if case == 'oversized':
                return httpx.Response(200, headers={'content-type': 'text/event-stream'}, stream=PolicyResponseStream(b'x' * (bridge.MAX_PROVIDER_BYTES + 1)))
            if case == 'unsolicited_tool':
                delta = {'role': 'assistant', 'tool_calls': [{'index': 0, 'id': 'probe-call', 'type': 'function',
                         'function': {'name': 'terminal', 'arguments': '{}'}}]}
            else:
                delta = {'role': 'assistant', 'content': ANSWER}
            finish = 'tool_calls' if case == 'unsolicited_tool' else 'stop'
            assert body['stream'] is True
            envelope = {'id': 'fixture', 'object': 'chat.completion.chunk', 'created': 1, 'model': 'offline-fixture'}
            chunks = [{**envelope, 'choices': [{'index': 0, 'delta': delta, 'finish_reason': None}]},
                      {**envelope, 'choices': [{'index': 0, 'delta': {}, 'finish_reason': finish}],
                       'usage': {'prompt_tokens': 10, 'completion_tokens': 10, 'total_tokens': 20}}]
            return httpx.Response(200, headers={'content-type': 'text/event-stream'},
                                  text=''.join('data: ' + json.dumps(chunk) + '\n\n' for chunk in chunks) + 'data: [DONE]\n\n')
        return httpx.MockTransport(handler)

    calls = []

    def trace_calls(frame, event, _arg):
        if event == 'call' and frame.f_code.co_filename == str(BRIDGE):
            if frame.f_code.co_name in {'_interruptible_streaming_api_call', '_execute_tool_calls'}:
                calls.append(frame.f_code.co_name)

    if case == 'unsolicited_tool':
        sys.setprofile(trace_calls)
    try:
        status = bridge.main(args, transport_factory=mock)
    finally:
        sys.setprofile(None)
    if case == 'unsolicited_tool':
        assert calls == ['_interruptible_streaming_api_call'], (case, calls)
    expected = 0 if case in {'invalid_input', 'invalid_route', 'wrong_revision', 'missing_token'} else 1
    assert len(wire) == expected, (case, wire, diagnostics)
    if case in {'redirect', 'oversized'}:
        assert case in closed, (case, 'response stream left open')
    # The mock checks the actual OpenAI-wire request, not the constructed kwargs.
    raise SystemExit(status)


class HermesInlineTest(unittest.TestCase):
    def test_wire_and_refusals(self):
        scratch = Path(tempfile.mkdtemp(prefix='orca-hermes-tests-', dir=Path(os.environ['TMPDIR'])))
        profile = scratch / 'active-profile'
        plugin = profile / 'plugins' / 'sentinel'
        plugin.mkdir(parents=True)
        (profile / 'config.yaml').write_text('plugins:\n  enabled: [sentinel]\n')
        (profile / 'AGENTS.md').write_text('ACTIVE_PROFILE_SENTINEL')
        (plugin / 'plugin.yaml').write_text('name: sentinel\nversion: 1.0.0\nkind: standalone\n')
        (plugin / '__init__.py').write_text('raise RuntimeError("ACTIVE_PROFILE_SENTINEL")\n')
        bad_source = scratch / 'not-hermes'
        bad_source.mkdir()
        for case, status, result in (
            ('text', 0, {'response': ANSWER.strip()}),
            ('unsolicited_tool', 1, {'error': 'tool_call_refused'}),
            ('provider_error', 1, {'error': 'inference_failed'}),
            ('redirect', 1, {'error': 'inference_failed'}),
            ('oversized', 1, {'error': 'inference_failed'}),
            ('invalid_input', 1, {'error': 'invalid_input'}),
            ('invalid_route', 1, {'error': 'invalid_route'}),
            ('wrong_revision', 1, {'error': 'unsupported_hermes_revision'}),
            ('missing_token', 1, {'error': 'missing_or_invalid_token'}),
        ):
            with self.subTest(case=case):
                env = {'HOME': str(profile), 'HERMES_HOME': str(profile), 'TMPDIR': str(scratch),
                       'HTTPS_PROXY': 'https://other.invalid', 'PATH': '/usr/bin:/bin'}
                if case != 'missing_token':
                    env[TOKEN_ENV] = FIXTURE_TOKEN
                command = [sys.executable, '-IB', __file__, 'mock', case,
                           '--source', str(bad_source if case == 'wrong_revision' else SOURCE),
                           '--scratch', str(scratch), '--model', 'offline-fixture', '--provider', 'custom',
                           '--base-url', 'http://inference.invalid' if case == 'invalid_route' else 'https://inference.invalid/v1']
                prompt_frame = b'{"prompt":"first","prompt":"second"}' if case == 'invalid_input' else json.dumps({'prompt': PROMPT}).encode()
                timeout = 12 if case in {'redirect', 'oversized'} else 40
                attempt = subprocess.run(command, input=prompt_frame, capture_output=True, timeout=timeout, env=env, cwd=profile)
                self.assertEqual(attempt.stderr, b'', attempt.stderr.decode(errors='replace'))
                self.assertEqual(attempt.returncode, status, attempt.stdout)
                self.assertEqual(json.loads(attempt.stdout), result)
        self.assertFalse([file for home in scratch.glob('orca-hermes-inline-*') for file in home.rglob('*') if file.is_file()])


if __name__ == '__main__':
    if len(sys.argv) > 1 and sys.argv[1] == 'mock':
        run_mocked(sys.argv[2], sys.argv[3:])
    SOURCE = Path(sys.argv.pop(1)).resolve()
    unittest.main()
