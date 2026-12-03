#!/usr/bin/env python3
"""One text-only turn on the reviewed Hermes install; not a profile launcher."""

import argparse
from contextlib import redirect_stderr, redirect_stdout
from contextvars import ContextVar
import hashlib
import io
import json
import logging
import os
from pathlib import Path
import re
import signal
import sys
import tempfile
from urllib.parse import urlsplit


HERMES_REVISION = 'de1b6ad13e225cd82e42b89d78c2ae05708085b4'
SOURCE_HASHES = {
    'run_agent.py': 'aa83627f2afaf35a12b6b905a07de31c96e825dc0fa22cb8533b0300135dbd2d',
    'agent/safe_worker_policy.py': 'f0759f0868f402d5aff6007303ad503e3d3d92999ed01693037bc8f07b4a2738',
    'agent/agent_init.py': '5264a723edcbe3233e1cd3610127730680701df4c676cf3bf5bd521e04f45543',
    'agent/chat_completion_helpers.py': '3f9495192542a4f2b30832f751bf30c226df4c0e9a70bb71f9d2c0c00ede93f4',
    'agent/turn_tool_round.py': '9cd3be661ea93acb51985c2907dafced48b6df6238060903bd9608a560c83b17',
    'agent/turn_tool_validation.py': '10d3ccb3c009f94736bc526154777ff4a206eb7072384a07bdf4ff770ee0935b',
    'hermes_cli/plugins.py': 'd83cc89fbdfca460dba25960f52d2498488ee7e34d32b7470a63e7986ac114e6',
    'providers/__init__.py': '6ffbfaafe1033c00811472b78bbbe0d5e6d35e3fcf3217870f652b0bcc2274e1',
}
TOKEN_ENV = 'ORCA_HERMES_INLINE_TOKEN'
MAX_INPUT_BYTES = 128 * 1024
MAX_OUTPUT_BYTES = 64 * 1024
MAX_PROVIDER_BYTES = 1024 * 1024
TIMEOUT_SECONDS = 30


class Refusal(Exception):
    pass


class Deadline(BaseException):
    pass


class TransportDenied(BaseException):
    """Exit the owned turn without entering Hermes or OpenAI retry handling."""


class ToolCallDenied(TransportDenied):
    pass


class Discard(io.TextIOBase):
    def write(self, text):
        return len(text)


def deny_transport(resource):
    try:
        resource.close()
    finally:
        raise TransportDenied() from None


def verify_source(root):
    try:
        for name, digest in SOURCE_HASHES.items():
            path = (root / name).resolve(strict=True)
            if not path.is_relative_to(root) or path.stat().st_size > 512 * 1024:
                raise Refusal('unsupported_hermes_revision')
            if hashlib.sha256(path.read_bytes()).hexdigest() != digest:
                raise Refusal('unsupported_hermes_revision')
    except OSError:
        raise Refusal('unsupported_hermes_revision') from None


def validate_route(provider, model, base_url):
    # Only the checked chat-completions transport can use this runner.
    if provider != 'custom' or not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_./:-]{0,159}', model):
        raise Refusal('invalid_route')
    if not re.fullmatch(r'https://[A-Za-z0-9.-]+(?::[0-9]{1,5})?(?:/[A-Za-z0-9_-]+)*/?', base_url):
        raise Refusal('invalid_route')
    try:
        url = urlsplit(base_url)
        if not url.hostname or url.port == 0:
            raise Refusal('invalid_route')
    except ValueError:
        raise Refusal('invalid_route') from None
    return base_url.rstrip('/')


def parse_prompt(stream):
    data = stream.read(MAX_INPUT_BYTES + 1)
    if len(data) > MAX_INPUT_BYTES:
        raise Refusal('invalid_input')
    try:
        frame = json.loads(data.decode('utf-8'), object_pairs_hook=unique_fields)
        if type(frame) is not dict or set(frame) != {'prompt'}:
            raise ValueError()
        prompt = frame['prompt']
        if not isinstance(prompt, str) or not prompt.strip():
            raise ValueError()
        prompt.encode('utf-8')
    except (ValueError, RecursionError):
        raise Refusal('invalid_input') from None
    return prompt


def unique_fields(pairs):
    fields = dict(pairs)
    if len(fields) != len(pairs):
        raise ValueError('duplicate field')
    return fields


