#!/usr/bin/env bash
set -euo pipefail

name="${1:?npm package name}"
version="${2:?package version}"
tarball="${3:?local tarball}"
if [[ "${GITHUB_ACTIONS:-}" != true || "${GITHUB_REF_PROTECTED:-}" != true || "${GITHUB_REF:-}" != "refs/tags/v$version" ]]; then
  echo 'Publishing requires a protected version tag in GitHub Actions.' >&2
  exit 1
fi
[[ "$name" == @rwjblue/* && -f "$tarball" ]]
registry=https://registry.npmjs.org
url="$registry/@rwjblue%2f${name#@rwjblue/}/$version"
integrity="sha512-$(openssl dgst -sha512 -binary "$tarball" | openssl base64 -A)"
metadata="$(mktemp)"
trap 'rm -f "$metadata"' EXIT

fetch_metadata() {
  curl --silent --show-error --max-time 15 --output "$metadata" --write-out '%{http_code}' "$url"
}

check_integrity() {
  if ! jq -e --arg name "$name" --arg version "$version" --arg integrity "$integrity" \
    '.name == $name and .version == $version and .dist.integrity == $integrity' "$metadata" >/dev/null; then
    echo "Public $name@$version does not match the checked tarball. Stop and inspect." >&2
    exit 1
  fi
}

case "$(fetch_metadata)" in
  200)
    check_integrity
    echo "$name@$version is already public with the expected integrity."
    exit 0 ;;
  404) ;;
  *) echo "Could not check the public registry for $name@$version." >&2; exit 1 ;;
esac

npm publish "$tarball" --registry="$registry" --ignore-scripts --access public --provenance
for _ in {1..18}; do
  case "$(fetch_metadata)" in
    200) check_integrity; echo "$name@$version is public."; exit 0 ;;
    404) sleep 5 ;;
    *) echo "Could not verify publication of $name@$version." >&2; exit 1 ;;
  esac
done
echo "$name@$version did not become visible in time; check the registry before rerunning." >&2
exit 1
