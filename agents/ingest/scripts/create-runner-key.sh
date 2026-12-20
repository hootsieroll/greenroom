#!/bin/bash
# Creates the daily ingest job's AWS key and puts it straight in this Mac's Keychain.
# Run it yourself, on the mini, signed in with `aws login --profile greenroom`.
# The key is never printed, written to a file or passed as a command argument.
set -euo pipefail

user=greenroom-ingest-runner
item=greenroom-ingest-aws
profile=greenroom-ingest
admin=(aws --profile greenroom --region us-east-1)
keychain=${KEYCHAIN:-$HOME/Library/Keychains/login.keychain-db}

if security find-generic-password -s "$item" "$keychain" >/dev/null 2>&1; then
  echo "The Keychain already has '$item'. Nothing was changed."
  exit 1
fi
if [[ $("${admin[@]}" iam list-access-keys --user-name "$user" --query 'length(AccessKeyMetadata)') != 0 ]]; then
  echo "$user already has an access key. Nothing was changed."
  exit 1
fi
# The Keychain is locked over SSH. macOS asks for this Mac's login password here.
if [[ -n ${SSH_CONNECTION:-} && -z ${KEYCHAIN:-} ]]; then security unlock-keychain "$keychain"; fi

key=$("${admin[@]}" iam create-access-key --user-name "$user" --output json)
id=$(/usr/bin/python3 -c 'import json,sys; print(json.load(sys.stdin)["AccessKey"]["AccessKeyId"])' <<<"$key")
stored=no
undo() {
  if [[ $stored == no ]]; then
    "${admin[@]}" iam delete-access-key --user-name "$user" --access-key-id "$id" &&
      echo "Storing the key failed, so it was deleted from AWS again."
  fi
}
trap undo EXIT

# `security -i` reads its command from standard input, so the key isn't in the process list.
/usr/bin/python3 -c '
import json, sys
item, keychain = sys.argv[1:]
key = json.load(sys.stdin)["AccessKey"]
line = json.dumps({"Version": 1, "AccessKeyId": key["AccessKeyId"], "SecretAccessKey": key["SecretAccessKey"]})
print(f"add-generic-password -s {item} -a greenroom -T /usr/bin/security -X {line.encode().hex()} \"{keychain}\"")
' "$item" "$keychain" <<<"$key" | security -i >/dev/null
unset key
security find-generic-password -s "$item" -w "$keychain" |
  /usr/bin/python3 -c 'import json,sys; sys.exit(json.load(sys.stdin)["AccessKeyId"] != sys.argv[1])' "$id"
stored=yes

aws configure set region us-east-1 --profile "$profile"
aws configure set credential_process "/usr/bin/security find-generic-password -s $item -w" --profile "$profile"

echo "Stored. Checking that AWS accepts it (a new key can take a few seconds)..."
for _ in 1 2 3 4 5 6; do
  sleep 5
  if who=$(aws sts get-caller-identity --profile "$profile" --query Arn --output text 2>/dev/null); then
    echo "Done: the job signs in as ${who##*/}."
    exit 0
  fi
done
echo "The key is stored, but AWS hasn't accepted it yet. Try: aws sts get-caller-identity --profile $profile"
exit 1