def install_process_guard(home):
    permit_socket = ContextVar('hermes_inline_permit_socket', default=False)

    def audit(event, args):
        if event in {'subprocess.Popen', 'os.exec', 'os.posix_spawn', 'os.system', 'os.fork', 'os.forkpty'}:
            raise PermissionError('subprocesses are disabled')
        if event in {'socket.connect', 'socket.getaddrinfo', 'socket.gethostbyname', 'socket.gethostbyaddr',
                     'socket.sendto', 'socket.sendmsg', 'socket.bind', 'socket.getnameinfo'} and not permit_socket.get():
            raise PermissionError('unapproved network access')
        if event == 'open':
            path = args[0]
            if not isinstance(path, (str, bytes)):
                return
            name = Path(os.fsdecode(path))
            if name.name in {'.env', 'auth.json', 'credentials.json'}:
                raise PermissionError('profile credentials are disabled')
            if args[2] & (os.O_WRONLY | os.O_RDWR | os.O_CREAT | os.O_TRUNC | os.O_APPEND):
                # Hermes may create its internal directories, not log or persist the turn.
                raise PermissionError('file writes are disabled')
        if event in {'os.mkdir', 'os.chmod', 'os.remove', 'os.rmdir', 'os.symlink', 'os.link', 'os.rename'}:
            if event != 'os.mkdir' or not Path(os.fsdecode(args[0])).resolve().is_relative_to(home):
                raise PermissionError('filesystem mutation is disabled')

    sys.addaudithook(audit)
    return permit_socket


def run_turn(source, scratch, model, provider, base_url, token, prompt, transport_factory=None):
    verify_source(source)
    home = Path(tempfile.mkdtemp(prefix='orca-hermes-inline-', dir=scratch)).resolve()
    os.chdir(home)
    os.environ.clear()
    os.environ.update(HOME=str(home), HERMES_HOME=str(home), TMPDIR=str(home), LANG='C.UTF-8',
                      HERMES_INSTALL_STATE_DIR=str(home / 'install-state'))
    tempfile.tempdir = str(home)
    sys.path.insert(0, str(source))
    permit_socket = install_process_guard(home)

    from agent.safe_worker_policy import _bind_safe_worker_policy, safe_worker_enabled, worker_config_snapshot
    config = {'agent': {'max_turns': 1}, 'model': {'default': model, 'provider': provider},
              'plugins': {'enabled': []}, 'mcp_servers': {}}
    _bind_safe_worker_policy(safe_mode=True, ignore_user_config=True, config=config)
    if not safe_worker_enabled() or worker_config_snapshot() != config:
        raise Refusal('unsafe_worker')

    import httpx
    import openai
    from run_agent import AIAgent
    from agent import agent_init, chat_completion_helpers

    # SDK quiet mode still writes logs and may dump unsuccessful requests.
    agent_init._setup_logging = lambda _agent: None
    route = httpx.URL(base_url + '/chat/completions')
    sent = False
    provider_failed = False
    real_client = openai.OpenAI

    class ResponseStream(httpx.SyncByteStream):
        def __init__(self, stream):
            self.stream = stream

        def __iter__(self):
            permission = permit_socket.set(True)
            try:
                total = 0
                for chunk in self.stream:
                    total += len(chunk)
                    if total > MAX_PROVIDER_BYTES:
                        deny_transport(self)
                    yield chunk
            finally:
                permit_socket.reset(permission)

        def close(self):
            self.stream.close()

    class OnlyRequest(httpx.BaseTransport):
        def __init__(self):
            self.transport = transport_factory(httpx) if transport_factory else httpx.HTTPTransport(retries=0, trust_env=False)

        def handle_request(self, request):
            nonlocal sent, provider_failed
            if request.method != 'POST' or request.url != route:
                # Hermes may probe the provider separately before sending the turn.
                raise Refusal('unexpected_provider_request')
            if sent:
                raise TransportDenied()
            try:
                body = json.loads(request.read())
                if (body.get('model') != model or body.get('tools') or body.get('functions')
                        or body.get('tool_choice') not in (None, 'none') or body.get('function_call') not in (None, 'none')
                        or request.headers.get('authorization') != 'Bearer ' + token):
                    raise ValueError()
            except (ValueError, AttributeError):
                raise Refusal('unsafe_provider_request') from None
            sent = True
            permission = permit_socket.set(True)
            try:
                response = self.transport.handle_request(request)
            finally:
                permit_socket.reset(permission)
            if 300 <= response.status_code < 400:
                deny_transport(response)
            provider_failed = not response.is_success
            response.stream = ResponseStream(response.stream)
            return response

        def close(self):
            self.transport.close()

    class GuardedOpenAI(real_client):
        def __init__(self, **kwargs):
            kwargs['http_client'] = httpx.Client(transport=OnlyRequest(), trust_env=False, follow_redirects=False)
            kwargs['max_retries'] = 0
            super().__init__(**kwargs)

    class TextAgent(AIAgent):
        def _interruptible_streaming_api_call(self, api_kwargs, *, on_first_delta=None):
            response = super()._interruptible_streaming_api_call(api_kwargs, on_first_delta=on_first_delta)
            for choice in getattr(response, 'choices', ()) or ():
                message = choice.message
                if (choice.finish_reason in ('tool_calls', 'function_call') or message.tool_calls
                        or getattr(message, 'function_call', None)):
                    # The normal Hermes loop may re-prompt on an unknown tool name.
                    raise ToolCallDenied()
            return response

        def _execute_tool_calls(self, *args, **kwargs):
            raise ToolCallDenied()

    # The Hermes stream worker does not relay BaseException to the turn owner.
    # Use its in-process stream path for this instance so a policy denial reaches main.
    original_should_use_direct = chat_completion_helpers.should_use_direct_api_call

    def should_use_direct(instance):
        return type(instance) is TextAgent or original_should_use_direct(instance)

    chat_completion_helpers.should_use_direct_api_call = should_use_direct
    openai.OpenAI = GuardedOpenAI
    agent = TextAgent(provider=provider, model=model, base_url=base_url, api_key=token,
                      api_mode='chat_completions', enabled_toolsets=[], skip_context_files=True,
                      skip_memory=True, skip_background_review=True, quiet_mode=True,
                      cwd=str(home), max_iterations=1, max_tokens=2048, run_budget_seconds=20)
    try:
        if (not safe_worker_enabled() or agent.tools != [] or agent.valid_tool_names != set()
                or agent.model != model or agent.provider != provider or agent.api_mode != 'chat_completions'
                or agent._fallback_chain or agent._credential_pool is not None):
            raise Refusal('unsafe_worker')
        agent.tools = ()
        agent.valid_tool_names = frozenset()
        agent._persist_disabled = True
        result = agent.run_conversation(prompt)
    finally:
        agent.close()
    messages = result.get('messages') or []
    if any(message.get('tool_calls') or message.get('role') == 'tool' for message in messages):
        raise Refusal('tool_call_refused')
    if not sent or provider_failed or result.get('failed') or result.get('completed') is not True:
        raise Refusal('inference_failed')
    response = result.get('final_response')
    if not isinstance(response, str) or not response.strip():
        raise Refusal('invalid_response')
    if len(response.encode('utf-8')) > MAX_OUTPUT_BYTES:
        raise Refusal('response_too_large')
    return response


