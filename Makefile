VERSION ?= dev
BIN     := blanc-store-d1
BINDIR  ?= bin
DIST    ?= dist
GOOS    ?= $(shell go env GOOS)
GOARCH  ?= $(shell go env GOARCH)
ARCHIVE  = $(BIN)_$(VERSION)_$(GOOS)_$(GOARCH)

.PHONY: build package shellcheck test-install clean vectors fold-table

build:
	@mkdir -p $(BINDIR)
	go build -ldflags "-X main.version=$(VERSION)" -o $(BINDIR)/$(BIN) ./cmd/$(BIN)

package:
	rm -rf $(DIST)/$(ARCHIVE) $(DIST)/$(ARCHIVE).tar.gz
	GOOS=$(GOOS) GOARCH=$(GOARCH) CGO_ENABLED=0 $(MAKE) build BINDIR=$(DIST)/$(ARCHIVE)
	install -m 0644 README.md $(DIST)/$(ARCHIVE)
	tar -C $(DIST) -czf $(DIST)/$(ARCHIVE).tar.gz $(ARCHIVE)
	@echo "packaged $(DIST)/$(ARCHIVE).tar.gz"

shellcheck:
	shellcheck install.sh scripts/test-install.sh

test-install:
	sh scripts/test-install.sh

clean:
	rm -rf $(BINDIR) $(DIST)

# BLANC is a checkout of github.com/zion-off/blanc. vectors copies its rank
# test vectors, which test/rank.test.ts in worker/ replays against the
# TypeScript port, and records the blanc commit they came from, so it
# refuses vectors that differ from that commit.
BLANC   ?= ../blanc
VECTORS := worker/test/fixtures/rank-vectors

vectors:
	@test -z "$$(git -C $(BLANC) status --porcelain -- internal/rank/testdata)" || \
		{ echo "$(BLANC) has uncommitted changes in internal/rank/testdata; commit them first" >&2; exit 1; }
	cp $(BLANC)/internal/rank/testdata/vectors.json $(VECTORS).json
	git -C $(BLANC) rev-parse HEAD > $(VECTORS).commit

fold-table:
	go run ./tools/foldtable
