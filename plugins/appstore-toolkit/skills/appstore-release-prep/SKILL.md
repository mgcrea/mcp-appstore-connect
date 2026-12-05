---
name: appstore-release-prep
description: Write the release documentation for an Xcode app about to be submitted to the App Store — the CHANGELOG entry for the new version, and every App Store Connect metadata field (What's New, promotional text, description, keywords, subtitle) in a Listing/ or fastlane/metadata/ tree, APPSTORE.md, or equivalent. Use this whenever the user is preparing, cutting, or submitting a release; asks to update the CHANGELOG or the App Store copy "with the latest features"; asks what's new since the last release or what still needs documenting; asks for release notes, store description, keywords, subtitle, or promo text; or says a field is over Apple's character limit. Reach for it even when they only mention one of the two files, or phrase it as "get this ready to ship" without naming a file — the two are two renderings of one release and drift apart when written separately. Also use it to audit a listing before submission, or when store copy reads as AI-written and needs the em dashes taken out. It also covers the shipping step itself — committing and tagging the release, pushing the listing, archiving and uploading a build with App Store Connect API credentials and attaching it to the version, then submitting for review and repricing an in-app purchase when the user asks — including why a build number in a commit message is not an uploaded build.
---

# App Store release prep

Turn "what changed since the last release" into two documents that stay in sync: a
**CHANGELOG entry** (for developers, complete) and the **App Store Connect fields**
(for customers, ruthlessly short and hard-limited).

The failure modes here are boring and specific, and they are why this skill exists:
people guess the version, miss features that shipped without ever being written
down, and blow a 4,000-character limit they never measured. Run the audit first —
it answers all three deterministically — then spend your judgment on the copy.

## 1. Audit before writing anything

```bash
python3 ${CLAUDE_SKILL_DIR}/scripts/audit_release.py --repo <repo>   # add --json for machine output
```

It reports: the shipping version and the last documented one, the release boundary
commit and everything since it, commits that shipped in the _last_ release but were
never announced, every store field measured against Apple's limit, em dashes in
prose, screenshot-config drift, goldens that changed since the last release, and the
captions of any cross-platform family images (listed for you to check, never judged). It
exits non-zero if a field is over or missing, so it can gate a release.

The source is auto-detected: a metadata tree wins, else `APPSTORE.md`, `STORES.md`
and friends. Trees are found from every `.listing.json`, plus `fastlane/metadata/` or
`Listing/` at `--repo` and beside the Xcode project, and a root holding platform folders
(`Listing/macos/` + `Listing/ios/`) is one tree per platform. **Every tree is audited
and gates the exit code**, each labelled with its platform. `--repo` can be a monorepo
root: the app directory is found from its `.xcodeproj`, its CHANGELOG is looked for there
first, and commits that touch only a sibling app (`apps/website`) are left out of the news.
Pass `--metadata-root <path>` for a tree that was moved and has no sidecar, or to audit
one tree only. Pass `--fields-file <path>`
to force a document, or `--locale` to audit a locale other than the primary one.

Only a dated heading is a release. `## [1.0.0] - Unreleased` is the entry being written:
the audit says so, and since nothing has shipped it lists the commits made since the
CHANGELOG was last edited, which are the ones that entry cannot mention yet.
**Check the source it reports** — the header says which file or directory the numbers
came from.
If it reports "file does not exist" for a project that plainly has store copy, you
pointed it at the wrong place; do not take that as license to write every field from
scratch, or you will replace live copy with a rewrite nobody asked for.

### Pull the live listing first when an App Store Connect MCP is available

The script never makes network calls: it gates releases, so it stays offline and
deterministic. That leaves one failure it structurally cannot see — someone edits the
listing in App Store Connect's web UI, nobody backports it, and the local copy quietly
falls behind what customers are reading. **The local files are the draft; the live
listing is what shipped. Neither is automatically right.**

With `@mgcrea/mcp-appstore-connect`, pull the whole listing into the repo:

```
app_store_connect_export_listing { appId }        # version defaults to "latest"
```

It returns `{path, content}` pairs; write them as-is, at the paths it gives you. The
result is a `<root>/<locale>/` tree — one plain-text file per field, for **every** locale —
plus `<root>/.listing.json`, which carries the App Store Connect ids and a digest of every
field as it was at export. Commit all of it, including the sidecar. The root is
`fastlane/metadata/` unless this server or repo is configured otherwise (`Listing/` is the
other convention the audit knows), so read the paths returned to you rather than assuming
them; `apply_listing` later locates the tree from wherever the sidecar
sits, so never move the sidecar out of its tree.

**Check which version you just exported.** `latest` does not mean "the one being
prepared" — it means the highest-precedence version that exists, and when no editable
version exists yet it falls back to the one that is **already on sale**. The audit reads
`version.appStoreState` out of the sidecar and says so:

```
! this export is pointed at a READY_FOR_SALE version -- the SHIPPED one.
```

That is the state you are in whenever the new version has not been created in App Store
Connect yet, which is the normal state when you are about to submit. Writing release notes
into that tree and applying them edits the release that already shipped. So don't stop
there: bump and create the version as "When the version has already shipped" below says,
then re-export, and the tree points at the right one. Don't take the sidecar's state on
trust either. It records the state at export, so a tree exported while the version was
being prepared still says `PREPARE_FOR_SUBMISSION` after that version went on sale. Two things make this worth checking rather than assuming: nothing in
`apply_listing` inspects version state, so the dry run reports the write as a normal
change; and `name`, `subtitle` and `privacy_url` are appInfo-scoped rather than
version-scoped, so they are never protected by version state at all.

Then `audit_release.py` reads that tree directly, so "what is live" and "what the audit
measures" are the same bytes. Working this way removes the whole class of drift the
`--live-fields` diff existed to catch, and it also fixes a subtler measurement bug: in a
single markdown doc, a description containing its own `## Keywords` or `KEY FEATURES`
heading gets truncated at that line, so the field measures short and passes a limit it
actually busts. One file per field has no boundaries to get wrong.

If the project has no metadata tree, the audit falls back to `APPSTORE.md` and friends,
and you can still diff against live the old way:

```bash
python3 ${CLAUDE_SKILL_DIR}/scripts/audit_release.py --repo <repo> --live-fields live.json
```

`--live-fields` accepts a raw `{"data":[{"attributes":{…}}]}` from
`list_version_localizations`, or the document from `export_listing --format json` (which
additionally covers subtitle, a field the version-localization endpoint does not return).
The `LIVE LISTING` section then names every field where local and live disagree.
Reconcile before writing: pull anything live-only back into the local copy first, then
edit on top.

### Push the edits back

Once the copy is written and the audit is clean:

```
app_store_connect_apply_listing { files: [...] }                        # dry run
app_store_connect_apply_listing { files: [...], dryRun: false, confirm: true }
```

`apply_listing` is a write tool, so it only exists when the server was started with
`APP_STORE_CONNECT_ALLOW_WRITES=1`. If you cannot see it, that is the reason — say so and let
the user opt in, rather than reporting the push as failed.

Pass only the files you changed, plus `.listing.json`. You do not have to remember which
those were: the audit compares each file against the digest recorded at export and prints
the list under `* edited since export, pass these to apply_listing`.

Read the dry run before applying.
Fields reported as **conflict** were edited in App Store Connect since your export — do
not `force` past them without asking the user; re-export and merge instead. Fields
reported as **blocked** are empty files that would clear live copy; confirm that is
intended before passing `allowClear`. When the dry run shows neither, apply it without
asking: a listing push needs no go-ahead. A conflict or a block is the one place to stop.

Read the whole report before you write. Three of its findings change what you do:

**The version is read, not inferred.** It comes from `MARKETING_VERSION` in the
pbxproj. A release full of features can still ship as a patch if that is what the
project decided — don't apply semver reflexes to someone else's versioning. When that
version has already shipped, start the next one (below) rather than documenting a
shipped release.

**The release boundary is a commit, not a date.** Everything at or before the commit
that introduced the last version's changelog heading shipped in that release;
everything after it is what you are documenting now. Merge dates tell you nothing —
a feature can be merged weeks early and still ship in the release that follows.

**Features can ship without ever being announced.** A commit merged before the
release boundary is in that shipped binary whether or not anyone wrote it down, and
it then falls through the crack forever, because the next release only looks at
commits _since_ the boundary. The audit flags these. They are real: confirm each
against the diff, then ask the user which they want — announce it late in the
upcoming notes (usually right: customers have never been told), or backfill the old
entry (accurate history, but nobody rereads old notes). Do not silently drop them,
and do not silently move released work between versions.

### When the version has already shipped, start the next one

This is the normal state at the start of a release, not a blocker: the last release
went out, and the work since then needs a version of its own. Do not stop to ask. Bump
and carry on, then say what you chose so the user can correct it.

**Ask App Store Connect whether it shipped, not the changelog.** A changelog can still
say `Unreleased` for a version that is on sale: Filiation's 1.3.0 still did on 2026-11-19,
while it was on sale on both platforms. Run `app_store_connect_list_versions { appId, versionString }`
for `MARKETING_VERSION`. If any platform has it past `PREPARE_FOR_SUBMISSION` (in review,
`PENDING_DEVELOPER_RELEASE` or `READY_FOR_SALE`), its train is closed: TestFlight
refuses new builds under it (`90186 Invalid Pre-Release Train`), and its listing can
no longer take this release's notes. A dated changelog heading or a `v<version>` tag
means the same thing, but they are only clues.

Then, in order:

1. **Find what shipped.** `app_store_connect_get_version` gives the build number the
   version ships. Where the build number is the commit count, the shipped commit is
   `git rev-list --reverse <branch> | sed -n <N>p` (a `v<version>` tag usually points
   at it too). Commits after it are the new release; those up to it are the old one.
2. **Bump.** Use the repo's own target (`make bump BUMP=minor`, `make bump bump=minor`,
   `ARGS="minor"`; read the Makefile for the flavour). Pick the level from what is new
   since the shipped commit: **minor** if any user-facing `feat`, **patch** if only
   fixes. Never major unless asked. Where the repo's own history clearly does something
   else (features shipped as patches, say), follow it. Commit the bump in the repo's
   own style (`chore(apple): bump to 1.4.0 (570)`, for example).
