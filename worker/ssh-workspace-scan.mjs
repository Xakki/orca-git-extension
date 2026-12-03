import { collect, shq } from './hosts.mjs'
import { gitHistoryProgram, parseSshHistory } from './ssh-workspace-history.mjs'

const limits = Object.freeze({ depth: 8, directories: 512, entries: 4096, repositories: 64, pathBytes: 1024 })
const deadlineMs = 10_000
const maxBytes = 144 * 1024
const maxErrorBytes = 8 * 1024

// No Git or repository configuration is read. Open paths component-by-component and check pinned descriptors before reading them.
const scopeProgram = String.raw`
import json, os, signal, stat, sys
signal.alarm(4)
limits = ${JSON.stringify(limits)}
flags = os.O_PATH | os.O_DIRECTORY | os.O_NOFOLLOW

def safe(name):
    return name not in ('', '.', '..') and all(not (ord(c) < 32 or ord(c) == 127 or c == '\\' or
        0xd800 <= ord(c) <= 0xdfff or 0x202a <= ord(c) <= 0x202e or 0x2066 <= ord(c) <= 0x2069) for c in name)

mounts = {}
with open('/proc/self/mountinfo', 'rb') as info:
    for i, line in enumerate(info):
        if i >= 4096:
            raise SystemExit(2)
        fields, filesystem = line.split(b' - ', 1)
        mounts[fields.split()[0]] = filesystem.split()[0]

local = {b'ext4', b'ext3', b'ext2', b'xfs', b'btrfs', b'tmpfs'}

class MountBoundary(Exception):
    pass

def check(fd, expected, mount=None):
    if os.readlink('/proc/self/fd/%s' % fd) != expected:
        raise RuntimeError('redirected directory')
    with open('/proc/self/fdinfo/%s' % fd, 'rb') as info:
        actual = next(line.split()[1] for line in info if line.startswith(b'mnt_id:'))
    if mounts.get(actual) not in local or mount is not None and actual != mount:
        raise MountBoundary()
    return actual

def open_root(root):
    if not isinstance(root, str) or not root.startswith('/') or not all(map(safe, root[1:].split('/'))) or len(root.encode()) > limits['pathBytes']:
        raise ValueError('invalid root')
    fd = os.open('/', flags)
    absolute = ''
    try:
        check(fd, '/')
        for name in root[1:].split('/'):
            check(fd, absolute or '/')
            child = os.open(name, flags, dir_fd=fd)
            os.close(fd)
            fd = child
            absolute += '/' + name
            mount = check(fd, absolute)
        return fd, mount
    except BaseException:
        os.close(fd)
        raise
`

const scanner = scopeProgram + String.raw`
root = json.loads(sys.stdin.buffer.readline(4096))
fd, mount = open_root(root)
try:
    repos = []
    partial = False
    directories = entries = 0

    def repository(current, expected):
        try:
            marker = os.open('.git', flags, dir_fd=current)
        except (FileNotFoundError, NotADirectoryError):
            return False
        try:
            check(marker, expected + '/.git', mount)
            try:
                head = os.open('HEAD', os.O_PATH | os.O_NOFOLLOW, dir_fd=marker)
            except FileNotFoundError:
                return False
            try:
                if not stat.S_ISREG(os.fstat(head).st_mode):
                    return False
                check(head, expected + '/.git/HEAD', mount)
                return True
            finally:
                os.close(head)
        finally:
            os.close(marker)

    def walk(current, expected, relative, depth):
        global directories, entries, partial
        check(current, expected, mount)
        directories += 1
        try:
            if repository(current, expected):
                repos.append(relative)
        except (MountBoundary, OSError):
            partial = True
        check(current, expected, mount)
        reading = os.open('.', os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=current)
        try:
            check(reading, expected, mount)
            with os.scandir(reading) as children:
                for child in children:
                    if entries >= limits['entries'] or directories >= limits['directories'] or len(repos) >= limits['repositories']:
                        partial = True
                        break
                    entries += 1
                    name = child.name
                    if name.startswith('.') or not child.is_dir(follow_symlinks=False):
                        continue
                    if not safe(name):
                        partial = True
                        continue
                    subpath = name if relative == '.' else relative + '/' + name
                    if depth == limits['depth'] or len(subpath.encode()) > limits['pathBytes']:
                        partial = True
                        continue
                    check(current, expected, mount)
                    try:
                        child_fd = os.open(name, flags, dir_fd=current)
                        try:
                            walk(child_fd, expected + '/' + name, subpath, depth + 1)
                        finally:
                            os.close(child_fd)
                    except (MountBoundary, OSError):
                        partial = True
        finally:
            os.close(reading)
        check(current, expected, mount)

    walk(fd, root, '.', 0)
    print(json.dumps({'root': root, 'repos': sorted(repos), 'partial': partial}, ensure_ascii=False))
finally:
    os.close(fd)
`

// Only fixed programs enter the server-side shell; selected paths travel over stdin.
const pythonCommand = (program) => `/usr/bin/python3 -I -S -c ${shq(program)}`
const scanCommand = pythonCommand(scanner)
const historyCommand = pythonCommand(scopeProgram + gitHistoryProgram)
const sshOptions = [
  '-F', 'none', '-T',
  '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'UpdateHostKeys=no',
  '-o', 'VerifyHostKeyDNS=no', '-o', 'CheckHostIP=no', '-o', 'CanonicalizeHostname=no',
  '-o', 'ControlMaster=no', '-o', 'ControlPath=none', '-o', 'ProxyCommand=none', '-o', 'ProxyJump=none',
  '-o', 'ForwardAgent=no', '-o', 'ForwardX11=no', '-o', 'ClearAllForwardings=yes',
  '-o', 'PreferredAuthentications=publickey', '-o', 'ConnectionAttempts=1', '-o', 'ConnectTimeout=5',
  '-o', 'ServerAliveInterval=3', '-o', 'ServerAliveCountMax=1'
]

function validRelative(relative) {
  return typeof relative === 'string' && (relative === '.' || (Buffer.byteLength(relative) <= limits.pathBytes &&
    relative.split('/').length <= limits.depth && relative.split('/').every((name) => name && !name.startsWith('.') &&
      !/[\\\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069\p{Surrogate}]/u.test(name))))
}

async function scopedRead({ host, account, port }, command, input, signal, run) {
  const args = [...sshOptions, '-l', account, '-p', String(port), '--', host, command]
  const result = await run('ssh', args, {
    input: `${JSON.stringify(input)}\n`, signal, timeout: deadlineMs, maxBytes, maxErrorBytes, killSignal: 'SIGKILL', what: 'Scoped SSH read'
  })
  if (result.code !== 0 || result.killedFor) throw new Error('Scoped SSH read did not complete')
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(result.out))
}

export async function scanSshWorkspace(binding, signal, run = collect) {
  const { root } = binding
  const value = await scopedRead(binding, scanCommand, root, signal, run)
  if (value?.root !== root || !Array.isArray(value.repos) || value.repos.length > limits.repositories ||
      !value.repos.every(validRelative) || new Set(value.repos).size !== value.repos.length || typeof value.partial !== 'boolean') {
    throw new Error('Invalid scoped SSH scan result')
  }
  return { repos: value.repos, partial: value.partial }
}

export async function readSshWorkspaceHistory(binding, relative, signal, run = collect) {
  if (!validRelative(relative)) throw new Error('Invalid scoped repository path')
  const value = await scopedRead(binding, historyCommand, { root: binding.root, relative }, signal, run)
  return parseSshHistory(value, binding.root, relative)
}
