VERSION ?= dev
BIN     := blanc-store-d1
BINDIR  ?= bin
DIST    ?= dist
GOOS    ?= $(shell go env GOOS)
GOARCH  ?= $(shell go env GOARCH)
ARCHIVE  = $(BIN)_$(VERSION)_$(GOOS)_$(GOARCH)

.PHONY: build package shellcheck test-install clean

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
