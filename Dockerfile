# Shared by the test and build stages: gcc is for -race, Node for the web tests. The Go version matches go.mod's.
FROM golang:1.27.5-alpine AS source
RUN apk add --no-cache gcc musl-dev nodejs
WORKDIR /app
COPY go.mod go.sum ./
RUN go mod download
COPY . .

# Built before every deploy: a failure stops the deploy. The cache mount keeps compiled packages between builds.
FROM source AS test
RUN unformatted="$(gofmt -l .)" && [ -z "$unformatted" ] || { echo "These files need gofmt:"; echo "$unformatted"; exit 1; }
RUN --mount=type=cache,target=/root/.cache/go-build go vet ./...
RUN --mount=type=cache,target=/root/.cache/go-build CGO_ENABLED=1 go test -race -count=1 ./...
COPY --from=ghcr.io/biomejs/biome:2.6.10 /usr/local/bin/biome /usr/local/bin/biome
RUN biome ci --error-on-warnings .
# The limit is for a test that never ends: it would hold up a deploy for good.
RUN timeout 300 node --test "web/test/*.test.js"

FROM source AS builder
RUN --mount=type=cache,target=/root/.cache/go-build CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o plop ./cmd/server

# Pinned on purpose; bumped with a release.
FROM alpine:3.24
COPY --from=builder /app/plop /plop
# A new payloads volume takes this directory's owner.
RUN mkdir -p /var/plop/payloads && chown 10001:10001 /var/plop/payloads
USER 10001:10001
EXPOSE 3110
ENTRYPOINT ["/plop"]
