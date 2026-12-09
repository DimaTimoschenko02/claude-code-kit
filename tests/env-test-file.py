import json
import os
import shutil
import subprocess
from pathlib import Path


def bash_executable():
    # On Windows a bare `bash` from native Python is the WSL launcher, not Git Bash.
    if os.name != 'nt':
        return 'bash'
    git = shutil.which('git')
    candidates = [Path(git).parent.parent / 'bin' / 'bash.exe'] if git else []
    candidates.append(Path(os.environ.get('ProgramFiles', 'C:/Program Files')) / 'Git' / 'bin' / 'bash.exe')
    return next((str(c) for c in candidates if c.is_file()), 'bash')


BASH = bash_executable()
HOOK = str(Path(__file__).resolve().parents[1] / 'hooks' / 'block-secrets.sh')

# `.env.test` is allowed in one place only: the value of a single --env-file flag of a command that does not read the
# environment itself. A worktree's test DB can then be migrated (`node --env-file=.env.test migrate.js`); the file stays
# unreadable and every other .env file stays blocked.
allowed = [
    # a report quoting the flag is text, not a read
    'echo run node --env-file=.env.test migrate.js',
    'node --env-file=.env.test apps/api/dist/db/migrate.js',
    'node --env-file .env.test apps/api/dist/db/migrate.js',
    'node --env-file=./.env.test apps/api/dist/db/migrate.js',
    'node --env-file=/project/.claude/worktrees/PH-9/.env.test apps/api/dist/db/migrate.js',
    'NODE_ENV=test node --env-file-if-exists=.env.test apps/api/dist/db/migrate.js',
    'pnpm exec node --env-file=.env.test dist/db/migrate.js && pnpm vitest run apps/api',
    'cd /project/.claude/worktrees/PH-9 && node --env-file=.env.test apps/api/dist/db/migrate.js',
]
denied = [
    'cat .env.test',
    'grep DATABASE_URL .env.test',
    'node --env-file=.env.test apps/api/dist/db/migrate.js; cat .env.test',
    'node --env-file=.env.test -e "console.log(process.env.DATABASE_URL)"',
    'node --env-file=.env.test -p "process.env.DATABASE_URL"',
    "node --env-file=.env.test -e '1'",
    'node --env-file=.env.test x.js && env',
    'node --env-file=.env.test x.js | printenv',
    'node --env-file=.env x.js',
    'node --env-file=.env.production x.js',
    'node --env-file=.env.test.bak x.js',
    'node --env-file=.env.test --env-file=.env x.js',
    'node --env-file=.env.test --env-file=.env.test x.js',
    'node --env-file=".env.test*" x.js',
    'node --env-file=.env.test* x.js',
    'node --env-file=.env.test x.js < .env.test',
    'node --env-file=$HOME/.env x.js',
    'source .env.test',
    'cp .env.test /tmp/out',
]
cases = [({'tool_name': 'Bash', 'tool_input': {'command': c}}, True) for c in allowed]
cases += [({'tool_name': 'Bash', 'tool_input': {'command': c}}, False) for c in denied]
# the file tools never get the exemption: it is a flag value, not a path to open
cases += [({'tool_name': tool, 'tool_input': {'file_path': '/project/.env.test'}}, False) for tool in ['Read', 'Edit', 'Write']]

failures = []
for payload, permitted in cases:
    result = subprocess.run([BASH, HOOK], input=json.dumps(payload), text=True, capture_output=True)
    if (result.returncode == 0) != permitted:
        failures.append((payload['tool_input'], 'allowed' if permitted else 'denied', result.returncode, result.stderr.strip()))
print('env-test-file guard', len(cases), 'cases', 'PASS' if not failures else failures)
if failures:
    raise SystemExit(1)
