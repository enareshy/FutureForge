#!/bin/sh
# Creates deploy/compose/secrets/ with random values, once. Never commit the folder (it is ignored). Keep a copy somewhere safe:
# the database password cannot be recovered from the running database, and the auth secret signs every session.
set -eu
dir="$(dirname "$0")/secrets"
mkdir -p "$dir"
for name in pg_password HELIX_AUTH_SECRET FILE_SIGNING_SECRET ai_pg_password ai_api_pw ai_worker_pw ai_migrate_pw ai_sync_secret ai_s3_access_key ai_s3_secret_key; do
  if [ -e "$dir/$name" ]; then echo "$name already exists; left alone"; continue; fi
  head -c 48 /dev/urandom | od -An -tx1 | tr -d ' \n' > "$dir/$name"
  echo "created $name"
done
# The language model key is optional: an empty file means "none" (the built-in mock model). Put the key in this file to use a hosted model.
if [ ! -e "$dir/ai_llm_api_key" ]; then printf "" > "$dir/ai_llm_api_key"; echo "created ai_llm_api_key (empty: no language model key)"; fi
