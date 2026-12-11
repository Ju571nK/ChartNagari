# ── Frontend build stage ─────────────────────────────────────────────
FROM node:20-alpine AS frontend-builder
WORKDIR /web
COPY web/package*.json ./
RUN npm ci
COPY web/ .
RUN npm run build

# ── Go build stage ───────────────────────────────────────────────────
FROM golang:1.26-alpine AS builder
WORKDIR /app
COPY go.mod go.sum ./
RUN go mod download
COPY . .
# Authorship and build provenance marks (see internal/buildinfo and NOTICE).
ARG COMMIT=unknown
ARG BUILD_ID=unknown
RUN CGO_ENABLED=0 GOOS=linux GOARCH=amd64 \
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
