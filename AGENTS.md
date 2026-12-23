# SillyTavern: guide for coding agents

This file is for coding agents, and for the people who use them, when they change SillyTavern itself or write extensions for it. It holds the rules that apply everywhere. Guides for each area and task are linked below.

**This is an independent fork, `tsunamic685/SillyTavern`.** It takes changes from upstream (`SillyTavern/SillyTavern`), but it does not aim for exact compatibility with upstream, and it does not keep old code only because upstream has it. Where another guide, skill or `CONTRIBUTING.md` describes upstream's rules and disagrees with this file, this file applies.

SillyTavern is a large, old, plain JavaScript project. Find out what odd code does before you change it, then feel free to replace it with something simpler.

## This fork

- `develop` is the default branch and the target of pull requests. `release` is an unmodified copy of upstream and is never changed here. Upstream's `staging` is merged into `develop` from time to time.
- Behaviour, defaults, internal functions, markup and file layout may differ from upstream on purpose. That needs no justification beyond a pull request that says what changes.
- Refactoring, removing dead code and replacing tangled code are welcome, also in code that came from upstream. A larger diff against upstream or a harder future merge is not a reason against an improvement.
- What the fork does protect is listed in [Compatibility](#compatibility): the user's data above all.

### Deliberate differences

These are decisions, not mistakes. The full list is on the [Changes page of the wiki](https://github.com/tsunamic685/SillyTavern/wiki/Changes). Bugs inside these features are still bugs.

- **Chat search** has its own syntax and ranking. All words have to be in the same message, and only the best matches are listed. It keeps an index in memory, and summaries of chats in a cache on disk.
- **Chat History** opens with a limited number of chats and a tree of branches by default. Renaming or deleting a chat does not reload the open chat, and opening one shows no loading popup.
- **Backups** of chats and settings are compressed (`.jsonl.gz`, `.json.gz`), skip duplicates, and can be merged and thinned out. They are written asynchronously, so `backupChat()` returns a promise.
- **Local backends**: llama.cpp and KoboldCpp have their own support, samplers and tokenizers under Chat Completion.
- **Reasoning effort** is sent as selected, or as the nearest level the model supports, also for models where upstream omits or lowers it.
- **World Info** entries with scan depth `0` skip only the chat messages. Recursion, injections and additional matching sources can still trigger them.
- **World Info character filter**: "one of" items can have a `group`, and one item of every group must match. Loading a book from an older version does not rewrite its file.
- **Dropped connections** while streaming end with an error for the client, not as if the reply were complete.

## Review guidelines

For automated and human reviewers. Report what breaks for someone, with the steps or input that cause it.

Do **not** report, or ask to revert, any of these on their own:

- A difference from upstream in behaviour, defaults, API, naming or structure, or the risk of merge conflicts with upstream.
- Anything listed under [Deliberate differences](#deliberate-differences), or a change the pull request, a code comment or a test describes as intended.
- An internal function, export, id or class that was renamed, moved or removed, when everything in this repository that used it was updated.
- Refactored or removed old code that behaves the same, or the size of a pull request.
- A missing issue, upstream discussion or documentation pull request.
- In a merge from upstream: upstream's own text without translation markers.

**Do** report:

- Lost, damaged or silently changed user data, including saved data from earlier versions that is migrated to a different meaning.
- Security problems, crashes, race conditions, and clear slowdowns with large chats or lorebooks.
- Callers and sibling cases that were missed. See [Where else does this happen?](#where-else-does-this-happen)
- Changed behaviour that looks accidental: nothing in the pull request, comments or tests mentions it.
- In a merge from upstream: a fork feature that got lost or broken, or a bug that upstream's changes bring in. Being upstream's code does not make a bug acceptable.

If you cannot tell whether a change is deliberate, ask in one sentence. Do not present it as a defect.

## Read the guide for your area

Not every agent loads these on its own. **Open the matching file before you edit in that area.** For a change that spans areas, read each one. For a typo or a one-line fix, this file is enough.

| You are changing | Read first |
| --- | --- |
| Anything the browser runs: `public/` | [public/AGENTS.md](public/AGENTS.md) |
| The Node.js server: `src/`, `server.js`, `default/config.yaml` | [src/AGENTS.md](src/AGENTS.md) |
| A built-in extension, or your own extension | [public/scripts/extensions/AGENTS.md](public/scripts/extensions/AGENTS.md) |

| Your task | Skill |
| --- | --- |
| **Any text a user can see**: labels, tooltips, toasts, popups, errors, command help | [st-ui-text](.agents/skills/st-ui-text/SKILL.md). Always, even for one string |
| Write or change a UI extension | [st-writing-extensions](.agents/skills/st-writing-extensions/SKILL.md) |
| Prompt building, `Generate()`, API settings, presets, providers, streaming, reasoning, tool calls | [st-generation](.agents/skills/st-generation/SKILL.md) |
| Slash commands or STscript | [st-stscript](.agents/skills/st-stscript/SKILL.md) |
| Macros such as `{{user}}` | [st-macros](.agents/skills/st-macros/SKILL.md) |
| World Info / lorebooks | [st-world-info](.agents/skills/st-world-info/SKILL.md) |
| Write or run tests | [st-testing](.agents/skills/st-testing/SKILL.md) |
| Update the documentation site | [st-documentation](.agents/skills/st-documentation/SKILL.md) |

## Stop and talk first

If the task is one of these, tell the person you work for before you build it. They decide; no upstream issue or approval is needed.

- A new API provider, dependency, framework or build step.
- A change to macro syntax or the macro engine.
- A big feature or a rewrite. Agree on the shape first.
- A change that existing data, or scripts and presets that users wrote, cannot survive.
- A security problem. Report it to them privately, never in an issue, pull request or commit message. If upstream has it too, it goes through [SECURITY.md](SECURITY.md) first.

Never open an issue, pull request or discussion in the upstream repository. If something should go there, prepare the text and let the person post it.

## When something is missing, add it

If an event, a hook, a context function or a translatable text is missing in the core, **add it there**. Do not build a workaround that replaces functions, watches the page, or copies core code. Make it useful beyond the one case, and keep it small.

An extension that should also run on upstream has to check whether the new part exists, and do without it if not.

## How SillyTavern works

These are the usual assumptions of the project. Work with them unless the task says otherwise.

- **No API is the main one.** Chat Completion and Text Completion are equally important, and so is every provider. A feature should work with all of them where it makes sense. A setting that exists only for one provider needs a strong reason.
- **STscript and the event system are the public API.** The long-term goal is that a script can do almost everything the interface can. When you add a feature, consider which commands, macros and events belong to it.
- **Extensions use the context.** `SillyTavern.getContext()` is their interface. See [Compatibility](#compatibility) for what may change.
- **World Info is a free-form prompt tool.** People use it for far more than lore, with thousands of entries. So are regex scripts: hundreds at once, on displayed text and on prompts, is normal use.
- **There are already too many toggles.** Add a setting only if many users need to choose. Often a slash command is enough for the few who do.
- **User accounts are separate profiles, not a security boundary for a public service.** Hosting for many users is not supported. Several browser windows on the same account are not supported either; fixes for that are fine when they are simple.
- **Character cards follow the V2 spec closely. V3 is a suggestion.** SillyTavern supports some of it and does not promise the rest. No character site gets special treatment.

## Where else does this happen?

The most common review comment is that a change works in one place and misses its siblings. Before you call a change done, go through this list. For each line, check the code, or know why it does not apply.

- Solo chats **and** group chats
- Streaming **and** non-streaming
- Chat Completion **and** Text Completion, plus NovelAI and KoboldAI / Horde where they share the path
- Send, swipe, regenerate, continue, impersonate, quiet (background) generations, and dry runs
- Presets and Connection Profiles: is a new setting saved, loaded, exported and imported?
- **Old saved data**: chats, characters, settings and presets from earlier versions
- The same action through the interface, a slash command, and an extension
- The built-in extensions in `public/scripts/extensions/`: search them for every function, event or selector you changed
- Phone-sized screens and touch
- User accounts: files belong to the user who sent the request

Search for every caller and every sibling `case` before you edit, not after a reviewer finds them.

## Compatibility

**Always keep the user's data working.** Chats, characters, lorebooks, settings, presets and backups, from upstream and from earlier versions of this fork, must still load with the same meaning. When you replace a saved field, read the old one too, and never drop data you do not recognise.

**Change these only on purpose, and say so in the pull request**, because users' extensions and scripts depend on them:

- Members of `getContext()`, event names and payloads
- Slash commands, macros, and their arguments and results
- Server routes that extensions use

**Everything else is internal and may change freely**: other exported functions, their signatures, HTML ids and classes, modules and file layout. Update every use in this repository, including the built-in extensions. A shim or a `@deprecated` copy is not needed, unless a known extension would break and keeping it is cheap.

## Working in the code

- **Reuse before you write.** Look in `public/scripts/utils.js`, `public/scripts/popup.js`, `src/util.js` and the files next to yours. Many rejected helpers already existed.
- Match the style of the file. Four spaces, single quotes, semicolons, trailing commas, LF line endings. ESLint checks most of it.
- Clean up the code you are working on when it helps. Keep unrelated reformatting out, and put a large refactoring in its own commit or pull request.
- Comment the reason, not the action. No "now we do X" comments, and no comments about the conversation or an earlier version of your change.
- Use JSDoc with types on exported functions. Shared types live in `public/global.d.ts`.
- Name constants instead of repeating magic strings and numbers. Name booleans positively (`enabled`, not `notDisabled`).
- Do not hide errors. An empty `catch` or a silent fallback turns a bug into lost data.
- Do not hard-code a list of models when the API can return one.
- No leftover debug logging.

## Set up, run and check

Node.js 20 or newer.

```sh
npm ci
npm run lint
```

To try something in a running server, use a checkout that nobody uses for real: a fresh clone, or a new `git worktree`. **Do not start a test server in the folder of someone's own SillyTavern.** On start, the server moves files from older versions, such as `public/css/user.css`, out of the checkout and into the data folder. A separate data folder alone does not protect them.

In that fresh checkout, after `npm ci`:

```sh
mkdir test-results
node server.js --configPath ./test-results/config.yaml --dataRoot ./test-results/data --port 8011 --listen false --browserLaunchEnabled false
```

The folder has to exist before the first start. `test-results/` is ignored by Git.

Some work is better with real data, such as an extension for long chats or big lorebooks. That is fine **when the person decides it**. Tell them first that you, and the service that runs you, will see what you read. Ask them to make a backup, read only what the task needs, and let them do the clicking in their own SillyTavern. Never run automated tests on real data, never open `secrets.json`, and never commit or upload chats, characters, settings or other private files from `data/`, or `config.yaml`. An extension with its own repository in `data/<user>/extensions/` can be committed as usual, but keep copies of real data out of its folder.

Unit tests have their own package:

```sh
npm ci --prefix tests
npm run test:unit --prefix tests
```

Pull requests are checked with ESLint and the unit tests. Browser tests are run locally; see [st-testing](.agents/skills/st-testing/SKILL.md).

For a change to the interface or to generation, also try it in a running SillyTavern. Passing tests do not show that a button works. If you could not try something, say so plainly.

## Keep it reviewable

One pull request does one thing. There is no line limit, but split work that has independent parts, most important first. A move or refactoring without a change in behaviour is easier to check apart from a change that has one. Each step must work when the later ones never arrive.

## Do not rewrite pushed commits

Once a branch is pushed, **do not amend, squash or rebase its commits, and do not force-push**. This includes drafts. Other people may already review, test or build on that branch, and a rewrite breaks their copy and hides what changed since they last looked.

- Put every fix in a new commit.
- To update the branch, or to solve conflicts, merge `develop` into it. If it has an open pull request, ask first.
- In a stack of pull requests, merge the updated parent branch into the next one. When the parent was merged, change the target of the next one to `develop` and merge `develop` into it.

Merges from upstream have to stay merge commits. Never squash them, or the next merge brings up the same conflicts again. There are two exceptions to the rule above: a branch that you pushed moments ago and nobody has used yet, and private data or a key that has to go. Replace such a key too, because a rewrite does not make it secret again.

## Documentation

What this fork changes is documented in its [wiki](https://github.com/tsunamic685/SillyTavern/wiki), not in the readme and not in upstream's docs. Add changes that users notice to the Changes page once they are merged. For everything else, upstream's [documentation](https://docs.sillytavern.app/) applies.

## Before you open the pull request

- [ ] It targets `develop` in `tsunamic685/SillyTavern`, not the upstream repository.
- [ ] You read your own full diff, and every changed line belongs to this change.
- [ ] `npm run lint` and the unit tests pass.
- [ ] You went through [Where else does this happen?](#where-else-does-this-happen)
- [ ] A bug fix has a test that fails without it, where a test is practical.
- [ ] Every new visible text went through the steps in [st-ui-text](.agents/skills/st-ui-text/SKILL.md#do-this-every-time), and can be translated.
- [ ] New controls work with the keyboard.
- [ ] The description says why, what changed, and how to test it. Deliberate changes of behaviour are named, so that reviewers don't take them for mistakes.
- [ ] It says honestly what was tested, and what was not.

Do not merge it yourself unless the person you work for says so.
