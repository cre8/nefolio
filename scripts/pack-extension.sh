#!/bin/sh
# Creates nefolio-extension.zip with the browser extension. The number of the build becomes the last part of its version.
set -e
root=$(git rev-parse --show-toplevel)
build=${1:?The number of the build is missing}

temp=$(mktemp -d)
trap 'rm -r "$temp"' EXIT
# With a folder in it, as that is what the user selects in Chrome
folder="$temp/nefolio-extension"
mkdir "$folder"
cd "$root/apps/extension"
cp -R ./*.js ./*.html ./*.css icons "$folder"
jq --arg build "$build" '.version += "." + $build' manifest.json > "$folder/manifest.json"

rm -f "$root/nefolio-extension.zip"
cd "$temp"
zip -qr "$root/nefolio-extension.zip" nefolio-extension
