# Builds Wind for the Vault CDN into dist/.
# CI (.github/workflows/publish.yml) runs `make build` and publishes dist/ to
# builds.vaultlearninggames.org/fieldday/wind/<branch>/.
#
# NOTE: the old `build: run` target shelled out to `open ./index.html`, which
# cannot work on a CI runner. `build` now produces dist/ like jowilder/lakeland.

OUT := dist
BUNDLE := src/utils/ogdlog.bundle.js

# Repo files that aren't part of the game. jowilder/lakeland use `rsync -a` here;
# this uses tar instead so the build also runs on hosts without rsync installed.
EXCLUDES := --exclude=./.git --exclude=./.github --exclude=./.gitignore --exclude=.DS_Store \
	--exclude=./$(OUT) --exclude=./makefile --exclude=./Makefile --exclude=./readme.md \
	--exclude=./rsync-exclude --exclude=./node_modules --exclude=./test \
	--exclude=./package.json --exclude=./package-lock.json

.PHONY: build clean run server bundle test bytes

node_modules:
	npm ci

# Bundles the opengamedata-log-js package (an ES module) into an IIFE that the
# game's plain <script> tags can load.
bundle: node_modules
	npm run build:log

# Checks the bundled logger produces the expected OGD 1.0 request. No network.
test: bundle
	node test/ogdlog.smoke.js

# Captures bytes-on-the-wire for the OGD 1.0 enrichment, baseline vs enriched,
# and fails if the increase reaches 20%. No network.
bytes: bundle
	node test/ogdlog.bytes.js

build: bundle
	rm -rf $(OUT) && mkdir -p $(OUT)
	tar -cf - $(EXCLUDES) ./ | tar -xf - -C $(OUT)/
	@echo "Built Wind into $(OUT)/"

clean:
	rm -rf $(OUT) $(BUNDLE)

# Local play: open the game, or serve it at http://localhost:8000
run:
	open ./index.html

server:
	python3 -m http.server 8000

deploy-test:
	rsync -vrc * tyg@theyardgames.org:/httpdocs/game/wind/test --exclude-from rsync-exclude