def main(argv=None, *, transport_factory=None):
    result = {'error': 'bridge_failed'}
    output = sys.stdout
    status = 1
    try:
        parser = argparse.ArgumentParser(add_help=False, exit_on_error=False)
        for option in ('source', 'scratch', 'model', 'provider', 'base-url'):
            parser.add_argument('--' + option, required=True)
        with redirect_stdout(Discard()), redirect_stderr(Discard()):
            args = parser.parse_args(argv)
            if not sys.flags.isolated or not sys.dont_write_bytecode or not sys.platform.startswith('linux'):
                raise Refusal('unsafe_python_launch')
            source, scratch = Path(args.source), Path(args.scratch)
            if not source.is_absolute() or not scratch.is_absolute() or not source.is_dir() or not scratch.is_dir():
                raise Refusal('invalid_paths')
            scratch = scratch.resolve()
            if scratch.stat().st_uid != os.getuid() or scratch.stat().st_mode & 0o077:
                raise Refusal('unsafe_scratch_directory')
            base_url = validate_route(args.provider, args.model, args.base_url)
            token = os.environ.get(TOKEN_ENV, '')
            if not re.fullmatch(r'[!-~]{1,4096}', token):
                raise Refusal('missing_or_invalid_token')
            logging.disable(logging.CRITICAL)

            def deadline(*_):
                raise Deadline()

            signal.signal(signal.SIGALRM, deadline)
            signal.setitimer(signal.ITIMER_REAL, TIMEOUT_SECONDS)
            try:
                prompt = parse_prompt(sys.stdin.buffer)
                answer = run_turn(source.resolve(), scratch, args.model, args.provider, base_url, token, prompt,
                                  transport_factory)
                result = {'response': answer}
                status = 0
            finally:
                signal.setitimer(signal.ITIMER_REAL, 0)
    except Refusal as exc:
        result = {'error': str(exc)}
    except ToolCallDenied:
        result = {'error': 'tool_call_refused'}
    except TransportDenied:
        result = {'error': 'inference_failed'}
    except Deadline:
        result = {'error': 'timeout'}
    except (argparse.ArgumentError, SystemExit):
        result = {'error': 'invalid_arguments'}
    except Exception:
        pass
    # Prefer ASCII framing: the JSON decoder still receives the exact Unicode text.
    print(json.dumps(result, separators=(',', ':')), file=output, flush=True)
    return status


if __name__ == '__main__':
    raise SystemExit(main())
