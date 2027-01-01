# Plugin system: info pages in the Plugin Library

A Library entry can have an **info page**: Markdown with images, shown in the plugin's details in Settings → Plugins, before anyone installs the plugin and afterwards. The page belongs to the plugin. It lives on a branch of the plugin's repo, apart from its code, and the catalog entry names that branch. cc fetches that branch only, checks nothing out and installs nothing.

Server: `src/plugins/infoPage.ts` (fetch, cache, limits), `src/plugins/library.ts` (`info`, `infoImage`). Client: `web/src/features/settings/PluginInfo.tsx`.

## The catalog field

```json
{ "id": "my-plugin", "name": "My Plugin", "repo": "https://github.com/org/my-plugin", "infoBranch": "info" }
```

- `infoBranch` is optional and has no default. Without it, the details say "No info page yet" and nothing is fetched.
- It works with every form of [`repo`](rest.md#local--offline-catalogs), installed or not. The page always comes from the entry's own `repo`, never from the installed checkout or its `conductor.plugin.json`.
- A value that `git check-ref-format refs/heads/<value>` refuses, or that is not a string, is dropped: the entry stays installable, and `GET /api/plugins/library` reports it in `notices`, which Settings → Plugins shows under its list line.

## The branch

```
info.md                  the page (required, at the root)
images/                  the page's images, directly in this directory
├── board.light.png
├── board.dark.png
└── phone.png
```

```markdown
# My Plugin

What it does, in a sentence or two.

![The board with three cards](images/board.light.png)
```

Make the branch with no history in common with the code, so a download holds the page alone:

```bash
git switch --orphan info
mkdir images            # then add info.md and the images
git add info.md images
git commit -m "Info page"
git push -u origin info
```

- **Theme pairs.** Name two versions of an image `<name>.light.<ext>` and `<name>.dark.<ext>` and link either one: the page shows the version for the current theme, and swaps it when the theme changes. With only one of the two, that one shows in both themes.
- **Images** are the types in `IMAGE_TYPES` (`src/plugins/infoPage.ts`): PNG, JPEG, GIF and WebP. Except in a phone-width pane, the page limits their height to part of the pane's, so a phone screenshot is seen whole. Link them as `images/<file>`; subdirectories of `images/` are not served. Any other image, one on another site included, shows as its Markdown source.
- **No Git LFS.** cc reads the pointer file, not the image.
- **Write links in full** (`https://…`, or `mailto:`). A relative link without a leading `/` shows as its Markdown source. A link that starts with `/` or `#` is cc's own, never a file in the repo or a heading on the page: `/…` opens that path on the cc server, and `#…` opens a cc view, or shows as its source when it names none.
- **Raw HTML** shows as text, as in all Markdown in cc.

## How a page is laid out

A section starts at each `#` or `##` heading outside quotes, lists and code; what comes before the first heading is a section of its own. With room, a section is laid out by what it holds (`web/src/components/markdown/rehypeInfoSections.ts`):

| The section holds | On a wide page |
|---|---|
| one image in a paragraph of its own, and anything else | the text, the part after the image included, beside the image |
| no image | two columns with the plain sections next to it |
| anything else: several images, an image inside a sentence, only an image | one column, in the order you wrote it |

A narrow page is one column throughout. Sections keep their order and nothing is left out, so any page works; heading, a short text and one screenshot per section gives the best result.

## Limits

| Limit | Constant in `src/plugins/infoPage.ts` |
|---|---|
| all files on the branch together, 5 MiB | `MAX_BRANCH_BYTES` |
| number of files on the branch, 100 | `MAX_FILES` |
| `info.md`, 256 KiB | `MAX_MARKDOWN_BYTES` |
| each git command, 60 s | `GIT_TIMEOUT_MS` |

## When changes appear

Each page has one bare repo at `<orchStoreRoot()>/plugins/info/<key>.git`, where the key is a hash of the repo and the branch. The directory is a cache and is safe to delete.

- The first open fetches the page and waits for it. Listing the Library fetches no page.
- A later open shows the cached page at once and fetches in the background. **A changed page therefore shows on the open after that one.** When the repo cannot be reached, the cached page is kept and the failure is logged, so a page seen before opens offline. When the branch is gone, the next open reports that instead of showing the page.
- `refs/cc/page` is the page shown and `refs/cc/next` the last fetch. Only an open moves the first to the second, so the images of a page on screen keep loading while a fetch runs.
- An open deletes the caches of pages that no catalog entry names any more.

A remote repo is fetched with `--depth=1`. A local one is not: git ignores a depth for a bundle and then unpacks the whole bundle on every fetch.

## When a page cannot be shown

The details show the message in the page's place; the plugin can still be installed from them.

| Status and code | Meaning |
|---|---|
| 404 `PLUGIN_INFO_NONE` | the entry names no `infoBranch` |
| 502 `PLUGIN_INFO_UNREACHABLE` | the repo could not be fetched, with git's own message, or the fetch timed out |
| 404 `PLUGIN_INFO_NO_BRANCH` | the repo has no such branch |
| 404 `PLUGIN_INFO_NO_PAGE` | the branch has no `info.md` at its root |
| 413 `PLUGIN_INFO_TOO_LARGE` | over a limit above |

A private repo needs credentials git can use without asking, since cc runs these commands with prompts off.

## Offline catalogs

A mirror directory or a bundle must hold the info branch as an ordinary branch. Make both from a mirror clone:

```bash
git clone --mirror https://github.com/org/my-plugin my-plugin.git
git -C my-plugin.git bundle create "$PWD/my-plugin.bundle" --all
```

`git bundle create … --all` in an ordinary clone packs a branch that was never checked out there as `refs/remotes/origin/<branch>`, and the page is then refused with `PLUGIN_INFO_NO_BRANCH`.

## Known limits

- git cannot cap a download, so the size is checked after the fetch. Until then only the timeout bounds it; an oversized download is deleted.
- A small file that decodes to a very large image is not detected.
- A link to one of cc's own views works, as in any Markdown in cc, and needs a click.