3. **Split the changelog.** Date the shipped version's heading with the day it went on
   sale. If you don't know that day, use the tag commit's date and say so. Move every
   entry describing work after the shipped commit into a new `## [<new>] - Unreleased`
   above it. An entry written before the release for a feature that missed the build is
   the usual case. Check each bullet against the commits, not against where it sits.
4. **Create the new version in App Store Connect** on each platform the old one shipped
   on: `app_store_connect_create_version { appId, versionString, platform, releaseType:
   "AFTER_APPROVAL" }`. It is an empty `PREPARE_FOR_SUBMISSION` draft that reaches no
   customer and goes to nobody for review, and preparing it is what the user asked for.
   Then re-export the listing (§1 above) so the tree points at it, not at the live version.

Report the bump in the first lines of the reply, with the old version, the new one,
the level and why. Choosing 1.4.0 over 1.3.1 is cheap to correct now and expensive
after the build is up.

## 2. Budget the character count _before_ writing

A mature description sits at 3,700–3,900 of its 4,000. Adding a feature therefore
means **removing** something. Take the current count from the audit, subtract from
the limit, and know what you are shopping with. Writing first and measuring after is
how you end up 1,300 over and hacking good sentences apart to claw it back.

Limits, all counting spaces: name 30, subtitle 30, promo text 170, keywords 100,
description 4,000, What's New 4,000, and 255 for each of the three URLs.
`references/appstore-fields.md` has the per-field rules — read it before writing keywords
or subtitle, which have non-obvious traps (no space after keyword commas; plurals are
stemmed; don't repeat the app name).

Two things about the counting. Apple counts **UTF-16 code units**, so an emoji costs 2 and
a CJK character costs 1 — never eyeball a field that has emoji in it. And the budget is
per **locale**: the audit measures every locale in the tree because `apply_listing` refuses
the entire push if any single one is over, so a French description nobody looked at will
block the English one you did.

When the description is over budget, tighten the _whole_ listing rather than
mutilating only the new paragraph — merging two thin bullets or cutting a hedge
usually buys more than butchering the feature you just added.

## 3. Write the CHANGELOG entry

Match the file's existing conventions rather than importing your own; read the last
two entries first. Most projects use Keep a Changelog (`## [1.4.0] - YYYY-MM-DD`,
then `### Added` / `### Changed` / `### Fixed`), and many keep a project-specific
block — a fenced `### App Store release notes` section, an `### Internal` section —
that you should populate too, not skip.

Group by what the change _does for a user_, not by commit. Several commits routinely
collapse into one entry, and a `refactor:` that no user can perceive belongs in an
internal section or nowhere. Say what the feature is _for_, not what the diff did:
the reason a check exists is more useful than the fact that it exists.

## 4. Fill every App Store field

Write all of them, not just the ones that are currently empty — but "all" means the fields
the release actually needs. `promotional_text.txt` and the URL files are genuinely
optional, and a **first** version must not carry release notes at all (Apple rejects a
What's New on 1.0). The audit distinguishes these: `MISSING` gates the release, `unset` is
just telling you the field is empty.

**"First" is per platform, and the changelog cannot see that.** One repo ships a Mac and
an iOS build from one target and one `CHANGELOG.md`, so the first _iOS_ version can be
1.8.1 with fourteen entries above it. The audit reads the changelog, finds a previous
release, and gates on a `MISSING WHAT'S NEW` that Apple will not accept if you write it.
Pass `--first-release` for that tree. Nothing offline can tell the two cases apart — the
sidecar records the platform but not whether the platform has shipped before — so this
one is yours to assert. `app_store_connect_list_versions --platform IOS` settles it: one
version and no `READY_FOR_SALE` among them means it is the first.

In a metadata tree, each field is its own file under `<root>/<locale>/` (the audit
header tells you the root; `fastlane/metadata/` or `Listing/` by default):
`release_notes.txt` (What's New), `promotional_text.txt`, `description.txt`,
`keywords.txt`, `subtitle.txt`, `name.txt`, and `marketing_url.txt` /
`support_url.txt` / `privacy_url.txt`. Write the exact copy
and nothing else — no headings, no character-count annotations, no surrounding prose.
The file content is pushed verbatim, so anything extra ships to customers. To leave a
field alone, delete its file; an empty file means "clear this field", and apply refuses
it unless you pass `allowClear: true`.

If the tree has more than one locale, the release notes you just wrote apply to all of
them, and the other locales are still carrying the _previous_ version's copy. You cannot
translate them yourself to a standard worth shipping — say which locales are now stale and
let the user decide, rather than leaving it silent or machine-translating it.

In a single markdown doc, order the sections as App Store Connect does — What's New,
promotional text, description, keywords, subtitle — so it can be pasted top to bottom.

- **What's New** — lead with the single headline change; customers skim one line and
  stop. Short bulleted tail for the rest. It is not the changelog.
- **Promotional text** — the _only_ field editable without a new submission. Spend it
  on what is true right now (the newest feature), not an evergreen restatement of the
  pitch.
- **Description** — for a human deciding whether to tap Get. Not indexed, so stuffing
  keywords into it is wasted.
- **Keywords** — 100 chars, comma separated, no space after commas, singular only.
  Competitor trademarks are a genuine review risk and a genuine traffic win; that
  tradeoff is the user's call, so ask rather than deciding for them.
- **Subtitle** — 30 chars, heavily indexed. Add searchable words the name doesn't
  already have.

## 5. Don't write like a machine

Store copy is read by customers and by a reviewer. The tell that reads as
machine-written is the **em dash in prose** — the audit lists every one. Reword them;
swapping in a hyphen keeps the same tell. A comma, a colon, a parenthetical, or two
sentences all work, and the sentence usually gets better:

- `preview objects — from a fast interface` → `preview objects from a fast interface`
- `never runs them — it is sandboxed — so they are` → `never runs them: it is sandboxed, so they are`
- `Pay once — no subscription — and Pro unlocks` → `Pay once, with no subscription, and Pro unlocks`

An em dash used as a **bullet label separator** (`• Object Browser — Navigate your
buckets…`) is formatting, not voice, and is conventional in store listings. The audit
does not flag those; leave them unless the user asks otherwise.

**Screenshot captions are exempt too**, and the audit no longer scans the screenshot
config. They are short label-like fragments where a dash reads as formatting, and the
cost of "fixing" one is out of all proportion: it invalidates the goldens and forces a
full recapture plus a re-upload of a screenshot set that was already complete. The
check exists to catch machine-sounding _prose_ — description, release notes, promo
text, subtitle. Hold that line there.

**What is worth checking in the screenshot config is whether the app can reach what the
picture shows.** This is content, not voice, and no exemption covers it. A staging
harness drives the app by setting view state directly rather than by tapping through it,
so it will cheerfully photograph a screen whose only entry point is behind an
`#if os(macOS)` — and the store page then sells a feature that platform does not have.
That is a review risk and a refund risk, and it is invisible in the config, in the
goldens and in the diff, because the capture is real. It bites hardest when one app
ships two platforms from one target and the screenshot configs were cloned from each
other.

So when a repo has more than one screenshot config, take each screen id and find the
thing that _opens_ it — the toolbar item, the menu entry, the context-menu button — and
check that it is not compiled out on that platform. Grep the entry point, not the sheet:
the sheet is usually cross-platform and still present in the binary as dead code, so
`strings` on the artifact proves nothing either way. Driving the built app in a simulator
is the check that actually settles it: through Xcode's MCP, launch without the staging
arguments and tap from the first screen to the entry point, reading each step's
accessibility hierarchy rather than the thumbnail. The appshot skill's iOS reference
(_Looking at one stage_) has the session setup.

**A family image restates the listing's cross-device promises in six words, and those
drift first.** A target shipping Mac and iOS may have a `Screenshots/family.config.json`
(appshot `compose family`): one image with the app on a Mac and an iPhone, captioned with
exactly the claims the description makes at length: what syncs, what Pro covers, which
devices. The audit lists those captions under FAMILY IMAGES, per locale. It judges nothing,
because a caption paraphrases rather than quotes. So read each against this release's
description. The failure is a description edit that narrows a promise (sync moving behind
Pro, a device dropped) while the image still makes the old one. Measured on Balise: the
description said the library reaches the iPhone "with Pro", and a caption written without
reading it said it simply syncs.

**An app preview is cut from the same captures, and goes stale with them.** A screenshot
config with a `videos[]` entry (appshot `compose video`) renders App Store previews
(`outputs.preview`) and promos, usually `--from-stills`: from the very captures the
screenshots come from, with a hook and captions on top. Both checks above carry over. A UI
change that makes the screenshots stale makes the preview stale too, and nothing on the
store will say so. And the hook and captions are short claims like a family caption, so
read them against this release's description. The audit lists each video's hook,
captions and card under VIDEOS, and flags a render older than the latest capture of a
screen it shows; it reads file times next to the config, so a fresh clone with no render
says "not rendered here" instead. The `appshot-video` skill covers re-rendering one and
reviewing it from its contact sheet without watching it.

Also keep hardcoded prices out of copy where you can — a `$4.99` in the description is
wrong in most storefronts.

## 6. Verify, then stop

Re-run the audit. Every field in every locale must be inside its limit, nothing `MISSING`,
no prose em dashes. Report the final counts, because "3,905 / 4,000" tells the user
something useful that "done" does not: there is no room left for the next feature.

Say where things stand against the live listing. "Local and live now agree" and "local
is ahead, pending a push" are different states, and only the first is done: push the
listing (§1) unless a conflict or a block stopped you, and say which one if so. Commit the
tree and `.listing.json` with the copy.

If the project generates its screenshots from a config, that config — not the doc —
is the source of truth for the taglines baked into the images. Changing a tagline
there means the PNGs are now stale; **say so**, since regenerating them is a separate
step the user has to run. The `appshot-screenshot-pipeline` skill covers actually
regenerating them. A family image with a slot in the Mac config's `screens[]` is
composed into the Mac set's `appstore/` directory with the rest, numbered by its slot.

**The pictures go stale with no caption changing at all, and this is the one that slips.**
A new version starts with the previous version's placements copied onto it, so a release
whose UI changed goes to review with the old screenshots, and the page looks complete. The
audit cannot see the store, so it reports the next best thing: under SCREENSHOTS, `! the
goldens changed`, with each commit that moved a platform's goldens since the last release
was cut (and any golden edit not committed yet). When it says so, treat it as part of the
release, not a follow-up: compose the store set from the goldens (`appshot compose appstore
--source <platform>/golden`; `source/` in a given checkout may be older than the accepted
baseline), then `list_placements` on each version localization, and replace what is placed
**before** the version is submitted. Once it is `WAITING_FOR_REVIEW` it takes no new media,
and the only ways back are withdrawing it or an item-only submission after release. Cadence
1.12.0 went to review on 2026-11-17 with 1.11's iPhone and iPad screenshots: its goldens had
been re-accepted for the new library bar the day before, the website already showed them,
and every other check was clean. An app preview cut `--from-stills` from those captures is
stale the same way.

**Store media lives in the App Asset Library** (API 4.5.1, which deprecated screenshot and
preview sets). Each image or video is uploaded once into the app's library, then _placed_
on a localization under a placement type and a placement group (the device family).
`app_store_connect_list_placements` on each version localization is the view of what the
page carries, in order and with the file behind each placement: use it to tell whether
the version has a complete set (an incomplete one blocks submission, and nothing in this
audit can see it) and whether what is placed is the current render. The set-based reads
(`list_screenshot_sets`, `list_preview_sets`) still answer, but they cannot see iPhone
Duo or the creative assets.

What reaches the store goes through `app_store_connect_upload_library_asset`, which
uploads, waits for processing and places in one call, or through `create_placement` for an
asset already in the library. That needs no go-ahead when the goldens or the render
changed for this release. A version in
`PREPARE_FOR_SUBMISSION` takes any processed asset; a **live** version's localization takes
only an `APPROVED` one, and Apple answers anything else `409
ENTITY_ERROR.RELATIONSHIP.INVALID`, "The asset must be in the APPROVED state because the
parent is already approved". Five things that cost time when missed:

- **A placement group holds at most 10 screenshots**, and a new version starts with the
  previous version's placements copied onto it. Replacing a set means
  `delete_placement` on the old ones before the new ones fit (the old images stay in the
  library). Then `list_placements` with `sort=placementGroupPosition`, and
  `reorder_placements` if the order is not the store order. It orders one placement type
  at a time: pass the screenshots only, never the group's app preview with them, and never
  delete the preview to get an order through.
- **Processing takes from seconds to several minutes**, a large creative asset the
  longest. An upload that returns `stillProcessing` succeeded and was not placed: poll
  `get_library_asset` until `stillProcessing` is gone (the asset then has its file and a
  `specId`; `state` alone has read `COMPLETE` before that), then call `create_placement`.
  Never re-upload it. The default `waitSeconds` (40) stays under a 60 s MCP client
  timeout; a client timeout is not a failure, the server has already committed the bytes.
- **New media for a live page, without a new version.** Once the app has an approved
  version, upload the asset without placing it, send it to review alone with
  `submit_items_for_review` (`assetIds`; `dryRun` first, and only when the user asks: it
  goes to Apple), wait for `APPROVED`, then place it on the live localization. Apple
  allows one such item-only submission per platform under review, beside the version's.
  Screenshots for a product page optimization test go on the treatment localizations
  `create_experiment` returns, and reach review with the test (`experimentIds`), never on
  their own: Apple reviews a placed asset with what it is placed on.
- **Creative assets** (iOS 27 and iPadOS 27): one `PRODUCT_PAGE_HEADER_ASSET` and one
  `APP_STORE_SEARCH_RESULTS_ASSET` per localization, group `DEFAULT_PROFILE`, category
  `CREATIVE_ASSETS`. A project composing them keeps them beside its screenshots (an appshot
  family config with an `area`, e.g. `Screenshots/creative/<locale>/`), and they go stale
  with the same captures and theme. Before composing or reviewing one, read
  `references/asset-best-practices.md`: Apple's content rules for every asset, the
  specs, and the measured art safe areas, which hold the focal point and are not a frame
  to shrink the art into.
- **Device families come from `get_asset_specs`**, not from memory. iPhone Duo
  (`IPHONE_DUO_PROFILE`) exists only there, and the upload checks the spec App Store
  Connect matched against the group before placing.

An app preview is placed the same way, with placement type `APP_PREVIEW` (up to three per
device family and locale, 15 to 30 s each). Previews are optional, so a missing one never
blocks submission; when one was re-rendered for this release, upload it.

## What needs a go-ahead, and what does not

None of these need asking. Do them as the release needs them and report them:

- starting the next version (§1: bump, split the changelog, create the draft version)
- committing: the bump, the CHANGELOG, the listing tree and its sidecar, as separate
  commits in the repo's own style, staging named paths only
- tagging `v<version>` at the commit a submitted or shipped build was cut from, when the
  tag is missing
- pushing the listing with `apply_listing`, after a clean dry run
- uploading store media, and archiving and uploading a build (§7)

Three things stay with the user, because each hands something to Apple or to customers:
**submitting for review** (`submit_version_for_review`, `submit_items_for_review`, and
submitting an experiment), **releasing** a version held for manual release, and
**repricing** an in-app purchase. Bring the release to the edge of each, with the dry run
done, and ask. `git push` is not on the list above either: commit locally and say the
commits are not pushed.

## 7. Cutting the build and submitting

Archiving, exporting, validating and uploading need no go-ahead (see above): a build that
reached TestFlight costs a build number and nothing else. Handing the version to Apple
does. Submit only on an explicit "submit it" / "ship it", never as the natural next step
after the copy is clean.

### Check a build actually exists before promising anything

```
app_store_connect_list_builds { appId, limit: 5 }
```

**A build number in a commit message or in `CURRENT_PROJECT_VERSION` is not a build.**
A repo can carry `chore: bump version to 1.4.1 (build 99)`, have `CURRENT_PROJECT_VERSION
= 99` in the pbxproj, and have nothing newer than build 92 on App Store Connect, because
nobody ran the archive. `list_builds` is the only source of truth. Check it before you
tell anyone submission is one call away.

### The binary has to match the metadata you just pushed

A build that predates today's UI work will contradict the screenshots you uploaded for
the same version. If a screenshot shows a price-free "Unlock Pro" button and the newest
uploaded build still contains a `?? "$4.99"` fallback, submitting that build ships a
binary its own store page misrepresents. After archiving, check the artifact rather than
trusting the diff:

```bash
BIN=build/App.xcarchive/Products/Applications/App.app/Contents/MacOS/App
strings "$BIN" | grep -c 'Unlock Pro'   # the new string is in
strings "$BIN" | grep '4\.99'           # the old one is gone (expect no output)
```

### If the app syncs with CloudKit, deploy the schema before archiving

**A new SwiftData/Core Data field does not reach Production on its own.**
`NSPersistentCloudKitContainer` creates record types and fields in the **Development**
environment only — it has no ability to alter Production and it does not report that it
did nothing. Ship a build using a field that Production has never heard of and the app
saves it locally, syncs every other field, and drops that one silently. Nothing surfaces
to the user: the record arrives on the second device with the attribute at its default.

This bites on the first model change _after_ the first ship, because a TestFlight build is
what creates Production in the first place. Before archiving:

1. Run a **Debug** build once, so a client actually writes the field and it appears in the
   Console. There is nothing to deploy until one has.
2. CloudKit Console ▸ the container ▸ **Deploy Schema Changes**, Development → Production.

Production is additive-only, forever: a new record type or a new optional/defaulted
attribute is fine, removing or renaming or retyping one is not — a rename is an add plus a
dead field. So every added attribute needs a default that means "as it was before", which
is also what makes old clients safe. They ignore a field they have never heard of, and
records they write arrive with it absent and pick up that default.

The Console is not the only way to do step 2. `@mgcrea/mcp-cloudkit` — a separate server
from this one, with its own token, because CloudKit's schema API has nothing to do with
App Store Connect's — covers the same ground scriptably: `cloudkit_list_record_types`
confirms a field actually reached Development, `cloudkit_diff_schema` shows what deploying
would change, and `cloudkit_deploy_schema` fetches that diff before promoting it, which is
the Console's safety property carried through rather than skipped. Reach for the Console
when it is a one-off; reach for the server when this needs to happen unattended or you want
the diff in a transcript.

Grep the diff for `@Model` / `NSManagedObject` changes since the last shipped tag before
deciding this does not apply.

### Credentials

An ASC API key is usually already on the machine, in one of two places:

- `~/.config/appstore-connect/config.json` — `{keyId, issuerId, p8Path}`
- the MCP server's own env in `.mcp.json` — `APP_STORE_CONNECT_KEY_ID`,
  `APP_STORE_CONNECT_ISSUER_ID`, `APP_STORE_CONNECT_P8_PATH`

The MCP holds those internally and exposes no upload-build tool, so uploading is a shell
job with `altool`. `altool` does **not** take a path to the key: it takes the key id and
searches `./private_keys`, `~/private_keys`, `~/.private_keys`, and
`~/.appstoreconnect/private_keys`. A key stored anywhere else has to be copied into one of
those first. **Say that you copied a private key, and offer to remove the copy afterwards**
— duplicating a credential is a side effect the user did not ask for, even when it is the
only way the tool works.

### Archive, export, validate, upload

```bash
xcodebuild -project App.xcodeproj -scheme App -configuration Release \
  -destination 'platform=macOS' -archivePath build/App.xcarchive archive

xcodebuild -exportArchive -archivePath build/App.xcarchive \
  -exportOptionsPlist exportOptions.plist -exportPath build/export

xcrun altool --validate-app -f build/export/App.pkg -t macos \
  --apiKey <KEY_ID> --apiIssuer <ISSUER_ID>          # do this first, it is free
xcrun altool --upload-app  -f build/export/App.pkg -t macos \
  --apiKey <KEY_ID> --apiIssuer <ISSUER_ID>
```

**Those are the macOS incantations, and every one of them changes for iOS**: the
destination is `generic/platform=iOS`, the artifact is a `.ipa` rather than a `.pkg`, and
`altool` wants `-t ios`. A universal app ships _two_ builds from one source tree, and they
are separate uploads, separate `processingState`s and separate versions on App Store
Connect. Give them their own archive paths — one `-archivePath` used twice silently
overwrites the first archive with the second.

Check the repo first, though. A project that already ships both platforms usually has
this wired: `make export-mac` / `make export-ios`, or a `Scripts/` helper. Use it rather
than retyping the commands, because it already knows the export options plist, the
derived-data split and the artifact names.

`exportOptions.plist` needs `method = app-store-connect` (older Xcode called it
`app-store`), the `teamID`, and `manageAppVersionAndBuildNumber = false` — leave that true
and Xcode silently renumbers the build out from under you.

Always `--validate-app` before `--upload-app`. It catches signing, entitlement, and
Info.plist problems in seconds, against a failed upload that costs a full round trip.

### Attach and submit

Apple does not register the build immediately — `list_builds` returns nothing for a few
minutes after `UPLOAD SUCCEEDED`. Poll on a timer rather than in a tight loop, and wait
for `processingState: VALID`.

```
app_store_connect_set_version_build         { versionId, buildId }
app_store_connect_submit_version_for_review { versionId, dryRun: true, confirm: true }
app_store_connect_submit_version_for_review { versionId, confirm: true }
```

The version must be `PREPARE_FOR_SUBMISSION`, or back after a rejection: `DEVELOPER_REJECTED`
(you withdrew it), `REJECTED` or `METADATA_REJECTED` (App Review sent it back) or
`INVALID_BINARY`. After an App Review rejection, swap the build with `set_version_build`
and resubmit; there is no need to create a new version. The build must be `VALID`, unexpired, and carry the same version string. Everything Apple requires —
screenshots, age rating (including the questions Apple added in 2026, which
`release-appstore-version` §1 reads and answers), export compliance, review details — must
already be in place, and
**`dryRun` is how you find out what is not.** Apple only adjudicates readiness when the
version is added to a submission, so the dry run goes that far and stops before handing
anything over, reporting every missing item: an unset primary category, unanswered export
compliance on the build, unpublished app privacy, missing pricing. Run it. Checking the
requirements one tool at a time reads a fraction of what it returns, and a real submit
without it fails naming no cause.

The cost is that staging the version moves it to `READY_FOR_REVIEW`, which is not a
submittable state and also freezes the build — `set_version_build` refuses it, for attach
and detach alike. Re-running without `dryRun` finishes that same submission. If the
preflight says rebuild first, `app_store_connect_remove_version_from_submission` is the way
back to `PREPARE_FOR_SUBMISSION`; `cancel_review_submission` cannot do it, because the
draft has never been with Apple.

**Before cancelling a submission already with Apple, run `cancel_review_submission` with
`dryRun: true`.** A cancel removes every item on the submission, not just the version, and
resubmitting the version brings none of them back. The dry run lists each other item with
`restoredBy`. Asset packs (`backgroundAssetVersion`) are `api`, because
`submit_version_for_review` re-adds the app's pending asset-pack versions and reports each one
under `assetPacks`. A first non-consumable IAP, subscriptions and in-app events are `webUi`:
re-add them by hand in the version page's **Add for Review** panel. Tell the user which
`webUi` items a cancel will strip before doing it.

**Create versions with `releaseType: AFTER_APPROVAL` unless the user asks to hold the
release.** Apple then ships the version the moment review passes, and nothing waits on a
button someone has to remember to press:

```
app_store_connect_create_version { appId, versionString, platform, releaseType: "AFTER_APPROVAL" }
app_store_connect_update_version { versionId, releaseType: "AFTER_APPROVAL" }
```

`create_version` already defaults to `AFTER_APPROVAL` when the field is omitted, so what
actually produces a `MANUAL` version is something setting it explicitly — a `Scripts/`
release helper, a fastlane lane, or an older habit. Check that path when versions keep
landing in `PENDING_DEVELOPER_RELEASE`. An existing version can be flipped with
`update_version` while it is still `PREPARE_FOR_SUBMISSION`.

Reach for `MANUAL` only when the release moment is itself the point: a launch tied to an
announcement, or a coordinated push across several apps. For a dated launch prefer
`SCHEDULED` with an `earliestReleaseDate`, which expresses the intent without depending on
anyone being at a keyboard.

Approval is not release for those. A `MANUAL` version sits in `PENDING_DEVELOPER_RELEASE`
until someone releases it, and versions parked there are easy to forget across several
apps — which is why it is no longer the default.

### Release

```
app_store_connect_release_version { versionId, confirm: true }
```

Only for a version already in `PENDING_DEVELOPER_RELEASE` — `AFTER_APPROVAL` and
`SCHEDULED` versions release themselves, and there is nothing to press. The state flips to
`READY_FOR_SALE` a moment after the request, so re-read it with `list_versions` rather than
trusting the response.

**Ask before pressing release, every time.** A version only sits in
`PENDING_DEVELOPER_RELEASE` because someone chose `MANUAL` for it, so releasing it without
being asked in this turn overrides that choice. It is also effectively irreversible:
pulling a released version means removing the app from sale. This step stays manual even
though `AFTER_APPROVAL` is the default everywhere else.

### Submitting from a dirty tree

A shipped build that corresponds to no commit cannot be reproduced or bisected later, so
commit this release's own changes before archiving: the bump, the CHANGELOG, the listing.
Changes in the tree that someone else made are not yours to commit. Say they are there,
and that the build will include them. Where the repo has a `Scripts/releaseVersion.sh`-style
helper that commits and tags, use it rather than doing those steps by hand.

### If the release also changes price

IAP repricing is `app_store_connect_set_in_app_purchase_price`, and it **replaces the whole
price schedule** — read `get_iap_price_schedule` first so you know what you are dropping.
Price points are per-territory ids from `list_iap_price_points`; every other territory is
derived from the base one.

The trap is ordering, not mechanics. If any live screenshot has a price baked into the
image, repricing before the new build is **released** makes the store page advertise one
price and charge another, for the whole review period. Reprice after the new version is
live, and hold any website price edits until the same moment.
