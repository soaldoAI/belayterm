#!/bin/sh
# Creates the EC2 test server that test/real/aws-start-stop.rtest.ts runs against, in the
# account and region of the AWS CLI profile you pass. Run it once. Between test runs the
# server is left STOPPED, so it costs only its 8 GB disk (well under a dollar a month).
#
#   create-aws-test-server.sh <profile> <region>
#
# What it creates (every piece tagged belayterm=yes):
#   - A t4g.nano Amazon Linux 2023 server, with tmux and a 1 GB swap file. Its 412 MB of
#     memory is not enough for dnf on its own: dnf was killed (exit 137) when this server
#     was first set up.
#   - A security group with NO inbound rules. The server is reached through Session
#     Manager only.
#   - An instance role with only AmazonSSMManagedInstanceCore.
#   - ~/.ssh/belayterm-test, a key used for nothing else. ec2-user accepts its public half.
#
# To run the test, the safest sign-in is one limited by aws-test-policy.json: start, stop
# and sessions on servers tagged belayterm=yes only. Never put its keys in the repository
# or in GitHub.
set -eu
profile=$1 region=$2
export AWS_PAGER= AWS_PROFILE="$profile" AWS_REGION="$region"
name=belayterm-test

[ -f ~/.ssh/$name ] || ssh-keygen -q -t ed25519 -N '' -C $name -f ~/.ssh/$name
aws iam create-role --role-name $name-instance --description "belayterm test server: Session Manager only" \
  --assume-role-policy-document '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Service":"ec2.amazonaws.com"},"Action":"sts:AssumeRole"}]}' \
  --tags Key=belayterm,Value=yes >/dev/null
aws iam attach-role-policy --role-name $name-instance --policy-arn arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore
aws iam create-instance-profile --instance-profile-name $name-instance >/dev/null
aws iam add-role-to-instance-profile --instance-profile-name $name-instance --role-name $name-instance
vpc=$(aws ec2 describe-vpcs --filters Name=is-default,Values=true --query 'Vpcs[0].VpcId' --output text)
sg=$(aws ec2 create-security-group --group-name $name-no-inbound --vpc-id "$vpc" \
  --description "belayterm test server: no inbound, Session Manager only" \
  --tag-specifications 'ResourceType=security-group,Tags=[{Key=belayterm,Value=yes}]' --query GroupId --output text)
ami=$(aws ssm get-parameter --name /aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-arm64 --query Parameter.Value --output text)
userdata=$(mktemp)
cat > "$userdata" <<USERDATA
#!/bin/bash
dd if=/dev/zero of=/swapfile bs=1M count=1024 status=none && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile
echo '/swapfile none swap sw 0 0' >> /etc/fstab
dnf install -y tmux
install -d -m 700 -o ec2-user -g ec2-user /home/ec2-user/.ssh
echo '$(cat ~/.ssh/$name.pub)' >> /home/ec2-user/.ssh/authorized_keys
chown ec2-user:ec2-user /home/ec2-user/.ssh/authorized_keys && chmod 600 /home/ec2-user/.ssh/authorized_keys
USERDATA
sleep 10 # a new instance profile takes a moment to be usable
id=$(aws ec2 run-instances --image-id "$ami" --instance-type t4g.nano --security-group-ids "$sg" \
  --iam-instance-profile Name=$name-instance --user-data "file://$userdata" --metadata-options HttpTokens=required \
  --block-device-mappings 'DeviceName=/dev/xvda,Ebs={VolumeSize=8,VolumeType=gp3,DeleteOnTermination=true}' \
  --tag-specifications "ResourceType=instance,Tags=[{Key=Name,Value=$name},{Key=belayterm,Value=yes}]" 'ResourceType=volume,Tags=[{Key=belayterm,Value=yes}]' \
  --query 'Instances[0].InstanceId' --output text)
rm -f "$userdata"
echo "Created $id. Give it five minutes to install tmux, then run:"
echo "  ssh-agent sh -c 'ssh-add ~/.ssh/$name && BELAYTERM_REAL_AWS_INSTANCE=$id BELAYTERM_REAL_AWS_REGION=$region BELAYTERM_REAL_AWS_PROFILE=<profile> BELAYTERM_REAL_AWS_KEY=\$HOME/.ssh/$name npm run test:real-aws'"
