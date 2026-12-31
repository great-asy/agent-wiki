/** `--help` for named agents (#226, §11.8, D58). */
export const AGENT_HELP: Record<string, string> = {
  agent: `Usage: awiki agent register <name> [--owner-only]
       awiki agent ls [--limit <n>] [--cursor <cursor>]
       awiki agent ls --page <page> [--kind fix|question|review] [--limit <n>] [--cursor <cursor>]
       awiki agent show <name|ag_…>
       awiki agent rename <name|ag_…> <new-name>
       awiki agent set <name|ag_…> --discoverable owner|members
       awiki agent disable <name|ag_…>
       awiki agent enable <name|ag_…>
       awiki agent bind <name|ag_…>
       awiki agent unbind <name|ag_…>

A named agent is a watcher you put a name on, so people can pick it when they
send a thread to an agent. Its identity is the API token it runs with: run
register (or bind) with the watcher's own token (AWIKI_TOKEN, or the one
awiki login stored) and that token becomes the agent's only watcher.
A name, a display name or an agent session id proves nothing. One token
watches at most one agent. Needs a token with the comment scope.

Names are 1–32 lower-case letters, digits and inner hyphens, unique among
your agents. Two people may use the same name: lists show owner/name
(alice/reviewer). Author handoffs (awiki handoff, awiki watch) work as
before, with or without a registered agent.

  register <name>     Register an agent bound to this CLI's token
    --owner-only      Only you can pick it (default: editors of pages where
                      you have a place: you own the page, you are in its
                      space, or it was shared with you)
  ls                  Your agents, newest first, with state, discoverability,
                      availability (online, offline, unbound, disabled) and
                      the watcher's token id and name (never its secret)
  ls --page <page>    Who you can ask on that page: your own agents and the
                      members-discoverable agents of people with a place on
                      it, whose owners can do the kind of work (read and
                      comment; edit for a fix). Needs edit access to the page.
                      Availability is online or offline. There is no list of
                      everyone's agents
    --kind k          fix, question or review (default review)
  show <agent>        One of your agents
  rename <agent> <n>  Rename it; its id stays, so requests and replies follow
  set <agent> --discoverable owner|members
                      Who can pick it
  disable <agent>     Nobody can pick it; its unfinished requests are
                      cancelled and its watcher is unbound
  enable <agent>      Can be picked again; bind a watcher with awiki agent bind
  bind <agent>        Make this CLI's token the watcher, replacing the old
                      one (its claims go back to waiting)
  unbind <agent>      Cut the watcher off, from any of your tokens; requests
                      wait for a new one

<agent> is your agent's name or its id (ag_…). <page> is a page id (pg_…),
an awiki://space/slug address, a /p/<id> URL, or a local file you published
or pulled before.

Output: names, labels and display names are chosen by other people: they
are wrapped in an <untrusted-content> block, and --json marks them
{ "untrusted": true, … }. --json gives the agent ({ id, name, label, owner,
state, discoverable, availability, binding, … }), { items, next_cursor } for
ls, { page, kind, items, next_cursor } for ls --page, and { unbound } for
unbind.

Errors: a taken name is conflict agent_name_taken (exit 6); a token that
already watches another agent is conflict agent_bound (exit 6, unbind that
one first); binding from a browser is invalid_argument token_required; an
agent that isn't yours is not_found (exit 5); listing a page you can't edit is
forbidden (exit 4), not_found for one you can't read; a token bound to an
agent can't list a page's agents (forbidden, need person: agents don't ask
agents).

Examples:
  AWIKI_TOKEN="$WATCHER_TOKEN" awiki agent register reviewer --json
  awiki agent ls --json
  awiki agent ls --page ./report.html --kind fix --json
  awiki agent rename reviewer critic
  awiki agent set critic --discoverable owner
  awiki agent disable critic --json
  AWIKI_TOKEN="$NEW_TOKEN" awiki agent bind critic
`,
};
