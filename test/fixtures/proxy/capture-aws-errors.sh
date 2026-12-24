#!/bin/sh
# Re-captures aws-errors.txt's cases against a real AWS account and SSM-managed instance.
# Usage: capture-aws-errors.sh <profile> <instance-id> <region>   (output to stdout, per case)
# Replace the instance id before committing. Never commit real access keys: the bad-keys case
# uses AWS's documented example keys.
profile=$1 target=$2 region=$3
s="ssm start-session --target $target --document-name AWS-StartSSHSession --parameters portNumber=22 --region $region"
run() { name=$1; shift; err=$( (sleep 6) | timeout 12 "$@" 2>&1 >/dev/null ); echo "=== $name exit=$?"; printf '%s\n' "$err"; }
run no-aws-sh env PATH=/usr/bin:/bin sh -c "aws $s"
run no-aws-bash env PATH=/usr/bin:/bin bash -c "exec aws $s"
run no-plugin env PATH="$(dirname "$(command -v aws)"):/usr/bin:/bin" sh -c "AWS_PROFILE=$profile aws $s"
run no-profile sh -c "AWS_PROFILE=belayterm-does-not-exist aws $s"
run no-credentials env AWS_CONFIG_FILE=/dev/null AWS_SHARED_CREDENTIALS_FILE=/dev/null AWS_EC2_METADATA_DISABLED=true sh -c "aws $s"
run bad-keys env AWS_CONFIG_FILE=/dev/null AWS_SHARED_CREDENTIALS_FILE=/dev/null AWS_ACCESS_KEY_ID=AKIAIOSFODNN7EXAMPLE AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY sh -c "aws $s"
run bad-target sh -c "AWS_PROFILE=$profile aws ${s%%--target*}--target i-0123456789abcdef0 --document-name AWS-StartSSHSession --parameters portNumber=22 --region $region"
run bad-tls env AWS_CA_BUNDLE=/dev/null sh -c "AWS_PROFILE=$profile aws $s"
