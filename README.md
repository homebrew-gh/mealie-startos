<p align="center">
  <img src="icon.svg" alt="Mealie Logo" width="21%">
</p>

# Mealie on StartOS

> **Upstream docs:** <https://docs.mealie.io/>
>
> Everything not listed in this document should behave the same as upstream
> Mealie. If a feature, setting, or behavior is not mentioned here, the upstream
> documentation is accurate and fully applicable.

[Mealie](https://github.com/mealie-recipes/mealie) is a self-hosted recipe manager, meal planner and shopping list with a REST API. This repository packages the stock upstream image for [StartOS](https://github.com/Start9Labs/start-os) 0.4. It does not fork or patch Mealie.

## Installing

This is a community package. It is not in the Start9 marketplace and is not made or endorsed by Start9 or by the Mealie project.

1. Download the `.s9pk` for your server from the [latest release](https://github.com/homebrew-gh/mealie-startos/releases/latest): `mealie_x86_64.s9pk` for most PCs and mini PCs, `mealie_aarch64.s9pk` for ARM boards such as a Raspberry Pi. Check its SHA-256 against the one in the release notes if you like.
2. In StartOS, go to **System → Sideload** and upload it.
   - StartOS warns that the package is signed by a key it doesn't trust yet, because it only trusts Start9's keys out of the box. Releases are signed with this key, also in [`signing-key.pub.pem`](signing-key.pub.pem):

     ```
     -----BEGIN PUBLIC KEY-----
     MCowBQYDK2VwAyEAfk8NtBnWK/oUz24B1d4EkepQmcD/JXOEbp08T+N3nf0=
     -----END PUBLIC KEY-----
     ```

     Its SHA-256 fingerprint (of the DER public key) is `61e79d25440a813056a0873c10205712f62313c6f2c4d9d90af4797f6a9c0d03`. Under **Signed by**, open the key, check that it matches, give it a label and trust it for **packages** (not for StartOS updates). Later releases then install without the warning. You can also add it under **System → Trusted Keys → Add key**.

3. Start Mealie and follow its **Instructions** tab, which is the same as [`instructions.md`](instructions.md): first login, AI provider setup, and the optional AI connector for Claude and other assistants.

To update, sideload the newer release over the installed one. Your data stays. StartOS doesn't check this repository for updates, so watch its releases on GitHub.

Requires StartOS 0.4. Mealie's first start takes a minute or two while it sets up its database.

## Companion Android app

[YesChef](https://github.com/homebrew-gh/yeschef) is a native, offline-first Android app for Mealie (phone and tablet) by the same author: shopping lists sorted by aisle, cookbook chapters, focused cook mode with range and checkpoint timers, whole-meal cooking timelines, and spoken cook notes. It works with any Mealie server and is a good fit for this package over the StartOS WireGuard VPN. Its cookbook chapters and filters use the same category and tag scheme that the AI connector applies (see below).

## Image and container runtime

| Property      | Value                                                                                   |
| ------------- | --------------------------------------------------------------------------------------- |
| Image         | `ghcr.io/mealie-recipes/mealie` (upstream, unmodified)                                  |
| Architectures | x86_64, aarch64                                                                         |
| Entrypoint    | upstream `/app/run.sh` (starts as root, `chown -R 911:911 /app`, drops to 911 via gosu) |
| Port          | 9000 (HTTP; web UI and API)                                                             |

## Volumes

| Volume    | Mount point              | Contents                                                                                                               |
| --------- | ------------------------ | ---------------------------------------------------------------------------------------------------------------------- |
| `main`    | `/app/data`              | SQLite `mealie.db`, recipe images, user files, Mealie's own backup zips, generated `.secret` / `.session_secret`       |
| `startos` | (not mounted)            | `store.json`: primary URL, time zone, sign-up toggle, AI connector settings (enabled, Mealie API token, password, URL) |
| `mcp`     | `/data` (connector only) | `oauth-state.json`: the connector's registered OAuth clients and hashed tokens                                         |

The `main` volume is mounted at its root, not a subpath, so the entrypoint's `chown` works inside the subcontainer.

## Configuration

Mealie is configured only through environment variables built in `startos/main.ts`:

| Variable       | Source                                                                              |
| -------------- | ----------------------------------------------------------------------------------- |
| `DB_ENGINE`    | always `sqlite`                                                                     |
| `API_PORT`     | always `9000`                                                                       |
| `BASE_URL`     | **Set Primary URL** action, else the best usable interface address; omitted if none |
| `TZ`           | **Set Time Zone** action, default `UTC`                                             |
| `ALLOW_SIGNUP` | **Enable / Disable Open Sign-up** action, default `false`                           |

AI providers (OpenAI-compatible key, base URL, model) are **not** package config. Mealie moved them from `OPENAI_*` env vars into per-group database settings (Group Settings → AI), so the package does not expose them. They are backed up with the database.

## Network interfaces

`webui` on host `main`, type `ui`, port 9000, serves the web app at `/`, the API at `/api` and OpenAPI docs at `/docs`. StartOS publishes it on LAN (including the WireGuard VPN), and on Tor or a domain if the user adds them. API clients over HTTPS must trust the StartOS Root CA. The AI connector has its own interface, described below.

## AI connector (MCP)

Optional second daemon, started only when **Configure AI Connector** has it enabled with a Mealie API token and password **and** a public HTTPS URL is set (**Set AI Connector URL**, limited to public domains with TLS on the `mcp` interface). Source in `mcp/`.

- Interface `mcp` on host `mcp` (type `api`, port 8000, path `/mcp`), separate from Mealie's host so it can be public alone.
- Streamable HTTP, stateless, at `POST /mcp`.
- Its own OAuth 2.1 authorization server (via the SDK's `mcpAuthRouter`): RFC 8414 + RFC 9728 metadata, Dynamic Client Registration, PKCE S256, rotating refresh tokens (90 days), 1-hour access tokens bound to the `/mcp` resource. Approval is a password page; 5 failures in 15 minutes locks it. Built for claude.ai, Grok, and other remote OAuth MCP clients that need DCR (or CIMD) and call from the cloud.
- Calls Mealie at `http://127.0.0.1:9000/api` with the configured API token.
- Tools: `search_recipes`, `get_recipe`, `import_recipe_from_url`, `create_recipe`, `update_recipe`, `delete_recipe`, `set_recipe_image`, `parse_recipe_ingredients`, `set_ingredient_food`, `parse_ingredients`, `list_organizers`, `mark_cooked`, `log_recipe_change`, `list_cook_notes`, `list_eaten_meals`, `list_meal_plan`, `add_meal_plan_entry`, `remove_meal_plan_entry`, `list_shopping_lists`, `get_shopping_list`, `create_shopping_list`, `add_shopping_list_items`, `add_recipe_to_shopping_list`, `add_meal_plan_to_shopping_list`, `clear_shopping_list`, `set_shopping_item_checked`, `set_shopping_item_store_section`, `remove_shopping_item`, `list_store_sections`, `set_food_store_section`, `set_food_on_hand`, `list_foods`, `update_food`, `find_duplicate_foods`, `merge_foods`, `delete_food`.
- Ingredient parsing: recipes created, imported or given new ingredients through the connector are run through Mealie's parser (`POST /api/parser/ingredients`, `openai` first, falling back to `nlp`) and linked to foods and units, creating missing ones. Lines that list several foods ("salt and pepper, to taste") are first split into one line per food sharing the note (`mcp/src/split.ts`); quantity-led lines, parenthesised lines and foods with "and" in their name (half and half, mac and cheese) are not split. Mealie's parser moves alternatives ("fresh or frozen", "or broth") from the note into `substitutions`, which don't show in the ingredient's text, so the connector puts that wording back in the note. Store sections are Mealie labels on foods; shopping items inherit them, which is what sorts a list by aisle.
- Organizing: `create_recipe` and `update_recipe` take category, tag, and kitchen `tools` (equipment) names, resolved against `/api/organizers/categories`, `/api/organizers/tags`, and `/api/organizers/tools` and created when missing, plus optional `rating` (0–5). Server-level MCP `instructions` carry the organizing and meal-planning conventions upfront. Tool descriptions carry the scheme the YesChef app uses: one category per recipe as its chapter (Mains, Sides, Soups & Salads, Breakfast, Desserts, Baking, Starters & Snacks, Drinks, Sauces & Basics), tags for protein and cooking style. `mark_cooked` adds a timeline event, updates the household's last-made date (`PATCH /api/recipes/{slug}/last-made`), and optionally sets `rating`. `get_shopping_list` includes each item's source `recipes` and the list's `sectionOrder`; `list_meal_plan` and `add_meal_plan_entry` report whether planned recipes have cook times set. `list_cook_notes` reads `comment` events with a message from `GET /api/recipes/timeline/events` (newest first, filtered by date and recipe in the connector), grouped by day and recipe: the "Cook notes" entries the YesChef app saves from cook mode, plus "I made this" comments. Each group reports `status: "pending" | "reviewed"` depending on whether a newer `"Recipe updated"` timeline entry exists (written via `update_recipe`'s optional `changeSummary` or `log_recipe_change`), and `onlyPending: true` skips already-reviewed cooks. Day boundaries use the box time zone (`TZ`, from **Set Time Zone**, also passed to the connector).
- Eaten meals: `list_eaten_meals` reads what the YesChef app logs with **I ate this**: one `info` timeline event per dish with the subject `Ate this` and a message like `1.5 servings for dinner on 2026-12-27` (`mcp/src/eaten.ts`; the day comes from the message, not the timestamp, so the box's time zone doesn't matter). It returns each day per person with the servings eaten, nutrition for those servings from the recipe's current per-serving values, day totals, and `incomplete` for dishes lacking a value. Nothing is stored outside Mealie, and these events don't show up in `list_cook_notes`.
- Meals: tool descriptions tell assistants to keep a main and its sides as separate recipes (sides in the Sides category) and to plan them under the same date and meal, which the YesChef app cooks as one timeline from each recipe's prep and cook times. `create_recipe` and `update_recipe` take ISO 8601 `prepTime`, `cookTime` and `totalTime` and store them with a PATCH as Mealie's text (`"1 hour 30 minutes"`, with `cookTime` mapped to `performTime`, and `PT0M` stored as `"0 minutes"`, since Mealie's JSON import drops them).
- Fuzzy food matches & aliases (`mcp/src/foodMatch.ts`): Mealie's parser links a line to the closest existing food, so "1 oz simple syrup" can come back as "maple syrup" or "1 cup peanut butter" as "butter". The connector validates each match against the food's name, plural, abbreviation and aliases using normalized singular/hyphenated keys and head-noun checks (accepting safe qualifiers such as "unsalted butter" -> "butter" while rejecting "peanut butter" -> "butter" or "chicken broth" -> "chicken"), strips leading prep/size words ("large finely chopped yellow onions" -> "yellow onions"), and resolves against the full food catalog before creating a new food. Parse results list rematches under `rematchedFoods`; `parse_ingredients` shows `parserMatchedInstead`. `add_shopping_list_items` also matches items against existing Mealie foods (without creating new foods) so manually added groceries inherit their store sections automatically.
- Parallel saves: creating a tag, category, food or unit that a parallel call has just created reuses the existing one instead of failing. After `create_recipe` has saved the recipe, later steps (times, nutrition, notes, organizers, parsing) report `warnings` instead of failing the call, and `create_recipe` refuses a name that already exists unless `allowDuplicateName` is set, so a retry can't leave an "(1)" copy. `create_recipe` also takes `notes`.
- Ingredient subheadings: `create_recipe` and `update_recipe` take `{section, ingredients}` entries in `ingredients` alongside plain lines; the section is saved as Mealie's `title` on the first ingredient of the group (Mealie's ingredient section header). `create_recipe` sets the titles with a `PATCH` after the JSON import, which has no sections. The parser keeps a line's title on its first piece.
- Structured instructions and `referenceId` preservation: `create_recipe` and `update_recipe` expose `instructions` as a direct object schema `{text, title?, summary?, ingredients?: number[]}` (avoiding `anyOf` unions that some MCP clients flatten to plain strings), writing Mealie's step `title` (section heading), `summary` (short label for YesChef timers and cook notes), and `ingredientReferences` (from 0-based ingredient indexes, so YesChef's cook-mode "You'll need" box is exact), and guide agents to split phased or nested timings (e.g. covering/uncovering with foil or flipping) into separate sequential steps. Both tools validate out-of-range step ingredient indexes before creating or mutating a recipe, and blank ingredient lines are ignored during flattening so indexes stay aligned with Mealie. `update_recipe` preserves existing ingredient `referenceId`s and parsed fields for unchanged lines, parses a line again when it matches an ingredient's original text but the ingredient has since lost some of its words or changed amount (keeping the `referenceId`), prunes orphaned step references when ingredients are removed, and keeps numeric `recipeServings` in sync with `servings` text. Splitting a combined ingredient line during parsing (`salt and pepper`) propagates the new piece's `referenceId` to any step that referenced the original line.
- Food links, store sections, pantry staples, and completeness signals: `get_recipe`, `import_recipe_from_url`, `create_recipe`, and `update_recipe` return indexed ingredients `{index, section, text, food: {id, name}, storeSection}`, structured `instructions`, deduplicated `unlabeledFoods` (linked foods with no store section yet), and `gaps` (missing category, prep/cook time, image, nutrition, unlinked/unlabeled foods, or step-ingredient links). `create_recipe` and `update_recipe` also accept optional `storeSections: [{section, foods}]` to assign store sections to newly linked recipe foods in the same call (matching only foods linked on the recipe so no orphan foods are created). `parse_recipe_ingredients` also reports `rematchedFoods` and `unlabeledFoods`. Products named with a prep word ("crushed tomatoes", "diced tomatoes", "whole peeled tomatoes", "crushed red pepper flakes") keep that word, so the parser's link to the fresh food is replaced unless the line says "fresh". `set_ingredient_food` links ingredients (by index) to a named food or food id without the parser, creating the food if needed; it only changes already-parsed lines. Mealie builds an ingredient's text from quantity, unit, food and note, so words of the old food name the new food lacks ("frozen" from "frozen strawberries" -> "strawberry") are moved into the note (`movedToNote`); an optional `note` per change sets the note instead. `list_foods` pages `/api/foods` (optional `search`, `unlabeledOnly`, `onHandOnly`, `unusedOnly`, `includeUsage`) with each food's id, store section (its label), aliases, and household `onHand` flag. `set_food_store_section` accepts either one aisle (`foods` + `section`) or a multi-aisle batch (`sections: [{section, foods}]`), reporting per food whether it `matched` an existing food or `created` one and its previous section. `set_food_on_hand` (and `update_food`'s `onHand` parameter) toggle Mealie's native household "On Hand" flag (`householdsWithIngredientFood`), which causes Mealie to automatically skip pantry staples such as water or salt when adding recipes or meal plans to a shopping list; `add_recipe_to_shopping_list` and `add_meal_plan_to_shopping_list` also accept per-call `skipFoods` (filtering out both `skipFoods` and On Hand foods before sending `recipeIngredients`).
- Images: `set_recipe_image` takes `imageUrl` (Mealie downloads it, `POST /api/recipes/{slug}/image`) or `imageBase64` plus `format` (multipart upload, `PUT /api/recipes/{slug}/image`), or `images: [{slug, imageUrl}]` for a batch (three at a time). It answers within about 40 seconds: images still downloading are reported `still_saving` and finish in the background. `get_recipe` returns `hasImage`.
- Merging & curating foods: `merge_foods` calls Mealie's `PUT /api/foods/merge` (`fromFood`, `toFood`) for each duplicate, which relinks recipe ingredients and shopping list items and deletes the duplicate; the kept food inherits a duplicate's store section if it has none, and by default (`addAsAlias: true`) saves each merged duplicate's name as an alias on the kept food so future imports match it automatically. `update_food` renames a food, updates `pluralName` or `aliases`, or sets its store section. `find_duplicate_foods` scans the catalog for likely duplicates (normalized plural/hyphen matches and qualifier variants). It reports how many recipes and shopping items each duplicate had (counted just before merging); ingredient text is never rewritten.
- Food cleanup: `delete_food` deletes a food only when no recipe (`GET /api/recipes?foods=<id>`) and no shopping list item uses it, and otherwise lists what still does. `search_recipes` takes `foods` (food ids).
- Nutrition: `create_recipe` and `update_recipe` take per-serving `nutrition` as numbers with friendly names (`calories`, `protein`, `carbs`, `fat`, `saturatedFat`, `transFat`, `unsaturatedFat`, `fiber`, `sugar`, `sodium`, `cholesterol`; kcal, mg for sodium and cholesterol, grams otherwise). They are merged into Mealie's `nutrition` fields (`proteinContent` and so on, stored as text) with a PATCH that also sets `settings.showNutrition`, so Mealie shows them. `get_recipe` returns them in the same `nutrition` shape, next to `prepTime`, `cookTime` and `totalTime`.
- Health check: `GET /healthz`.

## Actions

| Action                        | Purpose                                                |
| ----------------------------- | ------------------------------------------------------ |
| Set Primary URL               | `BASE_URL` for generated links; sets Open UI target    |
| Set Time Zone                 | `TZ`                                                   |
| Enable / Disable Open Sign-up | `ALLOW_SIGNUP`                                         |
| Configure AI Connector        | Connector on/off, Mealie API token, connector password |
| Set AI Connector URL          | Public HTTPS URL of the connector (`PUBLIC_URL`)       |

## Health checks

| Check         | Method                                                                                                                         |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Web Interface | HTTP GET `http://127.0.0.1:9000/api/app/about` (same as upstream `HEALTHCHECK`), 120 s grace period for first-start migrations |
| AI Connector  | HTTP GET `http://127.0.0.1:8000/healthz` (only when the connector runs)                                                        |

## Backups

`main`, `startos` and `mcp` volumes, excluding `.temp` and SQLite `-shm` files.

## First run

Upstream creates `changeme@example.com` / `MyPassword` as the first admin when the user table is empty, then shows its setup wizard on first login. The package does not change this; `instructions.md` tells the user to change it immediately.

## Building

```
npm ci
make            # x86 and arm .s9pk files
make x86        # one architecture
```

Requires `start-cli`, Docker with buildx, and Node 22. Sideload the resulting `.s9pk` from StartOS (System → Sideload).

CI: `.github/workflows/build.yml` builds both architectures on every pull request and on a manual run, and keeps the files as workflow artifacts for 14 days.

## Releasing

`.github/workflows/release.yml` releases the version in `startos/versions/current.ts` (`3.31.0:4` is tagged `v3.31.0_4`): it builds both architectures with Start9's shared release workflow, signs them with the `DEV_KEY` secret and attaches them to a GitHub Release with the release notes and SHA-256 hashes. It does not publish to any StartOS registry.

It runs when a change to `current.ts` lands on `main` and that version has no tag yet (it creates the tag itself), or when someone pushes a `v*` tag by hand (the tag must match `current.ts`).

It can also be run by hand: Actions → Release → Run workflow, on `main`. That releases `main`'s version, creating the tag if it doesn't exist. If the tag exists but has no GitHub Release (an earlier release failed partway), it releases that tag again. If the version is already released, it raises the package revision (`3.31.0:15` becomes `3.31.0:16`) with `.github/scripts/bump-mealie.mjs --revision`, commits that to `main` and releases it. The optional **Release notes** box sets the notes for that new revision; left empty, they say it is a rebuild with the latest packaging changes.

One-time setup: create a developer signing key and save it as the repository secret `DEV_KEY` (Settings → Secrets and variables → Actions). `start-cli init-key` makes one at `~/.startos/developer.key.pem`. Paste the whole file, including the `BEGIN` and `END` lines. Keep a copy offline: every release should be signed with the same key, because users trust it by its public key (`start-cli pubkey` prints it; it is published in `signing-key.pub.pem` and under Installing). If the key ever changes, update both.

To release: bump the version as in `UPDATING.md` in a pull request and merge it. Nothing else is needed.

### Automatic updates

`.github/workflows/auto-update.yml` runs daily (and on demand from the Actions tab). When `mealie-recipes/mealie` has a newer `vX.Y.Z` release than the image pinned in the manifest, it:

1. bumps the package on a branch `auto-update/mealie-vX.Y.Z` with `.github/scripts/bump-mealie.mjs` (the steps in `UPDATING.md`; new version `X.Y.Z:0`) and type-checks it,
2. tags that commit `vX.Y.Z_0` and runs Start9's release workflow on it,
3. only if the release succeeds, fast-forwards `main` to the released commit and deletes the branch.

It never releases a new **major** version on its own: it opens an issue instead, and a manual run with **Also release a new major version of Mealie** ticked releases it. If the build or release fails, it deletes the tag, leaves `main` unchanged and opens an issue; that version is skipped until the issue is closed. Pre-releases are ignored.

The automated path only checks that the package builds. It does not run Mealie, so the `UPDATING.md` checks of upstream behaviour are not automated.

## License

The packaging code in this repository is AGPL-3.0, the same license as Mealie. Mealie itself is © the Mealie contributors and is pulled unmodified from `ghcr.io/mealie-recipes/mealie`. See the [Mealie repository](https://github.com/mealie-recipes/mealie) for its license and authors.
