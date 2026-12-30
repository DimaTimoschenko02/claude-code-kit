# The builder check

After spec-lint is clean, start agent `spec-builder-check` with the spec's path, the commit or worktree the code is
to be built on, the task card's path, and the decisions already taken with where they are written — without them the
check reopens what the owner settled. A spec with SQL on big tables also names their prod sizes.

A spec edited after a coder's stop or a first check gets the check again when the edit changes what gets built: a
signature, a contract, data read or written, an input and its result, an acceptance line, the list of files. That is a new
call: name the changed sections, give `git diff <checked-sha>..HEAD -- <spec>` and the path of the previous report. A
wording, link or layout edit gets no re-check; unsure which it is → it changes what gets built.

Its report opens with the count of blockers and has six parts — questions, lines the code contradicts, inputs nobody tests, the table of writers and locks, asks read narrower than
their words, breaks of a written project rule. Sort every item:

- **Answered already** — by the conversation, the card or the code. Write the answer into the spec; the coder will not
  have the conversation either.
- **Yours to settle** — a competent builder would decide it without changing what gets built. Decide it, write it into
  «Decisions» marked as your call, so the owner can check those calls while reading.
- **The owner's** — only they can answer, and the answer changes what gets built. Bring these in one message, most
  important first; update the spec with the answers.

«Contradicts the code» items are always fixed in the spec, never handed to the coder to «adapt». A broken project rule
is fixed in the spec too; a rule you hold does not fit this case goes into «Decisions» with the rule and the reason, for
the owner to read. An untested input that matters goes into «Where it bites» with its test; one that does not is
dropped without comment.

The check is done when its second run on the fixed spec returns nothing new of the first two kinds or a broken rule.
Fixes of the last blockers are such an edit too: give them the short re-check of the changed sections before the
coder starts. Nine re-checks out of ten found a new blocker, usually where a fix met a section nobody edited, and a
spec handed over right after its fixes carries that one into the code.
The owner sees the spec after that, with the list of your calls — not before.
