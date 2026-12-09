#!/bin/bash
# PreToolUse hook: prevents Claude from reading credentials or accidentally exposing them.
# Reads JSON from stdin, exits 2 + writes to stderr to block the tool call.
#
# DESIGN CONSTRAINT (do not break): this file is named *secret* so is_sensitive_path()
# blocks Read/Edit/Write on it. It is therefore updated out-of-band via `cp` from a
# neutrally-named temp file. For that `cp` to keep working under THIS hook, the Bash
# command-matching regexes below must NOT match the literal "block-secrets.sh"
# (i.e. never add a bare "secret"/"password" substring to the Bash branch — keep the
# Bash branch matching file *suffixes* and known path literals only). Generic
# secret/password/creds matching lives in is_sensitive_path() for the path-tool branch.
#
# THREAT MODEL & RESIDUAL LIMITATIONS (honest scope):
#   The $SENS literal-mention rule blocks ANY command containing a known credential path
#   literal, regardless of the command used (cat/jq/scp/eval/python/…). This makes the
#   reader-command and redirect rules below largely redundant defense-in-depth.
#   What it CANNOT catch (out of scope — a regex on the command string can't):
#     - dynamically built paths / string-splitting:  F=mcp; cat ~/work/.$F.json   |  ca""t .env
#     - filenames that only appear in tool OUTPUT (e.g. Glob '*.json' listing .mcp.json — but
#       the filename is not the secret; READING its contents is still blocked).
#   Rationale: this hook guards against accidental/direct leaks and known footguns, not a
#   deliberately-obfuscating agent (which already holds the shell).

set -u

input=$(cat)
tool=$(jq -r '.tool_name // ""' <<<"$input") || { echo "🛑 BLOCKED by block-secrets.sh: could not parse hook payload" >&2; exit 2; }

deny() {
  echo "🛑 BLOCKED by block-secrets.sh: $1" >&2
  echo "   If this is a false positive, the rule lives in ${BASH_SOURCE[0]}" >&2
  exit 2
}

# Codex CLI sends the same payload shape as Claude Code: shell is tool_name "Bash"
# (unified exec may come as "exec_command") with tool_input.command, and file edits
# come as "apply_patch" with the patch text in tool_input.command.
case "$tool" in
  exec_command) tool=Bash ;;
esac

