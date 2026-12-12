.PHONY: all build build-frontend build-all test test-coverage lint run docker-build docker-up docker-down docker-logs clean

BINARY  := ./chart-analyzer
WEB_DIR := ./web

# Authorship and build provenance marks (see internal/buildinfo and NOTICE).
BUILDINFO := github.com/Ju571nK/Chatter/internal/buildinfo
COMMIT    ?= $(shell git rev-parse --short HEAD 2>/dev/null || echo unknown)
BUILD_ID  ?= unknown
LDFLAGS   := -X $(BUILDINFO).Commit=$(COMMIT) -X $(BUILDINFO).BuildID=$(BUILD_ID)

all: build

build:
	go build -trimpath -ldflags "$(LDFLAGS)" -o $(BINARY) ./cmd/server

build-frontend:
	cd $(WEB_DIR) && npm install && npm run build

build-all: build-frontend build

test:
	go test -race ./...

test-coverage:
	go test -coverprofile=coverage.out ./...
	go tool cover -html=coverage.out -o coverage.html

lint:
	go vet ./...

run: build
	$(BINARY)

docker-build: build-frontend
	docker build --build-arg COMMIT=$(COMMIT) --build-arg BUILD_ID=$(BUILD_ID) -t ChartAnalysis:latest .

docker-up:
	docker compose up -d

docker-down:
	docker compose down

docker-logs:
	docker compose logs -f

clean:
	rm -f $(BINARY) coverage.out coverage.html
	rm -rf $(WEB_DIR)/dist
