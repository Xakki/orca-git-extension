const historyLimit = 12
const subjectLimit = 180

// Read Git's on-disk format without running Git in an untrusted repository.
export const gitHistoryProgram = String.raw`
import contextlib, hashlib, re, zlib
request = json.loads(sys.stdin.buffer.readline(8192))
root, relative = request['root'], request['relative']
parts = [] if relative == '.' else relative.split('/')
if len(parts) > limits['depth'] or len(relative.encode()) > limits['pathBytes'] or any(not safe(name) or name.startswith('.') for name in parts):
    raise ValueError('invalid repository path')
oid_pattern = re.compile(rb'[0-9a-f]{40}')
branch_pattern = re.compile(rb'[A-Za-z0-9_][A-Za-z0-9._/-]{0,255}')
controls = re.compile(r'[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]')
object_limit = 1024 * 1024

@contextlib.contextmanager
def contained_directory(parent, expected, names, mount):
    fd = parent
    try:
        for name in names:
            check(fd, expected, mount)
            child = os.open(name, flags, dir_fd=fd)
            if fd != parent:
                os.close(fd)
            fd = child
            expected += '/' + name
        check(fd, expected, mount)
        yield fd, expected
        check(fd, expected, mount)
    finally:
        if fd != parent:
            os.close(fd)

def read_file(parent, expected, names, mount, limit):
    with contained_directory(parent, expected, names[:-1], mount) as (directory, path):
        fd = os.open(names[-1], os.O_PATH | os.O_NOFOLLOW, dir_fd=directory)
        try:
            metadata = os.fstat(fd)
            if not stat.S_ISREG(metadata.st_mode) or metadata.st_nlink != 1 or metadata.st_size > limit:
                raise ValueError('unsupported file')
            target = path + '/' + names[-1]
            check(fd, target, mount)
            with open('/proc/self/fd/%s' % fd, 'rb') as file:
                data = file.read(limit + 1)
            check(fd, target, mount)
            if len(data) > limit or os.fstat(fd).st_nlink != 1:
                raise ValueError('unsupported file')
            return data
        finally:
            os.close(fd)

def read_head(git, expected, mount):
    head = read_file(git, expected, ['HEAD'], mount, 512).rstrip(b'\n')
    if oid_pattern.fullmatch(head):
        return None, head
    prefix = b'ref: refs/heads/'
    if not head.startswith(prefix):
        raise ValueError('unsupported HEAD')
    branch = head[len(prefix):]
    if not branch_pattern.fullmatch(branch) or b'..' in branch or any(not part or part.startswith(b'.') or part.endswith(b'.lock') for part in branch.split(b'/')):
        raise ValueError('unsupported branch')
    ref = head[len(b'ref: '):]
    try:
        oid = read_file(git, expected, ref.decode('ascii').split('/'), mount, 64).rstrip(b'\n')
    except FileNotFoundError:
        try:
            packed = read_file(git, expected, ['packed-refs'], mount, 256 * 1024)
        except FileNotFoundError:
            packed = b''
        matches = [line[:40] for line in packed.splitlines() if line[40:] == b' ' + ref]
        if len(matches) > 1:
            raise ValueError('ambiguous ref')
        oid = matches[0] if matches else None
    if oid is not None and not oid_pattern.fullmatch(oid):
        raise ValueError('unsupported ref')
    return branch.decode('ascii'), oid

def read_commit(git, expected, mount, oid):
    text_oid = oid.decode('ascii')
    payload = read_file(git, expected, ['objects', text_oid[:2], text_oid[2:]], mount, object_limit)
    decoder = zlib.decompressobj()
    raw = decoder.decompress(payload, object_limit + 1)
    if len(raw) > object_limit or not decoder.eof or decoder.unused_data or hashlib.sha1(raw).hexdigest() != text_oid:
        raise ValueError('unsupported object')
    header, _, body = raw.partition(b'\x00')
    if header != b'commit ' + str(len(body)).encode('ascii'):
        raise ValueError('not a commit')
    metadata, separator, message = body.partition(b'\n\n')
    if not separator or not re.match(rb'tree [0-9a-f]{40}\n', metadata):
        raise ValueError('invalid commit')
    parent = next((line[7:] for line in metadata.split(b'\n') if line.startswith(b'parent ')), None)
    if parent is not None and not oid_pattern.fullmatch(parent):
        raise ValueError('unsupported parent')
    subject = message.split(b'\n', 1)[0].decode('utf-8', 'replace')
    return {'oid': text_oid, 'subject': controls.sub(' ', subject)[:${subjectLimit}]}, parent

fd, mount = open_root(root)
try:
    with contained_directory(fd, root, [*parts, '.git'], mount) as (git, expected):
        try:
            os.stat('commondir', dir_fd=git, follow_symlinks=False)
        except FileNotFoundError:
            pass
        else:
            raise ValueError('linked repositories are unsupported')
        branch, head = read_head(git, expected, mount)
        oid = head
        commits = []
        state = 'complete' if head else 'unborn'
        while oid is not None and len(commits) < ${historyLimit}:
            try:
                commit, oid = read_commit(git, expected, mount, oid)
            except FileNotFoundError:
                state = 'objects-unavailable'
                break
            commits.append(commit)
        else:
            if oid is not None:
                state = 'limit'
        if (branch, head) != read_head(git, expected, mount):
            raise ValueError('HEAD changed during read')
    check(fd, root, mount)
    print(json.dumps({'root': root, 'relative': relative, 'branch': branch, 'head': head.decode('ascii') if head else None,
                      'commits': commits, 'state': state}, ensure_ascii=False))
finally:
    os.close(fd)
`

const oidPattern = /^[0-9a-f]{40}$/
export function parseSshHistory(value, root, relative) {
  const { branch, head, commits, state } = value ?? {}
  const validOid = (oid) => typeof oid === 'string' && oid.length === 40 && oidPattern.test(oid)
  if (value?.root !== root || value?.relative !== relative ||
      (branch !== null && (typeof branch !== 'string' || !/^[A-Za-z0-9_][A-Za-z0-9._/-]{0,255}$/.test(branch) ||
        branch.includes('..') || branch.split('/').some((part) => !part || part.startsWith('.') || part.endsWith('.lock')))) ||
      !Array.isArray(commits) || commits.length > historyLimit ||
      !commits.every((commit) => validOid(commit?.oid) && typeof commit.subject === 'string' && [...commit.subject].length <= subjectLimit &&
        !/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069\p{Surrogate}]/u.test(commit.subject)) ||
      new Set(commits.map(({ oid }) => oid)).size !== commits.length ||
      (commits.length && commits[0].oid !== head) ||
      !['complete', 'unborn', 'limit', 'objects-unavailable'].includes(state) ||
      (state === 'unborn' ? head !== null || branch === null || commits.length : !validOid(head)) ||
      (state === 'complete' && !commits.length) || (state === 'limit' && commits.length !== historyLimit)) {
    throw new Error('Invalid scoped SSH history result')
  }
  return { branch, head, commits: commits.map(({ oid, subject }) => ({ oid, subject })), state }
}