# Command text from tool_input, whatever its JSON type: Codex may send the command as an
# argv array (["bash","-lc","cat .env"]), so arrays are joined and other types stringified
# instead of reaching the regexes as JSON-escaped text. CR is dropped (CRLF patches).
input_text() {
  # Unicode whitespace becomes a plain space: Codex trims it from patch paths (Rust trim),
  # sed's [[:space:]] does not, so ".env<NBSP>" would otherwise slip past the path patterns.
  # Non-ASCII letters stay (Cyrillic paths are legitimate).
  # Fails closed: a jq error or an input that normalises to nothing is denied, never passed.
  # The fold runs in perl (linear time): jq's gsub can blow the hook timeout on a large
  # patch, and a timed-out hook lets the tool call through.
  local raw out
  raw=$(jq -r '(.tool_input.command // .tool_input.cmd // .tool_input.input // "")
               | if type=="array" then map(tostring) | join(" ")
                 elif type=="string" then .
                 else tostring end' <<<"$input") || deny "could not parse tool input"
  out=$(perl -CSD -pe 's/[\x{85}\x{A0}\x{1680}\x{2000}-\x{200B}\x{2028}\x{2029}\x{202F}\x{205F}\x{3000}\x{FEFF}\r]/ /g' <<<"$raw") \
    || deny "could not normalise tool input"
  if [ -n "$raw" ] && [ -z "$out" ]; then
    deny "tool input normalised to nothing"
  fi
  printf '%s' "$out"
}

# The command without the data it carries, for rules that misfire on text (heredocs, quoted args).
#   line:  blank heredoc bodies no shell runs, then quoted strings that expand nothing — unless the
#          command hands a quoted string to a shell (ssh, sh -c, su -c, eval, xargs), where quotes are code.
#   paths: blank heredoc bodies written into a file by cat/tee, and existence tests (test -f, [ -s ).
data_view() {
  python3 -c '
import re, sys
mode, text = sys.argv[1], sys.stdin.read()
HEREDOC = re.compile(r"^([^\n]*?)<<-?[ \t]*([\x27\"]?)(\w+)\2([^\n]*)\n.*?^[ \t]*\3[ \t]*$", re.M | re.S)
SHELL = re.compile(r"(?:^|[\s;&|(])(?:ba|z|da|k)?sh(?:\s+-\w+)*$|\bssh\b")
WRITER = re.compile(r"(?:^|[\s;&|(])(?:cat\s*>>?\s*\S+|tee(?:\s+-a)?\s+\S+)$")
SEARCH = re.compile(r"(\b(?:rg|grep|egrep|fgrep|ag|git\s+grep)\b(?:\s+-[-\w=]+(?:\s+\d+)?)*\s+(?:-e\s+|--regexp[= ])?)(\x27[^\x27]*\x27|\"[^\"$`]*\")")
QUOTED_CODE = re.compile(r"\bssh\b|\b(?:ba|z|da|k)?sh\s+-\w*c|\bsu\s+-c|\beval\b|\bxargs\b")

def strip_bodies(keep):
    return HEREDOC.sub(lambda m: m.group(0) if keep(m.group(1).rstrip(), m.group(4)) else
                       m.group(1) + "<<" + m.group(3) + m.group(4) + "\n" + m.group(3), text)

def blank_quotes(s):
    out, i = [], 0
    while i < len(s):
        c = s[i]
        if c == "\\":
            out.append(s[i:i + 2]); i += 2
        elif c == "\x27":
            j = s.find("\x27", i + 1)
            if j < 0:
                out.append(s[i:]); break
            out.append("\x27\x27"); i = j + 1
        elif c == "\"":
            j = i + 1
            while j < len(s) and s[j] != "\"":
                j += 2 if s[j] == "\\" else 1
            seg = s[i:j + 1]
            out.append("\"\"" if j < len(s) and "$" not in seg and "`" not in seg else seg); i = j + 1
        else:
            out.append(c); i += 1
    return "".join(out)

if mode == "paths":
    text = strip_bodies(lambda head, rest: not (WRITER.search(head) or
                        (re.search(r"(?:^|[\s;&|(])cat$", head) and rest.lstrip().startswith(">"))))
    text = re.sub(r"(?:\btest|\[\[?)\s+(?:!\s+)?-[efsdr]\s+\S+", "EXISTS_CHECK", text)
    # A quoted search pattern is what the tool looks for, not a file it reads; its file arguments are still checked.
    # The value of a file option (-f pattern file, -g/--glob, --include) picks files, so it stays, and so
    # does a pattern naming an env variable the reference rules above left visible (a credential name,
    # a bare process.env).
    text = SEARCH.sub(lambda m: m.group(0) if re.search(r"(?:^|\s)(?:-[fgtT]|--(?:file|glob|iglob|type|type-not|type-add|pre|ignore-file|include|exclude|exclude-from|exclude-dir|include-dir))\s+$", m.group(1)) or
                      re.search(r"(?:process|import\.meta)\.env", m.group(2)) else m.group(1) + "\x27\x27", text)
else:
    text = strip_bodies(lambda head, rest: bool(SHELL.search(head)))
    if not QUOTED_CODE.search(text):
        text = blank_quotes(text)
sys.stdout.write(text)
' "$1" <<<"$2"
}

# A relative patch path ("id_rsa", ".git-credentials") must also hit the "*/name" patterns.
is_sensitive_rel() {
  is_sensitive_path "$1" || is_sensitive_path "/$1"
}

# Path patterns considered sensitive — any read/write/edit/grep/glob on these is blocked
is_sensitive_path() {
  # Windows paths arrive as `C:\Users\...`: every `*/name` pattern below needs forward slashes.
  local p="${1//\\//}"
  # The public variable registry is not a file of configured credentials.
  case "$p" in .env.example|*/.env.example) return 1 ;; esac
  case "$p" in
    *.env|*.env.*|*/.env|\
    *creds*|*credential*|*secret*|*password*|*passwd|\
    *.mcp.json|*/mcp.json|\
    *.pgpass|*.netrc|*.npmrc|\
    */.aws/credentials|*/.aws/config|\
    */.claude.json|*/.claude/.credentials.json|*.credentials.json|\
    */.claude/db-creds.env|\
    */.git-credentials|*/.config/glab-cli/*|*/glab-cli/config*|\
    */.config/gh/*|*/gh/hosts.yml|\
    */.zshrc|*/.bashrc|*/.zsh_history|*/.bash_history|\
    */.docker/config.json|*/.kube/config|\
    *.pem|*.p12|*.pfx|*.kdbx|\
    */id_rsa|*/id_ed25519|*/id_ecdsa|*/.ssh/id_*)
      return 0 ;;
  esac
  return 1
}

