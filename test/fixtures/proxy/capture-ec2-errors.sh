#!/bin/sh
# Re-captures ec2-errors.txt: what the AWS CLI prints when belayterm's Start/Stop/status
# (src/main/cloud/aws-instance.ts) cannot do its job. Every request names a made-up instance
# that does not exist (AWS checks the 17-digit form, so one is "malformed" and the short
# i-12345678 is "not found"), or has no valid sign-in, so nothing real is ever started or stopped.
# Usage: capture-ec2-errors.sh <profile> <region>   (output to stdout, per case)
# Before committing: replace account ids, request ids and ARNs with placeholders.
profile=$1 region=$2 fake=i-0123456789abcdef0
q='--query Reservations[0].Instances[0].State.Name --output text'
run() { name=$1; shift; err=$(timeout 40 "$@" 2>&1 >/dev/null); echo "=== $name exit=$?"; printf '%s\n' "$err"; }
run no-aws env PATH=/usr/bin:/bin sh -c "aws ec2 describe-instances --instance-ids $fake $q --region $region"
run no-profile env AWS_PAGER= aws ec2 describe-instances --instance-ids $fake $q --region $region --profile belayterm-does-not-exist
run no-credentials env AWS_PAGER= AWS_CONFIG_FILE=/dev/null AWS_SHARED_CREDENTIALS_FILE=/dev/null AWS_EC2_METADATA_DISABLED=true aws ec2 describe-instances --instance-ids $fake $q --region $region
run no-region env AWS_PAGER= AWS_CONFIG_FILE=/dev/null AWS_SHARED_CREDENTIALS_FILE=/dev/null AWS_EC2_METADATA_DISABLED=true AWS_ACCESS_KEY_ID=AKIAIOSFODNN7EXAMPLE AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY aws ec2 describe-instances --instance-ids $fake $q
run bad-keys env AWS_PAGER= AWS_CONFIG_FILE=/dev/null AWS_SHARED_CREDENTIALS_FILE=/dev/null AWS_ACCESS_KEY_ID=AKIAIOSFODNN7EXAMPLE AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY aws ec2 describe-instances --instance-ids $fake $q --region $region
run malformed env AWS_PAGER= aws ec2 describe-instances --instance-ids $fake $q --region $region --profile $profile
run not-found env AWS_PAGER= aws ec2 describe-instances --instance-ids i-12345678 $q --region $region --profile $profile
run start-not-found env AWS_PAGER= aws ec2 start-instances --instance-ids $fake --query 'StartingInstances[0].CurrentState.Name' --output text --region $region --profile $profile
run stop-not-found env AWS_PAGER= aws ec2 stop-instances --instance-ids $fake --query 'StoppingInstances[0].CurrentState.Name' --output text --region $region --profile $profile
run no-endpoint env AWS_PAGER= aws ec2 describe-instances --instance-ids $fake $q --region $region --profile $profile --endpoint-url https://127.0.0.1:9
