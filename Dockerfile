# Multi-arch: the build stages run on the builder's own platform
# ($BUILDPLATFORM) and Go cross-compiles for $TARGETARCH, so building
# linux/arm64 on an amd64 runner (or the reverse) needs no emulation except for
# the small run stage. The web bundle is platform-independent.

# ── Frontend build stage ─────────────────────────────────────────────
FROM --platform=$BUILDPLATFORM node:20-alpine AS frontend-builder
WORKDIR /web
COPY web/package*.json ./
RUN npm ci
COPY web/ .
RUN npm run build

# ── Go build stage ───────────────────────────────────────────────────
FROM --platform=$BUILDPLATFORM golang:1.26-alpine AS builder
WORKDIR /app
COPY go.mod go.sum ./
RUN go mod download
COPY . .
# Authorship and build provenance marks (see internal/buildinfo and NOTICE).
ARG COMMIT=unknown
ARG BUILD_ID=unknown
# Set by BuildKit from --platform; empty with the legacy builder, where Go then
# builds for the host architecture.
ARG TARGETARCH
RUN CGO_ENABLED=0 GOOS=linux GOARCH=${TARGETARCH} \
    go build -trimpath \
    -ldflags "-X github.com/Ju571nK/Chatter/internal/buildinfo.Commit=${COMMIT} -X github.com/Ju571nK/Chatter/internal/buildinfo.BuildID=${BUILD_ID}" \
    -o /chart-analyzer ./cmd/server

# ── Run stage ────────────────────────────────────────────────────────
FROM alpine:3.19
RUN apk --no-cache add tzdata ca-certificates
WORKDIR /app
COPY --from=builder /chart-analyzer .
COPY --from=builder /app/VERSION ./VERSION
COPY --from=builder /app/LICENSE /app/NOTICE ./
COPY config/ ./config/
COPY --from=frontend-builder /web/dist ./web/dist/
RUN mkdir -p /app/data
EXPOSE 8080
ENTRYPOINT ["/app/chart-analyzer"]
