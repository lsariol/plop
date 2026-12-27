#!/usr/bin/env bash
# Runs the browser tests in containers, against the real server and a database that's thrown away:
#   web/test/browser/run.sh [chromium|webkit] [receiving panes …]
# JOBS files run at once with CPUS each, ONLY picks tests by name, SEED the order of what orders.test.mjs does, and MEASURE=1
# also times direct connections. What it makes is in .dev/browser.
set -euo pipefail
export MSYS_NO_PATHCONV=1
cd "$(dirname "$0")/../../.."
here=$(pwd -W 2>/dev/null || pwd)
tests=web/test/browser
out=.dev/browser
browser=${1:-chromium}
shift || true
[ $# -gt 0 ] || set -- $(cd $tests && ls *.test.mjs | sed 's/\.test\.mjs$//')

GO=golang:1.27.5-alpine
POSTGRES=postgres:16-alpine
PLAYWRIGHT=mcr.microsoft.com/playwright:v1.66.1-noble
# The servers an installed app is updated from.
V040=${V040:-v0.4.0}
V050=${V050:-v0.5.0}
V060=${V060:-v0.6.0}
V070=${V070:-v0.7.0}

# Containers are called what they test, such as plop-test-safari-tags-1234.
case $browser in webkit) shown=safari ;; chromium) shown=chrome ;; *) shown=$browser ;; esac
run=plop-test-$shown
net=$run-$$
mkdir -p $out/bin $out/logs $out/shots
trap 'docker ps -aq --filter "label=plop-test=$net" | xargs -r docker rm -f >/dev/null; docker network rm $net >/dev/null 2>&1 || true' EXIT

go_build() { # <source folder> <program> <package>
  docker run --rm --name $run-build-$$ --label plop-test=$net --cpus=4 -e GOMAXPROCS=4 -e CGO_ENABLED=0 -v "$1:/src:ro" -v "$here/$out/bin:/out" \
    -v plop-go-test-cache:/root/.cache -v plop-go-test-mod:/go/pkg/mod -w /src $GO go build -buildvcs=false -o "/out/$2" "$3"
}
go_build "$here" plop ./cmd/server
go_build "$here" pc ./$tests/pc
for version in "v0.4.0 $V040" "v0.5.0 $V050" "v0.6.0 $V060" "v0.7.0 $V070"; do
  read -r name commit <<<"$version"
  built=$(git rev-parse "$commit^{commit}")
  [ "$(cat $out/bin/$name.commit 2>/dev/null)" = "$built" ] && continue
  rm -rf $out/source && mkdir -p $out/source
  git archive "$built" | tar -x -C $out/source
  go_build "$here/$out/source" "plop-$name" ./cmd/server
  rm -rf $out/source
  echo "$built" > $out/bin/$name.commit
done

if ! cmp -s $tests/package-lock.json $out/package-lock.json || [ ! -d $out/node_modules ]; then
  cp $tests/package.json $tests/package-lock.json $out/
  docker run --rm --name $run-npm-$$ --label plop-test=$net -v "$here/$out:/w" -w /w -e PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 $PLAYWRIGHT npm ci --no-audit --no-fund --silent
fi

docker network create $net >/dev/null
db=$run-db-$$
docker run -d --rm --name $db --label plop-test=$net --network $net -e POSTGRES_PASSWORD=test --tmpfs /var/lib/postgresql/data $POSTGRES -c fsync=off >/dev/null
until docker exec $db pg_isready -qh 127.0.0.1 -U postgres; do sleep 0.3; done
for role in plop_app plop_reader; do docker exec $db psql -qU postgres -c "CREATE ROLE $role"; done

# Each file has a container and a database of its own.
one() {
  local file=$1 log=$out/logs/$browser-$1.txt
  docker exec $db createdb -U postgres "$file"
  docker run --rm --init --name "$run-$file-${net##*-}" --label "plop-test=$net" --network $net --cpus="${CPUS:-2}" --shm-size=1g --add-host fcm.googleapis.com:127.0.0.1 \
    -v "$here/$tests:/tests:ro" -v "$here/$out/node_modules:/node_modules:ro" -v "$here/$out/bin:/bin-under-test:ro" -v "$here/$out/shots:/shots" \
    -e BROWSER="$browser" -e SEED="${SEED:-}" -e MEASURE="${MEASURE:-}" -e DATABASE_URL="postgres://postgres:test@$db:5432/$file?sslmode=disable" -w /tests \
    $PLAYWRIGHT timeout "${LIMIT:-900}" node --test --test-name-pattern="${ONLY:-.}" "$file.test.mjs" >"$log" 2>&1 && local failed= || local failed=yes
  grep -qa '^ℹ pass' "$log" || failed=yes
  echo "$browser $file:$(grep -aE '^ℹ (pass|fail) ' "$log" | sed 's/^ℹ//' | tr '\n' ',')${failed:+ FAILED, see $log}"
  [ -z "$failed" ] || sed -n '/failing tests/,$p' "$log" | head -"${LINES_SHOWN:-40}"
  [ -z "$failed" ]
}
export -f one
export run net db browser out here tests PLAYWRIGHT
# Git Bash sometimes leaves a shell waiting after its container ended, hence a limit around the shell as well.
printf '%s\n' "$@" | xargs -P "${JOBS:-3}" -I{} timeout -v -k 5 $((${LIMIT:-900} + 60)) bash -c 'one {}'
