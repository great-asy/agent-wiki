/** `--help` for `awiki fork` (§7.10, D55). */
export const FORK_HELP: Record<string, string> = {
  fork: `Usage: awiki fork <page>[@version] [--space <space>] [--slug <slug>] [--title <text>] [--folder "<path>"]

Copies one version of a page into a new page of your own, to change without
touching the original. <page> is a page id (pg_…), an awiki://space/slug
address, a /p/<id> URL, or a local file you published or pulled before; add
@3, @v3 or @v_… to fork an older version (default: the live one). You need to
be able to read it.

The fork is private: only you (and the space's members, in a team space) can
open it until you share it. Its version 1 has the same body, kind and title;
the images and files that version shows stay shown. Nothing else is copied:
no grants, share links, comments, handoffs, follows, folders or links. The
original's owner is not told. Your fork shows where it came from only to
people who can read the original. Web app pages can't be forked.

  --space <space>    Where to put the fork (default: your personal space); you
                     must be able to create pages there
  --slug <slug>      Its address in that space (default: from the title)
  --title <text>     Its title (default: the forked version's)
  --folder "<path>"  Also put it in this folder of that space

If the answer is lost, the request is retried with the same key, so one run
never makes two forks; running the command again makes another. Exit codes:
2 bad arguments or a web app page (details.reason "unsupported_kind"),
4 you can't create pages in that space, 5 no such page that you can read,
6 the slug is taken.

Examples:
  awiki fork awiki://team/plan --json
  awiki fork pg_7f3k2m9qx0ab@2 --title "Plan, my take" --json
  awiki fork awiki://alice/report --space research --folder "drafts" --json
`,
};