case "$tool" in
  Read|Edit|Write|NotebookEdit)
    path=$(jq -r '.tool_input.file_path // ""' <<<"$input")
    if is_sensitive_path "$path"; then
      deny "tried to access sensitive file: $path"
    fi
    ;;
  Grep|Glob)
    path=$(jq -r '.tool_input.path // ""' <<<"$input")
    pattern=$(jq -r '.tool_input.pattern // ""' <<<"$input")
    if is_sensitive_path "$path" || is_sensitive_path "$pattern"; then
      deny "tried to grep/glob sensitive path: $path / $pattern"
    fi
    ;;
  apply_patch)
    # Codex patch headers name every touched file: "*** Add File: p", "*** Update File: p",
    # "*** Delete File: p", "*** Move to: p".
    patch=$(input_text) || exit 2
    paths=$(sed -nE 's/^[[:space:]]*\*\*\*[[:space:]]*(Add File|Update File|Delete File|Move to):[[:space:]]*(.*[^[:space:]])[[:space:]]*$/\2/p' <<<"$patch")
    # Fail closed: a non-empty patch with no header we can parse is a format we do not understand.
    if [[ $patch =~ [^[:space:]] ]] && [ -z "$paths" ]; then
      deny "apply_patch input has no recognisable file headers"
    fi
    while IFS= read -r path; do
      if [ -n "$path" ] && is_sensitive_rel "$path"; then
        deny "patch touches sensitive file: $path"
      fi
    done <<<"$paths"
    ;;
  WebFetch)
    # Claude has no legit reason to WebFetch a local file:// URL — that bypasses the Read guard.
    url=$(jq -r '.tool_input.url // ""' <<<"$input")
    if grep -qiE '^[[:space:]]*file://' <<<"$url"; then
      deny "WebFetch of a file:// URL (local file read vector)"
    fi
    ;;
  Bash)
    cmd=$(input_text) || exit 2

    # Classify literal arguments, so quotes/globs cannot turn an example exemption into a private-file read.
    # Two exemptions, both by whole shell token: the public registry `.env.example` (any use), and `.env.test` ONLY as the
    # value of --env-file / --env-file-if-exists (`node --env-file=.env.test migrate.js`: the runtime loads the test DB
    # variables, nothing prints them). `cat .env.test`, a quoted/globbed spelling, another .env file, a second --env-file,
    # or a command that reads the environment (process.env, env, printenv, os.environ) or runs inline code (-e, -p) stay denied. Agents lost 11
    # runs to this (agent review 09.12): a worktree's test DB could not be migrated.
    scan_cmd="$cmd"
    if [[ "$cmd" == *'.env.example'* || ( "$cmd" == *'.env.test'* && "$cmd" == *'--env-file'* ) ]]; then
      scan_cmd=$(python3 -c '
import re, shlex, sys
try:
    text = sys.stdin.read()
    lexer = shlex.shlex(text, posix=True, punctuation_chars=";&|<>()")
    lexer.whitespace_split = True
    lexer.commenters = ""
    tokens = list(lexer)
    public = re.compile(r"(?:[A-Za-z0-9_./-]+/)?\.env\.example")
    test_file = r"(?:[A-Za-z0-9_./-]+/)?\.env\.test"
    flag_value = re.compile(r"--env-file(?:-if-exists)?=(" + test_file + ")")
    flag_alone = re.compile(r"--env-file(?:-if-exists)?")
    reads_env = re.search(r"process\.env|import\.meta\.env|printenv|os\.environ|getenv|(?:^|[\s;&|(])env(?:\s|$)", text)
    env_files = [t for t in tokens if t.startswith("--env-file")]
    inline_code = any(t in ("-e", "-p", "-pe", "-c", "--eval", "--print", "--input-type=module") for t in tokens)
    allow_test = not reads_env and not inline_code and len(env_files) == 1
    out, i = [], 0
    while i < len(tokens):
        token = tokens[i]
        if public.fullmatch(token):
            out.append("PUBLIC_ENV_EXAMPLE")
        elif allow_test and flag_value.fullmatch(token):
            out.append("--env-file=TEST_DB_ENV_FILE")
        elif allow_test and flag_alone.fullmatch(token) and i + 1 < len(tokens) and re.fullmatch(test_file, tokens[i + 1]):
            out.append(token)
            out.append("TEST_DB_ENV_FILE")
            i += 1
        else:
            out.append(token)
        i += 1
    print(" ".join(out))
except ValueError:
    sys.exit(1)
' <<<"$cmd") || deny "could not classify public registry arguments"
    fi

    # A variable name that looks like a credential: a known prefix, a PASSWORD/SECRET/TOKEN word, or a
    # _PASS/_TOKEN/_KEY/... segment after any number of segments (MY_APP_TOKEN, not only APP_TOKEN).
    CRED_NAME='(PG_|PGPASS|MYSQL_|MONGO|REDIS|DATABASE|CONNECTION|[A-Z0-9]*PASSWORD\b|[A-Z0-9]*SECRET\b|[A-Z0-9]*TOKEN\b|APIKEY\b|ACCESSKEY\b|SECRETKEY\b|[A-Z0-9_]+_(PASS|PASSWORD|SECRET|TOKEN|KEY|CRED|DSN))'

    # A named variable read in code (process.env.NODE_ENV, import.meta.env.VITE_URL) is not a path to an
    # env file, so hide it from the path rules below; the env-dump rules still see the original command.
    # Left visible on purpose: credential-looking names, anything continued by a dot or a path separator
    # (process.env.LOCAL.bak, dir/process.env.X are file names) and a bare process.env.
    # Residual: a credentials file named exactly process.env.<UPPERCASE> in the current directory.
    # A config field on any object (ctx.env.adminLogins, opts.env?.movementShadow) is hidden the same way:
    # env files are named in lower case (.env.local, prod.env.bak), a camelCase field is not.
    # Residual: a file named exactly <identifier>.env.<camelCase> in the current directory.
    if [[ "$scan_cmd" == *'.env.'* || "$scan_cmd" == *'.env?.'* ]]; then
      scan_cmd=$(CRED_NAME="$CRED_NAME" python3 -c '
import os, re, sys
cred = re.compile(os.environ["CRED_NAME"])
ref = re.compile(r"(?<![A-Za-z0-9_$./\\~-])(?:process|import\.meta)\.env\.([A-Z_][A-Z0-9_]*)(?![A-Za-z0-9_./\\-])")
field = re.compile(r"(?<![A-Za-z0-9_$./\\~-])[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)*\.env\??\.[a-z][a-z0-9]*[A-Z][A-Za-z0-9_$]*(?![A-Za-z0-9_./\\-])")
text = ref.sub(lambda m: m.group(0) if cred.match(m.group(1)) else "ENV_VAR_REF", sys.stdin.read())
sys.stdout.write(field.sub("ENV_FIELD_REF", text))
' <<<"$scan_cmd") || deny "could not classify environment variable references"
    fi

    # Known credential-file suffixes / path literals. Kept WITHOUT bare "secret"/"password"
    # words on purpose (see DESIGN CONSTRAINT above).
    SENS='(\.env\b|\.env\.|\.mcp\.json\b|\.claude\.json\b|\.credentials\.json\b|\.git-credentials\b|\.pgpass\b|\.netrc\b|\.npmrc\b|\.aws/credentials\b|/\.config/glab-cli/|/glab-cli/config|/\.config/gh/|/gh/hosts\.yml)'

    # Direct file reads of secret files via a known reader command (redundant with the
    # literal-mention rule below, kept as cheap defense-in-depth).
    READERS='\bcat\b|\bhead\b|\btail\b|\bless\b|\bmore\b|\bbat\b|\bxxd\b|\bhexdump\b|\bod\b|\bstrings\b|\bnl\b|\bcut\b|\bpaste\b|\brev\b|\bfold\b|\bfmt\b|\bcolumn\b|\bbase64\b|\bbase32\b|\baw[k]\b|\bs[e]d\b|\btee\b|\bcp\b|\bmv\b|\bdd\b|\bjq\b|\byq\b|\bgrep\b|\begrep\b|\bfgrep\b|\brg\b|\bvi\b|\bvim\b|\bview\b|\bnano\b|\bemacs\b|\bpython3?\b|\bperl\b|\bruby\b|\bnode\b|\bphp\b|\bsource\b|\bmapfile\b|\breadarray\b|\bopenssl\b|\bscp\b|\brsync\b|\bsftp\b|\bcurl\b|\bwget\b|\btar\b'
    # A path literal the command only carries as data reads nothing: text a heredoc writes into a
    # file (the target in the heredoc's head is still checked) and an existence test. Computed only
    # when a path rule would fire, so the common path spawns nothing.
    if grep -qE "$SENS" <<<"$scan_cmd"; then
      scan_cmd=$(data_view paths "$scan_cmd") || deny "could not separate data from the command"
    fi
    if grep -qE "($READERS)[[:space:]]+[^|;]*$SENS" <<<"$scan_cmd"; then
      deny "command reads a credentials file"
    fi

    # Reading a sensitive file via redirect or $(<file)
    if grep -qE "(<|<<<)[[:space:]]*[^|;&<>()]*$SENS" <<<"$scan_cmd"; then
      deny "command reads a sensitive file via redirect or \$(<...)"
    fi

    # ANY mention of the creds-file path literals (the workhorse — catches git show HEAD:.env,
    # python open('.mcp.json'), eval cat .env, scp .mcp.json host:, etc. — anything naming the path)
    if grep -qE "$SENS" <<<"$scan_cmd"; then
      deny "command references a sensitive path literal"
    fi

    # eval can assemble a credential-reading command from a non-literal (the one indirection
    # class worth denying outright — Claude has no legitimate use for eval here)
    if grep -qE '(^|[[:space:];|&(])eval([[:space:]]|$)' <<<"$cmd"; then
      deny "eval can construct credential-reading commands that bypass static checks"
    fi

    # Env dumps (builtins). A word in a quoted argument (`rg 'const|readonly|export'`) or in a heredoc
    # body that no shell runs is text, not a builtin: the rule is rechecked on the command without them.
    ENV_DUMP='(^|[[:space:];|&])(printenv|env|set|declare|export|typeset|readonly)([[:space:]]*$|[[:space:]]*\|)'
    if grep -qE "$ENV_DUMP" <<<"$cmd"; then
      line_cmd=$(data_view line "$cmd") || deny "could not separate data from the command"
      if grep -qE "$ENV_DUMP" <<<"$line_cmd"; then
        deny "command would dump environment variables"
      fi
    fi
    if grep -qE '(^|[[:space:];|&])compgen[[:space:]]+(-v\b|-e\b|-A[[:space:]]+variable|-A[[:space:]]+export)' <<<"$cmd"; then
      deny "compgen lists shell/env variable names (env-dump vector)"
    fi
    # Env-dump builtin as the whole payload of `sh -c '...'` (the trailing quote breaks the
    # main env-dump anchor). Tight: requires the builtin to be immediately followed by the
    # closing quote, so `bash -c 'set -e; ...'` and `env VAR=x cmd` are NOT matched.
    if grep -qE "(bash|sh|zsh|dash|ksh)[[:space:]]+-c[[:space:]]*['\"][[:space:]]*(printenv|env|set|declare|typeset|export[[:space:]]+-p|compgen[[:space:]]+-[evA])[[:space:]]*;?[[:space:]]*['\"]" <<<"$cmd"; then
      deny "env-dump builtin inside a -c quoted command"
    fi

    # Env dumps via interpreter one-liners (no file named, so $SENS misses them)
    if grep -qE 'jq[[:space:]]+-n[[:space:]]+env|node[[:space:]]+-e[^|]*process\.env|(python3?|py)[[:space:]]+-c[^|]*os\.environ|ruby[[:space:]]+-e[^|]*\bENV\b|php[[:space:]]+-r[^|]*getenv|deno[[:space:]][^|]*Deno\.env' <<<"$cmd"; then
      deny "interpreter one-liner dumps the environment"
    fi

    # ps showing the environ column
    if grep -qE 'ps[[:space:]][^|]*\benviron\b' <<<"$cmd"; then
      deny "ps ... environ column dumps process environment"
    fi

    # Echo/printf of secret-pattern variables. The variable name (after $ or ${) must either
    # start with a known secret prefix, be a whole-word secret name, or contain a
    # _PASS/_TOKEN/_KEY/... segment. Anchored to avoid BYPASS/RECONNECT/MONKEY/CACHEKEY etc.
    # TOKEN/SECRET/PASSWORD allow an uppercase prefix (catches $ACCESSTOKEN, $MYSECRET, $DBPASSWORD);
    # bare KEY does NOT (would re-introduce $MONKEY/$DONKEY/$CACHEKEY false positives) — KEY only via
    # underscore (_KEY) or explicit APIKEY/ACCESSKEY/SECRETKEY.
    if grep -qE '(echo|printf|print)[[:space:]]+[^|;]*\$\{?'"$CRED_NAME" <<<"$cmd"; then
      deny "command echoes a secret-like variable"
    fi

    # claude mcp list without grep filter — known leak vector
    if grep -qE 'claude[[:space:]]+mcp[[:space:]]+list' <<<"$cmd" && ! grep -qE 'claude[[:space:]]+mcp[[:space:]]+list[^|]*\|[^|]*grep' <<<"$cmd"; then
      deny "claude mcp list without grep filter — past leak vector"
    fi

    # git CLI commands that print tokens / dump config in cleartext
    if grep -qE 'gh[[:space:]]+auth[[:space:]]+token' <<<"$cmd"; then
      deny "gh auth token prints the GitHub token"
    fi
    if grep -qE 'glab[[:space:]]+auth[^|]*--show-token|glab[[:space:]]+auth[[:space:]]+token' <<<"$cmd"; then
      deny "glab auth --show-token prints the GitLab token"
    fi
    if grep -qE 'git[[:space:]]+credential([[:space:]]|-)' <<<"$cmd"; then
      deny "git credential command reads stored credentials"
    fi
    if grep -qE 'git[[:space:]]+config[^|]*(--list|--get-regexp|[[:space:]]-l\b|credential|url\..*insteadof|http\..*extraheader)' <<<"$cmd" \
       && ! grep -qE '\|[^|]*grep' <<<"$cmd"; then
      deny "git config dump may surface stored credentials (filter with | grep)"
    fi

    # macOS keychain dumps
    if grep -qE 'security[[:space:]]+(find-(generic|internet)-password|find-certificate|export[[:space:]])' <<<"$cmd"; then
      deny "security keychain command can expose a stored secret"
    fi

    # Docker — block creds-leaking patterns
    if grep -qE 'docker[[:space:]]+(container[[:space:]]+)?run[^|]*-e[[:space:]]*(PG_|MYSQL_|MONGO_|REDIS|DATABASE|PASSWORD|SECRET|TOKEN|APIKEY|[A-Z0-9]+_(PASS|PASSWORD|SECRET|TOKEN|KEY|CRED|DSN))' <<<"$cmd"; then
      deny "docker run with credentials in container env (use docker exec -e instead)"
    fi
    if grep -qE 'docker[[:space:]]+(container[[:space:]]+)?exec[^|]*(printenv|[[:space:]]env([[:space:]]*$|[[:space:]]*\|)|cat[[:space:]]+/proc/[0-9*]+/environ)' <<<"$cmd"; then
      deny "docker exec dumping process environment"
    fi
    if grep -qE 'docker[[:space:]]+(container[[:space:]]+)?inspect[^|]*(\.Config|\bEnv\b|environ)' <<<"$cmd"; then
      deny "docker inspect exposing container environment"
    fi
    if grep -qE 'docker[[:space:]]+(container[[:space:]]+)?inspect[^|]*\bpgcli\b' <<<"$cmd"; then
      deny "docker inspect pgcli (defense in depth, even though per-exec env is not stored)"
    fi
    if grep -qE 'docker[[:space:]]+(container[[:space:]]+)?logs[^|]*\bpgcli\b' <<<"$cmd"; then
      deny "docker logs pgcli — psql may have logged URL"
    fi

    # /proc/PID/environ reads on host (numeric, self, $$, $BASHPID, etc.)
    if grep -qE '/proc/[^/[:space:]]+/environ' <<<"$cmd"; then
      deny "reading process environment from /proc"
    fi

    # ps with env-showing flags
    if grep -qE 'ps[[:space:]]+[a-zA-Z-]*\baux[a-z]*e\b|ps[[:space:]]+[a-zA-Z-]*\bauxe\b|ps[[:space:]]+-?[a-zA-Z]*ww?e\b' <<<"$cmd"; then
      deny "ps command shows process environment"
    fi

    # kubectl secret reads in formats that expose value (yaml/json/jsonpath) without grep filter
    if grep -qE 'kubectl[^|]*get[[:space:]]+secret[^|]*-o[[:space:]]*(yaml|json|jsonpath)' <<<"$cmd" \
       && ! grep -qE '\|[^|]*grep' <<<"$cmd"; then
      deny "kubectl get secret -o yaml/json/jsonpath without grep filter — would dump cred value"
    fi

    # Cloud secret managers — always return plain credential value
    if grep -qE 'aws[[:space:]]+secretsmanager[[:space:]]+get-secret-value' <<<"$cmd"; then
      deny "aws secretsmanager get-secret-value returns plaintext credential"
    fi
    if grep -qE 'gcloud[[:space:]]+secrets[[:space:]]+versions[[:space:]]+access' <<<"$cmd"; then
      deny "gcloud secrets versions access returns plaintext credential"
    fi
    if grep -qE 'az[[:space:]]+keyvault[[:space:]]+secret[[:space:]]+show' <<<"$cmd"; then
      deny "az keyvault secret show returns plaintext credential"
    fi
    ;;
esac

exit 0
