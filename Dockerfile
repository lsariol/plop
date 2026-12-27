# Source, modules and gcc (for -race) and Node (for the web tests), shared by the test and build stages.
# The Go version matches go.mod's; they're bumped together.
FROM golang:1.27.5-alpine AS source
RUN apk add --no-cache gcc musl-dev nodejs
WORKDIR /app
COPY go.mod go.sum ./
RUN go mod download
COPY . .

# Built before every deploy: a failure stops the deploy.
# The cache mount keeps Go's compiled packages between builds, so only what changed is compiled.
FROM source AS test
RUN unformatted="$(gofmt -l .)" && [ -z "$unformatted" ] || { echo "These files need gofmt:"; echo "$unformatted"; exit 1; }
RUN --mount=type=cache,target=/root/.cache/go-build go vet ./...
RUN --mount=type=cache,target=/root/.cache/go-build CGO_ENABLED=1 go test -race -count=1 ./...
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
